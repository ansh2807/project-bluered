import { ProviderError, type ChatProvider, type ChatRequest, type ChatResponse, type Message } from '../types.ts';
import { postJson, postStream, safeJsonParse } from './http.ts';

// Messages API: https://platform.claude.com/docs/en/api/messages
// Prompt caching: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
const URL = 'https://api.anthropic.com/v1/messages';
const EPHEMERAL = { type: 'ephemeral' } as const;

/** Claude needs strictly alternating roles; tool results travel inside a user turn. */
export function toAnthropicMessages(messages: Message[]): any[] {
  const out: { role: 'user' | 'assistant'; content: any[] }[] = [];
  const push = (role: 'user' | 'assistant', blocks: any[]) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'user') {
      const blocks: any[] = (m.images ?? []).map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mimeType, data: i.base64 } }));
      blocks.push({ type: 'text', text: m.content || ' ' });
      push('user', blocks);
    } else if (m.role === 'assistant') {
      // Replay Claude's own blocks verbatim (keeps thinking blocks + signatures intact between tool calls).
      const raw = (m.meta?.anthropic as { content?: any[] } | undefined)?.content;
      if (Array.isArray(raw) && raw.length) { push('assistant', structuredClone(raw)); continue; }
      const blocks: any[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
      if (blocks.length) push('assistant', blocks);
    } else {
      push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }]);
    }
  }
  return out;
}

/** Claude 4.6+ (incl. the 5.x family) accept `output_config.effort`; older models reject it. */
export function supportsEffort(model: string): boolean {
  const m = model.match(/^claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] ? Number(m[2]) : 0;
  return major > 4 || (major === 4 && minor >= 6);
}

/**
 * Build the request body with prompt-cache breakpoints:
 *   1. last tool definition  (tools are rendered first)
 *   2. the stable system prompt
 *   3. the last block of the conversation (incremental caching of history)
 * Volatile context goes in a text block AFTER breakpoint 3, so it never invalidates the cache.
 */
export function buildAnthropicBody(req: ChatRequest, opts: { stripThinking?: boolean } = {}): any {
  const msgs = req.messages.map((m) => (opts.stripThinking && m.role === 'assistant' && m.meta ? { ...m, meta: undefined } : m));
  const messages = toAnthropicMessages(msgs);
  const last = messages[messages.length - 1];
  if (last) {
    const block = [...last.content].reverse().find((b: any) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
    if (block) block.cache_control = EPHEMERAL;
  }
  if (req.systemVolatile) {
    if (last?.role === 'user') last.content.push({ type: 'text', text: req.systemVolatile });
    else messages.push({ role: 'user', content: [{ type: 'text', text: req.systemVolatile }] });
  }
  const body: any = {
    model: req.model,
    system: [{ type: 'text', text: req.system, cache_control: EPHEMERAL }],
    messages,
    max_tokens: req.maxTokens ?? 8192,
  };
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    body.tools[body.tools.length - 1].cache_control = EPHEMERAL;
  }
  if (req.effort && supportsEffort(req.model)) body.output_config = { effort: req.effort };
  if (req.onDelta) body.stream = true;
  return body;
}

/** Normalise a complete Messages API response (or one rebuilt from a stream). */
export function parseAnthropicMessage(j: any): ChatResponse {
  const blocks: any[] = j.content ?? [];
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  const toolCalls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));
  if (j.stop_reason === 'refusal' && !toolCalls.length) {
    throw new ProviderError('anthropic', 'refusal', j.stop_details?.explanation ?? 'Claude declined this request');
  }
  const u = j.usage ?? {};
  const cached = u.cache_read_input_tokens ?? 0;
  const written = u.cache_creation_input_tokens ?? 0;
  const hasThinking = blocks.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking');
  return {
    text,
    toolCalls,
    // Claude reports uncached input separately from cache reads/writes; our Usage counts all of them.
    usage: { inputTokens: (u.input_tokens ?? 0) + cached + written, outputTokens: u.output_tokens ?? 0, cachedInputTokens: cached, cacheWriteTokens: written },
    stopReason: normaliseStop(j.stop_reason),
    meta: hasThinking ? { anthropic: { content: blocks } } : undefined,
  };
}

const normaliseStop = (s: string | undefined) => (s === 'end_turn' || s === 'stop_sequence' ? 'end' : s);

/** Rebuilds a full message from SSE events (message_start / content_block_* / message_delta). */
export class AnthropicStreamAssembler {
  private msg: any = { content: [], usage: {} };
  private partialJson = new Map<number, string>();
  constructor(private onDelta?: (t: string) => void) {}

  push(ev: any) {
    switch (ev.type) {
      case 'message_start':
        this.msg = { ...ev.message, content: [], usage: { ...ev.message?.usage } };
        break;
      case 'content_block_start': {
        const block = structuredClone(ev.content_block ?? {});
        if (block.type === 'tool_use') { block.input = {}; this.partialJson.set(ev.index, ''); }
        this.msg.content[ev.index] = block;
        break;
      }
      case 'content_block_delta': {
        const b = this.msg.content[ev.index];
        const d = ev.delta ?? {};
        if (!b) break;
        if (d.type === 'text_delta') { b.text = (b.text ?? '') + d.text; this.onDelta?.(d.text); }
        else if (d.type === 'input_json_delta') this.partialJson.set(ev.index, (this.partialJson.get(ev.index) ?? '') + d.partial_json);
        else if (d.type === 'thinking_delta') b.thinking = (b.thinking ?? '') + d.thinking;
        else if (d.type === 'signature_delta') b.signature = d.signature;
        break;
      }
      case 'content_block_stop': {
        const b = this.msg.content[ev.index];
        if (b?.type === 'tool_use') b.input = safeJsonParse(this.partialJson.get(ev.index));
        break;
      }
      case 'message_delta':
        if (ev.delta?.stop_reason) this.msg.stop_reason = ev.delta.stop_reason;
        if (ev.delta?.stop_details) this.msg.stop_details = ev.delta.stop_details;
        Object.assign(this.msg.usage, ev.usage ?? {});
        break;
    }
  }

  result(): any {
    return { ...this.msg, content: this.msg.content.filter(Boolean) };
  }
}

async function send(apiKey: string, req: ChatRequest, body: any): Promise<ChatResponse> {
  const headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  if (!req.onDelta) return parseAnthropicMessage(await postJson('anthropic', URL, headers, body, req.signal, { timeoutMs: req.timeoutMs }));
  const asm = new AnthropicStreamAssembler(req.onDelta);
  await postStream('anthropic', URL, headers, body, (ev) => asm.push(ev), req.signal, { timeoutMs: req.timeoutMs });
  return parseAnthropicMessage(asm.result());
}

export const anthropicProvider: ChatProvider = {
  id: 'anthropic',
  async chat(apiKey: string, req: ChatRequest): Promise<ChatResponse> {
    try {
      return await send(apiKey, req, buildAnthropicBody(req));
    } catch (err) {
      // Replayed thinking blocks can be rejected (e.g. after history trimming). Retry once without them.
      const replayed = req.messages.some((m) => m.role === 'assistant' && m.meta?.anthropic);
      if (replayed && err instanceof ProviderError && err.kind === 'bad_request' && /thinking|signature/i.test(err.message)) {
        return send(apiKey, req, buildAnthropicBody(req, { stripThinking: true }));
      }
      throw err;
    }
  },
};
