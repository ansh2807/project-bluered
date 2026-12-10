import { PROVIDERS, PROVIDER_LABEL, type ModelInfo, type ProviderError, type ProviderId, type TaskCategory } from '../types.ts';
import { pricesFor, type BudgetLedger } from './budget.ts';
import { describeClassification, type Classification } from './classifier.ts';

export type RoutingMode = 'balanced' | 'cheapest' | 'quality';

export interface ProviderSettings {
  /** True when an API key is configured. */
  enabled: boolean;
  /** Monthly cap in USD. 0 = no cap. */
  monthlyBudgetUsd: number;
  /** Free-tier keys cost nothing but are rate-limited; the router treats them as nearly free. */
  freeTier: boolean;
}

export interface RouterConfig {
  models: ModelInfo[];
  providers: Record<ProviderId, ProviderSettings>;
  mode: RoutingMode;
  /** Force a specific model id (manual override from the HUD). */
  pinnedModel?: string;
}

export interface ScoreBreakdown {
  quality: number;
  costPenalty: number;
  latencyPenalty: number;
  budgetPenalty: number;
  bonus: number;
  /** Expected seconds for a short reply (measured when available, else the catalog seed). */
  latencySec: number;
  /** Fraction of this provider's monthly budget already spent (0 when uncapped). */
  budgetUsed: number;
}

export interface Candidate {
  model: ModelInfo;
  score: number;
  estCostUsd: number;
  reason: string;
  breakdown?: ScoreBreakdown;
}

export interface RouteResult {
  candidates: Candidate[];
  skipped: { model: string; why: string }[];
  /** Plain-English explanation of why the top candidate was chosen. */
  explanation?: string;
}

export interface ProviderHealth {
  provider: ProviderId;
  status: 'ok' | 'cooldown' | 'no_key' | 'budget_exhausted';
  detail?: string;
  until?: number;
  spentUsd: number;
  budgetUsd: number;
  /** Average measured response overhead (ms) across this provider's models, when known. */
  avgLatencyMs?: number;
}

/** Expected reply length per category (tokens) — drives cost estimates. */
const OUT_TOKENS: Record<TaskCategory, number> = {
  chat: 300, quick_action: 150, coding: 2500, reasoning: 1500, vision: 400, long_context: 1200, creative: 800, research: 2000,
  translation: 400, summarize: 500,
};
/** How much cost matters per category in balanced mode — cheap stuff should stay cheap. */
const COST_WEIGHT: Record<TaskCategory, number> = {
  chat: 1.3, quick_action: 1.5, coding: 0.8, reasoning: 0.8, vision: 1, long_context: 1, creative: 1, research: 0.8,
  translation: 1.2, summarize: 1.1,
};
/** How much waiting matters per category — voice commands should feel instant, research can take a while. */
const LATENCY_WEIGHT: Record<TaskCategory, number> = {
  chat: 0.6, quick_action: 0.8, coding: 0.15, reasoning: 0.15, vision: 0.4, long_context: 0.1, creative: 0.25, research: 0.05,
  translation: 0.5, summarize: 0.3,
};
const MODE: Record<RoutingMode, { q: number; c: number; l: number }> = {
  quality: { q: 1, c: 0.25, l: 0.3 },
  balanced: { q: 1, c: 1, l: 1 },
  cheapest: { q: 0.6, c: 3, l: 0.5 },
};
const TIER_LATENCY: Record<ModelInfo['tier'], number> = { fast: 1.5, balanced: 4, premium: 7 };
const SYSTEM_OVERHEAD_TOKENS = 2500; // system prompt + tool schemas
/** Assumed streaming speed used to separate "overhead" from generation time in measured latencies. */
const TOKENS_PER_SEC = 80;
const LATENCY_ALPHA = 0.3;

const COOLDOWN_MS: Record<string, number> = {
  credits: 6 * 3600_000,
  auth: 24 * 3600_000,
  rate_limit: 60_000,
  server: 30_000,
  network: 15_000,
  timeout: 2 * 60_000, // parks only the slow model
  bad_request: 10 * 60_000, // usually a wrong/retired model id → park that model only
};

interface Cooldown { until: number; kind: string; message: string }

export class Router {
  private providerCooldown = new Map<ProviderId, Cooldown>();
  private modelCooldown = new Map<string, Cooldown>();
  /** EWMA of measured response overhead (seconds) per model id. */
  private latency = new Map<string, number>();

  constructor(
    private config: () => RouterConfig,
    private ledger: BudgetLedger,
    private now: () => number = Date.now,
  ) {}

  /** Expected seconds for a short reply from this model. */
  latencyOf(m: ModelInfo): number {
    return this.latency.get(m.id) ?? m.typicalLatencySec ?? TIER_LATENCY[m.tier] ?? 4;
  }

