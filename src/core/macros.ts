/**
 * Macros: teach by doing. Say "start recording a macro called morning", do the
 * task once by voice (every tool BlueRed runs is captured), say "stop" — the
 * steps become a named macro you can replay, edit, duplicate, schedule,
 * export or import.
 */

export interface MacroStep { tool: string; args: Record<string, unknown>; note?: string }
export interface Macro { name: string; steps: MacroStep[]; created: number; updated: number; runs: number }
export interface MacroPersistence { load(): Macro[]; save(m: Macro[]): void }

/** Tools that manage macros themselves are never captured into a macro. */
const NEVER_CAPTURE = /^(start_macro_recording|stop_macro_recording|run_macro|list_macros|delete_macro|edit_macro_step|duplicate_macro|schedule_macro|export_macro|import_macro|list_scheduled|list_jobs)$/;
const norm = (s: string) => s.trim().toLowerCase();

export class MacroStore {
  private macros: Macro[];
  private recording: { name: string; steps: MacroStep[] } | null = null;

  constructor(private store: MacroPersistence, private now: () => number = Date.now) {
    this.macros = store.load();
  }

  private save() {
    this.store.save(this.macros);
  }

  get isRecording(): string | null {
    return this.recording?.name ?? null;
  }

  startRecording(name: string) {
    if (!name.trim()) throw new Error('Give the macro a name.');
    this.recording = { name: name.trim(), steps: [] };
  }

  /** Called by the agent after every successful tool run. */
  capture(tool: string, args: Record<string, unknown>) {
    if (!this.recording || NEVER_CAPTURE.test(tool)) return;
    this.recording.steps.push({ tool, args: structuredClone(args) });
  }

  stopRecording(): Macro {
    if (!this.recording) throw new Error('No macro is being recorded.');
    const { name, steps } = this.recording;
    this.recording = null;
    if (!steps.length) throw new Error('Nothing was captured — the macro is empty, so I did not save it.');
    return this.put({ name, steps, created: this.now(), updated: this.now(), runs: 0 });
  }

  private put(m: Macro): Macro {
    this.macros = this.macros.filter((x) => norm(x.name) !== norm(m.name));
    this.macros.push(m);
    this.save();
    return m;
  }

  get(name: string): Macro | undefined {
    const n = norm(name);
    return this.macros.find((m) => norm(m.name) === n) ?? this.macros.find((m) => norm(m.name).includes(n));
  }

  list(): Macro[] {
    return [...this.macros].sort((a, b) => b.updated - a.updated);
  }

  delete(name: string): boolean {
    const m = this.get(name);
    if (!m) return false;
    this.macros = this.macros.filter((x) => x !== m);
    this.save();
    return true;
  }

  duplicate(name: string, newName: string): Macro {
    const m = this.get(name);
    if (!m) throw new Error(`No macro called "${name}".`);
    return this.put({ ...structuredClone(m), name: newName, created: this.now(), updated: this.now(), runs: 0 });
  }

  editStep(name: string, index: number, change: { args?: Record<string, unknown>; remove?: boolean; tool?: string }): Macro {
    const m = this.get(name);
    if (!m) throw new Error(`No macro called "${name}".`);
    if (index < 1 || index > m.steps.length) throw new Error(`Step ${index} does not exist (the macro has ${m.steps.length}).`);
    if (change.remove) m.steps.splice(index - 1, 1);
    else {
      if (change.tool) m.steps[index - 1].tool = change.tool;
      if (change.args) m.steps[index - 1].args = { ...m.steps[index - 1].args, ...change.args };
    }
    m.updated = this.now();
    this.save();
    return m;
  }

  markRun(m: Macro) {
    m.runs++;
    this.save();
  }

  importJson(json: string): Macro {
    const raw = JSON.parse(json);
    if (!raw?.name || !Array.isArray(raw.steps)) throw new Error('That file is not a BlueRed macro.');
    const steps: MacroStep[] = raw.steps
      .filter((s: any) => typeof s?.tool === 'string')
      .map((s: any) => ({ tool: s.tool, args: typeof s.args === 'object' && s.args ? s.args : {} }));
    return this.put({ name: String(raw.name), steps, created: this.now(), updated: this.now(), runs: 0 });
  }

  exportJson(name: string): string {
    const m = this.get(name);
    if (!m) throw new Error(`No macro called "${name}".`);
    return JSON.stringify({ name: m.name, steps: m.steps, exportedBy: 'BlueRed', version: 1 }, null, 2);
  }
}

export const describeMacro = (m: Macro) =>
  `${m.name} — ${m.steps.length} step${m.steps.length === 1 ? '' : 's'}, run ${m.runs}×\n` +
  m.steps.map((s, i) => `  ${i + 1}. ${s.tool} ${JSON.stringify(s.args)}`).join('\n');
