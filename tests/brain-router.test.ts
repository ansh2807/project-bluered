import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BudgetLedger, cacheSavingsOf, costOf, memoryStore, pricesFor } from '../src/core/router/budget.ts';
import { DEFAULT_MODELS } from '../src/core/router/catalog.ts';
import { classify, describeClassification, detectLanguage, estimateTokens } from '../src/core/router/classifier.ts';
import { Router, type RouterConfig, type RoutingMode } from '../src/core/router/router.ts';
import { CATEGORIES, ProviderError, friendlyError, type ModelInfo, type ProviderId } from '../src/core/types.ts';

function setup(opts: { mode?: RoutingMode; keys?: ProviderId[]; budget?: number; models?: ModelInfo[] } = {}) {
  const keys = opts.keys ?? ['openai', 'gemini', 'anthropic'];
  const ps = (p: ProviderId) => ({ enabled: keys.includes(p), monthlyBudgetUsd: opts.budget ?? 5, freeTier: false });
  const cfg: RouterConfig = { models: opts.models ?? DEFAULT_MODELS, mode: opts.mode ?? 'balanced', providers: { openai: ps('openai'), gemini: ps('gemini'), anthropic: ps('anthropic') } };
  let now = 1_000_000;
  const ledger = new BudgetLedger(memoryStore());
  const router = new Router(() => cfg, ledger, () => now);
  return { cfg, ledger, router, advance: (ms: number) => (now += ms) };
}

// ── classifier ───────────────────────────────────────────────
test('classifier: new categories and Hindi / Hinglish phrases', () => {
  const cases: [string, string][] = [
    ['translate good morning to hindi', 'translation'],
    ['iska matlab kya hai', 'translation'],
    ['इसका अनुवाद करो', 'translation'],
    ['summarize this article for me', 'summarize'],
    ['is article ko short mein batao', 'summarize'],
    ['TL;DR please', 'summarize'],
    ['chrome kholo', 'quick_action'],
    ['gaana bajao', 'quick_action'],
    ['मुझे कल सुबह 6 बजे याद दिलाना', 'quick_action'],
    ['awaaz kam karo', 'quick_action'],
    ['mujhe ek kavita likho maa ke liye', 'creative'],
    ['kya main naukri chhod du? kya karna chahiye', 'reasoning'],
    ['what is 234 * 17', 'reasoning'],
    ['send a whatsapp to alex', 'quick_action'],
    ['my yoga class is tomorrow', 'chat'],
    ['how do I start a business', 'chat'],
    ['const x = items.map((i) => i * 2);', 'coding'],
    ['iPhone vs Pixel — which is better for photos? compare them', 'research'],
  ];
  for (const [text, cat] of cases) assert.equal(classify(text).category, cat, text);
});

test('classifier: language, speed, premium and provider hints (incl. Hinglish)', () => {
  assert.equal(detectLanguage('kal ka weather kaisa hai bhai'), 'hinglish');
  assert.equal(detectLanguage('मौसम कैसा है'), 'hi');
  assert.equal(detectLanguage('do you know the time'), 'en');
  assert.equal(classify('jaldi batao kitne baje hain').wantsFast, true);
  assert.equal(classify('dhyan se socho aur batao').wantsPremium, true);
  assert.equal(classify('claude se poocho ye code kyu fail ho raha hai').preferProvider, 'anthropic');
  assert.equal(classify('gpt se pucho capital of France').preferProvider, 'openai');
  const c = classify('open chrome');
  assert.ok(c.confidence! > 0.5);
  assert.ok(c.scores!.quick_action! > 0);
  assert.match(describeClassification(classify('chrome kholo jaldi')), /quick action.*speed/);
});

test('token estimate accounts for Devanagari being token-hungry', () => {
  assert.equal(estimateTokens('abcd'.repeat(10)), 10);
  assert.ok(estimateTokens('नमस्ते') > estimateTokens('namaste'));
});

test('every category has a skill score in every default model', () => {
  for (const m of DEFAULT_MODELS) for (const c of CATEGORIES) assert.ok(typeof m.skills[c] === 'number', `${m.id} ${c}`);
});

// ── costs ────────────────────────────────────────────────────
test('cost accounting: cached reads, cache writes and long-context tiers', () => {
  const sonnet = DEFAULT_MODELS.find((m) => m.id === 'claude-sonnet-5-5')!;
  // 10k prompt: 8k cached @0.10, 1k written @2.5, 1k fresh @2 ; 500 out @10
  const cost = costOf(sonnet, { inputTokens: 10_000, outputTokens: 500, cachedInputTokens: 8_000, cacheWriteTokens: 1_000 });
  assert.ok(Math.abs(cost - (8000 * 0.1 + 1000 * 2.5 + 1000 * 2 + 500 * 10) / 1e6) < 1e-12);
  const saved = cacheSavingsOf(sonnet, { inputTokens: 10_000, outputTokens: 500, cachedInputTokens: 8_000, cacheWriteTokens: 1_000 });
  assert.ok(Math.abs(saved - ((10_000 * 2 + 5000) - (8000 * 0.1 + 1000 * 2.5 + 1000 * 2 + 5000)) / 1e6) < 1e-12);
  // Legacy usage (no cache fields) costs exactly what it used to.
  assert.equal(costOf({ inputPrice: 1, outputPrice: 2 }, { inputTokens: 1e6, outputTokens: 1e6 }), 3);

  const sol = DEFAULT_MODELS.find((m) => m.id === 'gpt-6.2-sol')!;
  assert.deepEqual(pricesFor(sol, 100_000), { input: 2, output: 10, cached: 0.1, write: 2.5 });
  assert.deepEqual(pricesFor(sol, 300_000), { input: 4, output: 15, cached: 0.2, write: 5 });
  // Default cached price is 10% of input when the catalog doesn't say.
  assert.ok(Math.abs(pricesFor({ inputPrice: 3, outputPrice: 9 }, 10).cached - 0.3) < 1e-12);
});

