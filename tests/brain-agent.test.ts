import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent, AgentError, extractiveSummary, summariseFailures, type AgentEvent } from '../src/core/agent.ts';
import { BudgetLedger, memoryStore } from '../src/core/router/budget.ts';
import { DEFAULT_MODELS } from '../src/core/router/catalog.ts';
import { Router } from '../src/core/router/router.ts';
import type { Tool } from '../src/core/tools/types.ts';
import { ProviderError, type ChatProvider, type ChatRequest, type ChatResponse, type ProviderId } from '../src/core/types.ts';
import { baseCtx, fakeHost } from './helpers.ts';

type Behaviour = (req: ChatRequest, provider: ProviderId) => ChatResponse | Promise<ChatResponse>;

function makeAgent(behaviour: Partial<Record<ProviderId, Behaviour>>, opts: { tools?: Tool[]; historyTokenBudget?: number; keys?: ProviderId[] } = {}) {
  const requests: (ChatRequest & { provider: ProviderId })[] = [];
  const providers = Object.fromEntries((['openai', 'gemini', 'anthropic'] as ProviderId[]).map((id) => [id, {
    id,
    async chat(_k: string, req: ChatRequest) {
      requests.push({ ...req, messages: [...req.messages], provider: id });
      const fn = behaviour[id];
      if (!fn) throw new ProviderError(id, 'server', 'down');
      return fn(req, id);
    },
  } satisfies ChatProvider])) as Record<ProviderId, ChatProvider>;
  const ledger = new BudgetLedger(memoryStore());
  const keys = opts.keys ?? ['openai', 'gemini', 'anthropic'];
  const ps = (p: ProviderId) => ({ enabled: keys.includes(p), monthlyBudgetUsd: 10, freeTier: false });
  const router = new Router(() => ({ models: DEFAULT_MODELS, mode: 'balanced', providers: { openai: ps('openai'), gemini: ps('gemini'), anthropic: ps('anthropic') } }), ledger);
  const { host } = fakeHost();
  const agent = new Agent({
    router, ledger, providers, tools: opts.tools ?? [], getKey: (p) => (keys.includes(p) ? 'k' : undefined), userName: () => 'Test User',
    toolCtx: baseCtx(host), historyTokenBudget: opts.historyTokenBudget,
    now: () => new Date(2026, 11, 10, 9, 30),
  });
  return { agent, requests, ledger, router };
}

const usage = { inputTokens: 1000, outputTokens: 50 };
const reply = (text: string, extra: Partial<ChatResponse> = {}): ChatResponse => ({ text, toolCalls: [], usage, ...extra });

test('streaming: deltas reach the caller; a model that fails mid-stream triggers stream_reset and failover', async () => {
  const { agent, requests } = makeAgent({
    anthropic: (req) => { req.onDelta?.('Half an ans'); throw new ProviderError('anthropic', 'server', 'connection reset'); },
    openai: (req) => { req.onDelta?.('Full '); req.onDelta?.('answer.'); return reply('Full answer.'); },
    gemini: (req) => { req.onDelta?.('Full '); req.onDelta?.('answer.'); return reply('Full answer.'); },
  });
  const deltas: string[] = [];
  const events: AgentEvent[] = [];
  const r = await agent.ask('use claude to tell me a joke', { onDelta: (t) => deltas.push(t), onEvent: (e) => events.push(e) });
  assert.equal(requests[0].provider, 'anthropic');
  assert.ok(typeof requests[0].onDelta === 'function');
  assert.equal(r.text, 'Full answer.');
  const resetAt = events.findIndex((e) => e.type === 'stream_reset');
  assert.ok(resetAt >= 0, 'stream_reset emitted');
  assert.deepEqual(deltas, ['Half an ans', 'Full ', 'answer.']);
  // Without onDelta, providers get no streaming callback (backward compatible).
  const plain = makeAgent({ openai: () => reply('ok'), gemini: () => reply('ok'), anthropic: () => reply('ok') });
  await plain.agent.ask('hello');
  assert.equal(plain.requests[0].onDelta, undefined);
});

