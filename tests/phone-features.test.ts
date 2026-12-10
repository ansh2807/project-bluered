// Phone companion: new phone actions, share target, hardening — against a real HTTPS + WebSocket server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { describeInfo, phoneTools, resolveDialable } from '../src/core/tools/phone.ts';
import type { ToolContext } from '../src/core/tools/types.ts';
import { PhoneServer } from '../src/main/phone/server.ts';
import { baseCtx, fakeHost, tmp } from './helpers.ts';

const PORTS = { https: 14443, http: 14580 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeServer(dir: string, over: Partial<ConstructorParameters<typeof PhoneServer>[0]> = {}) {
  const web = path.join(dir, 'web');
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, 'index.html'), '<h1>BlueRed</h1>');
  fs.mkdirSync(path.join(dir, 'web-secret'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'web-secret', 'x.txt'), 'secret');
  const state = { pairing: null as any, notes: [] as string[], clip: '', shared: [] as any[], remote: [] as any[], confirms: 0 };
  const srv = new PhoneServer({
    dataDir: dir, webDir: web, transfersDir: path.join(dir, 'in'), ports: PORTS,
    ask: async (text) => ({ text: `echo: ${text}`, label: 'test', costUsd: 0 }),
    transcribe: async () => 'hi', vision: async () => 'a cat',
    confirmPair: async () => { state.confirms++; return true; },
    remote: async (c) => { state.remote.push(c); return `did ${c.op}`; },
    captureFrame: async () => Buffer.from('jpeg'),
    notifyDesktop: (t, b) => state.notes.push(`${t}: ${b}`),
    clipboardWrite: (t) => { state.clip = t; }, clipboardRead: async () => 'hello',
    onViewing: () => {}, onPairing: (i) => { state.pairing = i; },
    onShared: (i) => state.shared.push(i),
    ...over,
  });
  return { srv, state };
}

