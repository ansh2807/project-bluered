import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { Agent } from '../src/core/agent.ts';
import { buildDocx, buildXlsx, chunkText, readXlsx, searchChunks } from '../src/core/docs.ts';
import { categorise, ExpenseBook, parseTransaction, periodStart } from '../src/core/expenses.ts';
import { parseMatch, FaceStore } from '../src/core/faces.ts';
import { cosine, Guardian, GUEST_BLOCKED } from '../src/core/guardian.ts';
import { MacroStore } from '../src/core/macros.ts';
import { BudgetLedger, memoryStore } from '../src/core/router/budget.ts';
import { DEFAULT_MODELS } from '../src/core/router/catalog.ts';
import { Router } from '../src/core/router/router.ts';
import { nextOccurrence, Scheduler, type ScheduledItem } from '../src/core/scheduler.ts';
import { extractCode, runSkillCode } from '../src/core/skills.ts';
import { TaskBoard } from '../src/core/tasks.ts';
import { parseLesson } from '../src/core/tools/creator.ts';
import { ALL_TOOLS } from '../src/core/tools/index.ts';
import type { ChatProvider, ChatRequest, ChatResponse, ProviderId } from '../src/core/types.ts';
import { PhoneServer, HTTPS_PORT } from '../src/main/phone/server.ts';
import { baseCtx, ctxFor, fakeHost, mem, tmp } from './helpers.ts';

const usage = { inputTokens: 1000, outputTokens: 200 };
const tool = (n: string) => ALL_TOOLS.find((t) => t.name === n)!;

function agentWith(script: (req: ChatRequest) => ChatResponse, over: Record<string, unknown> = {}) {
  const { host, calls } = fakeHost();
  const providers = Object.fromEntries((['openai', 'gemini', 'anthropic'] as ProviderId[]).map((id) => [id, { id, chat: async (_k: string, r: ChatRequest) => script(r) } satisfies ChatProvider])) as Record<ProviderId, ChatProvider>;
  const ledger = new BudgetLedger(memoryStore());
  const on = { enabled: true, monthlyBudgetUsd: 0, freeTier: false };
  const router = new Router(() => ({ models: DEFAULT_MODELS, mode: 'balanced', providers: { openai: on, gemini: on, anthropic: on } }), ledger);
  const toolCtx = baseCtx(host, over as any);
  const agent = new Agent({ router, ledger, providers, tools: ALL_TOOLS, getKey: () => 'k', userName: () => 'Test User', persona: () => toolCtx.personas.active(), toolCtx });
  return { agent, host, calls, ctx: agent.context };
}

test('every tool has a unique name and a valid schema', () => {
  const names = ALL_TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of ALL_TOOLS) {
    assert.match(t.name, /^[a-z][a-z0-9_]{2,63}$/, t.name);
    assert.equal(t.parameters.type, 'object', t.name);
    for (const r of t.parameters.required ?? []) assert.ok(t.parameters.properties[r], `${t.name}.${r}`);
  }
  assert.ok(ALL_TOOLS.length >= 140, `only ${ALL_TOOLS.length} tools`);
});

// ── scheduler ────────────────────────────────────────────────
test('recurrences land on the right day and time', () => {
  const mon = new Date(2026, 11, 7, 10, 0).getTime(); // Monday 10:00
  const wk = nextOccurrence({ recurrence: 'weekly', time: '09:00', weekday: 1, next: mon }, mon);
  assert.equal(new Date(wk!).getDay(), 1);
  assert.equal(new Date(wk!).getDate(), 14);
  const fri = new Date(2026, 11, 11, 18, 0).getTime();
  const wd = new Date(nextOccurrence({ recurrence: 'weekdays', time: '08:30', next: fri }, fri)!);
  assert.equal(wd.getDay(), 1);
  assert.equal(wd.getHours(), 8);
  const iv = nextOccurrence({ recurrence: 'interval', intervalMinutes: 15, next: mon }, mon + 20 * 60_000);
  assert.equal(iv, mon + 30 * 60_000);
});

