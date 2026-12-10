import { ProviderError, type ProviderErrorKind, type ProviderId } from '../types.ts';

/**
 * Transport shared by every provider:
 *  - typed errors the router understands (auth / credits / rate_limit / server / network / timeout …)
 *  - per-request timeout combined with the caller's cancel signal
 *  - retries with exponential backoff + jitter for 429 / 5xx / network / timeout, honouring Retry-After
 *  - Server-Sent-Events streaming (retried only while nothing has been delivered yet)
 *
 * Retries are deliberately few and short: BlueRed is voice-first, so when a provider is struggling it is
 * usually faster to fail over to another provider (the agent does that) than to keep waiting.
 */
export interface HttpOptions {
  /** Abort the request after this many ms. */
  timeoutMs?: number;
  /** Extra attempts after the first one. */
  maxRetries?: number;
  /** Called before each retry (for logging / UI). */
  onRetry?: (info: { attempt: number; delayMs: number; error: ProviderError }) => void;
}

/** Tunables (tests swap `sleep` / `random` to run instantly and deterministically). */
export const httpDefaults = {
  timeoutMs: 120_000,
  /** A stream that sends nothing for this long is treated as timed out. */
  streamIdleMs: 60_000,
  maxRetries: 2,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  /** A Retry-After longer than this isn't worth waiting for — fail over to another provider instead. */
  maxRetryAfterMs: 10_000,
  sleep: (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(t); reject(signal!.reason); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  }),
  random: Math.random,
};

const RETRYABLE = new Set<ProviderErrorKind>(['rate_limit', 'server', 'network', 'timeout']);

export const isRetryable = (e: ProviderError) => RETRYABLE.has(e.kind);

/** Parse Retry-After (seconds or HTTP date) and the non-standard retry-after-ms header. */
export function parseRetryAfter(headers: Headers | undefined, now = Date.now()): number | undefined {
  if (!headers) return undefined;
  const ms = headers.get('retry-after-ms');
  if (ms && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const ra = headers.get('retry-after');
  if (!ra) return undefined;
  if (/^\s*\d+(\.\d+)?\s*$/.test(ra)) return Math.max(0, Number(ra) * 1000);
  const date = Date.parse(ra);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

/** Exponential backoff with "equal jitter" (half fixed, half random); a server-provided Retry-After wins. */
export function backoffDelay(attempt: number, retryAfterMs?: number): number {
  if (retryAfterMs !== undefined) return retryAfterMs;
  const cap = Math.min(httpDefaults.maxDelayMs, httpDefaults.baseDelayMs * 2 ** attempt);
  return Math.round(cap / 2 + httpDefaults.random() * (cap / 2));
}

/** Combine the caller's signal with a timeout and remember which one fired. */
function withTimeout(signal: AbortSignal | undefined, timeoutMs: number) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error('timeout')), timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  return { signal: combined, timedOut: () => timeout.signal.aborted, done: () => clearTimeout(timer) };
}

function transportError(provider: ProviderId, err: any, signal: AbortSignal | undefined, timedOut: boolean): ProviderError {
  if (signal?.aborted) return new ProviderError(provider, 'aborted', 'Request cancelled');
  if (timedOut) return new ProviderError(provider, 'timeout', 'The request timed out');
  const cause = err?.cause?.code ? ` (${err.cause.code})` : '';
  return new ProviderError(provider, 'network', `Network error: ${err?.message ?? err}${cause}`);
}

async function httpError(provider: ProviderId, res: Response): Promise<ProviderError> {
  const text = await res.text().catch(() => '');
  const e = new ProviderError(provider, classifyHttpError(res.status, text), extractMessage(text) || `HTTP ${res.status}`, res.status);
  e.retryAfterMs = parseRetryAfter(res.headers);
  return e;
}

/** Run `attempt` with retries for transient failures. */
async function withRetries<T>(
  provider: ProviderId, signal: AbortSignal | undefined, opts: HttpOptions,
  attempt: (n: number) => Promise<T>, canRetry: () => boolean = () => true,
): Promise<T> {
  const max = opts.maxRetries ?? httpDefaults.maxRetries;
  for (let n = 0; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      if (!(err instanceof ProviderError) || !isRetryable(err) || n >= max || !canRetry()) throw err;
      if (err.retryAfterMs !== undefined && err.retryAfterMs > httpDefaults.maxRetryAfterMs) throw err;
      const delayMs = backoffDelay(n, err.retryAfterMs);
      opts.onRetry?.({ attempt: n + 1, delayMs, error: err });
      try {
        await httpDefaults.sleep(delayMs, signal);
      } catch {
        throw new ProviderError(provider, 'aborted', 'Request cancelled');
      }
    }
  }
}

/** POST JSON and map any failure to a typed ProviderError the router understands. */
export async function postJson(provider: ProviderId, url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal, opts: HttpOptions = {}): Promise<any> {
  const payload = JSON.stringify(body);
  return withRetries(provider, signal, opts, async () => {
    const t = withTimeout(signal, opts.timeoutMs ?? httpDefaults.timeoutMs);
    try {
      let res: Response;
      let text: string;
      try {
        res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload, signal: t.signal });
        if (!res.ok) throw await httpError(provider, res);
        text = await res.text();
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        throw transportError(provider, err, signal, t.timedOut());
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new ProviderError(provider, 'server', 'Invalid JSON from provider', res.status);
      }
    } finally {
      t.done();
    }
  });
}

