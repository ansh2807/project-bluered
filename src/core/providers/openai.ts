import { ProviderError, type ChatProvider, type ChatRequest, type ChatResponse, type Message } from '../types.ts';
import { newCallId, postJson, postStream, safeJsonParse } from './http.ts';

// Chat Completions: https://developers.openai.com/api/docs  (models page lists Chat Completions support
// for gpt-6-luna / gpt-6.2-sol / gpt-6.2-astra, checked 2026-12-10).
// Prompt caching is automatic; cached and cache-write tokens are reported in usage.prompt_tokens_details.
const URL = 'https://api.openai.com/v1/chat/completions';

export function toOpenAIMessages(system: string, messages: Message[], volatile?: string): any[] {
  const out: any[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') {
      if (m.images?.length) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: m.content },
            ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mimeType};base64,${i.base64}` } })),
          ],
        });
      } else out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const msg: any = { role: 'assistant', content: m.content || null };
      if (m.toolCalls?.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }));
      }
      out.push(msg);
    } else {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
    }
  }
  // Volatile context goes last so the (automatically cached) prefix stays identical between calls.
  if (volatile) out.push({ role: 'system', content: volatile });
  return out;
}

/** Reasoning models (GPT-5+, GPT-6, o-series) accept `reasoning_effort`. */
const isReasoningModel = (model: string) => /^(gpt-[5-9]|o\d)/.test(model);

export function reasoningEffortFor(req: ChatRequest): string | undefined {
  // gpt-6-luna only supports function calling on Chat Completions with reasoning effort "none"
  // (developers.openai.com/api/docs/models/gpt-6-luna, checked 2026-12-10).
  if (/luna/.test(req.model) && req.tools?.length) return 'none';
  if (!isReasoningModel(req.model)) return undefined;
  return req.effort;
}

export function buildOpenAIBody(req: ChatRequest): any {
  const body: any = {
    model: req.model,
    messages: toOpenAIMessages(req.system, req.messages, req.systemVolatile),
    max_completion_tokens: req.maxTokens ?? 4096,
  };
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }
  const effort = reasoningEffortFor(req);
  if (effort) body.reasoning_effort = effort;
  if (req.cacheKey) body.prompt_cache_key = req.cacheKey;
  if (req.onDelta) { body.stream = true; body.stream_options = { include_usage: true }; }
  return body;
}

const STOP: Record<string, string> = { stop: 'end', tool_calls: 'tool_use', function_call: 'tool_use', length: 'max_tokens', content_filter: 'refusal' };

export function parseOpenAIUsage(u: any) {
  const d = u?.prompt_tokens_details ?? {};
  return {
    inputTokens: u?.prompt_tokens ?? 0,
    outputTokens: u?.completion_tokens ?? 0,
    cachedInputTokens: d.cached_tokens ?? 0,
    cacheWriteTokens: d.cache_write_tokens ?? 0,
    reasoningTokens: u?.completion_tokens_details?.reasoning_tokens ?? 0,
  };
}

export function parseOpenAIResponse(j: any): ChatResponse {
  const choice = j.choices?.[0] ?? {};
  const msg = choice.message ?? {};
  const text = typeof msg.content === 'string' ? msg.content : '';
  const toolCalls = (msg.tool_calls ?? []).map((c: any) => ({ id: c.id || newCallId(), name: c.function?.name, args: safeJsonParse(c.function?.arguments) }));
  if (!text && !toolCalls.length && (msg.refusal || choice.finish_reason === 'content_filter')) {
    throw new ProviderError('openai', 'refusal', typeof msg.refusal === 'string' ? msg.refusal : 'The response was filtered');
  }
  return { text, toolCalls, usage: parseOpenAIUsage(j.usage), stopReason: STOP[choice.finish_reason] ?? choice.finish_reason };
}

/** Folds streamed chunks back into one Chat Completions response. */
export class OpenAIStreamAssembler {
  private content = '';
  private refusal = '';
  private finish: string | undefined;
  private usage: any;
  private calls: { id?: string; name?: string; args: string }[] = [];
  constructor(private onDelta?: (t: string) => void) {}

  push(chunk: any) {
    if (chunk.usage) this.usage = chunk.usage;
    for (const ch of chunk.choices ?? []) {
      const d = ch.delta ?? {};
      if (typeof d.content === 'string' && d.content) { this.content += d.content; this.onDelta?.(d.content); }
      if (typeof d.refusal === 'string') this.refusal += d.refusal;
      for (const tc of d.tool_calls ?? []) {
        const slot = (this.calls[tc.index ?? 0] ??= { args: '' });
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name = (slot.name ?? '') + tc.function.name;
        if (tc.function?.arguments) slot.args += tc.function.arguments;
      }
      if (ch.finish_reason) this.finish = ch.finish_reason;
    }
  }

  result(): any {
    const calls = this.calls.filter(Boolean);
    return {
      choices: [{
        finish_reason: this.finish,
        message: {
          content: this.content || null,
          refusal: this.refusal || null,
          tool_calls: calls.length ? calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args } })) : undefined,
        },
      }],
      usage: this.usage,
    };
  }
}

export const openaiProvider: ChatProvider = {
  id: 'openai',
  async chat(apiKey: string, req: ChatRequest): Promise<ChatResponse> {
    const body = buildOpenAIBody(req);
    const headers = { authorization: `Bearer ${apiKey}` };
    if (!req.onDelta) return parseOpenAIResponse(await postJson('openai', URL, headers, body, req.signal, { timeoutMs: req.timeoutMs }));
    const asm = new OpenAIStreamAssembler(req.onDelta);
    await postStream('openai', URL, headers, body, (c) => asm.push(c), req.signal, { timeoutMs: req.timeoutMs });
    return parseOpenAIResponse(asm.result());
  },
};
