export interface Reminder { id: string; at: number; text: string }

export interface ReminderStore { load(): Reminder[]; save(list: Reminder[]): void }

/** Persisted reminders; survive restarts and fire on time (missed ones fire on next launch). */
export class Reminders {
  private list_: Reminder[];
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private store: ReminderStore, private fire: (r: Reminder) => void) {
    this.list_ = store.load();
    for (const r of this.list_) this.schedule(r);
  }

  private schedule(r: Reminder) {
    const delay = Math.max(0, r.at - Date.now());
    // setTimeout caps at ~24.8 days; re-arm for long reminders.
    const t = setTimeout(() => {
      if (r.at - Date.now() > 1000) return this.schedule(r);
      this.timers.delete(r.id);
      this.list_ = this.list_.filter((x) => x.id !== r.id);
      this.store.save(this.list_);
      this.fire(r);
    }, Math.min(delay, 2 ** 31 - 1));
    this.timers.set(r.id, t);
  }

  add(at: number, text: string): string {
    const r = { id: `r${Date.now().toString(36)}`, at, text };
    this.list_.push(r);
    this.store.save(this.list_);
    this.schedule(r);
    return r.id;
  }

  list(): Reminder[] {
    return [...this.list_].sort((a, b) => a.at - b.at);
  }

  cancel(id: string): boolean {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    const before = this.list_.length;
    this.list_ = this.list_.filter((r) => r.id !== id);
    this.store.save(this.list_);
    return this.list_.length < before;
  }

  dispose() {
    for (const t of this.timers.values()) clearTimeout(t);
  }
}
