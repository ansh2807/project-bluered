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
  | 'research';     // compare, analyse, report

export const CATEGORIES: TaskCategory[] = ['chat', 'quick_action', 'coding', 'reasoning', 'vision', 'long_context', 'creative', 'research'];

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
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface JsonSchema {
  type: 'object';
  properties: Record<string, { type: string; description?: string; enum?: string[]; items?: { type: string } }>;
  required?: string[];
}

export interface ToolSpec { name: string; description: string; parameters: JsonSchema }

export interface ChatRequest {
  model: string;
  system: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface Usage { inputTokens: number; outputTokens: number }

export interface ChatResponse {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
}

export interface ModelInfo {
  id: string;
  provider: ProviderId;
  label: string;
  tier: 'fast' | 'balanced' | 'premium';
  /** USD per 1M tokens. */
  inputPrice: number;
  outputPrice: number;
  contextWindow: number;
  vision: boolean;
  /** 0–10 quality score per task category. Missing → falls back to `chat`. */
  skills: Partial<Record<TaskCategory, number>>;
}

export type ProviderErrorKind = 'auth' | 'credits' | 'rate_limit' | 'server' | 'bad_request' | 'network' | 'aborted';

export class ProviderError extends Error {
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

export interface ChatProvider {
  id: ProviderId;
  chat(apiKey: string, req: ChatRequest): Promise<ChatResponse>;
}
