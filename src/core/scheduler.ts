/**
 * Reminders and scheduled actions, one-off or recurring.
 * "Remind me at 6", "every Monday at 9 remind me to invoice",
 * "at 6 pm send Alex the report" (a scheduled ACTION runs a full agent task),
 * "run my morning macro every weekday at 8", "brief me every day at 8".
 *
 * A 15-second tick loop (rather than long timers) survives sleep/hibernate
 * and fires anything that came due while the PC was off on the next launch.
 */

export type Recurrence = 'once' | 'daily' | 'weekdays' | 'weekly' | 'interval';
export type ScheduleKind = 'reminder' | 'action' | 'macro' | 'briefing';

export interface ScheduledItem {
  id: string;
  kind: ScheduleKind;
  /** Reminder text, action prompt, or macro name. */
  text: string;
  next: number;
  recurrence: Recurrence;
  /** HH:MM for daily / weekdays / weekly. */
  time?: string;
  /** 0 = Sunday … 6 = Saturday, for weekly. */
  weekday?: number;
  intervalMinutes?: number;
  created: number;
  lastRun?: number;
}

export interface SchedulePersistence { load(): ScheduledItem[]; save(items: ScheduledItem[]): void }
export type FireHandler = (item: ScheduledItem) => void | Promise<void>;

const pad = (n: number) => String(n).padStart(2, '0');

export function parseTime(t: string): { h: number; m: number } | null {
  const m = t.trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (m[3] === 'pm' && h < 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return { h, m: min };
}

/** Next occurrence strictly after `after`. */
export function nextOccurrence(item: Pick<ScheduledItem, 'recurrence' | 'time' | 'weekday' | 'intervalMinutes' | 'next'>, after: number): number | null {
  if (item.recurrence === 'once') return null;
  if (item.recurrence === 'interval') {
    const step = Math.max(1, item.intervalMinutes ?? 60) * 60_000;
    let n = item.next;
    while (n <= after) n += step;
    return n;
  }
  const tm = parseTime(item.time ?? '') ?? { h: new Date(item.next).getHours(), m: new Date(item.next).getMinutes() };
  const d = new Date(after);
  d.setSeconds(0, 0);
  d.setHours(tm.h, tm.m);
  for (let i = 0; i < 9; i++) {
    const cand = new Date(d.getTime());
    cand.setDate(d.getDate() + i);
    const ok =
      item.recurrence === 'daily' ||
      (item.recurrence === 'weekdays' && cand.getDay() >= 1 && cand.getDay() <= 5) ||
      (item.recurrence === 'weekly' && cand.getDay() === (item.weekday ?? 1));
    if (ok && cand.getTime() > after) return cand.getTime();
  }
  return null;
}

export function describe(item: ScheduledItem): string {
  const when = new Date(item.next).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const rec =
    item.recurrence === 'once' ? '' :
    item.recurrence === 'daily' ? ` (every day at ${item.time})` :
    item.recurrence === 'weekdays' ? ` (weekdays at ${item.time})` :
    item.recurrence === 'weekly' ? ` (every ${days[item.weekday ?? 1]} at ${item.time})` :
    ` (every ${item.intervalMinutes} min)`;
  return `${item.id} · ${item.kind} · next ${when}${rec} — ${item.text}`;
}

export class Scheduler {
  private items: ScheduledItem[];
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = new Set<string>();

  constructor(private store: SchedulePersistence, private fire: FireHandler, private now: () => number = Date.now) {
    this.items = store.load();
  }

  start(tickMs = 15_000) {
    this.tick();
    this.timer = setInterval(() => this.tick(), tickMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  private save() {
    this.store.save(this.items);
  }

  /** Fire everything due. Exposed for tests. */
  async tick() {
    const t = this.now();
    for (const item of [...this.items]) {
      if (item.next > t || this.running.has(item.id)) continue;
      this.running.add(item.id);
      const next = nextOccurrence(item, t);
      item.lastRun = t;
      if (next === null) this.items = this.items.filter((i) => i.id !== item.id);
      else item.next = next;
      this.save();
      try {
        await this.fire(item);
      } catch { /* a failing action must not stop the loop */ }
      this.running.delete(item.id);
    }
  }

  add(input: { kind: ScheduleKind; text: string; at?: number; recurrence?: Recurrence; time?: string; weekday?: number; intervalMinutes?: number }): ScheduledItem {
    const recurrence = input.recurrence ?? 'once';
    const t = this.now();
    let next = input.at ?? NaN;
    if (recurrence === 'interval') next = Number.isFinite(next) ? next : t + Math.max(1, input.intervalMinutes ?? 60) * 60_000;
    else if (recurrence !== 'once') {
      const tm = input.time ?? (Number.isFinite(next) ? `${pad(new Date(next).getHours())}:${pad(new Date(next).getMinutes())}` : '09:00');
      const probe = nextOccurrence({ recurrence, time: tm, weekday: input.weekday, next: t }, t - 1);
      if (probe === null) throw new Error('Could not work out when that should run.');
      next = probe;
      input.time = tm;
    }
    if (!Number.isFinite(next)) throw new Error('Tell me when: a time, a date or "in N minutes".');
    if (recurrence === 'once' && next <= t) throw new Error('That time has already passed.');
    const item: ScheduledItem = {
      id: `s${t.toString(36)}${Math.random().toString(36).slice(2, 4)}`,
      kind: input.kind, text: input.text.trim(), next, recurrence,
      time: input.time, weekday: input.weekday, intervalMinutes: input.intervalMinutes, created: t,
    };
    this.items.push(item);
    this.save();
    return item;
  }

  list(kind?: ScheduleKind): ScheduledItem[] {
    return this.items.filter((i) => !kind || i.kind === kind).sort((a, b) => a.next - b.next);
  }

  /** Items due between now and `untilMs` (for the briefing). */
  upcoming(untilMs: number): ScheduledItem[] {
    return this.list().filter((i) => i.next <= untilMs);
  }

  cancel(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    this.save();
    return this.items.length < before;
  }
}
