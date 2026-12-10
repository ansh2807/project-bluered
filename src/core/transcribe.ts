import { TRANSCRIBE } from './router/catalog.ts';
import { costOf, type BudgetLedger } from './router/budget.ts';
import { classifyHttpError } from './providers/http.ts';
import { ProviderError, type ProviderId } from './types.ts';

/** Speech → text. Prefers OpenAI's transcription model, falls back to Gemini audio input. */
export async function transcribe(
  audio: Uint8Array,
  mimeType: string,
  seconds: number,
  getKey: (p: ProviderId) => string | undefined,
  ledger: BudgetLedger,
): Promise<string> {
  const errors: string[] = [];
  const openaiKey = getKey('openai');
  if (openaiKey) {
    try {
      const form = new FormData();
      form.append('model', TRANSCRIBE.openai.model);
      form.append('file', new Blob([audio as BlobPart], { type: mimeType }), `speech.${mimeType.includes('webm') ? 'webm' : 'wav'}`);
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { authorization: `Bearer ${openaiKey}` },
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
      const body = await res.text();
      if (!res.ok) throw new ProviderError('openai', classifyHttpError(res.status, body), body.slice(0, 200), res.status);
      ledger.record({ provider: 'openai', model: TRANSCRIBE.openai.model, category: 'transcribe', inputTokens: 0, outputTokens: 0, costUsd: (seconds / 60) * TRANSCRIBE.openai.usdPerMinute });
      return (JSON.parse(body).text ?? '').trim();
    } catch (e: any) {
      errors.push(`OpenAI: ${e.message}`);
    }
  }
  const geminiKey = getKey('gemini');
  if (geminiKey) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${TRANSCRIBE.gemini.model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': geminiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [
            { inlineData: { mimeType: mimeType.split(';')[0], data: Buffer.from(audio).toString('base64') } },
            { text: 'Transcribe this speech exactly. Output only the transcript, nothing else. Keep Hindi/Hinglish words as spoken, in Latin script.' },
          ] }],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      const body = await res.text();
      if (!res.ok) throw new ProviderError('gemini', classifyHttpError(res.status, body), body.slice(0, 200), res.status);
      const j = JSON.parse(body);
      const u = j.usageMetadata ?? {};
      ledger.record({ provider: 'gemini', model: TRANSCRIBE.gemini.model, category: 'transcribe', inputTokens: u.promptTokenCount ?? 0, outputTokens: u.candidatesTokenCount ?? 0, // Flash-Lite pricing: $0.25 in / $1.50 out per 1M tokens.
        costUsd: costOf({ inputPrice: 0.25, outputPrice: 1.5 }, { inputTokens: u.promptTokenCount ?? 0, outputTokens: u.candidatesTokenCount ?? 0 }) });
      return (j.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('').trim();
    } catch (e: any) {
      errors.push(`Gemini: ${e.message}`);
    }
  }
  throw new Error(errors.length ? `Transcription failed — ${errors.join(' | ')}` : 'Voice input needs an OpenAI or Gemini key.');
}
