/**
 * People BlueRed has been introduced to. Like the original approach that worked
 * reliably in practice, recognition is done by the vision model: a few reference
 * photos per person are stored locally, and "who is this?" sends the live frame
 * plus the references to the best vision model and asks for a match.
 */
import type { ImagePart } from './types.ts';

export interface KnownPerson { name: string; frames: ImagePart[]; added: number }
export interface FacePersistence { load(): KnownPerson[]; save(p: KnownPerson[]): void }

const norm = (s: string) => s.trim().toLowerCase();

export class FaceStore {
  private people: KnownPerson[];
  constructor(private store: FacePersistence, private now: () => number = Date.now) { this.people = store.load(); }
  private save() { this.store.save(this.people); }

  add(name: string, frames: ImagePart[]): KnownPerson {
    if (!frames.length) throw new Error('No camera frames were captured.');
    const ex = this.people.find((p) => norm(p.name) === norm(name));
    if (ex) {
      ex.frames = [...ex.frames, ...frames].slice(-6);
      this.save();
      return ex;
    }
    const p = { name: name.trim(), frames: frames.slice(0, 6), added: this.now() };
    this.people.push(p);
    this.save();
    return p;
  }

  list(): KnownPerson[] { return [...this.people]; }

  remove(name: string): boolean {
    const before = this.people.length;
    this.people = this.people.filter((p) => norm(p.name) !== norm(name));
    this.save();
    return this.people.length < before;
  }

  /** Builds the prompt + image list for one vision call: probe first, then up to 2 references per person. */
  identificationRequest(probe: ImagePart): { prompt: string; images: ImagePart[] } {
    const images: ImagePart[] = [probe];
    const lines: string[] = [];
    for (const p of this.people.slice(0, 8)) {
      const refs = p.frames.slice(-2);
      const idx = refs.map((r) => { images.push(r); return images.length; });
      lines.push(`- ${p.name}: reference image${idx.length > 1 ? 's' : ''} #${idx.join(', #')}`);
    }
    const prompt =
      'Image #1 is a live camera frame. The other images are reference photos of people the user has introduced:\n' +
      `${lines.join('\n')}\n` +
      'Is the main person in image #1 one of these people? Compare facial features only (not clothes or background). ' +
      'Reply on the first line with exactly "MATCH: <name>" or "MATCH: none", then one short sentence describing who you see.';
    return { prompt, images };
  }
}

export function parseMatch(reply: string, names: string[]): string | null {
  const m = reply.match(/MATCH:\s*([^\n]+)/i);
  if (!m) return null;
  const v = m[1].trim().replace(/[.*"]/g, '');
  if (/^none$/i.test(v)) return null;
  return names.find((n) => norm(n) === norm(v)) ?? names.find((n) => norm(v).includes(norm(n))) ?? null;
}
