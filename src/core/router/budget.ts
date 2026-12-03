import type { ModelInfo, ProviderId, TaskCategory, Usage } from '../types.ts';

export interface UsageEntry {
  ts: number;
  provider: ProviderId;
  model: string;
  category: TaskCategory | 'transcribe';
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface LedgerData {
  month: string; // YYYY-MM
  spend: Record<ProviderId, number>;
  requests: number;
  recent: UsageEntry[];
}

export interface LedgerStore {
  load(): LedgerData | null;
  save(data: LedgerData): void;
}

const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const empty = (): LedgerData => ({ month: monthKey(), spend: { openai: 0, gemini: 0, anthropic: 0 }, requests: 0, recent: [] });

export function costOf(model: Pick<ModelInfo, 'inputPrice' | 'outputPrice'>, usage: Usage): number {
  return (usage.inputTokens * model.inputPrice + usage.outputTokens * model.outputPrice) / 1_000_000;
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

  record(entry: Omit<UsageEntry, 'ts'>) {
    this.rollover();
    this.data.spend[entry.provider] = (this.data.spend[entry.provider] ?? 0) + entry.costUsd;
    this.data.requests++;
    this.data.recent.unshift({ ...entry, ts: this.now().getTime() });
    this.data.recent.length = Math.min(this.data.recent.length, 200);
    this.store.save(this.data);
  }

  spent(p: ProviderId): number {
    this.rollover();
    return this.data.spend[p] ?? 0;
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
