import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Agent } from '../src/core/agent.ts';
import { JobManager, type Job } from '../src/core/jobs.ts';
import { markdownToHtml } from '../src/core/markdown.ts';
import { MemoryStore, normalizePhone } from '../src/core/memory.ts';
import { BudgetLedger, memoryStore } from '../src/core/router/budget.ts';
import { DEFAULT_MODELS } from '../src/core/router/catalog.ts';
import { Router } from '../src/core/router/router.ts';
import { projectTools } from '../src/core/tools/agents.ts';
import { ALL_TOOLS } from '../src/core/tools/index.ts';
import type { Host, MailClient, ToolContext } from '../src/core/tools/types.ts';
import type { ChatProvider, ChatRequest, ChatResponse, ProviderId } from '../src/core/types.ts';

const usage = { inputTokens: 2000, outputTokens: 500 };
const mem = () => new MemoryStore({ load: () => [], save: () => {} });

function fakeHost(workDir: string, confirm = true) {
  const calls = { confirms: [] as string[], opened: [] as string[], ps: [] as string[], runs: [] as { cmd: string; cwd: string }[] };
  const host: Host = {
    platform: 'win32', homeDir: workDir, workDir,
    openExternal: async (u) => { calls.opened.push(u); }, openPath: async () => '', clipboardRead: () => '', clipboardWrite: () => {},
    notify: () => {}, speak: () => {},
    confirm: async (m) => { calls.confirms.push(m); return confirm; },
    captureScreen: async () => ({ mimeType: 'image/png', base64: '' }),
    powershell: async (s) => { calls.ps.push(s); return { stdout: 'sent', stderr: '', code: 0 }; },
    run: async (cmd, cwd) => { calls.runs.push({ cmd, cwd }); return { stdout: 'tests passed', stderr: '', code: 0 }; },
    fetch: globalThis.fetch,
  };
  return { host, calls };
}

function mailFake(): MailClient & { sent: string[] } {
  const sent: string[] = [];
  return { sent, configured: () => true, list: async () => [], read: async () => ({ from: '', to: '', subject: '', date: '', text: '' }), send: async (to) => { sent.push(to); return `Email sent to ${to}.`; } };
}

function ctxFor(host: Host, memory = mem(), mail: MailClient = mailFake()): ToolContext {
  return {
    host, memory, mail, jobs: new JobManager({ load: () => [], save: () => {} }),
    reminders: { add: () => 'r', list: () => [], cancel: () => true },
    askVision: async () => '', runTask: async () => ({ text: '', costUsd: 0, label: '' }),
  };
}
const tool = (n: string) => ALL_TOOLS.find((t) => t.name === n)!;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bluered-'));

test('memory merges by name, normalises Indian numbers and finds people by first name', () => {
  const m = mem();
  m.upsert('person', 'Alex Sample', { details: 'college friend', phone: '90000 00001' });
  m.upsert('person', 'alex sample', { details: 'works at Example Corp', email: 'alex@example.com' });
  assert.equal(m.all().length, 1);
  const r = m.findPerson('alex')!;
  assert.equal(r.phone, '919000000001');
  assert.match(r.details, /college friend; works at Example Corp/);
  assert.equal(normalizePhone('+1 (415) 555-0100'), '14155550100');
  assert.match(m.promptSummary(), /\[person\] Alex Sample/);
  assert.equal(m.search('example corp')[0].name, 'Alex Sample');
});