test('ledger tracks cache savings and cached tokens', () => {
  const ledger = new BudgetLedger(memoryStore());
  ledger.record({ provider: 'anthropic', model: 'x', category: 'chat', inputTokens: 100, outputTokens: 10, costUsd: 0.01, cachedInputTokens: 80 }, 0.002);
  ledger.record({ provider: 'openai', model: 'y', category: 'chat', inputTokens: 100, outputTokens: 10, costUsd: 0.02 });
  const s = ledger.snapshot();
  assert.equal(s.cachedTokens, 80);
  assert.equal(s.cacheSavingsUsd, 0.002);
  assert.ok(Math.abs(ledger.totalSpent() - 0.03) < 1e-12);
});

// ── routing ──────────────────────────────────────────────────
test('routing new categories: translation and summaries avoid premium models', () => {
  const { router } = setup();
  const t = router.route(classify('translate good morning to hindi')).candidates[0];
  assert.notEqual(t.model.tier, 'premium');
  assert.ok(t.estCostUsd < 0.01);
  const s = router.route(classify('summarize this article for me')).candidates[0].model;
  assert.notEqual(s.tier, 'premium');
});

test('measured latency shifts quick tasks away from a slow model', () => {
  const { router } = setup({ keys: ['openai', 'anthropic'] });
  const first = router.route(classify('open notepad')).candidates[0].model;
  // The chosen fast model turns out to be painfully slow; the other fast model has been snappy.
  for (let i = 0; i < 5; i++) router.reportSuccess(first.provider, first.id, { latencyMs: 15_000, outputTokens: 20 });
  const other = DEFAULT_MODELS.find((m) => m.tier === 'fast' && m.provider !== first.provider && m.provider !== 'gemini')!;
  router.reportSuccess(other.provider, other.id, { latencyMs: 600, outputTokens: 20 });
  assert.equal(router.route(classify('open notepad')).candidates[0].model.id, other.id);
  assert.ok(router.latencyOf(first) > 5);
  assert.ok(router.health().find((h) => h.provider === first.provider)!.avgLatencyMs! > 5000);
  // Long answers don't count as slowness: generation time is subtracted.
  router.reportSuccess(other.provider, other.id, { latencyMs: 20_000, outputTokens: 1600 });
  assert.ok(router.latencyOf(other) < 1.5);
});

test('"jaldi"/"quickly" strengthens the preference for fast models', () => {
  const { router } = setup();
  const slow = router.route(classify('explain how vaccines work'));
  const fast = router.route(classify('quickly explain how vaccines work'));
  const lat = (r: typeof slow) => r.candidates[0].breakdown!.latencySec;
  assert.ok(lat(fast) <= lat(slow));
});

test('route explanation says why the model won and what it beat', () => {
  const { router } = setup();
  const r = router.route(classify('debug this javascript function for me please'));
  assert.match(r.explanation!, /^Claude .* \(Claude\) for coding/);
  assert.match(r.explanation!, /skill \d/);
  assert.match(r.explanation!, /over GPT|over Gemini/);
  const pinned = router.route({ ...classify('open notepad'), preferProvider: 'gemini' });
  assert.match(pinned.explanation!, /you asked for this provider/);
  const none = setup({ keys: [] }).router.route(classify('hi'));
  assert.match(none.explanation!, /No model available \(no API key\)/);
});

test('rate-limit cooldown follows Retry-After; refusals and timeouts do not park the provider', () => {
  const { router, advance } = setup();
  const e = new ProviderError('openai', 'rate_limit', 'slow', 429);
  e.retryAfterMs = 5 * 60_000;
  router.reportFailure('gpt-6-luna', e);
  advance(2 * 60_000);
  assert.equal(router.health().find((h) => h.provider === 'openai')!.status, 'cooldown');
  advance(4 * 60_000);
  assert.equal(router.health().find((h) => h.provider === 'openai')!.status, 'ok');

  router.reportFailure('claude-opus-5-5', new ProviderError('anthropic', 'refusal', 'no'));
  assert.equal(router.health().find((h) => h.provider === 'anthropic')!.status, 'ok');
  router.reportFailure('claude-opus-5-5', new ProviderError('anthropic', 'timeout', 'slow'));
  const r = router.route(classify('debug this javascript function'));
  assert.ok(!r.candidates.some((c) => c.model.id === 'claude-opus-5-5'));
  assert.ok(r.candidates.some((c) => c.model.id === 'claude-sonnet-5-5'));
});

test('long prompts are priced at the long-context rate when routing', () => {
  const { router } = setup({ keys: ['openai'] });
  const big = { ...classify('summarize this'), estTokens: 300_000 };
  const luna = router.route(big).candidates.find((c) => c.model.id === 'gpt-6-luna')!;
  assert.ok(Math.abs(luna.estCostUsd - ((302_500 * 0.2 + 500 * 0.75) / 1e6)) < 1e-9);
  assert.ok(!router.route(big).candidates.some((c) => c.model.id === 'gpt-6.2-astra'), 'astra context too small');
});

test('friendly error text for each failure kind', () => {
  assert.match(friendlyError(new ProviderError('anthropic', 'auth', 'x')), /Claude: the API key was rejected/);
  assert.match(friendlyError(new ProviderError('openai', 'credits', 'x')), /GPT: out of credit/);
  assert.match(friendlyError(new ProviderError('gemini', 'network', 'x')), /internet connection/);
  assert.match(friendlyError(new ProviderError('gemini', 'bad_request', 'model not found')), /model not found/);
});
