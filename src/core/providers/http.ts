import { ProviderError, type ProviderErrorKind, type ProviderId } from '../types.ts';

/** POST JSON and map any failure to a typed ProviderError the router understands. */
export async function postJson(provider: ProviderId, url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(120_000),
    });
  } catch (err: any) {
    if (err?.name === 'AbortError' && signal?.aborted) throw new ProviderError(provider, 'aborted', 'Request cancelled');
    throw new ProviderError(provider, 'network', `Network error: ${err?.message ?? err}`);
  }
  const text = await res.text();
  if (!res.ok) throw new ProviderError(provider, classifyHttpError(res.status, text), extractMessage(text) || `HTTP ${res.status}`, res.status);
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError(provider, 'server', 'Invalid JSON from provider', res.status);
  }
}

export function classifyHttpError(status: number, body: string): ProviderErrorKind {
  const b = body.toLowerCase();
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'credits';
  if (b.includes('insufficient_quota') || b.includes('credit balance') || b.includes('billing') || b.includes('exceeded your current quota')) return 'credits';
  if (status === 429) return 'rate_limit';
  if (status >= 500 || status === 529) return 'server';
  if (status === 400 && (b.includes('api key not valid') || b.includes('api_key_invalid'))) return 'auth';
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
