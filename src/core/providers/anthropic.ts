import type { ChatProvider, ChatRequest, ChatResponse, Message } from '../types.ts';
import { postJson } from './http.ts';

const URL = 'https://api.anthropic.com/v1/messages';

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

export const anthropicProvider: ChatProvider = {
  id: 'anthropic',
  async chat(apiKey: string, req: ChatRequest): Promise<ChatResponse> {
    const body: any = {
      model: req.model,
      system: req.system,
      messages: toAnthropicMessages(req.messages),
      max_tokens: req.maxTokens ?? 4096,
    };
    if (req.tools?.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    const j = await postJson('anthropic', URL, { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }, body, req.signal);
    const blocks: any[] = j.content ?? [];
    return {
      text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(),
      toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} })),
      usage: { inputTokens: j.usage?.input_tokens ?? 0, outputTokens: j.usage?.output_tokens ?? 0 },
    };
  },
};
