/** Long-term memory: people, preferences, projects and facts that survive restarts. */

export type MemoryKind = 'person' | 'preference' | 'project' | 'fact';
export const MEMORY_KINDS: MemoryKind[] = ['person', 'preference', 'project', 'fact'];

export interface MemoryItem {
  id: string;
  kind: MemoryKind;
  name: string;
  details: string;
  phone?: string;
  email?: string;
  updated: number;
}

export interface MemoryPersistence { load(): MemoryItem[]; save(items: MemoryItem[]): void }

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** Indian numbers without a country code get +91; everything else keeps its own. */
export function normalizePhone(raw: string): string {
  let d = raw.replace(/[^\d+]/g, '');
  if (d.startsWith('+')) return d.slice(1);
  if (d.startsWith('00')) return d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  return d.length === 10 ? `91${d}` : d;
}

export class MemoryStore {
  private items: MemoryItem[];

  constructor(private store: MemoryPersistence, private now: () => number = Date.now) {
    this.items = store.load();
  }

  private save() {
    this.store.save(this.items);
  }

  all(): MemoryItem[] {
    return [...this.items].sort((a, b) => b.updated - a.updated);
  }

  /** Create or merge by kind + name. New details are appended unless already present. */
  upsert(kind: MemoryKind, name: string, f: { details?: string; phone?: string; email?: string }): MemoryItem {
    const existing = this.items.find((i) => i.kind === kind && norm(i.name) === norm(name));
    const details = f.details?.trim() ?? '';
    if (existing) {
      if (details && !norm(existing.details).includes(norm(details))) existing.details = existing.details ? `${existing.details}; ${details}` : details;
      if (f.phone) existing.phone = normalizePhone(f.phone);
      if (f.email) existing.email = f.email.trim();
      existing.updated = this.now();
      this.save();
      return existing;
    }
    const item: MemoryItem = {
      id: `m${this.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      kind, name: name.trim(), details,
      phone: f.phone ? normalizePhone(f.phone) : undefined,
      email: f.email?.trim() || undefined,
      updated: this.now(),
    };
    this.items.push(item);
    this.save();
    return item;
  }

  search(query: string, kind?: MemoryKind): MemoryItem[] {
    const words = norm(query).split(' ').filter(Boolean);
    return this.all()
      .filter((i) => !kind || i.kind === kind)
      .map((i) => {
        const hay = norm(`${i.name} ${i.details} ${i.email ?? ''} ${i.phone ?? ''}`);
        const score = words.reduce((s, w) => s + (norm(i.name) === w ? 5 : norm(i.name).includes(w) ? 3 : hay.includes(w) ? 1 : 0), 0);
        return { i, score };
      })
      .filter((x) => x.score > 0 || !words.length)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.i);
  }

  /** Best person match for "message Rohit" style requests. */
  findPerson(name: string): MemoryItem | undefined {
    const n = norm(name);
    const people = this.items.filter((i) => i.kind === 'person');
    return people.find((p) => norm(p.name) === n)
      ?? people.find((p) => norm(p.name).split(' ')[0] === n.split(' ')[0])
      ?? people.find((p) => norm(p.name).includes(n) || norm(p.details).includes(n));
  }

  remove(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    this.save();
    return this.items.length < before;
  }

  /** Compact text for the system prompt, newest first, capped in size. */
  promptSummary(maxChars = 2500): string {
    const lines: string[] = [];
    let used = 0;
    for (const i of this.all()) {
      const extra = [i.phone && `phone ${i.phone}`, i.email && `email ${i.email}`].filter(Boolean).join(', ');
      const line = `- [${i.kind}] ${i.name}${i.details ? `: ${i.details}` : ''}${extra ? ` (${extra})` : ''}`;
      if (used + line.length > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }
}
