import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent, type AgentEvent } from '../src/core/agent.ts';
import { JobManager } from '../src/core/jobs.ts';
import { MemoryStore } from '../src/core/memory.ts';
import type { MailClient } from '../src/core/tools/types.ts';
import { toAnthropicMessages } from '../src/core/providers/anthropic.ts';
import { toGeminiContents } from '../src/core/providers/gemini.ts';
import { classifyHttpError } from '../src/core/providers/http.ts';
import { toOpenAIMessages } from '../src/core/providers/openai.ts';
import { BudgetLedger, memoryStore } from '../src/core/router/budget.ts';
import { DEFAULT_MODELS } from '../src/core/router/catalog.ts';
import { Router } from '../src/core/router/router.ts';
import type { Host, Tool } from '../src/core/tools/types.ts';
import { parseDuckResults } from '../src/core/tools/web.ts';
import { ProviderError, type ChatProvider, type ChatRequest, type ChatResponse, type Message, type ProviderId } from '../src/core/types.ts';

const history: Message[] = [
  { role: 'user', content: 'open chrome' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'open_app', args: { name: 'chrome' } }, { id: 'c2', name: 'set_volume', args: { level: 20 } }] },
  { role: 'tool', toolCallId: 'c1', name: 'open_app', content: 'Opened chrome.' },
  { role: 'tool', toolCallId: 'c2', name: 'set_volume', content: 'Volume 20.' },
];

test('Anthropic conversion merges parallel tool results into one user turn', () => {
  const m = toAnthropicMessages(history);
  assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'user']);
  assert.equal(m[2].content.length, 2);
  assert.equal(m[2].content[0].type, 'tool_result');
});

test('Gemini conversion adds a signature to replayed calls from other providers', () => {
  const c = toGeminiContents(history);
  assert.deepEqual(c.map((x) => x.role), ['user', 'model', 'user']);
  assert.equal(c[1].parts[0].thoughtSignature, 'skip_thought_signature_validator');
  assert.equal(c[2].parts.length, 2);
});

test('OpenAI conversion keeps tool call ids', () => {
  const m = toOpenAIMessages('sys', history);
  assert.equal(m[2].tool_calls[1].id, 'c2');
  assert.equal(m[3].tool_call_id, 'c1');
});

test('HTTP errors are classified for the router', () => {
  assert.equal(classifyHttpError(429, '{"error":{"code":"insufficient_quota"}}'), 'credits');
  assert.equal(classifyHttpError(400, '{"error":{"message":"Your credit balance is too low"}}'), 'credits');
  assert.equal(classifyHttpError(429, 'rate limited'), 'rate_limit');
  assert.equal(classifyHttpError(401, ''), 'auth');
  assert.equal(classifyHttpError(529, 'overloaded'), 'server');
  assert.equal(classifyHttpError(404, 'model not found'), 'bad_request');
});

test('DuckDuckGo result parsing', () => {
  const html = `<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fev&amp;rut=x">Best <b>EVs</b></a>
  <a class="result__snippet" href="#">Top budget &amp; city EVs</a>`;
  const r = parseDuckResults(html);
  assert.equal(r[0].url, 'https://example.com/ev');
  assert.equal(r[0].title, 'Best EVs');
  assert.equal(r[0].snippet, 'Top budget & city EVs');
});

// ── agent loop with fake providers ────────────────────────────
function fakeHost(confirmAnswer = true): Host & { confirms: string[] } {
  const confirms: string[] = [];
  return {
    confirms,
    platform: 'win32', homeDir: '/home/u', workDir: '/home/u/BlueRed',
    openExternal: async () => {}, openPath: async () => '', clipboardRead: () => '', clipboardWrite: () => {},
    notify: () => {}, speak: () => {},
    confirm: async (m) => { confirms.push(m); return confirmAnswer; },
    captureScreen: async () => ({ mimeType: 'image/png', base64: 'AA==' }),
    powershell: async () => ({ stdout: 'ok', stderr: '', code: 0 }),
    run: async () => ({ stdout: '', stderr: '', code: 0 }),
    fetch: globalThis.fetch,
  };
}