test('WhatsApp: unknown contacts are refused, known ones confirmed then sent', async () => {
  const { host, calls } = fakeHost(tmp());
  const memory = mem();
  const ctx = ctxFor(host, memory);
  assert.match(await tool('send_whatsapp').run({ to: 'Sam Demo', message: 'hi' }, ctx), /don't have a contact/);
  memory.upsert('person', 'Sam Demo', { phone: '90000 00002' });
  const out = await tool('send_whatsapp').run({ to: 'Sam', message: 'Reached home' }, ctx);
  assert.equal(calls.confirms.length, 1);
  assert.match(calls.confirms[0], /Reached home/);
  assert.equal(calls.opened[0], 'whatsapp://send?phone=919000000002&text=Reached%20home');
  assert.match(out, /Sent to Sam Demo/);
});

test('WhatsApp: a "no" sends nothing', async () => {
  const { host, calls } = fakeHost(tmp(), false);
  const ctx = ctxFor(host);
  await tool('send_whatsapp').run({ to: '+91 99999 00000', message: 'x' }, ctx);
  assert.equal(calls.opened.length, 0);
});

test('email: contact name resolves to address and needs confirmation', async () => {
  const { host, calls } = fakeHost(tmp());
  const memory = mem();
  memory.upsert('person', 'Manager', { email: 'boss@example.com' });
  const mail = mailFake();
  const out = await tool('send_email').run({ to: 'manager', subject: 'Leave', body: 'Taking Friday off.' }, ctxFor(host, memory, mail));
  assert.deepEqual(mail.sent, ['boss@example.com']);
  assert.match(calls.confirms[0], /Subject: Leave/);
  assert.match(out, /sent/);
});

test('coding tools stay inside the project folder', async () => {
  const dir = tmp();
  const { host, calls } = fakeHost(dir);
  const ctx = ctxFor(host);
  const t = Object.fromEntries(projectTools(dir).map((x) => [x.name, x]));
  await t.write_file.run({ path: 'src/app.py', content: 'print(1)' }, ctx);
  assert.equal(fs.readFileSync(path.join(dir, 'src/app.py'), 'utf8'), 'print(1)');
  await assert.rejects(t.write_file.run({ path: '../evil.txt', content: 'x' }, ctx), /outside the project/);
  assert.match(await t.run_command.run({ command: 'Remove-Item -Recurse C:\\Windows' }, ctx), /Refused/);
  assert.match(await t.run_command.run({ command: 'shutdown /s' }, ctx), /Refused/);
  assert.match(await t.run_command.run({ command: 'python -m pytest' }, ctx), /exit code 0/);
  assert.equal(calls.runs[0].cwd, dir);
  assert.match(await t.list_files.run({}, ctx), /app\.py/);
});

test('markdown converter handles headings, tables, lists and code', () => {
  const html = markdownToHtml('## Compare\n\n| Car | Range |\n|---|---|\n| Nexon | 465 km |\n\n- **fast** charging\n- see [site](https://example.com)\n\n```\ncode <x>\n```');
  assert.match(html, /<h2>Compare<\/h2>/);
  assert.match(html, /<td>Nexon<\/td><td>465 km<\/td>/);
  assert.match(html, /<li><strong>fast<\/strong> charging<\/li>/);
  assert.match(html, /<a href="https:\/\/example.com">site<\/a>/);
  assert.match(html, /code &lt;x&gt;/);
});

// ── background jobs through the real agent ────────────────────
function agentWith(script: (req: ChatRequest) => ChatResponse, host: Host) {
  const providers = Object.fromEntries((['openai', 'gemini', 'anthropic'] as ProviderId[]).map((id) => [id, { id, chat: async (_k: string, r: ChatRequest) => script(r) } satisfies ChatProvider])) as Record<ProviderId, ChatProvider>;
  const ledger = new BudgetLedger(memoryStore());
  const on = { enabled: true, monthlyBudgetUsd: 0, freeTier: false };
  const router = new Router(() => ({ models: DEFAULT_MODELS, mode: 'balanced', providers: { openai: on, gemini: on, anthropic: on } }), ledger);
  const jobs = new JobManager({ load: () => [], save: () => {} });
  const agent = new Agent({ router, ledger, providers, tools: ALL_TOOLS, getKey: () => 'k', userName: () => 'Test User', toolCtx: { host, memory: mem(), jobs, mail: mailFake(), reminders: { add: () => 'r', list: () => [], cancel: () => true } } });
  const finished = (kind: string) => new Promise<Job>((res) => jobs.onChange((j) => { if (j.kind === kind && j.status !== 'running') res(j); }));
  return { agent, jobs, finished };
}

const lastUser = (r: ChatRequest) => { const m = r.messages[0]; return m.role === 'user' ? m.content : ''; };

test('research job runs in the background and saves an HTML + Markdown report', async () => {
  const dir = tmp();
  const { host } = fakeHost(dir);
  const report = `# EVs under 15 lakh in India\n\n**Key findings**\n- Nexon EV leads on range [1]\n\n## Comparison\n\n| Model | Range |\n|---|---|\n| Nexon EV | 465 km |\n\n## Sources\n1. Tata — https://example.com\n${'More detail. '.repeat(30)}`;
  const { agent, finished } = agentWith((req) => {
    if (req.system.includes('research agent')) return { text: report, toolCalls: [], usage };
    const last = req.messages.at(-1)!;
    if (last.role === 'tool') return { text: 'Started — I\'ll tell you when it\'s ready.', toolCalls: [], usage };
    return { text: '', toolCalls: [{ id: 'r1', name: 'start_research', args: { topic: 'EVs under 15 lakh' } }], usage };
  }, host);
  const done = finished('research');
  const reply = await agent.ask('research EVs under 15 lakh and write a report');
  assert.match(reply.text, /Started/);
  const job = await done;
  assert.equal(job.status, 'done');
  assert.ok(job.output!.endsWith('.html'));
  assert.match(fs.readFileSync(job.output!, 'utf8'), /<td>Nexon EV<\/td>/);
  assert.ok(fs.existsSync(job.output!.replace(/\.html$/, '.md')));
  assert.ok(job.costUsd > 0);
});

test('coding job asks once, builds files in its own folder and runs commands there', async () => {
  const dir = tmp();
  const { host, calls } = fakeHost(dir);
  let step = 0;
  const { agent, finished } = agentWith((req) => {
    if (req.system.includes('coding agent')) {
      step++;
      if (step === 1) return { text: '', toolCalls: [{ id: 'w', name: 'write_file', args: { path: 'app.py', content: 'print("hi")' } }, { id: 'x', name: 'run_command', args: { command: 'python app.py' } }], usage };
      return { text: 'Built a hello app. Run: python app.py', toolCalls: [], usage };
    }
    if (req.messages.at(-1)!.role === 'tool') return { text: 'On it.', toolCalls: [], usage };
    assert.match(lastUser(req), /build/);
    return { text: '', toolCalls: [{ id: 'c1', name: 'start_coding_project', args: { name: 'Hello App', description: 'python hello world' } }], usage };
  }, host);
  const done = finished('coding');
  await agent.ask('build me a python hello world app');
  const job = await done;
  assert.equal(job.status, 'done', job.summary);
  assert.equal(calls.confirms.length, 1);
  assert.equal(job.output, path.join(dir, 'Projects', 'hello-app'));
  assert.ok(fs.existsSync(path.join(job.output!, 'app.py')));
  assert.equal(calls.runs[0].cwd, job.output);
  assert.match(job.summary!, /hello app/);
});

test('jobs can be cancelled', async () => {
  const jobs = new JobManager({ load: () => [], save: () => {} });
  const job = jobs.start('research', 'slow', (h) => new Promise((_res, rej) => h.signal.addEventListener('abort', () => rej(new Error('aborted')))));
  const done = new Promise<Job>((res) => jobs.onChange((j) => { if (j.status !== 'running') res(j); }));
  jobs.cancel(job.id);
  assert.equal((await done).status, 'cancelled');
});

test('jobs left running when the app closed are marked failed on restart', () => {
  const jobs = new JobManager({ load: () => [{ id: 'j1', kind: 'coding', title: 't', status: 'running', started: 1, costUsd: 0, log: [] }], save: () => {} });
  assert.equal(jobs.list()[0].status, 'failed');
});