test('phone features: call / sms / torch / info / share / ring over a live server, plus hardening', async () => {
  const dir = tmp();
  const { srv, state } = makeServer(dir);
  await srv.start();
  try {
    const caPem = JSON.parse(fs.readFileSync(path.join(dir, 'phone-certs.json'), 'utf8')).caCert;
    const req = (method: string, p: string, body?: Buffer | string, headers: Record<string, string> = {}) => new Promise<{ status: number; json: any; headers: any }>((resolve, reject) => {
      const r = https.request({ host: '127.0.0.1', port: PORTS.https, path: p, method, ca: caPem, servername: 'localhost', headers }, (res) => {
        let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode!, json: d.startsWith('{') ? JSON.parse(d) : d, headers: res.headers }));
      });
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });

    // static files: security headers + no traversal (incl. encoded and sibling-prefix paths)
    const page = await req('GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-security-policy'], /script-src 'self'/);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    for (const p of ['/..%2Fphone-certs.json', '/%2e%2e/phone-certs.json', '/..%5Cphone-certs.json', '/..%2Fweb-secret%2Fx.txt', '/%E0%A4%A']) assert.notEqual((await req('GET', p)).status, 200, p);

    // PIN brute force: 5 wrong tries per IP, then locked out even with the right PIN
    await srv.pairingInfo();
    assert.match(state.pairing.fingerprint, /^([0-9A-F]{2}:){31}/);
    for (let i = 0; i < 5; i++) assert.equal((await req('POST', '/api/pair', JSON.stringify({ pin: String(i).padStart(6, '9') }))).status, 403);
    assert.equal((await req('POST', '/api/pair', JSON.stringify({ pin: state.pairing.pin }))).status, 429);
    assert.equal(state.confirms, 0);
    // a fresh pairing session resets the limiter; cross-site pages can't pair
    await srv.pairingInfo();
    assert.equal((await req('POST', '/api/pair', JSON.stringify({ pin: state.pairing.pin }), { origin: 'https://evil.example' })).status, 403);
    assert.equal((await req('POST', '/api/pair', '{not json')).status, 400);
    const ok = await req('POST', '/api/pair', JSON.stringify({ pin: state.pairing.pin, name: 'Pixel <b>' }), { origin: `https://127.0.0.1:${PORTS.https}`, host: `127.0.0.1:${PORTS.https}` });
    assert.equal(ok.status, 200);
    const token = ok.json.token;
    assert.equal(srv.status().paired[0].name, 'Pixel b');
    const auth = { authorization: `Bearer ${token}` };

    // token in the query string is only accepted for downloads
    assert.equal((await req('GET', `/api/ping?token=${token}`)).status, 401);
    assert.equal((await req('GET', '/api/ping', undefined, auth)).status, 200);

    // uploads: trailing-dot trick blocked, names sanitised, nothing left behind
    assert.equal((await req('POST', '/api/upload?name=evil.exe.', Buffer.from('MZ'), auth)).status, 415);
    assert.equal((await req('POST', '/api/upload?name=..%2F..%2Fwin.ini', Buffer.from('x'), auth)).json.saved, 'win.ini');
    assert.equal((await req('POST', '/api/upload?name=CON', Buffer.from('x'), auth)).json.saved, 'file_CON');
    assert.equal((await req('POST', '/api/upload?name=a.txt', Buffer.from('1'), auth)).json.saved, 'a.txt');
    assert.equal((await req('POST', '/api/upload?name=a.txt', Buffer.from('2'), auth)).json.saved, 'a (2).txt');
    assert.equal((await req('POST', '/api/upload?name=b.txt&sha256=00', Buffer.from('abc'), auth)).status, 422);
    assert.equal((await req('POST', '/api/upload?name=pic.jpg&shared=1', Buffer.from('img'), auth)).status, 200);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'in')).sort(), ['a (2).txt', 'a.txt', 'file_CON', 'pic.jpg', 'win.ini']);
    assert.ok(state.shared.some((s) => s.file?.endsWith('pic.jpg')));

    // WebSocket: token via subprotocol; wrong origin rejected
    const evil = new WebSocket(`wss://127.0.0.1:${PORTS.https}/ws`, ['bluered', `tok.${token}`], { ca: caPem, servername: 'localhost', origin: 'https://evil.example' } as any);
    await new Promise<void>((resolve) => { evil.on('error', () => resolve()); evil.on('close', () => resolve()); evil.on('open', () => { assert.fail('cross-origin socket opened'); }); });

    // nothing online yet → call falls back (no push configured)
    assert.match(await srv.call('+919000000001', 'Mum'), /offline/);

    const ws = new WebSocket(`wss://127.0.0.1:${PORTS.https}/ws`, ['bluered', `tok.${token}`], { ca: caPem, servername: 'localhost', origin: `https://127.0.0.1:${PORTS.https}` } as any);
    const msgs: any[] = [];
    ws.on('message', (m) => {
      const x = JSON.parse(String(m));
      msgs.push(x);
      // act like the phone app
      if (x.t === 'info-req') ws.send(JSON.stringify({ t: 'info', id: x.id, info: { battery: { level: 0.42, charging: false, dischargingTime: 7200 }, network: { online: true, type: 'wifi', effectiveType: '4g', downlinkMbps: 10 } } }));
      if (x.t === 'torch') ws.send(JSON.stringify({ t: 'torch-result', id: x.id, ok: x.on }));
    });
    await new Promise<void>((resolve, reject) => { ws.on('open', () => resolve()); ws.on('error', reject); });
    assert.equal(ws.protocol, 'bluered');
    await wait(100);
    // the call queued while offline is re-delivered on connect
    const queued = msgs.find((m) => m.t === 'action' && m.kind === 'call');
    assert.equal(queued?.number, '+919000000001');

    assert.match(await srv.sms('+91 90000 00002', 'Reached home', 'Sam'), /Open Messages/);
    assert.match(await srv.call('javascript:alert(1)'), /doesn't look like a phone number/);
    await wait(100);
    const smsAct = msgs.find((m) => m.t === 'action' && m.kind === 'sms');
    assert.equal(smsAct.body, 'Reached home');
    assert.equal(smsAct.number, '+919000000002');
    ws.send(JSON.stringify({ t: 'action-done', id: smsAct.id, result: 'opened' }));
    await wait(100);
    assert.ok(msgs.some((m) => m.t === 'action-clear' && m.id === smsAct.id));
    assert.ok(state.notes.some((n) => /Opened the text to Sam/.test(n)));

    assert.equal(await srv.torch(true), 'Flashlight on.');
    const info = await srv.info();
    assert.equal(info?.live, true);
    assert.equal(info?.battery?.level, 0.42);
    assert.match(describeInfo(info), /battery 42%.*empty in about 2 h 0 min.*via wifi, 4G-like speed, ~10 Mbps/);

    // share from another app: link lands on the PC clipboard + inbox
    ws.send(JSON.stringify({ t: 'share', id: 's1', title: 'Cool article', text: 'https://example.com/a' }));
    // remote commands are validated before reaching the PC
    ws.send(JSON.stringify({ t: 'remote', id: 'r1', cmd: { op: 'keys', combo: 'win+r; calc' } }));
    ws.send(JSON.stringify({ t: 'remote', id: 'r2', cmd: { op: 'move', dx: 99999, dy: 3 } }));
    // push subscription pointing at the LAN is refused (SSRF)
    ws.send(JSON.stringify({ t: 'push-subscribe', subscription: { endpoint: 'https://192.168.1.1/x', keys: { p256dh: 'a', auth: 'b' } } }));
    await wait(200);
    assert.equal(state.clip, 'https://example.com/a');
    assert.equal(srv.sharedInbox(1)[0].url, 'https://example.com/a');
    assert.ok(msgs.some((m) => m.t === 'remote-ok' && m.id === 'r1' && /Unknown/.test(m.result)));
    assert.deepEqual(state.remote, [{ op: 'move', dx: 400, dy: 3 }]);
    assert.ok(msgs.some((m) => m.t === 'error' && /Push subscription rejected/.test(m.message)));

    // ring + stop
    assert.match(await srv.ring(), /Ringing/);
    assert.match(await srv.stopRing(), /Stopped/);
    await wait(100);
    assert.ok(msgs.some((m) => m.t === 'ring') && msgs.some((m) => m.t === 'ring-stop'));

    // message flood is throttled rather than hammering the PC
    for (let i = 0; i < 400; i++) ws.send(JSON.stringify({ t: 'remote', id: `f${i}`, cmd: { op: 'scroll', amount: 1 } }));
    await wait(400);
    assert.ok(state.remote.length < 300, `throttled (${state.remote.length})`);

    // unpair closes the socket with the "unpaired" code
    const closed = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    srv.unpair(srv.status().paired[0].id);
    assert.equal(await closed, 4001);
  } finally {
    srv.stop();
  }
});

