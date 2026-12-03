import type { ChatProvider, ChatRequest, ChatResponse, Message } from '../types.ts';
import { postJson, safeJsonParse } from './http.ts';

const URL = 'https://api.openai.com/v1/chat/completions';

export function toOpenAIMessages(system: string, messages: Message[]): any[] {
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
  return out;
}

export const openaiProvider: ChatProvider = {
  id: 'openai',
  async chat(apiKey: string, req: ChatRequest): Promise<ChatResponse> {
    const body: any = {
      model: req.model,
      messages: toOpenAIMessages(req.system, req.messages),
      max_completion_tokens: req.maxTokens ?? 4096,
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    }
    const j = await postJson('openai', URL, { authorization: `Bearer ${apiKey}` }, body, req.signal);
    const msg = j.choices?.[0]?.message ?? {};
    return {
      text: typeof msg.content === 'string' ? msg.content : '',
      toolCalls: (msg.tool_calls ?? []).map((c: any) => ({ id: c.id, name: c.function?.name, args: safeJsonParse(c.function?.arguments) })),
      usage: { inputTokens: j.usage?.prompt_tokens ?? 0, outputTokens: j.usage?.completion_tokens ?? 0 },
    };
  },
};