test('scheduler fires due items, reschedules recurring ones and drops one-offs', async () => {
  let now = new Date(2026, 11, 7, 8, 0).getTime();
  const fired: ScheduledItem[] = [];
  const s = new Scheduler(mem<ScheduledItem[]>([]), (i) => { fired.push(i); }, () => now);
  s.add({ kind: 'reminder', text: 'drink water', at: now + 60_000 });
  s.add({ kind: 'action', text: 'check email', recurrence: 'daily', time: '09:00' });
  now += 2 * 60_000;
  await s.tick();
  assert.deepEqual(fired.map((f) => f.text), ['drink water']);
  now = new Date(2026, 11, 7, 9, 0, 30).getTime();
  await s.tick();
  assert.equal(fired.length, 2);
  assert.equal(s.list().length, 1);
  assert.equal(new Date(s.list()[0].next).getDate(), 8);
  assert.throws(() => s.add({ kind: 'reminder', text: 'x', at: now - 1000 }), /already passed/);
});

test('set_reminder and schedule_action tools parse times', async () => {
  const { host } = fakeHost();
  const ctx = ctxFor(host);
  assert.match(await tool('set_reminder').run({ text: 'invoice', repeat: 'weekly', weekday: 'monday', time: '9am' }, ctx), /every Monday at 09:00/);
  assert.match(await tool('schedule_action').run({ instruction: 'send Alex the report', minutes_from_now: 30 }, ctx), /action/);
  assert.equal(ctx.scheduler.list().length, 2);
});

// ── macros ───────────────────────────────────────────────────
test('macros record what the agent does and replay it', async () => {
  let n = 0;
  const { agent, ctx } = agentWith((req) => {
    const last = req.messages.at(-1)!;
    if (last.role === 'tool') return { text: 'ok', toolCalls: [], usage };
    n++;
    if (n === 1) return { text: '', toolCalls: [{ id: 'a', name: 'start_macro_recording', args: { name: 'morning' } }], usage };
    if (n === 2) return { text: '', toolCalls: [{ id: 'b', name: 'set_volume', args: { level: 30 } }, { id: 'c', name: 'open_url', args: { url: 'news.example.com' } }], usage };
    return { text: '', toolCalls: [{ id: 'd', name: 'stop_macro_recording', args: {} }], usage };
  });
  await agent.ask('start recording a macro called morning');
  await agent.ask('volume 30 and open the news');
  await agent.ask('stop recording');
  const m = ctx.macros.get('morning')!;
  assert.deepEqual(m.steps.map((s) => s.tool), ['set_volume', 'open_url']);
  const out = await ctx.callTool('run_macro', { name: 'morning' });
  assert.match(out, /1\. set_volume/);
  assert.match(out, /2\. open_url/);
});

test('macro store edits, duplicates and round-trips through JSON', () => {
  const s = new MacroStore(mem([]));
  s.startRecording('x');
  s.capture('open_app', { name: 'chrome' });
  s.capture('list_macros', {});
  s.stopRecording();
  assert.equal(s.get('x')!.steps.length, 1);
  s.editStep('x', 1, { args: { name: 'edge' } });
  assert.equal(s.get('x')!.steps[0].args.name, 'edge');
  s.duplicate('x', 'y');
  const imported = new MacroStore(mem([])).importJson(s.exportJson('y'));
  assert.equal(imported.name, 'y');
  assert.throws(() => { s.startRecording('empty'); s.stopRecording(); }, /empty/);
});

// ── skills ───────────────────────────────────────────────────
test('skills run sandboxed: they can call tools but not require or process', async () => {
  const calls: string[] = [];
  const api = { tool: async (n: string, a?: any) => { calls.push(n); return `${n}:${JSON.stringify(a)}`; }, fetch: async () => ({ status: 200, text: 'x' }), sleep: async () => {}, log: () => {} };
  const out = await runSkillCode("const r = await api.tool('get_weather', { city: input.city }); return 'Weather: ' + r;", { city: 'Pune' }, api);
  assert.match(out, /Weather: get_weather:\{"city":"Pune"\}/);
  await assert.rejects(runSkillCode("return require('fs')", {}, api), /require is not defined/);
  await assert.rejects(runSkillCode("return process.env", {}, api), /process is not defined/);
  await assert.rejects(runSkillCode("return eval('1+1')", {}, api), /disallowed|EvalError|Code generation/i);
  await assert.rejects(runSkillCode("while(true){}", {}, api), /timed out|Script execution timed out/);
  assert.equal(extractCode("Here:\n```js\nreturn 1;\n```\nPARAMS: none"), 'return 1;');
});