test('a refusal moves to another model without parking the provider', async () => {
  const { agent, requests, router } = makeAgent({
    anthropic: (req) => (req.model === 'claude-opus-5-5' || req.model === 'claude-sonnet-5-5' ? Promise.reject(new ProviderError('anthropic', 'refusal', 'declined')) : reply('Haiku answered')),
    openai: () => reply('GPT answered'),
    gemini: () => reply('Gemini answered'),
  });
  const r = await agent.ask('use claude to debug this javascript function');
  assert.equal(requests[0].provider, 'anthropic');
  assert.ok(requests.length >= 2);
  assert.notEqual(requests[1].model, requests[0].model);
  assert.ok(r.text.endsWith('answered'));
  assert.equal(router.health().find((h) => h.provider === 'anthropic')!.status, 'ok');
});

test('clear, actionable errors: offline / bad keys / busy', async () => {
  const net = (p: ProviderId) => () => { throw new ProviderError(p, 'network', 'fetch failed'); };
  const offline = makeAgent({ openai: net('openai'), gemini: net('gemini'), anthropic: net('anthropic') });
  await assert.rejects(offline.agent.ask('hello'), (e: AgentError) => e instanceof AgentError && /Every model failed: You seem to be offline/.test(e.message) && e.reasons.length === 3);

  const bad = makeAgent({
    openai: () => { throw new ProviderError('openai', 'auth', 'Incorrect API key'); },
    gemini: () => { throw new ProviderError('gemini', 'credits', 'quota'); },
    anthropic: () => { throw new ProviderError('anthropic', 'credits', 'credit balance too low'); },
  });
  await assert.rejects(bad.agent.ask('hello'), (e: Error) => /invalid keys or no credit left/.test(e.message) && /GPT: the API key was rejected/.test(e.message) && /Claude: out of credit/.test(e.message));

  assert.match(summariseFailures([new ProviderError('openai', 'rate_limit', 'x'), new ProviderError('gemini', 'server', 'y')]), /busy or slow/);
});

test('cost includes cache reads; reply carries usage, savings and the routing explanation', async () => {
  const cached = { inputTokens: 10_000, outputTokens: 100, cachedInputTokens: 9_000 };
  const { agent, ledger } = makeAgent({ anthropic: () => reply('ok', { usage: cached }), openai: () => reply('ok', { usage: cached }), gemini: () => reply('ok', { usage: cached }) });
  const events: AgentEvent[] = [];
  const r = await agent.ask('debug this javascript function', { onEvent: (e) => events.push(e) });
  assert.equal(r.usage!.cachedInputTokens, 9_000);
  assert.ok(r.cacheSavingsUsd! > 0);
  assert.ok(r.costUsd > 0);
  const model = DEFAULT_MODELS.find((m) => m.id === r.model)!;
  const expected = (1000 * model.inputPrice + 9000 * (model.cachedInputPrice ?? model.inputPrice * 0.1) + 100 * model.outputPrice) / 1e6;
  assert.ok(Math.abs(r.costUsd - expected) < 1e-12);
  assert.equal(ledger.snapshot().recent[0].cachedInputTokens, 9_000);
  assert.ok(ledger.snapshot().cacheSavingsUsd! > 0);
  const route = events.find((e) => e.type === 'route') as Extract<AgentEvent, { type: 'route' }>;
  assert.match(route.explanation!, /for coding/);
  assert.equal(r.explanation, route.explanation);
});

test('prompt stays cache-friendly: stable system across steps, clock in systemVolatile, effort low for quick actions', async () => {
  const tool: Tool = { name: 'open_app', description: 'x', parameters: { type: 'object', properties: { name: { type: 'string' } } }, async run() { return 'Opened.'; } };
  const step = (req: ChatRequest) => (req.messages.at(-1)!.role === 'tool' ? reply('Opened Chrome.') : reply('', { toolCalls: [{ id: 't1', name: 'open_app', args: { name: 'chrome' } }] }));
  const { agent, requests } = makeAgent({ openai: step, gemini: step, anthropic: step }, { tools: [tool] });
  await agent.ask('open chrome');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].system, requests[1].system);
  assert.doesNotMatch(requests[0].system, /9:30/);
  assert.match(requests[0].systemVolatile!, /9:30/);
  assert.equal(requests[0].effort, 'low');
  assert.equal(requests[0].cacheKey, 'bluered-chat');
  assert.ok(requests[0].timeoutMs! > 0);
});

