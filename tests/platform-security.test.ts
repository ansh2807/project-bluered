import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { decodeReply, encodeCommand, sanitizeInputCommand } from '../src/main/input.ts';
import {
  asBinary, asEnum, asImages, asNumberArray, asString, encodePowerShell, isSafeExternalUrl, isTrustedSender, psQuote, resolveInside, safeEnvVars, sanitizeSettingsPatch,
} from '../src/main/security.ts';

test('PowerShell -EncodedCommand payload is base64 UTF-16LE and round-trips any text', () => {
  const script = `Write-Output "héllo ₹ नमस्ते" ; $x = 'it''s'`;
  const enc = encodePowerShell(script);
  assert.match(enc, /^[A-Za-z0-9+/=]+$/);
  assert.equal(Buffer.from(enc, 'base64').toString('utf16le'), script);
});

test('encoded command really runs in PowerShell with quotes and unicode intact', { skip: process.platform !== 'win32' }, () => {
  const script = "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; Write-Output (\"a\" + 'b''c' + \" ₹ \" + $env:BR_X)";
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(script)], { env: { ...process.env, BR_X: '"; Remove-Item x; "' }, encoding: 'utf8' });
  assert.equal(out.trim(), 'ab\'c ₹ "; Remove-Item x; "');
});

test('psQuote escapes every single-quote variant PowerShell accepts', () => {
  assert.equal(psQuote("it's"), "'it''s'");
  assert.equal(psQuote('a\u2019b'), "'a\u2019\u2019b'");
  assert.equal(psQuote('$(calc)'), "'$(calc)'");
});

test('safeEnvVars only allows BR_* names and strips NULs', () => {
  assert.deepEqual(safeEnvVars({ BR_NAME: 'a\0b', BR_N2: 3 }), { BR_NAME: 'ab', BR_N2: '3' });
  assert.throws(() => safeEnvVars({ PATH: 'x' }), /BR_NAME/);
  assert.throws(() => safeEnvVars({ 'BR_X=1': 'x' }));
});

test('resolveInside blocks traversal, absolute paths and sibling-prefix tricks', () => {
  const root = path.resolve('/app/dist/renderer');
  assert.equal(resolveInside(root, 'index.html'), path.join(root, 'index.html'));
  assert.equal(resolveInside(root, '/vosk/vosk.wasm'), path.join(root, 'vosk', 'vosk.wasm'));
  assert.equal(resolveInside(root, ''), root);
  assert.equal(resolveInside(root, '../main.js'), null);
  assert.equal(resolveInside(root, '../renderer2/x.js'), null);
  assert.equal(resolveInside(root, 'a/../../preload.js'), null);
  assert.equal(resolveInside(root, 'x\0.html'), null);
  if (process.platform === 'win32') {
    assert.equal(resolveInside(root, 'C:\\Windows\\win.ini'), null);
    assert.equal(resolveInside(root, '..\\main.js'), null);
  }
});

test('external URL allow-list and IPC sender check', () => {
  assert.equal(isSafeExternalUrl('https://example.com/a?b=1'), true);
  assert.equal(isSafeExternalUrl('mailto:a@b.com'), true);
  for (const bad of ['file:///C:/Windows/System32/calc.exe', 'ms-msdt:/id', 'search-ms:query=x', 'javascript:alert(1)', 'https://user:pw@example.com', 'not a url', 'smb://host/share']) {
    assert.equal(isSafeExternalUrl(bad), false, bad);
  }
  assert.equal(isTrustedSender('app://bluered/index.html'), true);
  assert.equal(isTrustedSender('app://bluered/whiteboard/index.html'), true);
  assert.equal(isTrustedSender('app://evil/index.html'), false);
  assert.equal(isTrustedSender('https://bluered/index.html'), false);
  assert.equal(isTrustedSender(undefined), false);
});