test('compile_skill writes, dry-runs and saves a skill; rollback restores the old version', async () => {
  let version = 0;
  const { ctx } = agentWith((req) => {
    if (req.system.includes('You write BlueRed skills')) {
      version++;
      return { text: `\`\`\`js\nconst w = await api.tool('get_weather', {});\nreturn 'v${version} ' + w;\n\`\`\`\nPARAMS: none`, toolCalls: [], usage };
    }
    return { text: 'ok', toolCalls: [], usage };
  });
  const r = await ctx.callTool('compile_skill', { name: 'gold check', description: 'check weather' });
  assert.match(r, /saved \(v1\)/);
  assert.match(r, /Dry run would call: get_weather/);
  await ctx.callTool('correct_skill', { name: 'gold check', problem: 'wrong' });
  assert.equal(ctx.skills.get('gold check')!.versions.length, 2);
  await ctx.callTool('rollback_skill', { name: 'gold check' });
  assert.match(ctx.skills.current(ctx.skills.get('gold check')!), /v1/);
});

// ── personas & guardian ─────────────────────────────────────
test('switching persona changes the system prompt', async () => {
  let lastSystem = '';
  const { agent, ctx } = agentWith((req) => { lastSystem = req.system; return { text: 'hi', toolCalls: [], usage }; });
  await ctx.callTool('switch_persona', { persona: 'ops' });
  await agent.ask('hello');
  assert.match(lastSystem, /mission-control/);
  assert.match(lastSystem, /"Ops"/);
});

test('voice guardian: owner keeps full access, a different voice becomes a guest with blocked tools', async () => {
  const owner = Array.from({ length: 28 }, (_, i) => Math.sin(i / 3));
  const stranger = Array.from({ length: 28 }, (_, i) => Math.cos(i * 1.7) * (i % 2 ? 1 : -1));
  assert.ok(cosine(owner, owner) > 0.99);
  const g = new Guardian(mem<any>(null));
  assert.throws(() => g.arm(true), /3 voice samples/);
  for (let i = 0; i < 3; i++) g.enroll(owner.map((v) => v + (Math.random() - 0.5) * 0.02));
  g.arm(true);
  assert.equal(g.verify(owner, 'hi').owner, true);
  assert.equal(g.verify(stranger, 'read my email').owner, false);
  assert.equal(g.guestLog().length, 1);
  assert.equal(g.verify(undefined, 'typed').owner, true);

  let toolNames: string[] = [];
  let system = '';
  const { agent, ctx } = agentWith((req) => { toolNames = (req.tools ?? []).map((t) => t.name); system = req.system; return { text: 'ok', toolCalls: [], usage }; }, { guardian: g });
  ctx.memory.upsert('person', 'Alex Sample', { phone: '9000000001' });
  const r = await agent.ask('send a whatsapp to alex', { voiceProfile: stranger });
  assert.equal(r.guest, true);
  assert.ok(!toolNames.includes('send_whatsapp'));
  assert.ok(!toolNames.includes('read_email'));
  assert.ok(toolNames.includes('get_weather'));
  assert.match(system, /NOT the owner/);
  assert.doesNotMatch(system, /Alex Sample/);
  for (const name of GUEST_BLOCKED) assert.ok(ALL_TOOLS.some((t) => t.name === name) || name === 'run_plugin', `unknown blocked tool ${name}`);
});