  route(c: Classification, opts: { needsVision?: boolean } = {}): RouteResult {
    const cfg = this.config();
    const weights = MODE[cfg.mode] ?? MODE.balanced;
    const skipped: RouteResult['skipped'] = [];
    const candidates: Candidate[] = [];
    const inTokens = c.estTokens + SYSTEM_OVERHEAD_TOKENS;
    const outTokens = OUT_TOKENS[c.category] ?? 500;
    const latencyWeight = (LATENCY_WEIGHT[c.category] ?? 0.3) * (c.wantsFast ? 2.5 : 1) * weights.l;

    for (const m of cfg.models) {
      const ps = cfg.providers[m.provider];
      const why = this.unavailable(m, ps);
      if (why) { skipped.push({ model: m.id, why }); continue; }
      if ((opts.needsVision || c.category === 'vision') && !m.vision) { skipped.push({ model: m.id, why: 'no vision' }); continue; }
      if (inTokens > m.contextWindow * 0.9) { skipped.push({ model: m.id, why: 'context too small' }); continue; }

      const pressure = ps.monthlyBudgetUsd > 0 ? this.ledger.spent(m.provider) / ps.monthlyBudgetUsd : 0;
      const p = pricesFor(m, inTokens);
      const estCostUsd = (inTokens * p.input + outTokens * p.output) / 1_000_000;
      let quality = m.skills[c.category] ?? m.skills.chat ?? 5;
      if (c.wantsPremium && m.tier === 'premium') quality += 1.5;

      let costPenalty = Math.log10(1 + estCostUsd * 1000);
      if (ps.freeTier) costPenalty *= 0.1;
      costPenalty *= weights.c * (COST_WEIGHT[c.category] ?? 1) * (1 + 2 * pressure);
      const budgetPenalty = pressure > 0.5 ? (pressure - 0.5) * 6 : 0;
      const latencySec = this.latencyOf(m);
      const latencyPenalty = latencyWeight * Math.log2(1 + latencySec / 2);
      const bonus = (c.preferProvider === m.provider ? 5 : 0) + (cfg.pinnedModel === m.id ? 100 : 0);

      const score = weights.q * quality - costPenalty - latencyPenalty - budgetPenalty + bonus;
      const reasonBits = [`${c.category}`, `skill ${quality.toFixed(1)}`, `~$${estCostUsd.toFixed(4)}`];
      if (latencyWeight >= 0.5) reasonBits.push(`~${latencySec.toFixed(1)}s`);
      if (pressure > 0.5) reasonBits.push(`budget ${(pressure * 100).toFixed(0)}% used`);
      if (bonus >= 100) reasonBits.push('pinned');
      else if (bonus) reasonBits.push('you asked for it');
      candidates.push({
        model: m, score, estCostUsd, reason: reasonBits.join(' · '),
        breakdown: { quality, costPenalty, latencyPenalty, budgetPenalty, bonus, latencySec, budgetUsed: pressure },
      });
    }

    candidates.sort((a, b) => b.score - a.score || a.estCostUsd - b.estCostUsd);
    return { candidates, skipped, explanation: explainRoute(c, candidates, skipped) };
  }

  private unavailable(m: ModelInfo, ps: ProviderSettings | undefined): string | null {
    if (!ps?.enabled) return 'no API key';
    const t = this.now();
    const pc = this.providerCooldown.get(m.provider);
    if (pc && pc.until > t) return `${pc.kind}: ${pc.message}`;
    const mc = this.modelCooldown.get(m.id);
    if (mc && mc.until > t) return `${mc.kind}: ${mc.message}`;
    if (ps.monthlyBudgetUsd > 0 && this.ledger.spent(m.provider) >= ps.monthlyBudgetUsd) return 'monthly budget used up';
    return null;
  }

  reportFailure(modelId: string, err: ProviderError) {
    if (err.kind === 'aborted' || err.kind === 'refusal') return; // not the provider's fault / not a health issue
    let ms = COOLDOWN_MS[err.kind] ?? 30_000;
    if (err.kind === 'rate_limit' && err.retryAfterMs !== undefined) ms = Math.min(10 * 60_000, Math.max(5_000, err.retryAfterMs));
    const cd: Cooldown = { until: this.now() + ms, kind: err.kind, message: err.message.slice(0, 120) };
    if (err.kind === 'bad_request' || err.kind === 'timeout') this.modelCooldown.set(modelId, cd);
    else this.providerCooldown.set(err.provider, cd);
    // A slow model should also look slow to the latency scorer.
    if (err.kind === 'timeout') this.latency.set(modelId, Math.max(this.latency.get(modelId) ?? 0, 30));
  }

