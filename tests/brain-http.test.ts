import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { SseParser, backoffDelay, classifyHttpError, httpDefaults, parseRetryAfter, postJson, postStream } from '../src/core/providers/http.ts';
import { ProviderError } from '../src/core/types.ts';

// ── fetch mock ───────────────────────────────────────────────
type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
const realFetch = globalThis.fetch;
const realSleep = httpDefaults.sleep;
const realRandom = httpDefaults.random;
let sleeps: number[] = [];
let calls: { url: string; body: any }[] = [];

function mockFetch(...handlers: Handler[]) {
  let i = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
    const h = handlers[Math.min(i++, handlers.length - 1)];
    return h(String(url), init);
  }) as typeof fetch;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function sse(chunks: string[]): Response {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

beforeEach(() => {
  sleeps = [];
  calls = [];
  httpDefaults.sleep = async (ms) => { sleeps.push(ms); };
  httpDefaults.random = () => 0.5;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  httpDefaults.sleep = realSleep;
  httpDefaults.random = realRandom;
});

test('retries 503 then succeeds, with growing jittered backoff', async () => {
  mockFetch(() => json(503, { error: { message: 'unavailable' } }), () => json(500, {}), () => json(200, { ok: 1 }));
  const r = await postJson('openai', 'https://x/api', {}, { a: 1 });
  assert.deepEqual(r, { ok: 1 });
  assert.equal(calls.length, 3);
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps[1] > sleeps[0], `${sleeps}`);
});

test('honours Retry-After on 429', async () => {
  mockFetch(() => json(429, { error: { message: 'slow down' } }, { 'retry-after': '2' }), () => json(200, { ok: 1 }));
  await postJson('anthropic', 'https://x', {}, {});
  assert.deepEqual(sleeps, [2000]);
});

test('a long Retry-After fails fast so the agent can switch provider', async () => {
  mockFetch(() => json(429, { error: { message: 'slow down' } }, { 'retry-after': '120' }));
  await assert.rejects(postJson('anthropic', 'https://x', {}, {}), (e: ProviderError) => e.kind === 'rate_limit' && e.retryAfterMs === 120_000);
  assert.equal(calls.length, 1);
});

test('auth, credit and bad-request errors are never retried', async () => {
  for (const [status, body, kind] of [[401, {}, 'auth'], [429, { error: { code: 'insufficient_quota', message: 'quota' } }, 'credits'], [400, { error: { message: 'bad model' } }, 'bad_request']] as const) {
    calls = [];
    mockFetch(() => json(status, body));
    await assert.rejects(postJson('openai', 'https://x', {}, {}), (e: ProviderError) => e.kind === kind);
    assert.equal(calls.length, 1, kind);
  }
});

test('network errors are retried, then surface as "network"', async () => {
  mockFetch(() => { throw new TypeError('fetch failed'); });
  await assert.rejects(postJson('gemini', 'https://x', {}, {}, undefined, { maxRetries: 1 }), (e: ProviderError) => e.kind === 'network');
  assert.equal(calls.length, 2);
});

test('timeouts become kind "timeout"; a user cancel becomes "aborted" without retrying', async () => {
  const hang: Handler = (_u, init) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  mockFetch(hang);
  await assert.rejects(postJson('openai', 'https://x', {}, {}, undefined, { timeoutMs: 20, maxRetries: 0 }), (e: ProviderError) => e.kind === 'timeout');

  calls = [];
  mockFetch(hang);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(postJson('openai', 'https://x', {}, {}, ac.signal, { timeoutMs: 5_000 }), (e: ProviderError) => e.kind === 'aborted');
  assert.equal(calls.length, 1);
});

test('Retry-After parsing: seconds, ms header and HTTP date', () => {
  assert.equal(parseRetryAfter(new Headers({ 'retry-after': '3' })), 3000);
  assert.equal(parseRetryAfter(new Headers({ 'retry-after-ms': '250' })), 250);
  const now = Date.parse('2026-12-10T10:00:00Z');
  assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Thu, 10 Dec 2026 10:00:05 GMT' }), now), 5000);
  assert.equal(parseRetryAfter(new Headers()), undefined);
});

test('backoff is capped and jittered', () => {
  httpDefaults.random = () => 0;
  assert.equal(backoffDelay(0), httpDefaults.baseDelayMs / 2);
  httpDefaults.random = () => 1;
  assert.equal(backoffDelay(20), httpDefaults.maxDelayMs);
  assert.equal(backoffDelay(3, 1234), 1234);
});

test('HTTP error classification covers timeouts and key errors', () => {
  assert.equal(classifyHttpError(408, ''), 'timeout');
  assert.equal(classifyHttpError(400, '{"error":{"message":"invalid x-api-key"}}'), 'auth');
  assert.equal(classifyHttpError(400, 'Incorrect API key provided'), 'auth');
  assert.equal(classifyHttpError(403, ''), 'auth');
  assert.equal(classifyHttpError(400, 'You have reached your spending limit'), 'credits');
});

test('SSE parser handles split chunks, CRLF, comments and multi-line data', () => {
  const p = new SseParser();
  assert.deepEqual(p.push('event: a\r\ndata: {"x"'), []);
  assert.deepEqual(p.push(':1}\r\n\r\n: keepalive\n\ndata: line1\ndata: line2\n\n'), [{ event: 'a', data: '{"x":1}' }, { event: undefined, data: 'line1\nline2' }]);
  p.push('data: tail');
  assert.deepEqual(p.end(), [{ event: undefined, data: 'tail' }]);
});

test('postStream delivers events, retries before the first byte, but not after', async () => {
  mockFetch(() => json(503, {}), () => sse(['data: {"n":1}\n\n', 'data: {"n":2}\n\ndata: [DONE]\n\n']));
  const got: number[] = [];
  await postStream('openai', 'https://x', {}, {}, (d) => got.push(d.n));
  assert.deepEqual(got, [1, 2]);
  assert.equal(calls.length, 2);

  // An error event after content has been delivered must not be retried (it would duplicate text).
  calls = [];
  mockFetch(() => sse(['data: {"n":1}\n\n', 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n']));
  const got2: number[] = [];
  await assert.rejects(postStream('anthropic', 'https://x', {}, {}, (d) => got2.push(d.n)), (e: ProviderError) => e.kind === 'server');
  assert.deepEqual(got2, [1]);
  assert.equal(calls.length, 1);
});

test('a stalled stream times out', async () => {
  mockFetch(() => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"n":1}\n\n')); } }), { status: 200 }));
  await assert.rejects(postStream('gemini', 'https://x', {}, {}, () => {}, undefined, { idleMs: 20 }), (e: ProviderError) => e.kind === 'timeout');
});