function makeAgent(behaviour: Partial<Record<ProviderId, (req: ChatRequest) => ChatResponse>>, tools: Tool[], host = fakeHost()) {
  const calls: { provider: ProviderId; model: string }[] = [];
  const providers = Object.fromEntries((['openai', 'gemini', 'anthropic'] as ProviderId[]).map((id) => [id, {
    id,
    async chat(_k: string, req: ChatRequest) {
      calls.push({ provider: id, model: req.model });
      const fn = behaviour[id];
      if (!fn) throw new ProviderError(id, 'server', 'down');
      return fn(req);
    },
  } satisfies ChatProvider])) as Record<ProviderId, ChatProvider>;
  const ledger = new BudgetLedger(memoryStore());
  const enabled = { enabled: true, monthlyBudgetUsd: 10, freeTier: false };
  const router = new Router(() => ({ models: DEFAULT_MODELS, mode: 'balanced', providers: { openai: enabled, gemini: enabled, anthropic: enabled } }), ledger);
  const agent = new Agent({
    router, ledger, providers, tools, getKey: () => 'k', userName: () => 'Test User',
    toolCtx: { host, reminders: { add: () => 'r1', list: () => [], cancel: () => true }, memory: new MemoryStore({ load: () => [], save: () => {} }), jobs: new JobManager({ load: () => [], save: () => {} }), mail: noMail },
  });
  return { agent, calls, ledger, router, host };
}

const usage = { inputTokens: 1000, outputTokens: 100 };
const noMail: MailClient = { configured: () => false, list: async () => [], read: async () => { throw new Error('x'); }, send: async () => 'sent' };

test('agent falls back when a provider is out of credits, then runs tools and answers', async () => {
  let ran = 0;
  const tool: Tool = { name: 'open_app', description: 'x', parameters: { type: 'object', properties: { name: { type: 'string' } } }, async run(a) { ran++; return `Opened ${a.name}.`; } };
  const { agent, calls, ledger, router } = makeAgent({
    anthropic: () => { throw new ProviderError('anthropic', 'credits', 'credit balance too low', 400); },
    openai: (req) => {
      const last = req.messages[req.messages.length - 1];
      if (last.role === 'tool') return { text: 'Chrome is open.', toolCalls: [], usage };
      return { text: '', toolCalls: [{ id: 't1', name: 'open_app', args: { name: 'chrome' } }], usage };
    },
    gemini: () => ({ text: 'gemini answer', toolCalls: [], usage }),
  }, [tool]);

  // Make sure the first choice is Claude by asking for it explicitly.
  const events: AgentEvent[] = [];
  const reply = await agent.ask('use claude to open chrome', { onEvent: (e) => events.push(e) });
  assert.equal(calls[0].provider, 'anthropic');
  assert.ok(events.some((e) => e.type === 'fallback'));
  assert.equal(ran, 1);
  assert.equal(reply.text, calls.at(-1)!.provider === 'openai' ? 'Chrome is open.' : 'gemini answer');
  assert.ok(reply.costUsd > 0);
  assert.ok(ledger.spent('anthropic') === 0);
  assert.equal(router.health().find((h) => h.provider === 'anthropic')?.status, 'cooldown');
  // the model that worked stays for the tool follow-up in the same turn
  const after = calls.slice(1);
  assert.ok(after.every((c) => c.model === after[0].model));
});

test('dangerous tools need confirmation and respect a "no"', async () => {
  let ran = false;
  const tool: Tool = { name: 'power_action', description: 'x', dangerous: true, parameters: { type: 'object', properties: {} }, async run() { ran = true; return 'done'; } };
  const host = fakeHost(false);
  let toolResult = '';
  const reply = (req: ChatRequest): ChatResponse => {
    const last = req.messages[req.messages.length - 1];
    if (last.role === 'tool') { toolResult = last.content; return { text: 'Okay, cancelled.', toolCalls: [], usage }; }
    return { text: '', toolCalls: [{ id: 'p1', name: 'power_action', args: { action: 'shutdown' } }], usage };
  };
  const { agent } = makeAgent({ openai: reply, gemini: reply, anthropic: reply }, [tool], host);
  const r = await agent.ask('shut down my pc');
  assert.equal(ran, false);
  assert.equal(host.confirms.length, 1);
  assert.match(toolResult, /declined/);
  assert.equal(r.text, 'Okay, cancelled.');
});

test('when every provider fails, history is rolled back and the error explains why', async () => {
  const { agent } = makeAgent({}, []);
  await assert.rejects(agent.ask('hello'), /Every model failed/);
  // next call still starts clean (no dangling user message)
  await assert.rejects(agent.ask('hello again'), /No model available|Every model failed/);
});
