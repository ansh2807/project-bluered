// Phone companion: pure security helpers + certificate constraints (no network).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import forge from 'node-forge';
import { caFingerprint, ensureCerts, isPrivateIp } from '../src/main/phone/certs.ts';
import { AttemptLimiter, cleanNumber, isBlockedName, originAllowed, safeEqual, safeJoin, sanitizeFilename, TokenBucket, validPushSubscription, validRemote } from '../src/main/phone/security.ts';
import { tmp } from './helpers.ts';

test('phone security: filenames are sanitised and programs stay blocked', () => {
  assert.equal(sanitizeFilename('../../Windows/System32/evil.txt'), 'evil.txt');
  assert.equal(sanitizeFilename('..\\..\\boot.ini'), 'boot.ini');
  assert.equal(sanitizeFilename('a:b*c?.jpg'), 'a_b_c_.jpg');
  assert.equal(sanitizeFilename('CON'), 'file_CON');
  assert.equal(sanitizeFilename('nul.txt'), 'file_nul.txt');
  assert.equal(sanitizeFilename(''), 'file');
  assert.equal(sanitizeFilename('...'), 'file');
  assert.ok(sanitizeFilename('x'.repeat(400) + '.jpeg').endsWith('.jpeg'));
  assert.ok(sanitizeFilename('x'.repeat(400) + '.jpeg').length <= 150);
  // Windows strips trailing dots/spaces, so these would become .exe on disk — must be blocked.
  for (const n of ['evil.exe', 'evil.exe.', 'evil.exe ', 'evil.EXE. . ', 'setup.msi', 'x.ps1', 'a.lnk', 'b.url', 'c.docm', 'd.iso', 'e.appinstaller']) assert.ok(isBlockedName(n), n);
  // right-to-left override trick ("photo<RLO>gpj.exe") is neutralised and still blocked
  assert.ok(isBlockedName('photo\u202Egpj.exe'));
  assert.ok(!sanitizeFilename('photo\u202Egpj.exe').includes('\u202E'));
  for (const n of ['photo.jpg', 'notes.txt', 'report.pdf', 'song.mp3']) assert.ok(!isBlockedName(n), n);
});

test('phone security: safeJoin refuses traversal and sibling folders', () => {
  const root = path.resolve(tmp(), 'web');
  assert.equal(safeJoin(root, 'index.html'), path.join(root, 'index.html'));
  assert.equal(safeJoin(root, '/app.js'), path.join(root, 'app.js'));
  assert.equal(safeJoin(root, '../secret.json'), null);
  assert.equal(safeJoin(root, '..\\..\\x'), null);
  assert.equal(safeJoin(root, `../${path.basename(root)}-secret/x`), null); // sibling with same prefix
  assert.equal(safeJoin(root, 'C:\\Windows\\win.ini'), null);
});

test('phone security: origin check, constant-time compare, limiters', () => {
  assert.ok(originAllowed(undefined, '192.168.1.5:4443')); // native client: token decides
  assert.ok(originAllowed('https://192.168.1.5:4443', '192.168.1.5:4443'));
  assert.ok(!originAllowed('https://evil.example', '192.168.1.5:4443'));
  assert.ok(!originAllowed('https://192.168.1.5:4444', '192.168.1.5:4443'));
  assert.ok(!originAllowed('null', '192.168.1.5:4443'));
  assert.ok(safeEqual('123456', '123456'));
  assert.ok(!safeEqual('123456', '123457'));
  assert.ok(!safeEqual('12345', '123456'));
  assert.ok(!safeEqual(undefined, '1'));

  const lim = new AttemptLimiter(3, 1000);
  for (let i = 0; i < 3; i++) { assert.ok(!lim.blocked('ip', 0)); lim.fail('ip', 0); }
  assert.ok(lim.blocked('ip', 10));
  assert.ok(!lim.blocked('other', 10));
  assert.ok(!lim.blocked('ip', 2000)); // window expired

  const b = new TokenBucket(10, 5, 0);
  let ok = 0;
  for (let i = 0; i < 20; i++) if (b.take(0)) ok++;
  assert.equal(ok, 5);
  assert.ok(b.take(200)); // refilled 2 tokens after 200 ms
});