export interface SseEvent { event?: string; data: string }

/** Incremental SSE parser: feed it text chunks, it returns complete events. */
export class SseParser {
  private buf = '';
  push(chunk: string): SseEvent[] {
    this.buf += chunk.replace(/\r\n?/g, '\n');
    const out: SseEvent[] = [];
    let idx: number;
    while ((idx = this.buf.indexOf('\n\n')) >= 0) {
      const ev = parseEventBlock(this.buf.slice(0, idx));
      this.buf = this.buf.slice(idx + 2);
      if (ev) out.push(ev);
    }
    return out;
  }
  /** Flush a trailing event that had no blank line after it. */
  end(): SseEvent[] {
    const ev = parseEventBlock(this.buf);
    this.buf = '';
    return ev ? [ev] : [];
  }
}

function parseEventBlock(raw: string): SseEvent | null {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const i = line.indexOf(':');
    const field = i < 0 ? line : line.slice(0, i);
    const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return data.length ? { event, data: data.join('\n') } : null;
}

/** Error object embedded in a stream (Anthropic `event: error`, OpenAI/Gemini `{error:{…}}`). */
function streamError(provider: ProviderId, json: any): ProviderError {
  const type: string = json.error?.type ?? json.error?.status ?? '';
  const msg: string = json.error?.message ?? 'Stream error';
  let kind: ProviderErrorKind;
  if (/overloaded|server|internal|unavailable/i.test(type)) kind = 'server';
  else if (/rate_limit|resource_exhausted/i.test(type)) kind = 'rate_limit';
  else kind = classifyHttpError(Number(json.error?.code) || 500, JSON.stringify(json));
  return new ProviderError(provider, kind, msg);
}

/**
 * POST and consume a Server-Sent-Events response. `onEvent` receives each parsed JSON payload.
 * The request is retried only while no event has been delivered, so callers never see duplicates.
 * The timeout covers the time to the response headers plus an idle limit between chunks.
 */
export async function postStream(
  provider: ProviderId, url: string, headers: Record<string, string>, body: unknown,
  onEvent: (data: any, event?: string) => void, signal?: AbortSignal, opts: HttpOptions & { idleMs?: number } = {},
): Promise<void> {
  const payload = JSON.stringify(body);
  let delivered = false;
  await withRetries(provider, signal, opts, async () => {
    const t = withTimeout(signal, opts.timeoutMs ?? httpDefaults.timeoutMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      let res: Response;
      try {
        res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...headers }, body: payload, signal: t.signal });
      } catch (err) {
        throw transportError(provider, err, signal, t.timedOut());
      }
      if (!res.ok) throw await httpError(provider, res);
      if (!res.body) throw new ProviderError(provider, 'server', 'Empty stream from provider', res.status);
      t.done(); // headers arrived — from here on the idle timer guards the stream
      const parser = new SseParser();
      const decoder = new TextDecoder();
      reader = res.body.getReader();
      const emit = (evs: SseEvent[]) => {
        for (const ev of evs) {
          if (ev.data === '[DONE]') continue;
          let json: any;
          try { json = JSON.parse(ev.data); } catch { continue; }
          if (ev.event === 'error' || json?.type === 'error' || (json?.error && !json.choices && !json.candidates)) throw streamError(provider, json);
          delivered = true;
          onEvent(json, ev.event);
        }
      };
      const idleMs = opts.idleMs ?? httpDefaults.streamIdleMs;
      for (;;) {
        let idle: ReturnType<typeof setTimeout> | undefined;
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => { idle = setTimeout(() => reject(new ProviderError(provider, 'timeout', 'The response stream stalled')), idleMs); }),
          ]);
        } catch (err) {
          if (err instanceof ProviderError) throw err;
          throw transportError(provider, err, signal, false);
        } finally {
          clearTimeout(idle);
        }
        if (chunk.done) break;
        emit(parser.push(decoder.decode(chunk.value, { stream: true })));
      }
      emit(parser.end());
    } catch (err) {
      reader?.cancel().catch(() => {});
      throw err;
    } finally {
      t.done();
    }
  }, () => !delivered);
}

export function classifyHttpError(status: number, body: string): ProviderErrorKind {
  const b = body.toLowerCase();
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'credits';
  if (b.includes('insufficient_quota') || b.includes('credit balance') || b.includes('billing') || b.includes('exceeded your current quota') || b.includes('spending limit')) return 'credits';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status >= 500 || status === 529) return 'server';
  if (status === 400 && (b.includes('api key not valid') || b.includes('api_key_invalid') || b.includes('invalid x-api-key') || b.includes('incorrect api key'))) return 'auth';
  return 'bad_request';
}

function extractMessage(body: string): string {
  try {
    const j = JSON.parse(body);
    const m = j?.error?.message ?? j?.message ?? (Array.isArray(j) ? j[0]?.error?.message : undefined);
    return typeof m === 'string' ? m.slice(0, 300) : '';
  } catch {
    return body.slice(0, 300);
  }
}

export function safeJsonParse(s: string | undefined): Record<string, unknown> {
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

let counter = 0;
export const newCallId = () => `call_${Date.now().toString(36)}_${(counter++).toString(36)}`;