test('IPC argument validators', () => {
  assert.equal(asString('hi', 'x'), 'hi');
  assert.throws(() => asString(5, 'x'), /must be text/);
  assert.throws(() => asString('abcd', 'x', 3), /too long/);
  assert.equal(asEnum('home', ['home', 'reports'] as const, 'f'), 'home');
  assert.throws(() => asEnum('../etc', ['home'] as const, 'f'));
  assert.equal(asBinary(new ArrayBuffer(4), 'a', 10).byteLength, 4);
  assert.equal(asBinary(new Uint8Array(6).subarray(2), 'a', 10).byteLength, 4);
  assert.throws(() => asBinary(new ArrayBuffer(11), 'a', 10), /too large/);
  assert.throws(() => asBinary('x', 'a', 10), /binary/);
  assert.equal(asImages(undefined), undefined);
  assert.deepEqual(asImages([{ mimeType: 'image/png', base64: 'AA==', extra: 1 }]), [{ mimeType: 'image/png', base64: 'AA==' }]);
  assert.throws(() => asImages([{ mimeType: 'text/html', base64: 'AA==' }]), /unsupported/);
  assert.throws(() => asImages([{ mimeType: 'image/png', base64: '<script>' }]), /invalid/);
  assert.throws(() => asImages(new Array(7).fill({ mimeType: 'image/png', base64: '' })), /At most 6/);
  assert.deepEqual(asNumberArray(['1', 2], 5), [1, 2]);
  assert.equal(asNumberArray(['x'], 5), undefined);
  assert.equal(asNumberArray(new Array(6).fill(1), 5), undefined);
});

test('settings patches from the renderer are type-checked and cannot approve plugins', () => {
  const p = sanitizeSettingsPatch({
    userName: 'Ansh', routingMode: 'evil', voiceReplies: 'yes', wakeWord: true, pinnedModel: null, hacker: 1,
    prefs: { city: 'Noida', approvedPlugins: 'deadbeef', 'bad key!': 'x', n: 5 },
    providers: { openai: { key: 'sk-1', monthlyBudgetUsd: -5, freeTier: 'no' }, evil: { key: 'x' } },
    email: { address: 'a@b.com', password: 7 }, models: [{ id: 'm', provider: 'openai' }, { id: 'x', provider: 'evil' }, 'junk'],
  }, ['openai', 'gemini', 'anthropic'], ['balanced', 'cheapest', 'quality']);
  assert.deepEqual(p, {
    userName: 'Ansh', wakeWord: true, pinnedModel: null, prefs: { city: 'Noida' },
    providers: { openai: { key: 'sk-1', monthlyBudgetUsd: 0 } }, email: { address: 'a@b.com' }, models: [{ id: 'm', provider: 'openai' }],
  });
  assert.throws(() => sanitizeSettingsPatch('x', [], []), /object/);
  assert.deepEqual(sanitizeSettingsPatch({ email: null, youtube: { unlink: true } }, [], []), { email: null, youtube: { unlink: true } });
});

test('input helper wire protocol is ASCII-only and round-trips unicode', () => {
  const line = encodeCommand({ op: 'type', text: 'नमस्ते ₹100 "quoted" \n done' });
  assert.match(line, /^[A-Za-z0-9+/=]+$/);
  assert.deepEqual(JSON.parse(Buffer.from(line, 'base64').toString('utf8')), { op: 'type', text: 'नमस्ते ₹100 "quoted" \n done' });
  const ok = `OK ${Buffer.from('Notepad: नोट्स', 'utf8').toString('base64')}`;
  assert.deepEqual(decodeReply(ok + '\r'), { kind: 'OK', text: 'Notepad: नोट्स' });
  assert.deepEqual(decodeReply(`ERR ${Buffer.from('boom').toString('base64')}`), { kind: 'ERR', text: 'boom' });
  assert.equal(decodeReply('WARNING: something'), null);
});

test('input commands are clamped before reaching the OS', () => {
  assert.deepEqual(sanitizeInputCommand({ op: 'scroll', amount: 1e9 }), { op: 'scroll', amount: 50 });
  assert.deepEqual(sanitizeInputCommand({ op: 'move', x: NaN, y: 3.6, relative: 1 as any }), { op: 'move', x: 0, y: 4, relative: true });
  assert.deepEqual(sanitizeInputCommand({ op: 'click', button: 'evil' as any }), { op: 'click', button: 'left', double: false });
  assert.equal((sanitizeInputCommand({ op: 'keys', combo: 'a'.repeat(500) }) as any).combo.length, 60);
  assert.deepEqual(sanitizeInputCommand({ op: 'volume', level: 150 }), { op: 'volume', level: 100 });
});
