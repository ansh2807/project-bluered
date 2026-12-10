import { ProviderError, type ChatProvider, type ChatRequest, type ChatResponse, type Message } from '../types.ts';
import { newCallId, postJson, postStream } from './http.ts';

// generateContent / streamGenerateContent (SSE with ?alt=sse). Gemini caches implicitly; cached prompt
// tokens are reported in usageMetadata.cachedContentTokenCount (aistudio.google.com/docs/pricing, 2026-12-10).
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
/** Gemini 3 rejects replayed function calls without a signature; this documented value skips the check
 *  for calls that came from another provider. */
const SKIP_SIGNATURE = 'skip_thought_signature_validator';

export function toGeminiContents(messages: Message[], volatile?: string): any[] {
  const out: { role: 'user' | 'model'; parts: any[] }[] = [];
  const push = (role: 'user' | 'model', parts: any[]) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else out.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === 'user') {
      push('user', [...(m.images ?? []).map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.base64 } })), { text: m.content || ' ' }]);
    } else if (m.role === 'assistant') {
      const parts: any[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const c of m.toolCalls ?? []) {
        parts.push({ functionCall: { name: c.name, args: c.args }, thoughtSignature: (c.meta?.thoughtSignature as string) ?? SKIP_SIGNATURE });
      }
      if (parts.length) push('model', parts);
    } else {
      push('user', [{ functionResponse: { name: m.name, response: { result: m.content } } }]);
    }
  }
  // Volatile context rides at the very end, keeping systemInstruction + history cacheable.
  if (volatile) push('user', [{ text: volatile }]);
  return out;
}

/** Gemini 3+ take thinkingConfig.thinkingLevel; only "low"/"high" are accepted across all of them. */
export function thinkingLevelFor(req: ChatRequest): string | undefined {
  if (!/^gemini-([3-9]|\d{2})/.test(req.model)) return undefined;
  return req.effort === 'low' || req.effort === 'high' ? req.effort : undefined;
}

export function buildGeminiBody(req: ChatRequest): any {
  const body: any = {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: toGeminiContents(req.messages, req.systemVolatile),
    generationConfig: { maxOutputTokens: req.maxTokens ?? 4096 },
  };
  const level = thinkingLevelFor(req);
  if (level) body.generationConfig.thinkingConfig = { thinkingLevel: level };
  if (req.tools?.length) {
    body.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }];
  }
  return body;
}

const BLOCKED = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'IMAGE_SAFETY']);
const STOP: Record<string, string> = { STOP: 'end', MAX_TOKENS: 'max_tokens' };

export function parseGeminiResponse(j: any): ChatResponse {
  const cand = j.candidates?.[0];
  const parts: any[] = cand?.content?.parts ?? [];
  const text = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('').trim();
  const toolCalls = parts
    .filter((p) => p.functionCall)
    .map((p) => ({
      id: newCallId(),
      name: p.functionCall.name,
      args: p.functionCall.args ?? {},
      meta: p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : undefined,
    }));
  if (!text && !toolCalls.length && (j.promptFeedback?.blockReason || BLOCKED.has(cand?.finishReason))) {
    throw new ProviderError('gemini', 'refusal', `Gemini blocked the response (${j.promptFeedback?.blockReason ?? cand?.finishReason})`);
  }
  const u = j.usageMetadata ?? {};
  const thoughts = u.thoughtsTokenCount ?? 0;
  return {
    text,
    toolCalls,
    usage: {
      inputTokens: u.promptTokenCount ?? 0,
      outputTokens: (u.candidatesTokenCount ?? 0) + thoughts,
      cachedInputTokens: u.cachedContentTokenCount ?? 0,
      reasoningTokens: thoughts,
    },
    stopReason: toolCalls.length ? 'tool_use' : STOP[cand?.finishReason] ?? cand?.finishReason,
  };
}

/** Merges streamed GenerateContentResponse chunks into one response. */
export class GeminiStreamAssembler {
  private parts: any[] = [];
  private finishReason: string | undefined;
  private usage: any;
  private feedback: any;
  constructor(private onDelta?: (t: string) => void) {}

  push(chunk: any) {
    if (chunk.usageMetadata) this.usage = chunk.usageMetadata;
    if (chunk.promptFeedback) this.feedback = chunk.promptFeedback;
    const cand = chunk.candidates?.[0];
    if (cand?.finishReason) this.finishReason = cand.finishReason;
    for (const p of cand?.content?.parts ?? []) {
      if (typeof p.text === 'string' && !p.thought && !p.functionCall) {
        this.onDelta?.(p.text);
        const last = this.parts[this.parts.length - 1];
        if (last && typeof last.text === 'string' && !last.thought && !last.thoughtSignature) { last.text += p.text; if (p.thoughtSignature) last.thoughtSignature = p.thoughtSignature; continue; }
      }
      this.parts.push({ ...p });
    }
  }

  result(): any {
    return { candidates: [{ content: { role: 'model', parts: this.parts }, finishReason: this.finishReason }], usageMetadata: this.usage, promptFeedback: this.feedback };
  }
}

export const geminiProvider: ChatProvider = {
  id: 'gemini',
  async chat(apiKey: string, req: ChatRequest): Promise<ChatResponse> {
    const body = buildGeminiBody(req);
    const headers = { 'x-goog-api-key': apiKey };
    const model = encodeURIComponent(req.model);
    if (!req.onDelta) {
      return parseGeminiResponse(await postJson('gemini', `${BASE}/${model}:generateContent`, headers, body, req.signal, { timeoutMs: req.timeoutMs }));
    }
    const asm = new GeminiStreamAssembler(req.onDelta);
    await postStream('gemini', `${BASE}/${model}:streamGenerateContent?alt=sse`, headers, body, (c) => asm.push(c), req.signal, { timeoutMs: req.timeoutMs });
    return parseGeminiResponse(asm.result());
  },
};
