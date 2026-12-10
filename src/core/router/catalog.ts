import type { ModelInfo } from '../types.ts';

/**
 * Default model catalog. Prices are USD per 1M tokens, standard (non-batch, non-priority) tier.
 * Everything here can be overridden from Settings → Models, so new releases need no code change.
 *
 * Sources (all checked 2026-12-10):
 *  - Anthropic: Claude API model/pricing reference (platform.claude.com, model table cached 2026-11-03).
 *    Cache reads: Opus 5.5 $0.20, Sonnet 5.5 $0.10, others 0.1× input; cache writes (5-min TTL) 1.25× input.
 *    Haiku 5.5 prices apply to prompts up to 100K tokens ($0.50 / $2.50 beyond).
 *  - OpenAI: developers.openai.com/api/docs/pricing and /models/gpt-6-luna, /models/gpt-6.2-sol.
 *    Short-context (≤272K) and long-context (>272K) rates; cache writes (30-min) 1.25× input.
 *    gpt-6-luna / gpt-6.2-sol: 922K max input tokens. gpt-6.2-astra's window wasn't confirmed, so it keeps 272K.
 *  - Google: aistudio.google.com/docs/pricing and /docs/models. Gemini 4 Hydrogen/Carbon are stable (Nov 2026)
 *    and replace Gemini 3.8 Flash / 3.1 Pro Preview here. Gemini caches implicitly (no write premium).
 *
 * Skill scores (0–10) drive routing: coding leans Claude, vision/long docs lean Gemini,
 * quick actions go to whichever fast model is cheapest. `typicalLatencySec` only seeds latency-aware
 * routing — the router replaces it with measured latencies as soon as calls complete.
 */
export const DEFAULT_MODELS: ModelInfo[] = [
  // ── Anthropic ──────────────────────────────────────────────
  {
    id: 'claude-haiku-5-5', provider: 'anthropic', label: 'Claude Haiku 5.5', tier: 'fast',
    inputPrice: 0.1, outputPrice: 0.5, cachedInputPrice: 0.01, cacheWritePrice: 0.125,
    longContext: { threshold: 100_000, inputPrice: 0.5, outputPrice: 2.5, cachedInputPrice: 0.05 },
    contextWindow: 1_000_000, vision: true, typicalLatencySec: 1.5,
    skills: { chat: 7, quick_action: 8, coding: 7, reasoning: 6, vision: 6, long_context: 6, creative: 7, research: 6, translation: 7, summarize: 7 },
  },
  {
    id: 'claude-sonnet-5-5', provider: 'anthropic', label: 'Claude Sonnet 5.5', tier: 'balanced',
    inputPrice: 2, outputPrice: 10, cachedInputPrice: 0.1, cacheWritePrice: 2.5,
    contextWindow: 1_000_000, vision: true, typicalLatencySec: 4,
    skills: { chat: 8, quick_action: 8, coding: 9.5, reasoning: 8.5, vision: 8, long_context: 8, creative: 9, research: 8.5, translation: 8.5, summarize: 8.5 },
  },
  {
    id: 'claude-opus-5-5', provider: 'anthropic', label: 'Claude Opus 5.5', tier: 'premium',
    inputPrice: 4, outputPrice: 20, cachedInputPrice: 0.2, cacheWritePrice: 5,
    contextWindow: 1_000_000, vision: true, typicalLatencySec: 7,
    skills: { chat: 8.5, quick_action: 8, coding: 10, reasoning: 9.5, vision: 8.5, long_context: 9, creative: 9.5, research: 9.5, translation: 9, summarize: 9 },
  },
  // ── OpenAI ─────────────────────────────────────────────────
  {
    id: 'gpt-6-luna', provider: 'openai', label: 'GPT-6 Luna', tier: 'fast',
    inputPrice: 0.1, outputPrice: 0.5, cachedInputPrice: 0.01, cacheWritePrice: 0.125,
    longContext: { threshold: 272_000, inputPrice: 0.2, outputPrice: 0.75, cachedInputPrice: 0.02 },
    contextWindow: 922_000, vision: true, typicalLatencySec: 1.5,
    skills: { chat: 7, quick_action: 8, coding: 6.5, reasoning: 6.5, vision: 6.5, long_context: 5, creative: 7, research: 6, translation: 7, summarize: 7 },
  },
  {
    id: 'gpt-6.2-sol', provider: 'openai', label: 'GPT-6.2 Sol', tier: 'balanced',
    inputPrice: 2, outputPrice: 10, cachedInputPrice: 0.1, cacheWritePrice: 2.5,
    longContext: { threshold: 272_000, inputPrice: 4, outputPrice: 15, cachedInputPrice: 0.2 },
    contextWindow: 922_000, vision: true, typicalLatencySec: 4,
    skills: { chat: 8.5, quick_action: 8, coding: 9, reasoning: 9, vision: 8, long_context: 7, creative: 9, research: 8.5, translation: 8.5, summarize: 8.5 },
  },
  {
    id: 'gpt-6.2-astra', provider: 'openai', label: 'GPT-6.2 Astra', tier: 'premium',
    inputPrice: 8, outputPrice: 40, cachedInputPrice: 0.4, cacheWritePrice: 10,
    longContext: { threshold: 272_000, inputPrice: 16, outputPrice: 60, cachedInputPrice: 0.8 },
    contextWindow: 272_000, vision: true, typicalLatencySec: 8,
    skills: { chat: 8.5, quick_action: 8, coding: 9.5, reasoning: 10, vision: 8.5, long_context: 7.5, creative: 9, research: 9.5, translation: 9, summarize: 8.5 },
  },
  // ── Google ─────────────────────────────────────────────────
  {
    id: 'gemini-3.1-flash-lite', provider: 'gemini', label: 'Gemini 3.1 Flash-Lite', tier: 'fast',
    inputPrice: 0.25, outputPrice: 1.5, cachedInputPrice: 0.025,
    contextWindow: 1_000_000, vision: true, typicalLatencySec: 1.2,
    skills: { chat: 6.5, quick_action: 7.5, coding: 6, reasoning: 6, vision: 7.5, long_context: 8, creative: 6, research: 6.5, translation: 7.5, summarize: 7.5 },
  },
  {
    id: 'gemini-4-hydrogen', provider: 'gemini', label: 'Gemini 4 Hydrogen', tier: 'balanced',
    inputPrice: 1.5, outputPrice: 7.5, cachedInputPrice: 0.075,
    contextWindow: 1_000_000, vision: true, typicalLatencySec: 3,
    skills: { chat: 8, quick_action: 8.5, coding: 8.5, reasoning: 8.5, vision: 9.5, long_context: 9.5, creative: 8, research: 9, translation: 9, summarize: 9 },
  },
  {
    id: 'gemini-4-carbon', provider: 'gemini', label: 'Gemini 4 Carbon', tier: 'premium',
    inputPrice: 4, outputPrice: 20, cachedInputPrice: 0.2,
    contextWindow: 1_000_000, vision: true, typicalLatencySec: 7,
    skills: { chat: 8, quick_action: 7.5, coding: 9, reasoning: 9.5, vision: 10, long_context: 10, creative: 8.5, research: 9.5, translation: 9.5, summarize: 9 },
  },
];

/** Transcription: OpenAI first (cheap, accurate), Gemini as fallback. gpt-4o-mini-transcribe ≈ $0.003/min (OpenAI pricing, 2026-12-10). */
export const TRANSCRIBE = {
  openai: { model: 'gpt-4o-mini-transcribe', usdPerMinute: 0.003 },
  gemini: { model: 'gemini-3.1-flash-lite' },
};
