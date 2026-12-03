import type { ChatProvider, ChatRequest, ChatResponse, Message } from '../types.ts';
import { newCallId, postJson } from './http.ts';

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
/** Gemini 3 rejects replayed function calls without a signature; this documented value skips the check
 *  for calls that came from another provider. */
const SKIP_SIGNATURE = 'skip_thought_signature_validator';

export function toGeminiContents(messages: Message[]): any[] {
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
  return out;
}

export const geminiProvider: ChatProvider = {
  id: 'gemini',
  async chat(apiKey: string, req: ChatRequest): Promise<ChatResponse> {
    const body: any = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: toGeminiContents(req.messages),
      generationConfig: { maxOutputTokens: req.maxTokens ?? 4096 },
    };
    if (req.tools?.length) {
      body.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }];
    }
    const url = `${BASE}/${encodeURIComponent(req.model)}:generateContent`;
    const j = await postJson('gemini', url, { 'x-goog-api-key': apiKey }, body, req.signal);
    const parts: any[] = j.candidates?.[0]?.content?.parts ?? [];
    return {
      text: parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('').trim(),
      toolCalls: parts
        .filter((p) => p.functionCall)
        .map((p) => ({
          id: newCallId(),
          name: p.functionCall.name,
          args: p.functionCall.args ?? {},
          meta: p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : undefined,
        })),
      usage: {
        inputTokens: j.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: (j.usageMetadata?.candidatesTokenCount ?? 0) + (j.usageMetadata?.thoughtsTokenCount ?? 0),
      },
    };
  },
};
