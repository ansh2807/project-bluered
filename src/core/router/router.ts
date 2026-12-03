import { PROVIDERS, type ModelInfo, type ProviderError, type ProviderId, type TaskCategory } from '../types.ts';
import type { BudgetLedger } from './budget.ts';
import type { Classification } from './classifier.ts';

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

export interface Candidate {
  model: ModelInfo;
  score: number;
  estCostUsd: number;
  reason: string;
}

export interface RouteResult {
  candidates: Candidate[];
  skipped: { model: string; why: string }[];
}

export interface ProviderHealth {
  provider: ProviderId;
  status: 'ok' | 'cooldown' | 'no_key' | 'budget_exhausted';
  detail?: string;
  until?: number;
  spentUsd: number;
  budgetUsd: number;
}

const OUT_TOKENS: Record<TaskCategory, number> = {
  chat: 300, quick_action: 150, coding: 2500, reasoning: 1500, vision: 400, long_context: 1200, creative: 800, research: 2000,
};
/** How much cost matters per category in balanced mode — cheap stuff should stay cheap. */
const COST_WEIGHT: Record<TaskCategory, number> = {
  chat: 1.3, quick_action: 1.5, coding: 0.8, reasoning: 0.8, vision: 1, long_context: 1, creative: 1, research: 0.8,
};
const MODE: Record<RoutingMode, { q: number; c: number }> = {
  quality: { q: 1, c: 0.25 },
  balanced: { q: 1, c: 1 },
  cheapest: { q: 0.6, c: 3 },
};
const SYSTEM_OVERHEAD_TOKENS = 2500; // system prompt + tool schemas

const COOLDOWN_MS: Record<string, number> = {
  credits: 6 * 3600_000,
  auth: 24 * 3600_000,
  rate_limit: 60_000,
  server: 30_000,
  network: 15_000,
  bad_request: 10 * 60_000, // usually a wrong/retired model id → park that model only
};

interface Cooldown { until: number; kind: string; message: string }

export class Router {
  private providerCooldown = new Map<ProviderId, Cooldown>();
  private modelCooldown = new Map<string, Cooldown>();

  constructor(
    private config: () => RouterConfig,
    private ledger: BudgetLedger,
    private now: () => number = Date.now,
  ) {}

  route(c: Classification, opts: { needsVision?: boolean } = {}): RouteResult {
    const cfg = this.config();
    const weights = MODE[cfg.mode];
    const skipped: RouteResult['skipped'] = [];
    const candidates: Candidate[] = [];
    const inTokens = c.estTokens + SYSTEM_OVERHEAD_TOKENS;
    const outTokens = OUT_TOKENS[c.category];

    for (const m of cfg.models) {
      const ps = cfg.providers[m.provider];
      const why = this.unavailable(m, ps);
      if (why) { skipped.push({ model: m.id, why }); continue; }
      if ((opts.needsVision || c.category === 'vision') && !m.vision) { skipped.push({ model: m.id, why: 'no vision' }); continue; }
      if (inTokens > m.contextWindow * 0.9) { skipped.push({ model: m.id, why: 'context too small' }); continue; }

      const pressure = ps.monthlyBudgetUsd > 0 ? this.ledger.spent(m.provider) / ps.monthlyBudgetUsd : 0;
      const estCostUsd = (inTokens * m.inputPrice + outTokens * m.outputPrice) / 1_000_000;
      let quality = m.skills[c.category] ?? m.skills.chat ?? 5;
      if (c.wantsPremium && m.tier === 'premium') quality += 1.5;

      let costPenalty = Math.log10(1 + estCostUsd * 1000);
      if (ps.freeTier) costPenalty *= 0.1;
      const pressurePenalty = pressure > 0.5 ? (pressure - 0.5) * 6 : 0;
      const bonus = (c.preferProvider === m.provider ? 5 : 0) + (cfg.pinnedModel === m.id ? 100 : 0);

      const score = weights.q * quality - weights.c * COST_WEIGHT[c.category] * (1 + 2 * pressure) * costPenalty - pressurePenalty + bonus;
      const reasonBits = [`${c.category}`, `skill ${quality.toFixed(1)}`, `~$${estCostUsd.toFixed(4)}`];
      if (pressure > 0.5) reasonBits.push(`budget ${(pressure * 100).toFixed(0)}% used`);
      if (bonus >= 100) reasonBits.push('pinned');
      else if (bonus) reasonBits.push('you asked for it');
      candidates.push({ model: m, score, estCostUsd, reason: reasonBits.join(' · ') });
    }

    candidates.sort((a, b) => b.score - a.score || a.estCostUsd - b.estCostUsd);
    return { candidates, skipped };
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
    const cd: Cooldown = { until: this.now() + (COOLDOWN_MS[err.kind] ?? 30_000), kind: err.kind, message: err.message.slice(0, 120) };
    if (err.kind === 'bad_request') this.modelCooldown.set(modelId, cd);
    else if (err.kind !== 'aborted') this.providerCooldown.set(err.provider, cd);
  }

  reportSuccess(provider: ProviderId, modelId: string) {
    this.providerCooldown.delete(provider);
    this.modelCooldown.delete(modelId);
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
      const base = { provider: p, spentUsd, budgetUsd: ps?.monthlyBudgetUsd ?? 0 };
      if (!ps?.enabled) return { ...base, status: 'no_key' as const };
      if (ps.monthlyBudgetUsd > 0 && spentUsd >= ps.monthlyBudgetUsd) return { ...base, status: 'budget_exhausted' as const };
      const cd = this.providerCooldown.get(p);
      if (cd && cd.until > t) return { ...base, status: 'cooldown' as const, detail: `${cd.kind}: ${cd.message}`, until: cd.until };
      return { ...base, status: 'ok' as const };
    });
  }
}