test('phone security: remote commands are validated and clamped', () => {
  assert.deepEqual(validRemote({ op: 'move', dx: 1e9, dy: 'x' }), { op: 'move', dx: 400, dy: 0 });
  assert.deepEqual(validRemote({ op: 'scroll', amount: -99 }), { op: 'scroll', amount: -10 });
  assert.deepEqual(validRemote({ op: 'tapAt', fx: 2, fy: -1 }), { op: 'tapAt', fx: 1, fy: 0 });
  assert.equal(validRemote({ op: 'keys', combo: 'win+r; calc' }), null);
  assert.deepEqual(validRemote({ op: 'keys', combo: 'alt+tab' }), { op: 'keys', combo: 'alt+tab' });
  assert.equal(validRemote({ op: 'media', action: 'format_c' }), null);
  assert.equal(validRemote({ op: 'shell', cmd: 'del' }), null);
  assert.equal(validRemote(null), null);
  assert.equal(validRemote({ op: 'type', text: 'x'.repeat(5000) }).text.length, 2000);
});

test('phone security: phone numbers and push endpoints', () => {
  assert.equal(cleanNumber('+91 90000-00001'), '+919000000001');
  assert.equal(cleanNumber('(022) 1234 5678'), '02212345678');
  assert.equal(cleanNumber('*123#'), '*123#');
  assert.equal(cleanNumber('javascript:alert(1)'), null);
  assert.equal(cleanNumber('9+1'), null);
  assert.equal(cleanNumber('1'), null);
  const keys = { p256dh: 'k', auth: 'a' };
  assert.ok(validPushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys }));
  assert.ok(!validPushSubscription({ endpoint: 'http://fcm.googleapis.com/x', keys }));
  assert.ok(!validPushSubscription({ endpoint: 'https://192.168.1.1/admin', keys }));
  assert.ok(!validPushSubscription({ endpoint: 'https://localhost/x', keys }));
  assert.ok(!validPushSubscription({ endpoint: 'https://router.local/x', keys }));
  assert.ok(!validPushSubscription({ endpoint: 'https://[::1]/x', keys }));
  assert.ok(!validPushSubscription({ endpoint: 'https://push.example.com:8443/x', keys }));
  assert.ok(!validPushSubscription({ endpoint: 'https://push.example.com/x' }));
});

test('phone certs: new CA is name-constrained to private networks; fingerprint matches', () => {
  const file = path.join(tmp(), 'certs.json');
  const c = ensureCerts(file);
  assert.equal(c.constrained, true);
  const ca = forge.pki.certificateFromPem(c.caCert);
  const nc = ca.extensions.find((e: any) => e.id === '2.5.29.30');
  assert.ok(nc, 'nameConstraints present');
  assert.equal(nc.critical, true);
  const bc = ca.extensions.find((e: any) => e.name === 'basicConstraints');
  assert.equal(bc.pathLenConstraint, 0);
  // Node/OpenSSL parses the constraint and the CA really signs the server cert.
  const x = new crypto.X509Certificate(c.caCert);
  const srv = new crypto.X509Certificate(c.serverCert);
  assert.ok(srv.verify(x.publicKey));
  assert.ok(srv.checkIssued(x));
  for (const ip of String(srv.subjectAltName).match(/IP Address:([\d.]+)/g) ?? []) assert.ok(isPrivateIp(ip.split(':')[1]), ip);
  assert.match(caFingerprint(c.caCert), /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(caFingerprint(c.caCert), x.fingerprint256);
  assert.ok(isPrivateIp('192.168.0.10') && isPrivateIp('10.1.2.3') && isPrivateIp('172.20.0.1') && isPrivateIp('100.100.1.1'));
  assert.ok(!isPrivateIp('8.8.8.8') && !isPrivateIp('172.32.0.1') && !isPrivateIp('not-an-ip'));
  // A stored legacy (unconstrained) CA is kept as is — the phone already trusts it.
  const legacy = { ...c, constrained: undefined, ips: ['0.0.0.0'] };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const again = ensureCerts(file);
  assert.equal(again.caCert, c.caCert);
  assert.equal(again.constrained, false);
});
