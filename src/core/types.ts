// Shared, provider-agnostic types. Every provider converts to/from these.

export type ProviderId = 'openai' | 'gemini' | 'anthropic';
export const PROVIDERS: ProviderId[] = ['openai', 'gemini', 'anthropic'];
export const PROVIDER_LABEL: Record<ProviderId, string> = { openai: 'GPT', gemini: 'Gemini', anthropic: 'Claude' };

export type TaskCategory =
  | 'chat'          // small talk, quick questions
  | 'quick_action'  // "open chrome", "volume 30" — tool call, minimal thinking
  | 'coding'
  | 'reasoning'     // maths, planning, multi-step logic
  | 'vision'        // images / screen
  | 'long_context'  // big documents
  | 'creative'      // writing, captions, emails
  | 'research'      // compare, analyse, report
  | 'translation'   // "translate this to Hindi", "iska English kya hai"
  | 'summarize';    // "summarise this", "TL;DR", "short mein batao"

export const CATEGORIES: TaskCategory[] = ['chat', 'quick_action', 'coding', 'reasoning', 'vision', 'long_context', 'creative', 'research', 'translation', 'summarize'];

export interface ImagePart { mimeType: string; base64: string }

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Provider-specific data that must round-trip (e.g. Gemini thoughtSignature). */
  meta?: Record<string, unknown>;
}

export type Message =
  | { role: 'user'; content: string; images?: ImagePart[] }
  /** `meta` carries provider-native data that should be replayed verbatim (e.g. Claude thinking blocks). */
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[]; meta?: Record<string, unknown> }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface JsonSchema {
  type: 'object';
  properties: Record<string, { type: string; description?: string; enum?: string[]; items?: { type: string } }>;
  required?: string[];
}

export interface ToolSpec { name: string; description: string; parameters: JsonSchema }

/** How hard the model should think. Providers map this to their own knob (or ignore it). */
export type Effort = 'low' | 'medium' | 'high';

export interface ChatRequest {
  model: string;
  /** Stable system prompt — kept byte-identical between calls so providers can cache it. */
  system: string;
  /**
   * Optional volatile context (current time, etc.). Providers place it AFTER the conversation so it
   * never invalidates the cached prefix (tools → system → history).
   */
  systemVolatile?: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
  /** Stream text as it is generated. When set, providers use their streaming endpoint. */
  onDelta?: (text: string) => void;
  /** Per-request timeout (ms). Defaults to the http layer's default. */
  timeoutMs?: number;
  effort?: Effort;
  /** Stable key that helps OpenAI route requests to the same prompt cache. */
  cacheKey?: string;
}

export interface Usage {
  /** All prompt tokens, INCLUDING cached reads and cache writes. */
  inputTokens: number;
  outputTokens: number;
  /** Prompt tokens served from the provider's cache (subset of inputTokens). */
  cachedInputTokens?: number;
  /** Prompt tokens written to the cache this call (subset of inputTokens, billed at a premium). */
  cacheWriteTokens?: number;
  /** Hidden reasoning tokens (already included in outputTokens). */
  reasoningTokens?: number;
}

export interface ChatResponse {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  /** Normalised stop reason: 'end' | 'tool_use' | 'max_tokens' | 'refusal' | provider-specific string. */
  stopReason?: string;
  /** Provider-native assistant message data to replay on the next request (see Message.meta). */
  meta?: Record<string, unknown>;
}

export interface ModelInfo {
  id: string;
  provider: ProviderId;
  label: string;
  tier: 'fast' | 'balanced' | 'premium';
  /** USD per 1M tokens. */
  inputPrice: number;
  outputPrice: number;
  /** USD per 1M cached-read input tokens. Defaults to 10% of inputPrice. */
  cachedInputPrice?: number;
  /** USD per 1M cache-write tokens. Defaults to inputPrice (no premium). */
  cacheWritePrice?: number;
  /** Higher prices once a single prompt passes `threshold` input tokens. */
  longContext?: { threshold: number; inputPrice: number; outputPrice: number; cachedInputPrice?: number };
  contextWindow: number;
  vision: boolean;
  /** Typical seconds to a complete short reply. Seeds latency-aware routing before real measurements exist. */
  typicalLatencySec?: number;
  /** 0–10 quality score per task category. Missing → falls back to `chat`. */
  skills: Partial<Record<TaskCategory, number>>;
}

export type ProviderErrorKind =
  | 'auth' | 'credits' | 'rate_limit' | 'server' | 'bad_request' | 'network' | 'aborted'
  | 'timeout'   // no answer in time — try someone else
  | 'refusal';  // the model declined (safety) — another provider may answer

export class ProviderError extends Error {
  /** Server-suggested wait before retrying (from Retry-After), when known. */
  public retryAfterMs?: number;
  constructor(
    public provider: ProviderId,
    public kind: ProviderErrorKind,
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** A short, plain-English explanation of a provider failure, suitable for speaking aloud. */
export function friendlyError(err: ProviderError): string {
  const who = PROVIDER_LABEL[err.provider];
  switch (err.kind) {
    case 'auth': return `${who}: the API key was rejected — check it in Settings → API keys.`;
    case 'credits': return `${who}: out of credit or quota — top up the account or raise the limit.`;
    case 'rate_limit': return `${who}: too many requests right now — try again in a minute.`;
    case 'server': return `${who}: the service is having problems at the moment.`;
    case 'network': return `${who}: couldn't connect — check your internet connection.`;
    case 'timeout': return `${who}: took too long to answer.`;
    case 'refusal': return `${who}: declined to answer this request.`;
    case 'aborted': return 'Cancelled.';
    default: return `${who}: the request was rejected (${err.message.slice(0, 120)}).`;
  }
}

export interface ChatProvider {
  id: ProviderId;
  chat(apiKey: string, req: ChatRequest): Promise<ChatResponse>;
}