test('phone features: devices idle for 180 days are forgotten', () => {
  const dir = tmp();
  const old = Date.now() - 200 * 86_400_000;
  fs.writeFileSync(path.join(dir, 'phones.json'), JSON.stringify([
    { id: 'a', name: 'Old', tokenHash: 'x', created: old, lastSeen: old },
    { id: 'b', name: 'New', tokenHash: 'y', created: Date.now(), lastSeen: Date.now() },
  ]));
  const { srv } = makeServer(dir);
  assert.deepEqual(srv.status().paired.map((p) => p.name), ['New']);
});

test('phone tools: call / sms resolve contacts; missing bridge methods degrade gracefully', async () => {
  const { host } = fakeHost();
  const calls: string[] = [];
  const phone = {
    status: () => ({ enabled: true, paired: [{ id: '1', name: 'Pixel', online: true, lastSeen: 0 }] }),
    send: async () => 'sent', ring: async () => 'ringing', pairingInfo: async () => 'pair',
    call: async (n: string, l?: string) => { calls.push(`call ${n} ${l}`); return 'calling'; },
    sms: async (n: string, b: string, l?: string) => { calls.push(`sms ${n} ${b} ${l}`); return 'texting'; },
    torch: async (on: boolean) => `torch ${on}`, stopRing: async () => 'stopped',
    info: async () => ({ name: 'Pixel', live: false, at: 0, battery: null, network: { online: false } }),
    sharedInbox: () => [{ at: 0, from: 'Pixel', url: 'https://x.y' }],
  };
  const ctx = baseCtx(host, { phone } as any) as unknown as ToolContext;
  const t = (n: string) => phoneTools.find((x) => x.name === n)!;
  ctx.memory.upsert('person', 'Mum Test', { phone: '90000 00003' });
  assert.equal(await t('phone_call').run({ to: 'Mum Test' }, ctx), 'calling');
  assert.equal(await t('phone_sms').run({ to: '90000 00004', message: 'hi' }, ctx), 'texting');
  assert.deepEqual(calls, ['call +919000000003 Mum Test', 'sms +919000000004 hi 90000 00004']);
  assert.match(await t('phone_call').run({ to: 'Nobody' }, ctx), /don't have a contact/);
  assert.equal(await t('phone_flashlight').run({ on: true }, ctx), 'torch true');
  assert.equal(await t('ring_phone').run({ stop: true }, ctx), 'stopped');
  assert.match(await t('phone_info').run({}, ctx), /battery level not available.*no internet/);
  assert.match(await t('phone_shared_inbox').run({}, ctx), /https:\/\/x\.y/);
  assert.deepEqual(resolveDialable('*123#', ctx), { number: '*123#', label: '*123#' });
  assert.ok(resolveDialable('12', ctx).error);
  // the stock test bridge has none of the new methods
  const bare = baseCtx(host) as unknown as ToolContext;
  assert.match(await t('phone_call').run({ to: '9000000001' }, bare), /doesn't support/);
  assert.match(await t('phone_flashlight').run({ on: true }, bare), /doesn't support/);
});
