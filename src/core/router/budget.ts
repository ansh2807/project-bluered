import type { ModelInfo, ProviderId, TaskCategory, Usage } from '../types.ts';

export interface UsageEntry {
  ts: number;
  provider: ProviderId;
  model: string;
  category: TaskCategory | 'transcribe' | 'summary';
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Prompt tokens served from cache (subset of inputTokens). */
  cachedInputTokens?: number;
  /** Prompt tokens written to cache (subset of inputTokens). */
  cacheWriteTokens?: number;
}

export interface LedgerData {
  month: string; // YYYY-MM
  spend: Record<ProviderId, number>;
  requests: number;
  recent: UsageEntry[];
  /** Money prompt caching saved this month versus paying full input price. */
  cacheSavingsUsd?: number;
  /** Prompt tokens served from cache this month. */
  cachedTokens?: number;
}

export interface LedgerStore {
  load(): LedgerData | null;
  save(data: LedgerData): void;
}

const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const empty = (): LedgerData => ({ month: monthKey(), spend: { openai: 0, gemini: 0, anthropic: 0 }, requests: 0, recent: [], cacheSavingsUsd: 0, cachedTokens: 0 });

type PriceInfo = Pick<ModelInfo, 'inputPrice' | 'outputPrice'> & Partial<Pick<ModelInfo, 'cachedInputPrice' | 'cacheWritePrice' | 'longContext'>>;

/** Effective per-1M prices for a prompt of `promptTokens` (long-context tiers kick in past their threshold). */
export function pricesFor(model: PriceInfo, promptTokens: number) {
  const lc = model.longContext && promptTokens > model.longContext.threshold ? model.longContext : undefined;
  const input = lc?.inputPrice ?? model.inputPrice;
  const output = lc?.outputPrice ?? model.outputPrice;
  const cached = lc?.cachedInputPrice ?? (lc ? lc.inputPrice * 0.1 : model.cachedInputPrice ?? model.inputPrice * 0.1);
  // Write premium scales with the tier's input price.
  const write = model.cacheWritePrice !== undefined ? model.cacheWritePrice * (input / model.inputPrice || 1) : input;
  return { input, output, cached, write };
}

/**
 * USD cost of one call. `usage.inputTokens` counts every prompt token; cached reads and cache writes
 * (subsets of it) are billed at their own rates.
 */
export function costOf(model: PriceInfo, usage: Usage): number {
  const p = pricesFor(model, usage.inputTokens);
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const written = Math.min(usage.cacheWriteTokens ?? 0, usage.inputTokens - cached);
  const fresh = usage.inputTokens - cached - written;
  return (fresh * p.input + cached * p.cached + written * p.write + usage.outputTokens * p.output) / 1_000_000;
}

/** What caching saved on this call versus billing every prompt token at the normal input rate. */
export function cacheSavingsOf(model: PriceInfo, usage: Usage): number {
  const full = costOf(model, { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
  return Math.max(0, full - costOf(model, usage));
}

/** Tracks monthly spend per provider. Resets automatically when the month changes. */
export class BudgetLedger {
  private data: LedgerData;

  constructor(private store: LedgerStore, private now: () => Date = () => new Date()) {
    this.data = store.load() ?? empty();
    this.rollover();
  }

  private rollover() {
    const m = monthKey(this.now());
    if (this.data.month !== m) this.data = { ...empty(), month: m };
  }

  /** Record a call. Pass `savingsUsd` (see cacheSavingsOf) to track what prompt caching saved. */
  record(entry: Omit<UsageEntry, 'ts'>, savingsUsd = 0) {
    this.rollover();
    this.data.spend[entry.provider] = (this.data.spend[entry.provider] ?? 0) + entry.costUsd;
    this.data.requests++;
    this.data.cacheSavingsUsd = (this.data.cacheSavingsUsd ?? 0) + savingsUsd;
    this.data.cachedTokens = (this.data.cachedTokens ?? 0) + (entry.cachedInputTokens ?? 0);
    this.data.recent.unshift({ ...entry, ts: this.now().getTime() });
    this.data.recent.length = Math.min(this.data.recent.length, 200);
    this.store.save(this.data);
  }

  spent(p: ProviderId): number {
    this.rollover();
    return this.data.spend[p] ?? 0;
  }

  /** Total spend across providers this month. */
  totalSpent(): number {
    this.rollover();
    return Object.values(this.data.spend).reduce((a, b) => a + (b ?? 0), 0);
  }

  snapshot(): LedgerData {
    this.rollover();
    return structuredClone(this.data);
  }
}

export const memoryStore = (initial: LedgerData | null = null): LedgerStore => {
  let d = initial;
  return { load: () => d, save: (x) => { d = structuredClone(x); } };
};
