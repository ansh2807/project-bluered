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

/**
 * In-context half of the bridge. Only strings cross between BlueRed and the skill: a host
 * object (function, promise, error, plain object) reachable from skill code would hand it
 * the host's Function constructor via `.constructor.constructor` and escape the sandbox.
 */
const SETUP = `(function (b, inputJson) {
  'use strict';
  const call = async (fn, ...args) => {
    let r;
    try { r = await fn(...args); } catch (e) { throw new Error(String(e)); }
    return String(r);
  };
  const api = Object.freeze({
    tool: async (name, args) => call(b.tool, String(name), JSON.stringify(args === undefined ? {} : args)),
    fetch: async (url, init) => JSON.parse(await call(b.fetch, String(url), JSON.stringify(init === undefined ? {} : init))),
    sleep: async (ms) => { await call(b.sleep, String(Number(ms) || 0)); },
    log: (...parts) => { b.log(parts.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); },
  });
  Object.defineProperty(globalThis, 'api', { value: api });
  Object.defineProperty(globalThis, 'input', { value: JSON.parse(inputJson) });
  Object.defineProperty(globalThis, 'console', { value: Object.freeze({ log: api.log, error: api.log, warn: api.log }) });
})`;

/** Run skill code: `async (input, api) => { <code> }` in a fresh context with no require/process. */
export async function runSkillCode(code: string, input: Record<string, unknown>, api: SkillApi, timeoutMs = 120_000): Promise<string> {
  const logs: string[] = [];
  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
  // Host side of the bridge: takes strings, returns strings (or throws plain strings).
  const bridge = Object.freeze({
    tool: async (name: string, argsJson: string) => {
      try { return String(await api.tool(name, JSON.parse(argsJson))); } catch (e) { throw errText(e); }
    },
    fetch: async (url: string, initJson: string) => {
      try {
        const init = JSON.parse(initJson) as RequestInit;
        const r = await api.fetch(url, { method: init.method, headers: init.headers, body: typeof init.body === 'string' ? init.body : undefined });
        return JSON.stringify({ status: Number(r.status), text: String(r.text) });
      } catch (e) { throw errText(e); }
    },
    sleep: (ms: string) => new Promise<string>((r) => setTimeout(() => r(''), Math.min(Math.max(Number(ms) || 0, 0), 60_000))),
    log: (line: string) => { logs.push(String(line).slice(0, 2000)); api.log(String(line)); },
  });
  const ctx = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  (vm.runInContext(SETUP, ctx) as (b: unknown, i: string) => void)(bridge, JSON.stringify(input ?? {}));
  const script = new vm.Script(`(async () => {
  const r = await (async () => {\n${code}\n})();
  return r === undefined ? '' : typeof r === 'string' ? r : JSON.stringify(r);
})()`, { filename: 'skill.js' });
  const run = script.runInContext(ctx, { timeout: 2000 }) as Promise<string>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([run, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`Skill timed out after ${timeoutMs / 1000}s`)), timeoutMs); })])
    .catch((e) => { throw e instanceof Error ? e : new Error(String(e)); })
    .finally(() => clearTimeout(timer));
  const out = String(result ?? '');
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