  /**
   * Mark a model healthy. Pass the call's wall-clock time and output size to feed latency-aware routing;
   * generation time is subtracted so long answers don't make a model look slow.
   */
  reportSuccess(provider: ProviderId, modelId: string, timing?: { latencyMs: number; outputTokens?: number }) {
    this.providerCooldown.delete(provider);
    this.modelCooldown.delete(modelId);
    if (timing && Number.isFinite(timing.latencyMs) && timing.latencyMs >= 0) {
      const overhead = Math.max(0.3, timing.latencyMs / 1000 - (timing.outputTokens ?? 0) / TOKENS_PER_SEC);
      const prev = this.latency.get(modelId);
      this.latency.set(modelId, prev === undefined ? overhead : prev + LATENCY_ALPHA * (overhead - prev));
    }
  }

  /** Call after the user edits keys/budgets so stale auth/credit cooldowns don't linger. */
  resetCooldowns() {
    this.providerCooldown.clear();
    this.modelCooldown.clear();
  }

  health(): ProviderHealth[] {
    const cfg = this.config();
    const t = this.now();
    return PROVIDERS.map((p) => {
      const ps = cfg.providers[p];
      const spentUsd = this.ledger.spent(p);
      const measured = cfg.models.filter((m) => m.provider === p && this.latency.has(m.id)).map((m) => this.latency.get(m.id)!);
      const avgLatencyMs = measured.length ? Math.round((measured.reduce((a, b) => a + b, 0) / measured.length) * 1000) : undefined;
      const base = { provider: p, spentUsd, budgetUsd: ps?.monthlyBudgetUsd ?? 0, ...(avgLatencyMs !== undefined ? { avgLatencyMs } : {}) };
      if (!ps?.enabled) return { ...base, status: 'no_key' as const };
      if (ps.monthlyBudgetUsd > 0 && spentUsd >= ps.monthlyBudgetUsd) return { ...base, status: 'budget_exhausted' as const };
      const cd = this.providerCooldown.get(p);
      if (cd && cd.until > t) return { ...base, status: 'cooldown' as const, detail: `${cd.kind}: ${cd.message}`, until: cd.until };
      return { ...base, status: 'ok' as const };
    });
  }
}

/** "Claude Sonnet 5.5 for coding (keyword "debug"): best skill for the price; beat GPT-6.2 Sol (cheaper but weaker)…" */
export function explainRoute(c: Classification, candidates: Candidate[], skipped: RouteResult['skipped'] = []): string {
  const top = candidates[0];
  if (!top) {
    const why = [...new Set(skipped.map((s) => s.why))].join('; ');
    return `No model available (${why || 'none configured'}).`;
  }
  const b = top.breakdown;
  const parts = [`${top.model.label} (${PROVIDER_LABEL[top.model.provider]}) for ${describeClassification(c)}`];
  if (b && b.bonus >= 100) parts.push('it is pinned in Settings');
  else if (b && b.bonus > 0) parts.push('you asked for this provider');
  else {
    const strengths: string[] = [`skill ${b?.quality.toFixed(1) ?? '?'}/10`, `~$${top.estCostUsd.toFixed(4)}`];
    if (b && b.latencyPenalty > 0.3) strengths.push(`~${b.latencySec.toFixed(1)}s`);
    parts.push(strengths.join(', '));
  }
  const runner = candidates.find((x) => x.model.provider !== top.model.provider) ?? candidates[1];
  if (runner && b && runner.breakdown && !(b.bonus > 0)) {
    const rb = runner.breakdown;
    const whyNot: string[] = [];
    if (rb.quality < b.quality - 0.25) whyNot.push('weaker at this');
    if (runner.estCostUsd > top.estCostUsd * 1.25) whyNot.push(`${(runner.estCostUsd / Math.max(top.estCostUsd, 1e-9)).toFixed(1)}× the cost`);
    else if (runner.estCostUsd < top.estCostUsd * 0.8 && rb.quality < b.quality) whyNot.push('cheaper but less capable');
    if (rb.latencyPenalty > b.latencyPenalty + 0.3) whyNot.push('slower');
    if (rb.budgetUsed > 0.5) whyNot.push(`its budget is ${(rb.budgetUsed * 100).toFixed(0)}% used`);
    if (whyNot.length) parts.push(`over ${runner.model.label}: ${whyNot.join(', ')}`);
  }
  if (b && b.budgetUsed > 0.5) parts.push(`note: ${PROVIDER_LABEL[top.model.provider]} budget ${(b.budgetUsed * 100).toFixed(0)}% used`);
  const parked = [...new Set(skipped.filter((s) => s.why !== 'no API key' && s.why !== 'no vision').map((s) => s.why.split(':')[0]))];
  if (parked.length) parts.push(`skipped some models (${parked.join(', ')})`);
  return parts.join(' — ');
}
