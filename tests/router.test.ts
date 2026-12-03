import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BudgetLedger, memoryStore } from '../src/core/router/budget.ts';
import { DEFAULT_MODELS } from '../src/core/router/catalog.ts';
import { classify } from '../src/core/router/classifier.ts';
import { Router, type RouterConfig, type RoutingMode } from '../src/core/router/router.ts';
import { ProviderError, type ProviderId } from '../src/core/types.ts';

function setup(opts: { mode?: RoutingMode; keys?: ProviderId[]; budget?: number; pinned?: string } = {}) {
  const keys = opts.keys ?? ['openai', 'gemini', 'anthropic'];
  const cfg: RouterConfig = {
    models: DEFAULT_MODELS,
    mode: opts.mode ?? 'balanced',
    pinnedModel: opts.pinned,
    providers: {
      openai: { enabled: keys.includes('openai'), monthlyBudgetUsd: opts.budget ?? 5, freeTier: false },
      gemini: { enabled: keys.includes('gemini'), monthlyBudgetUsd: opts.budget ?? 5, freeTier: false },
      anthropic: { enabled: keys.includes('anthropic'), monthlyBudgetUsd: opts.budget ?? 5, freeTier: false },
    },
  };
  let now = 1_000_000;
  const ledger = new BudgetLedger(memoryStore());
  const router = new Router(() => cfg, ledger, () => now);
  return { cfg, ledger, router, advance: (ms: number) => (now += ms) };
}

const top = (r: Router, text: string, hasImages = false) => r.route(classify(text, { hasImages })).candidates[0]?.model;

test('classifier picks sensible categories', () => {
  assert.equal(classify('open chrome').category, 'quick_action');
  assert.equal(classify('volume 30').category, 'quick_action');
  assert.equal(classify('fix this python function that throws a KeyError').category, 'coding');
  assert.equal(classify('research the best budget EVs in India and compare them').category, 'research');
  assert.equal(classify('write a caption for my gym post').category, 'creative');
  assert.equal(classify('hello how are you').category, 'chat');
  assert.equal(classify('what is this', { hasImages: true }).category, 'vision');
  assert.equal(classify('use claude to tell me a joke').preferProvider, 'anthropic');
  assert.equal(classify('x'.repeat(300_000)).category, 'long_context');
});

test('balanced: coding goes to Claude, quick actions to a cheap fast model, vision to Gemini', () => {
  const { router } = setup();
  assert.equal(top(router, 'debug this javascript function for me please')?.provider, 'anthropic');
  assert.equal(top(router, 'open notepad')?.tier, 'fast');
  assert.equal(top(router, 'what is in this picture', true)?.provider, 'gemini');
});

test('cheapest mode always lands on a fast-tier model', () => {
  const { router } = setup({ mode: 'cheapest' });
  for (const q of ['debug this javascript function', 'research EV batteries', 'hi there']) assert.equal(top(router, q)?.tier, 'fast', q);
});

test('quality mode prefers premium models for hard tasks', () => {
  const { router } = setup({ mode: 'quality' });
  assert.equal(top(router, 'solve this step by step: plan my startup strategy')?.tier, 'premium');
});

test('providers without keys are skipped', () => {
  const { router } = setup({ keys: ['gemini'] });
  const r = router.route(classify('debug this python script'));
  assert.ok(r.candidates.every((c) => c.model.provider === 'gemini'));
  assert.ok(r.skipped.some((s) => s.why === 'no API key'));
});

test('running out of budget shifts traffic to other providers', () => {
  const { router, ledger } = setup({ budget: 1 });
  assert.equal(top(router, 'debug this javascript function')?.provider, 'anthropic');
  ledger.record({ provider: 'anthropic', model: 'claude-opus-5-5', category: 'coding', inputTokens: 0, outputTokens: 0, costUsd: 0.8 });
  // 80% used → heavy penalty, another provider should win
  assert.notEqual(top(router, 'debug this javascript function')?.provider, 'anthropic');
  ledger.record({ provider: 'anthropic', model: 'claude-opus-5-5', category: 'coding', inputTokens: 0, outputTokens: 0, costUsd: 0.3 });
  const r = router.route(classify('debug this javascript function'));
  assert.ok(r.candidates.every((c) => c.model.provider !== 'anthropic'));
  assert.equal(router.health().find((h) => h.provider === 'anthropic')?.status, 'budget_exhausted');
});

test('credit errors park a provider for hours, rate limits only briefly', () => {
  const { router, advance } = setup();
  router.reportFailure('claude-opus-5-5', new ProviderError('anthropic', 'credits', 'credit balance too low', 400));
  assert.notEqual(top(router, 'debug this javascript function')?.provider, 'anthropic');
  advance(60 * 60_000);
  assert.notEqual(top(router, 'debug this javascript function')?.provider, 'anthropic');
  advance(6 * 3600_000);
  assert.equal(top(router, 'debug this javascript function')?.provider, 'anthropic');

  router.reportFailure('gpt-6-luna', new ProviderError('openai', 'rate_limit', 'slow down', 429));
  assert.equal(router.health().find((h) => h.provider === 'openai')?.status, 'cooldown');
  advance(61_000);
  assert.equal(router.health().find((h) => h.provider === 'openai')?.status, 'ok');
});

test('a bad model id only parks that model, not the whole provider', () => {
  const { router } = setup();
  router.reportFailure('claude-opus-5-5', new ProviderError('anthropic', 'bad_request', 'model not found', 404));
  const r = router.route(classify('debug this javascript function'));
  assert.ok(!r.candidates.some((c) => c.model.id === 'claude-opus-5-5'));
  assert.equal(r.candidates[0].model.provider, 'anthropic');
});

test('explicit provider request and pinned model win', () => {
  const { router } = setup();
  assert.equal(top(router, 'use gemini to debug this javascript function')?.provider, 'gemini');
  const pinned = setup({ pinned: 'gpt-6.2-sol' });
  assert.equal(top(pinned.router, 'open notepad')?.id, 'gpt-6.2-sol');
});

test('ledger resets each month', () => {
  let d = new Date(2026, 10, 30);
  const ledger = new BudgetLedger(memoryStore(), () => d);
  ledger.record({ provider: 'openai', model: 'x', category: 'chat', inputTokens: 1, outputTokens: 1, costUsd: 2 });
  assert.equal(ledger.spent('openai'), 2);
  d = new Date(2026, 11, 1);
  assert.equal(ledger.spent('openai'), 0);
});
