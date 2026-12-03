import type { ModelInfo } from '../types.ts';

/**
 * Default model catalog. Prices are USD per 1M tokens (standard tier, checked December 2026).
 * Everything here can be overridden from Settings → Models, so new releases need no code change.
 * Skill scores (0–10) drive routing: coding leans Claude, vision/long docs lean Gemini,
 * quick actions go to whichever fast model is cheapest.
 */
export const DEFAULT_MODELS: ModelInfo[] = [
  // ── Anthropic ──────────────────────────────────────────────
  {
    id: 'claude-haiku-5-5', provider: 'anthropic', label: 'Claude Haiku 5.5', tier: 'fast',
    inputPrice: 0.1, outputPrice: 0.5, contextWindow: 1_000_000, vision: true,
    skills: { chat: 7, quick_action: 8, coding: 7, reasoning: 6, vision: 6, long_context: 6, creative: 7, research: 6 },
  },
  {
    id: 'claude-sonnet-5-5', provider: 'anthropic', label: 'Claude Sonnet 5.5', tier: 'balanced',
    inputPrice: 2, outputPrice: 10, contextWindow: 1_000_000, vision: true,
    skills: { chat: 8, quick_action: 8, coding: 9.5, reasoning: 8.5, vision: 8, long_context: 8, creative: 9, research: 8.5 },
  },
  {
    id: 'claude-opus-5-5', provider: 'anthropic', label: 'Claude Opus 5.5', tier: 'premium',
    inputPrice: 4, outputPrice: 20, contextWindow: 1_000_000, vision: true,
    skills: { chat: 8.5, quick_action: 8, coding: 10, reasoning: 9.5, vision: 8.5, long_context: 9, creative: 9.5, research: 9.5 },
  },
  // ── OpenAI ─────────────────────────────────────────────────
  {
    id: 'gpt-6-luna', provider: 'openai', label: 'GPT-6 Luna', tier: 'fast',
    inputPrice: 0.1, outputPrice: 0.5, contextWindow: 272_000, vision: true,
    skills: { chat: 7, quick_action: 8, coding: 6.5, reasoning: 6.5, vision: 6.5, long_context: 5, creative: 7, research: 6 },
  },
  {
    id: 'gpt-6.2-sol', provider: 'openai', label: 'GPT-6.2 Sol', tier: 'balanced',
    inputPrice: 2, outputPrice: 10, contextWindow: 272_000, vision: true,
    skills: { chat: 8.5, quick_action: 8, coding: 9, reasoning: 9, vision: 8, long_context: 7, creative: 9, research: 8.5 },
  },
  {
    id: 'gpt-6.2-astra', provider: 'openai', label: 'GPT-6.2 Astra', tier: 'premium',
    inputPrice: 8, outputPrice: 40, contextWindow: 272_000, vision: true,
    skills: { chat: 8.5, quick_action: 8, coding: 9.5, reasoning: 10, vision: 8.5, long_context: 7.5, creative: 9, research: 9.5 },
  },
  // ── Google ─────────────────────────────────────────────────
  {
    id: 'gemini-3.1-flash-lite', provider: 'gemini', label: 'Gemini 3.1 Flash-Lite', tier: 'fast',
    inputPrice: 0.25, outputPrice: 1.5, contextWindow: 1_000_000, vision: true,
    skills: { chat: 6.5, quick_action: 7.5, coding: 6, reasoning: 6, vision: 7.5, long_context: 8, creative: 6, research: 6.5 },
  },
  {
    id: 'gemini-3.8-flash', provider: 'gemini', label: 'Gemini 3.8 Flash', tier: 'balanced',
    inputPrice: 1.5, outputPrice: 7.5, contextWindow: 1_000_000, vision: true,
    skills: { chat: 8, quick_action: 8.5, coding: 8.5, reasoning: 8.5, vision: 9.5, long_context: 9.5, creative: 8, research: 9 },
  },
  {
    id: 'gemini-3.1-pro-preview', provider: 'gemini', label: 'Gemini 3.1 Pro', tier: 'premium',
    inputPrice: 2, outputPrice: 12, contextWindow: 1_000_000, vision: true,
    skills: { chat: 8, quick_action: 7.5, coding: 9, reasoning: 9.5, vision: 10, long_context: 10, creative: 8.5, research: 9.5 },
  },
];

/** Transcription: OpenAI first (cheap, accurate), Gemini as fallback. */
export const TRANSCRIBE = {
  openai: { model: 'gpt-4o-mini-transcribe', usdPerMinute: 0.003 },
  gemini: { model: 'gemini-3.1-flash-lite' },
};