// ── faces ───────────────────────────────────────────────────
test('face identification builds one vision request and parses the match', () => {
  const f = new FaceStore(mem([]));
  const img = { mimeType: 'image/jpeg', base64: 'AA==' };
  f.add('Alex Sample', [img, img, img]);
  f.add('Sam Demo', [img]);
  const req = f.identificationRequest(img);
  assert.equal(req.images.length, 1 + 2 + 1);
  assert.match(req.prompt, /Alex Sample: reference images #2, #3/);
  assert.equal(parseMatch('MATCH: Alex Sample\nSmiling, glasses.', ['Alex Sample', 'Sam Demo']), 'Alex Sample');
  assert.equal(parseMatch('MATCH: none', ['Alex Sample']), null);
});

test('who_is_this sends the camera frame with references and reports the name', async () => {
  const { host } = fakeHost();
  const faces = new FaceStore(mem([]));
  faces.add('Sam Demo', [{ mimeType: 'image/jpeg', base64: 'AA==' }]);
  let sent = 0;
  const ctx = ctxFor(host, { faces, askVision: async (_q, _i, more = []) => { sent = 1 + more.length; return 'MATCH: Sam Demo\nWaving at the camera.'; } });
  assert.match(await tool('who_is_this').run({}, ctx), /That's Sam Demo/);
  assert.equal(sent, 2);
});

// ── money, tasks ────────────────────────────────────────────
test('bank alert emails become categorised transactions', () => {
  assert.deepEqual(parseTransaction('Transaction alert', 'Rs. 1,249.00 debited from a/c XX1234 on 03-12-26 at SWIGGY via UPI. Avl bal Rs 5,000'), { amount: 1249, merchant: 'SWIGGY' });
  assert.equal(parseTransaction('Credited', 'INR 5,000 credited to your account'), null);
  assert.equal(parseTransaction('OTP', 'Your OTP is 123456 for payment of Rs 500'), null);
  assert.equal(parseTransaction('Payment successful', 'You paid ₹350 to Uber India for your trip')?.amount, 350);
  assert.equal(categorise('Uber India'), 'Travel');
  const book = new ExpenseBook(mem([]));
  const t = Date.now();
  assert.equal(book.addMany([{ date: t, amount: 100, merchant: 'Zomato', source: 'bank' }, { date: t, amount: 100, merchant: 'Zomato', source: 'bank' }]), 1);
  assert.equal(book.total(periodStart('this month').from), 100);
});

test('task board groups by project', () => {
  const b = new TaskBoard(mem([]));
  b.add('ship BlueRed v2', 'BlueRed', '2026-12-20');
  b.add('buy milk');
  b.complete('milk');
  assert.match(b.summary(), /BlueRed:\n  - ship BlueRed v2 \(due 2026-12-20\)/);
  assert.equal(b.open().length, 1);
});

// ── documents ───────────────────────────────────────────────
test('Word and Excel files are real Office files', async () => {
  const docx = await buildDocx('Quarterly plan', '## Goals\n- **Grow** users\n\n| Item | Cost |\n|---|---|\n| Ads | 5000 |');
  assert.equal(docx.subarray(0, 2).toString(), 'PK');
  const dir = tmp();
  const xlsxPath = path.join(dir, 'b.xlsx');
  fs.writeFileSync(xlsxPath, await buildXlsx('Budget', [{ name: 'Budget', columns: ['Item', 'Cost'], rows: [['Rent', 15000], ['Food', '6,500'], ['Total', '=SUM(B2:B3)']] }]));
  const text = await readXlsx(xlsxPath);
  assert.match(text, /2: Rent \| 15000/);
  assert.match(text, /3: Food \| 6500/);
  assert.match(text, /=SUM\(B2:B3\)|21500/);
});

test('excel_add_row and excel_set_cell edit an existing workbook', async () => {
  const { host } = fakeHost();
  const ctx = ctxFor(host);
  const p = path.join(host.workDir, 'sheet.xlsx');
  fs.writeFileSync(p, await buildXlsx('S', [{ name: 'S', columns: ['A', 'B'], rows: [['x', 1]] }]));
  assert.match(await tool('excel_add_row').run({ path: p, values: ['y', '2'] }, ctx), /row 3/);
  assert.match(await tool('excel_set_cell').run({ path: p, cell: 'b4', value: '=SUM(B2:B3)' }, ctx), /S!B4/);
  assert.match(await readXlsx(p), /3: y \| 2/);
});

test('document search ranks the passage that answers the question', () => {
  const chunks = [
    ...chunkText('rent.txt', 'The rent agreement for the Kalol flat says the monthly rent is 15000 rupees, due on the 5th of each month. '.repeat(3)),
    ...chunkText('car.txt', 'The car insurance renewal is in March and the premium is 22000 rupees. '.repeat(3)),
  ];
  const top = searchChunks(chunks, 'when is the rent due?', 1);
  assert.equal(top[0].file, 'rent.txt');
});

test('create_word_document saves into the BlueRed Documents folder', async () => {
  const { host } = fakeHost();
  const out = await tool('create_word_document').run({ title: 'Trip plan', content: '# Trip plan\n- Day 1: Udaipur', open: false }, ctxFor(host));
  const p = out.replace('Created ', '');
  assert.ok(p.endsWith(path.join('Documents', 'trip-plan.docx')));
  assert.ok(fs.statSync(p).size > 1000);
});

// ── whiteboard ──────────────────────────────────────────────
test('whiteboard lessons are parsed and sanitised', () => {
  const l = parseLesson('Sure! {"title":"Photosynthesis","steps":[{"say":"Sunlight hits the leaf.","draw":[{"type":"circle","x":120,"y":100,"r":40,"label":"Sun"},{"nope":1}]}]}');
  assert.equal(l.title, 'Photosynthesis');
  assert.equal(l.steps[0].draw.length, 1);
  assert.throws(() => parseLesson('no json here'), /did not return a lesson/);
});

// ── PC control & files ──────────────────────────────────────
test('click_on_screen converts the vision model\'s position to screen pixels', async () => {
  const { host, calls } = fakeHost();
  const ctx = ctxFor(host, { askVision: async () => '500,250' });
  assert.match(await tool('click_on_screen').run({ target: 'the OK button' }, ctx), /960,270/);
  assert.deepEqual(calls.input[0], { op: 'click', x: 960, y: 270, button: 'left', double: false });
});

test('file tools: copy, move, undo, rename, duplicates', async () => {
  const { host } = fakeHost();
  const ctx = ctxFor(host);
  const d = host.workDir;
  fs.writeFileSync(path.join(d, 'a.txt'), 'same');
  fs.mkdirSync(path.join(d, 'sub'));
  await tool('copy_file').run({ from: path.join(d, 'a.txt'), to: path.join(d, 'sub') }, ctx);
  assert.match(await tool('find_duplicates').run({ path: d }, ctx), /1 sets of duplicates/);
  await tool('move_file').run({ from: path.join(d, 'a.txt'), to: path.join(d, 'sub', 'b.txt') }, ctx);
  assert.ok(fs.existsSync(path.join(d, 'sub', 'b.txt')));
  await tool('undo_file_operation').run({}, ctx);
  assert.ok(fs.existsSync(path.join(d, 'a.txt')));
  await tool('rename_file').run({ path: path.join(d, 'a.txt'), new_name: 'c.txt' }, ctx);
  assert.ok(fs.existsSync(path.join(d, 'c.txt')));
});

// ── phone companion (real HTTPS + WebSocket) ────────────────
test('phone companion: pair with PIN, chat over WebSocket, upload a file, block programs', async () => {
  const dir = tmp();
  const web = path.join(dir, 'web');
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, 'index.html'), '<h1>BlueRed</h1>');
  let pairing: any = null;
  const notes: string[] = [];
  const srv = new PhoneServer({
    dataDir: dir, webDir: web, transfersDir: path.join(dir, 'in'),
    ask: async (text, o) => { o.onEvent({ type: 'tool', name: 'open_app' }); return { text: `echo: ${text}`, label: 'GPT-6 Luna', costUsd: 0.0001 }; },
    transcribe: async () => 'hello', vision: async () => 'a cat',
    confirmPair: async () => true, remote: async (c) => `did ${c.op}`, captureFrame: async () => Buffer.from('jpeg'),
    notifyDesktop: (t, b) => notes.push(`${t}: ${b}`), clipboardWrite: () => {}, clipboardRead: async () => '123456',
    onViewing: () => {}, onPairing: (i) => { pairing = i; },
  });
  await srv.start();
  try {
    const caPem = JSON.parse(fs.readFileSync(path.join(dir, 'phone-certs.json'), 'utf8')).caCert;
    const req = (method: string, p: string, body?: Buffer | string, headers: Record<string, string> = {}) => new Promise<{ status: number; json: any }>((resolve, reject) => {
      const r = https.request({ host: '127.0.0.1', port: HTTPS_PORT, path: p, method, ca: caPem, servername: 'localhost', headers }, (res) => {
        let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode!, json: d.startsWith('{') ? JSON.parse(d) : d }));
      });
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });
    // the CA really signs the server cert (TLS verified with the CA, no "insecure" flag)
    const page = await req('GET', '/');
    assert.equal(page.status, 200);
    assert.equal((await req('POST', '/api/pair', JSON.stringify({ pin: '000000' }))).status, 403); // pairing not open
    await srv.pairingInfo();
    assert.match(pairing.qr, /^data:image\/png;base64,/);
    assert.equal((await req('POST', '/api/pair', JSON.stringify({ pin: 'nope' }))).status, 403);
    const pin = pairing.pin;
    const ok = await req('POST', '/api/pair', JSON.stringify({ pin, name: 'Test Phone' }), { 'content-type': 'application/json' });
    assert.equal(ok.status, 200);
    const token = ok.json.token;
    assert.equal(pairing, null); // pairing card closes on the PC
    assert.equal((await req('POST', '/api/pair', JSON.stringify({ pin }))).status, 403); // one-time
    assert.equal((await req('GET', '/api/ping')).status, 401);

    // upload
    const up = await req('POST', '/api/upload?name=photo.jpg', Buffer.from('fake image'), { authorization: `Bearer ${token}` });
    assert.equal(up.status, 200);
    assert.ok(fs.existsSync(path.join(dir, 'in', 'photo.jpg')));
    assert.equal((await req('POST', '/api/upload?name=evil.exe', Buffer.from('MZ'), { authorization: `Bearer ${token}` })).status, 415);
    assert.equal((await req('POST', '/api/upload?name=x.txt&sha256=00', Buffer.from('abc'), { authorization: `Bearer ${token}` })).status, 422);

    // websocket chat
    const ws = new WebSocket(`wss://127.0.0.1:${HTTPS_PORT}/ws?token=${token}`, { ca: caPem, servername: 'localhost' } as any);
    const msgs: any[] = [];
    await new Promise<void>((resolve, reject) => { ws.on('open', () => resolve()); ws.on('error', reject); });
    ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
    ws.send(JSON.stringify({ t: 'ask', id: 'q1', text: 'open chrome' }));
    ws.send(JSON.stringify({ t: 'remote', id: 'r1', cmd: { op: 'click' } }));
    ws.send(JSON.stringify({ t: 'clip-get' }));
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(msgs.some((m) => m.t === 'event' && m.id === 'q1'));
    assert.ok(msgs.some((m) => m.t === 'reply' && m.text === 'echo: open chrome'));
    assert.ok(msgs.some((m) => m.t === 'remote-ok' && m.result === 'did click'));
    assert.ok(msgs.some((m) => m.t === 'clipboard' && m.hidden === true)); // an OTP-looking clipboard is never sent
    assert.equal(srv.status().paired[0].online, true);
    assert.match(await srv.ring(), /Ringing/);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(msgs.some((m) => m.t === 'ring'));
    // bad token rejected
    const bad = new WebSocket(`wss://127.0.0.1:${HTTPS_PORT}/ws?token=nope`, { ca: caPem, servername: 'localhost' } as any);
    await new Promise<void>((resolve) => { bad.on('error', () => resolve()); bad.on('close', () => resolve()); });
    ws.close();
  } finally {
    srv.stop();
  }
});