test('provider meta (e.g. Claude thinking blocks) is kept on the assistant message for replay', async () => {
  const tool: Tool = { name: 'open_app', description: 'x', parameters: { type: 'object', properties: {} }, async run() { return 'ok'; } };
  const meta = { anthropic: { content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 'tu', name: 'open_app', input: {} }] } };
  const claude = (req: ChatRequest) => (req.messages.at(-1)!.role === 'tool' ? reply('done') : reply('', { toolCalls: [{ id: 'tu', name: 'open_app', args: {} }], meta }));
  const { agent, requests } = makeAgent({ anthropic: claude }, { tools: [tool], keys: ['anthropic'] });
  await agent.ask('open notepad');
  const replayed = requests[1].messages.find((m) => m.role === 'assistant');
  assert.deepEqual((replayed as any).meta, meta);
});

test('long chats are compacted: old turns summarised by a cheap model and fed back via the system prompt', async () => {
  let summaries = 0;
  const behave = (req: ChatRequest) => {
    if (req.system.includes('condense chat history')) { summaries++; return reply('- User likes cricket\n- Planning Goa trip'); }
    return reply('Noted. '.repeat(40));
  };
  const { agent, requests } = makeAgent({ openai: behave, gemini: behave, anthropic: behave }, { historyTokenBudget: 1_500 });
  const events: AgentEvent[] = [];
  for (let i = 0; i < 8; i++) await agent.ask(`Turn ${i}: here is a long note about my plans. ${'blah '.repeat(150)}`, { onEvent: (e) => events.push(e) });
  await agent.ask('what do you remember?');
  assert.ok(summaries >= 1, 'summariser ran');
  assert.ok(events.some((e) => e.type === 'compacted'));
  assert.match(agent.conversationSummary, /Goa trip/);
  const last = requests.at(-1)!;
  assert.match(last.system, /Summary of the earlier part of this conversation[\s\S]*Goa trip/);
  assert.ok(last.messages.filter((m) => m.role === 'user').length <= 6, 'old turns removed from the request');
  // The summary call itself went to a cheap model.
  const sumReq = requests.find((r) => r.system.includes('condense chat history'))!;
  assert.equal(DEFAULT_MODELS.find((m) => m.id === sumReq.model)!.tier, 'fast');
});

test('if the summariser fails, an extractive summary is kept instead', async () => {
  const behave = (req: ChatRequest) => {
    if (req.system.includes('condense chat history')) throw new ProviderError('openai', 'refusal', 'nope');
    return reply('ok');
  };
  const { agent } = makeAgent({ openai: behave, gemini: behave, anthropic: behave }, { historyTokenBudget: 800 });
  for (let i = 0; i < 7; i++) await agent.ask(`Note ${i}: ${'remember the milk '.repeat(40)}`);
  await agent.ask('ok');
  assert.match(agent.conversationSummary, /User: Note 0/);
  assert.match(extractiveSummary([{ role: 'user', content: 'hello' }, { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'open_app', args: {} }] }]), /used open_app/);
});

test('old tool output is shrunk and old images are dropped from history', async () => {
  const big: Tool = { name: 'read_file', description: 'x', parameters: { type: 'object', properties: {} }, async run() { return 'X'.repeat(10_000); } };
  let n = 0;
  const behave = (req: ChatRequest) => {
    const last = req.messages.at(-1)!;
    if (last.role === 'user' && last.content.startsWith('read')) return reply('', { toolCalls: [{ id: `r${n++}`, name: 'read_file', args: {} }] });
    return reply('ok');
  };
  const { agent, requests } = makeAgent({ openai: behave, gemini: behave, anthropic: behave }, { tools: [big] });
  await agent.ask('look at this', { images: [{ mimeType: 'image/png', base64: 'AA==' }] });
  await agent.ask('read my file please');
  await agent.ask('thanks');
  await agent.ask('and again thanks');
  const msgs = requests.at(-1)!.messages;
  const tool = msgs.find((m) => m.role === 'tool')!;
  assert.ok(tool.content.length < 2_000, 'old tool output trimmed');
  const first = msgs.find((m) => m.role === 'user')!;
  assert.equal((first as any).images, undefined);
  assert.match(first.content, /image\(s\) were attached/);
});
