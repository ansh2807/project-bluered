/**
 * Skills: BlueRed writes its own small programs.
 *
 * "Learn a skill that checks the price of gold every morning and tells me if it
 * dropped" → the coding model writes an async JavaScript function that may only
 * call BlueRed's own tools (plus fetch / sleep / log). It runs in an isolated VM
 * context with a time limit, gets a dry run first, keeps every version so a bad
 * correction can be rolled back, and becomes callable by name.
 *
 * Plugins are hand-written .js files dropped into ~/BlueRed/plugins that export
 * { name, description, parameters, run(args, api) } — loaded only after approval.
 */
import vm from 'node:vm';

export interface SkillVersion { code: string; at: number; note: string }
export interface Skill { name: string; description: string; params: string[]; versions: SkillVersion[]; created: number; runs: number; lastResult?: string }
export interface SkillPersistence { load(): Skill[]; save(s: Skill[]): void }

export interface SkillApi {
  tool(name: string, args?: Record<string, unknown>): Promise<string>;
  fetch(url: string, init?: RequestInit): Promise<{ status: number; text: string }>;
  sleep(ms: number): Promise<void>;
  log(...parts: unknown[]): void;
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '-');

/** Pull the function body out of a model reply (handles ``` fences and full function wrappers). */
export function extractCode(reply: string): string {
  const fence = reply.match(/```(?:js|javascript|ts)?\s*\n([\s\S]*?)```/i);
  let code = (fence ? fence[1] : reply).trim();
  const wrapped = code.match(/^(?:export\s+)?(?:default\s+)?async\s+function\s*\w*\s*\(\s*\w*\s*,?\s*\w*\s*\)\s*\{([\s\S]*)\}\s*;?$/);
  if (wrapped) code = wrapped[1].trim();
  return code;
}

/** Run skill code: `async (input, api) => { <code> }` in a fresh context with no require/process. */
export async function runSkillCode(code: string, input: Record<string, unknown>, api: SkillApi, timeoutMs = 120_000): Promise<string> {
  const logs: string[] = [];
  const safeApi: SkillApi = {
    tool: (n, a) => api.tool(String(n), a ?? {}),
    fetch: (u, i) => api.fetch(String(u), i),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(Number(ms) || 0, 60_000))),
    log: (...p) => { logs.push(p.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); api.log(...p); },
  };
  const ctx = vm.createContext({ input: structuredClone(input), api: safeApi, JSON, Math, Date, String, Number, Array, Object, RegExp, Promise, console: { log: safeApi.log } }, { codeGeneration: { strings: false, wasm: false } });
  const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: 'skill.js' });
  const run = script.runInContext(ctx, { timeout: 2000 }) as Promise<unknown>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([run, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`Skill timed out after ${timeoutMs / 1000}s`)), timeoutMs); })]).finally(() => clearTimeout(timer));
  const out = result === undefined ? '' : typeof result === 'string' ? result : JSON.stringify(result);
  return [out, logs.length ? `\n[log]\n${logs.slice(-20).join('\n')}` : ''].join('').trim() || 'Done.';
}

export const SKILL_WRITER_PROMPT = (toolList: string) => `You write BlueRed skills: the BODY of an async JavaScript function.
Available inside the body:
- input: object with the skill's parameters
- await api.tool(name, args) → string — call any BlueRed tool. Tools: ${toolList}
- await api.fetch(url, {method, headers, body}) → { status, text }
- await api.sleep(ms), api.log(...)
Rules: no require/import/process/eval. Plain modern JS. Handle errors with try/catch and return a short human-readable string that summarises the result.
Reply with ONLY the function body inside one \`\`\`js code block, then on the last line: PARAMS: comma-separated input parameter names (or none).`;

export class SkillStore {
  private skills: Skill[];
  constructor(private store: SkillPersistence, private now: () => number = Date.now) { this.skills = store.load(); }
  private save() { this.store.save(this.skills); }

  get(name: string): Skill | undefined {
    const n = norm(name);
    return this.skills.find((s) => norm(s.name) === n) ?? this.skills.find((s) => norm(s.name).includes(n));
  }

  list(): Skill[] { return [...this.skills].sort((a, b) => b.created - a.created); }

  search(q: string): Skill[] {
    const w = q.toLowerCase().split(/\s+/).filter(Boolean);
    return this.skills.filter((s) => w.every((x) => `${s.name} ${s.description}`.toLowerCase().includes(x)));
  }

  upsert(name: string, description: string, code: string, params: string[], note: string): Skill {
    const ex = this.get(name);
    if (ex && norm(ex.name) === norm(name)) {
      ex.versions.push({ code, at: this.now(), note });
      ex.description = description || ex.description;
      ex.params = params.length ? params : ex.params;
      this.save();
      return ex;
    }
    const s: Skill = { name: name.trim(), description, params, versions: [{ code, at: this.now(), note }], created: this.now(), runs: 0 };
    this.skills.push(s);
    this.save();
    return s;
  }

  current(s: Skill): string { return s.versions[s.versions.length - 1].code; }

  rollback(name: string): Skill {
    const s = this.get(name);
    if (!s) throw new Error(`No skill called "${name}".`);
    if (s.versions.length < 2) throw new Error('There is no earlier version to roll back to.');
    s.versions.pop();
    this.save();
    return s;
  }

  recordRun(s: Skill, result: string) {
    s.runs++;
    s.lastResult = result.slice(0, 500);
    this.save();
  }

  delete(name: string): boolean {
    const s = this.get(name);
    if (!s) return false;
    this.skills = this.skills.filter((x) => x !== s);
    this.save();
    return true;
  }
}
