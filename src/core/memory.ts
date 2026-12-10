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

const STOP = new Set(('a an the my me i is are was were of to in on at for and or with about what whats who whos where when which how do does did ' +
  'you your our his her their its this that these those tell know remember find search any some number phone email').split(' '));

/** Lower-case word tokens (Unicode letters/digits), without filler words unless that is all there is. */
export function tokens(s: string): string[] {
  const all = norm(s).replace(/['’]s\b/g, '').split(/[^\p{L}\p{N}@.+]+/u).map((w) => w.replace(/^[.+]+|[.+]+$/g, '')).filter(Boolean);
  const kept = all.filter((w) => !STOP.has(w));
  return kept.length ? kept : all;
}

/** Edit distance ≤ 1 (one typo / mis-heard letter), cheap check. */
function nearlyEqual(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 4) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** Relevance of one memory to a query. 0 = unrelated. */
export function scoreItem(i: MemoryItem, query: string): number {
  const words = tokens(query);
  if (!words.length) return 0;
  const name = norm(i.name), nameToks = tokens(i.name), details = norm(i.details), detailToks = tokens(i.details);
  let score = 0, hits = 0;
  for (const w of words) {
    let s = 0;
    const digits = w.replace(/\D/g, '');
    if (nameToks.includes(w)) s = 6;
    else if (w.length >= 3 && nameToks.some((t) => t.startsWith(w))) s = 4;
    else if (name.includes(w)) s = 3;
    else if (nameToks.some((t) => nearlyEqual(t, w))) s = 2.5;
    else if (detailToks.includes(w)) s = 2;
    else if (w.length >= 3 && (details.includes(w) || detailToks.some((t) => nearlyEqual(t, w)))) s = 1;
    if (digits.length >= 4 && i.phone?.includes(digits)) s = Math.max(s, 5);
    if (w.includes('@') || w.length >= 4) if (i.email && norm(i.email).includes(w)) s = Math.max(s, 4);
    if (s) hits++;
    score += s;
  }
  if (!score) return 0;
  if (words.length > 1 && name.includes(words.join(' '))) score += 5;
  return score + (hits / words.length) * 2;
}

/** Facts worth remembering that the user stated outright, found without a model call. */
export interface ExtractedFact { kind: MemoryKind; name: string; details?: string; phone?: string; email?: string }
const NAME = "([A-Z][\\p{L}'-]+(?: [A-Z][\\p{L}'-]+)?)";
const PRONOUN = /^(my|his|her|our|their|your|the|this|that)\b/i;
export function extractFacts(text: string): ExtractedFact[] {
  const t = text.trim();
  if (!t || /\?\s*$/.test(t) || t.length > 600) return [];
  const out: ExtractedFact[] = [];
  const re = (src: string, flags = 'u') => new RegExp(src, flags);
  let m: RegExpMatchArray | null;
  if ((m = t.match(re(`\\b[Mm]y name is ${NAME}`)) ?? t.match(re(`\\b(?:[Cc]all me) ${NAME}`))))
    out.push({ kind: 'fact', name: "User's name", details: m[1].replace(/'s$/, '') });
  if ((m = t.match(/\b(?:[Ii] live in|[Ii]'m based in|[Ii] am based in|[Ii] stay in)\s+([A-Z][\p{L} .'-]{1,40}?)(?:[.,!;]|$)/u)))
    out.push({ kind: 'fact', name: 'Home city', details: m[1].trim() });
  if ((m = t.match(re(`\\b[Mm]y ([a-z]+(?: [a-z]+)?)(?:'s)? (?:name is|is called|is) ${NAME}(?=[\\s.,!;]|$)`)))) {
    const rel = m[1];
    if (/^(wife|husband|son|daughter|mother|mom|mum|father|dad|brother|sister|boss|manager|friend|best friend|partner|girlfriend|boyfriend|colleague|doctor|landlord|teacher|cousin|uncle|aunt|grandma|grandpa|grandmother|grandfather|assistant|accountant)$/.test(rel))
      out.push({ kind: 'person', name: m[2].replace(/'s$/, ''), details: `the user's ${rel}` });
  }
  for (const pm of t.matchAll(re(`${NAME}(?:'s)? (?:phone number|number|phone|mobile(?: number)?) is (\\+?[\\d][\\d\\s()-]{6,}\\d)`, 'gu')))
    if (!PRONOUN.test(pm[1])) out.push({ kind: 'person', name: pm[1].replace(/'s$/, ''), phone: pm[2] });
  for (const em of t.matchAll(re(`${NAME}(?:'s)? email(?: address)? is ([^\\s@]+@[^\\s@]+\\.[a-z]{2,})`, 'giu')))
    if (/^[A-Z]/.test(em[1]) && !PRONOUN.test(em[1])) out.push({ kind: 'person', name: em[1].replace(/'s$/, ''), email: em[2] });
  if ((m = t.match(/\bi(?: really)? (prefer|love|like|hate|dislike|don't like|do not like)\s+(.{3,80}?)(?:[.!;]|$)/i)) && !/\b(to know|it when you|that you)\b/i.test(m[2]))
    out.push({ kind: 'preference', name: m[2].split(/\s+/).slice(0, 4).join(' '), details: `${/hate|dislike|n't|not/.test(m[1]) ? 'dislikes' : m[1] === 'prefer' ? 'prefers' : 'likes'} ${m[2]}` });
  if ((m = t.match(/\bi(?:'m| am) allergic to\s+(.{2,60}?)(?:[.!;,]|$)/i))) out.push({ kind: 'fact', name: 'Allergies', details: `allergic to ${m[1]}` });
  if ((m = t.match(/\bremember (?:that )?(.{6,240}?)[.!]?$/i)) && !out.length)
    out.push({ kind: 'fact', name: m[1].split(/\s+/).slice(0, 5).join(' '), details: m[1] });
  return out;
}

const MAX_DETAILS = 1200;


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

  /** Merge a new detail into "a; b; c" without repeats; a more complete version replaces the old one. */
  private static mergeDetails(old: string, add: string): string {
    const parts = old.split(/;\s*/).map((p) => p.trim()).filter(Boolean);
    const n = norm(add).replace(/[.!]+$/, '');
    if (!n || parts.some((p) => norm(p).replace(/[.!]+$/, '').includes(n))) return old;
    const kept = parts.filter((p) => !n.includes(norm(p).replace(/[.!]+$/, '')));
    kept.push(add.trim());
    let out = kept.join('; ');
    while (out.length > MAX_DETAILS && kept.length > 1) { kept.shift(); out = kept.join('; '); }
    return out.slice(-MAX_DETAILS);
  }

  /** Create or merge by kind + name (or, for people, a matching phone/email). Repeated details are not duplicated. */
  upsert(kind: MemoryKind, name: string, f: { details?: string; phone?: string; email?: string }): MemoryItem {
    if (!name?.trim()) throw new Error('A memory needs a name.');
    const phone = f.phone?.trim() ? normalizePhone(f.phone) : undefined;
    const email = f.email?.trim() ? f.email.trim().toLowerCase() : undefined;
    const existing = this.items.find((i) => i.kind === kind && norm(i.name) === norm(name))
      ?? (kind === 'person' ? this.items.find((i) => i.kind === 'person' && ((phone && i.phone === phone) || (email && i.email?.toLowerCase() === email))) : undefined);
    const details = f.details?.trim() ?? '';
    if (existing) {
      if (details) existing.details = MemoryStore.mergeDetails(existing.details, details);
      // Keep the fuller name when the same person is saved as "Alex" and later "Alex Sample".
      if (norm(name) !== norm(existing.name) && norm(name).startsWith(norm(existing.name))) existing.name = name.trim();
      if (phone) existing.phone = phone;
      if (f.email?.trim()) existing.email = f.email.trim();
      existing.updated = this.now();
      this.save();
      return existing;
    }
    const item: MemoryItem = {
      id: `m${this.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      kind, name: name.trim(), details,
      phone,
      email: f.email?.trim() || undefined,
      updated: this.now(),
    };
    this.items.push(item);
    this.save();
    return item;
  }

  /** Most relevant first (name > details, typo-tolerant, phone digits, emails), newer wins ties. Empty query = everything. */
  search(query: string, kind?: MemoryKind): MemoryItem[] {
    const pool = this.all().filter((i) => !kind || i.kind === kind);
    if (!tokens(query).length) return pool;
    return pool
      .map((i) => ({ i, score: scoreItem(i, query) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.i.updated - a.i.updated)
      .map((x) => x.i);
  }

  /** Save the facts the user stated outright in a message ("my wife's name is Sam"). Returns what was saved. */
  learnFrom(text: string): MemoryItem[] {
    return extractFacts(text).map((f) => this.upsert(f.kind, f.name, f));
  }

  /** Best person match for "message Alex" style requests. */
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

  /** Compact text for the system prompt, capped in size: memories relevant to `query` first, then newest. */
  promptSummary(maxChars = 2500, query = ''): string {
    const lines: string[] = [];
    let used = 0;
    const relevant = query ? this.search(query).slice(0, 8) : [];
    const order = [...relevant, ...this.all().filter((i) => !relevant.includes(i))];
    for (const i of order) {
      const extra = [i.phone && `phone ${i.phone}`, i.email && `email ${i.email}`].filter(Boolean).join(', ');
      const line = `- [${i.kind}] ${i.name}${i.details ? `: ${i.details}` : ''}${extra ? ` (${extra})` : ''}`;
      if (used + line.length > maxChars) continue; // a shorter later line may still fit
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }
}
