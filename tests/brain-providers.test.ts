import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { anthropicProvider, buildAnthropicBody, supportsEffort } from '../src/core/providers/anthropic.ts';
import { buildGeminiBody, geminiProvider } from '../src/core/providers/gemini.ts';
import { httpDefaults } from '../src/core/providers/http.ts';
import { buildOpenAIBody, openaiProvider } from '../src/core/providers/openai.ts';
import { ProviderError, type ChatRequest, type Message, type ToolSpec } from '../src/core/types.ts';

const realFetch = globalThis.fetch;
const realSleep = httpDefaults.sleep;
let sent: { url: string; headers: Record<string, string>; body: any }[] = [];

function mockFetch(...responses: (() => Response)[]) {
  let i = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return responses[Math.min(i++, responses.length - 1)]();
  }) as typeof fetch;
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });
const sse = (events: unknown[], named = false) => () => {
  const text = events.map((e: any) => `${named ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join('');
  const enc = new TextEncoder();
  // Split into small chunks to exercise the incremental parser.
  return new Response(new ReadableStream({ start(c) { for (let i = 0; i < text.length; i += 37) c.enqueue(enc.encode(text.slice(i, i + 37))); c.close(); } }), { status: 200 });
};

beforeEach(() => { sent = []; httpDefaults.sleep = async () => {}; });
afterEach(() => { globalThis.fetch = realFetch; httpDefaults.sleep = realSleep; });

const tools: ToolSpec[] = [
  { name: 'open_app', description: 'Open an app', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
  { name: 'set_volume', description: 'Volume', parameters: { type: 'object', properties: { level: { type: 'number' } } } },
];
const base = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'm', system: 'SYSTEM', systemVolatile: '[time 10:00]', tools,
  messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'open chrome' }],
  ...over,
});

// ── Anthropic ────────────────────────────────────────────────
test('Anthropic body: cache breakpoints on tools, system and last message; volatile after the breakpoint', () => {
  const b = buildAnthropicBody(base({ model: 'claude-sonnet-5-5', effort: 'low' }));
  assert.equal(b.system[0].text, 'SYSTEM');
  assert.deepEqual(b.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(b.tools.at(-1).cache_control, { type: 'ephemeral' });
  assert.equal(b.tools[0].cache_control, undefined);
  const last = b.messages.at(-1);
  assert.equal(last.role, 'user');
  assert.deepEqual(last.content.map((x: any) => x.text), ['open chrome', '[time 10:00]']);
  assert.deepEqual(last.content[0].cache_control, { type: 'ephemeral' });
  assert.equal(last.content[1].cache_control, undefined);
  assert.deepEqual(b.output_config, { effort: 'low' });
  const breakpoints = JSON.stringify(b).match(/cache_control/g)!.length;
  assert.ok(breakpoints <= 4);
});

test('effort is only sent to Claude models that support it', () => {
  assert.equal(supportsEffort('claude-opus-5-5'), true);
  assert.equal(supportsEffort('claude-haiku-5-5'), true);
  assert.equal(supportsEffort('claude-sonnet-4-6'), true);
  assert.equal(supportsEffort('claude-sonnet-4-5'), false);
  assert.equal(supportsEffort('claude-3-5-haiku-20241022'), false);
  assert.equal(buildAnthropicBody(base({ model: 'claude-haiku-4-5', effort: 'low' })).output_config, undefined);
});

test('Anthropic usage counts cached reads and writes', async () => {
  mockFetch(json(200, { content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn', usage: { input_tokens: 100, cache_read_input_tokens: 3000, cache_creation_input_tokens: 500, output_tokens: 20 } }));
  const r = await anthropicProvider.chat('key', base({ model: 'claude-sonnet-5-5' }));
  assert.deepEqual(r.usage, { inputTokens: 3600, outputTokens: 20, cachedInputTokens: 3000, cacheWriteTokens: 500 });
  assert.equal(r.stopReason, 'end');
  assert.equal(sent[0].headers['x-api-key'], 'key');
});

test('Anthropic streaming rebuilds text, thinking and tool calls and streams the text', async () => {
  mockFetch(sse([
    { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [], usage: { input_tokens: 50, cache_read_input_tokens: 2000, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me open it.' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig123' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Opening ' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Chrome.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'open_app', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"name":' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"chrome"}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } },
    { type: 'message_stop' },
  ], true));
  const deltas: string[] = [];
  const r = await anthropicProvider.chat('k', base({ model: 'claude-opus-5-5', onDelta: (t) => deltas.push(t) }));
  assert.equal(sent[0].body.stream, true);
  assert.deepEqual(deltas, ['Opening ', 'Chrome.']);
  assert.equal(r.text, 'Opening Chrome.');
  assert.deepEqual(r.toolCalls, [{ id: 'toolu_1', name: 'open_app', args: { name: 'chrome' } }]);
  assert.equal(r.stopReason, 'tool_use');
  assert.equal(r.usage.outputTokens, 40);
  assert.equal(r.usage.cachedInputTokens, 2000);
  // Thinking blocks are kept for verbatim replay on the next request.
  const raw = (r.meta as any).anthropic.content;
  assert.equal(raw[0].type, 'thinking');
  assert.equal(raw[0].signature, 'sig123');

  const history: Message[] = [{ role: 'user', content: 'open chrome' }, { role: 'assistant', content: r.text, toolCalls: r.toolCalls, meta: r.meta }, { role: 'tool', toolCallId: 'toolu_1', name: 'open_app', content: 'ok' }];
  const replay = buildAnthropicBody(base({ model: 'claude-opus-5-5', messages: history }));
  assert.equal(replay.messages[1].content[0].type, 'thinking');
  assert.equal(replay.messages[1].content[0].signature, 'sig123');
});

test('Anthropic retries once without thinking blocks if the replay is rejected', async () => {
  mockFetch(json(400, { error: { message: 'messages.1.content.0: invalid thinking signature' } }), json(200, { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  const history: Message[] = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', meta: { anthropic: { content: [{ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'text', text: 'b' }] } } }, { role: 'user', content: 'c' }];
  const r = await anthropicProvider.chat('k', base({ model: 'claude-opus-5-5', messages: history }));
  assert.equal(r.text, 'ok');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.messages[1].content[0].type, 'thinking');
  assert.equal(sent[1].body.messages[1].content[0].type, 'text');
});

test('Claude refusals become a "refusal" error so another provider can answer', async () => {
  mockFetch(json(200, { content: [], stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 0 } }));
  await assert.rejects(anthropicProvider.chat('k', base({ model: 'claude-sonnet-5-5' })), (e: ProviderError) => e.kind === 'refusal');
});

// ── OpenAI ───────────────────────────────────────────────────
test('OpenAI body: volatile context last, cache key, luna tools force reasoning_effort none', () => {
  const b = buildOpenAIBody(base({ model: 'gpt-6-luna', cacheKey: 'bluered-chat', effort: 'low' }));
  assert.equal(b.messages[0].content, 'SYSTEM');
  assert.deepEqual(b.messages.at(-1), { role: 'system', content: '[time 10:00]' });
  assert.equal(b.prompt_cache_key, 'bluered-chat');
  assert.equal(b.reasoning_effort, 'none');
  assert.equal(buildOpenAIBody(base({ model: 'gpt-6.2-sol', effort: 'low' })).reasoning_effort, 'low');
  assert.equal(buildOpenAIBody(base({ model: 'gpt-4o', effort: 'low' })).reasoning_effort, undefined);
  assert.equal(buildOpenAIBody(base({ model: 'gpt-6.2-sol' })).reasoning_effort, undefined);
});

test('OpenAI usage reports cached, cache-write and reasoning tokens', async () => {
  mockFetch(json(200, {
    choices: [{ finish_reason: 'stop', message: { content: 'Hi' } }],
    usage: { prompt_tokens: 5000, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 4096, cache_write_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 12 } },
  }));
  const r = await openaiProvider.chat('k', base({ model: 'gpt-6.2-sol' }));
  assert.deepEqual(r.usage, { inputTokens: 5000, outputTokens: 30, cachedInputTokens: 4096, cacheWriteTokens: 100, reasoningTokens: 12 });
  assert.equal(r.stopReason, 'end');
  assert.equal(sent[0].headers.authorization, 'Bearer k');
});

test('OpenAI streaming assembles text and parallel tool calls', async () => {
  mockFetch(sse([
    { choices: [{ index: 0, delta: { role: 'assistant', content: 'Sure' } }] },
    { choices: [{ index: 0, delta: { content: ', on it.' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'open_app', arguments: '{"na' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'me":"chrome"}' } }, { index: 1, id: 'call_b', function: { name: 'set_volume', arguments: '{"level":20}' } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 900, completion_tokens: 25, prompt_tokens_details: { cached_tokens: 512 } } },
  ]));
  const deltas: string[] = [];
  const r = await openaiProvider.chat('k', base({ model: 'gpt-6.2-sol', onDelta: (t) => deltas.push(t) }));
  assert.equal(sent[0].body.stream, true);
  assert.deepEqual(sent[0].body.stream_options, { include_usage: true });
  assert.equal(deltas.join(''), 'Sure, on it.');
  assert.deepEqual(r.toolCalls, [{ id: 'call_a', name: 'open_app', args: { name: 'chrome' } }, { id: 'call_b', name: 'set_volume', args: { level: 20 } }]);
  assert.equal(r.stopReason, 'tool_use');
  assert.equal(r.usage.cachedInputTokens, 512);
});

test('OpenAI refusals map to "refusal"', async () => {
  mockFetch(json(200, { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'I can\'t help with that.' } }], usage: {} }));
  await assert.rejects(openaiProvider.chat('k', base({ model: 'gpt-6.2-sol' })), (e: ProviderError) => e.kind === 'refusal');
});

// ── Gemini ───────────────────────────────────────────────────
test('Gemini body: volatile context last, thinking level only for Gemini 3+', () => {
  const b = buildGeminiBody(base({ model: 'gemini-4-hydrogen', effort: 'low' }));
  assert.equal(b.systemInstruction.parts[0].text, 'SYSTEM');
  assert.deepEqual(b.contents.at(-1).parts.at(-1), { text: '[time 10:00]' });
  assert.deepEqual(b.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
  assert.equal(buildGeminiBody(base({ model: 'gemini-2.5-flash', effort: 'low' })).generationConfig.thinkingConfig, undefined);
  assert.equal(buildGeminiBody(base({ model: 'gemini-4-hydrogen', effort: 'medium' })).generationConfig.thinkingConfig, undefined);
});

test('Gemini non-streaming parses cached tokens and thought signatures', async () => {
  mockFetch(json(200, {
    candidates: [{ content: { parts: [{ functionCall: { name: 'open_app', args: { name: 'chrome' } }, thoughtSignature: 'TS' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 4000, cachedContentTokenCount: 3000, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
  }));
  const r = await geminiProvider.chat('k', base({ model: 'gemini-4-hydrogen' }));
  assert.match(sent[0].url, /gemini-4-hydrogen:generateContent$/);
  assert.equal(sent[0].headers['x-goog-api-key'], 'k');
  assert.equal(r.toolCalls[0].meta?.thoughtSignature, 'TS');
  assert.deepEqual(r.usage, { inputTokens: 4000, outputTokens: 15, cachedInputTokens: 3000, reasoningTokens: 5 });
  assert.equal(r.stopReason, 'tool_use');
});

test('Gemini streaming uses SSE and merges text chunks', async () => {
  mockFetch(sse([
    { candidates: [{ content: { role: 'model', parts: [{ text: 'Namaste' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: ', kaise ' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'ho?' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 } },
  ]));
  const deltas: string[] = [];
  const r = await geminiProvider.chat('k', base({ model: 'gemini-3.1-flash-lite', onDelta: (t) => deltas.push(t) }));
  assert.match(sent[0].url, /:streamGenerateContent\?alt=sse$/);
  assert.equal(r.text, 'Namaste, kaise ho?');
  assert.equal(deltas.length, 3);
  assert.equal(r.usage.outputTokens, 4);
});

test('Gemini safety blocks map to "refusal"', async () => {
  mockFetch(json(200, { promptFeedback: { blockReason: 'SAFETY' }, candidates: [] }));
  await assert.rejects(geminiProvider.chat('k', base({ model: 'gemini-4-hydrogen' })), (e: ProviderError) => e.kind === 'refusal');
});

test('providers retry transient failures before giving up', async () => {
  mockFetch(json(529, { error: { type: 'overloaded_error', message: 'Overloaded' } }), json(200, { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  const r = await anthropicProvider.chat('k', base({ model: 'claude-haiku-5-5' }));
  assert.equal(r.text, 'ok');
  assert.equal(sent.length, 2);
});
