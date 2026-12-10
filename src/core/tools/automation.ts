import { describeMacro } from '../macros.ts';
import { PERSONAS } from '../personas.ts';
import { describe, parseTime, type Recurrence } from '../scheduler.ts';
import { extractCode, runSkillCode, SKILL_WRITER_PROMPT, type SkillApi } from '../skills.ts';
import { safeFetch } from './safety.ts';
import { bool, clamp, num, str, type Tool, type ToolContext } from './types.ts';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Shared "when" parameters for anything schedulable. */
const WHEN = {
  minutes_from_now: { type: 'number', description: 'Run once, this many minutes from now' },
  at_iso: { type: 'string', description: 'Run once at this LOCAL date-time, e.g. 2026-12-04T18:00 (no timezone suffix). A bare date uses "time" or 09:00' },
  repeat: { type: 'string', enum: ['once', 'daily', 'weekdays', 'weekly', 'interval'], description: 'Default once' },
  time: { type: 'string', description: 'HH:MM (24h) or "6pm" for daily / weekdays / weekly' },
  weekday: { type: 'string', description: 'For weekly: monday … sunday' },
  every_minutes: { type: 'number', description: 'For interval repeats' },
};

function whenArgs(a: Record<string, any>) {
  const recurrence = (['once', 'daily', 'weekdays', 'weekly', 'interval'].includes(a.repeat) ? a.repeat : 'once') as Recurrence;
  let at: number | undefined;
  if (a.at_iso) {
    const iso = str(a.at_iso).trim();
    const dateOnly = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnly) {
      // new Date('2026-12-04') would be UTC midnight — use local time instead.
      const t = a.time ? parseTime(str(a.time)) : null;
      at = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), t?.h ?? 9, t?.m ?? 0).getTime();
    } else at = new Date(iso.replace(' ', 'T')).getTime();
  }
  else if (a.minutes_from_now !== undefined) at = Date.now() + num(a.minutes_from_now, 10) * 60_000;
  else if (recurrence === 'once' && a.time) {
    const t = parseTime(str(a.time));
    if (t) {
      const d = new Date();
      d.setHours(t.h, t.m, 0, 0);
      if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
      at = d.getTime();
    }
  }
  const time = a.time ? (() => { const t = parseTime(str(a.time)); return t ? `${String(t.h).padStart(2, '0')}:${String(t.m).padStart(2, '0')}` : undefined; })() : undefined;
  const weekday = a.weekday !== undefined ? DAYS.indexOf(str(a.weekday).toLowerCase()) : undefined;
  return { recurrence, at, time, weekday: weekday !== undefined && weekday >= 0 ? weekday : undefined, intervalMinutes: a.every_minutes ? num(a.every_minutes, 60) : undefined };
}

function skillApi(ctx: ToolContext, dry: boolean, calls: string[]): SkillApi {
  return {
    tool: async (name, args) => {
      calls.push(`${name} ${JSON.stringify(args ?? {})}`);
      if (dry) return `(dry run — ${name} not executed)`;
      return ctx.callTool(name, args ?? {});
    },
    fetch: async (url, init) => {
      if (dry) { calls.push(`fetch ${url}`); }
      // Same SSRF guard as fetch_webpage: skills only reach the public internet.
      const r = await safeFetch(ctx.host, url, { ...init, maxBytes: 200_000 });
      return { status: r.status, text: r.text };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: () => {},
  };
}

async function writeSkill(ctx: ToolContext, name: string, description: string, feedback?: { previous: string; issue: string }) {
  const toolList = ctx.allTools().map((t) => t.name).filter((n) => !/skill|plugin|macro/.test(n)).join(', ');
  const prompt = feedback
    ? `Fix this BlueRed skill "${name}" (${description}).\nCurrent body:\n\`\`\`js\n${feedback.previous}\n\`\`\`\nProblem reported by the user: ${feedback.issue}`
    : `Write a BlueRed skill called "${name}": ${description}`;
  const r = await ctx.runTask(prompt, { system: SKILL_WRITER_PROMPT(toolList), tools: [], category: 'coding', maxSteps: 1 });
  const code = extractCode(r.text);
  const params = (r.text.match(/PARAMS:\s*(.+)$/im)?.[1] ?? '').split(',').map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== 'none');
  if (!code || code.length < 10) throw new Error('The model did not return usable code.');
  return { code, params };
}

export const automationTools: Tool[] = [
  // ── reminders & scheduled actions ─────────────────────────
  {
    name: 'set_reminder',
    description: 'Remind the user (spoken + notification). One-off or recurring: e.g. "every Monday at 9".',
    parameters: { type: 'object', properties: { text: { type: 'string' }, ...WHEN }, required: ['text'] },
    async run(a, { scheduler }) {
      const w = whenArgs(a);
      const defaulted = w.at === undefined && w.recurrence === 'once';
      if (defaulted) w.at = Date.now() + 10 * 60_000;
      if (w.at !== undefined && !Number.isFinite(w.at)) return `I couldn't understand the time "${a.at_iso}". Use a format like 2026-12-04T18:00.`;
      const item = scheduler.add({ kind: 'reminder', text: str(a.text), ...w });
      return `Reminder set: ${describe(item)}${defaulted ? ' (no time was given, so I picked 10 minutes from now — say a time to change it)' : ''}`;
    },
  },
  {
    name: 'schedule_action',
    description: 'Schedule BlueRed to DO something later or on repeat, e.g. "at 6pm send Alex the report on WhatsApp", "every weekday at 9 check my unread email". The instruction runs as a full request at that time.',
    parameters: { type: 'object', properties: { instruction: { type: 'string', description: 'What to do, as the user would say it' }, ...WHEN }, required: ['instruction'] },
    async run(a, { scheduler }) {
      const item = scheduler.add({ kind: 'action', text: str(a.instruction), ...whenArgs(a) });
      return `Scheduled: ${describe(item)}. Anything that sends messages or changes files will still ask for approval when it runs.`;
    },
  },
  {
    name: 'schedule_briefing',
    description: 'Deliver the daily briefing automatically, e.g. every day at 08:00.',
    parameters: { type: 'object', properties: { time: { type: 'string' }, repeat: { type: 'string', enum: ['daily', 'weekdays'] } }, required: ['time'] },
    async run(a, { scheduler }) {
      const item = scheduler.add({ kind: 'briefing', text: 'Daily briefing', ...whenArgs({ ...a, repeat: a.repeat ?? 'daily' }) });
      return `Briefing scheduled: ${describe(item)}`;
    },
  },
  {
    name: 'list_scheduled',
    description: 'List reminders, scheduled actions, macros and briefings that are coming up.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { scheduler }) {
      const l = scheduler.list();
      return l.length ? l.map(describe).join('\n') : 'Nothing scheduled.';
    },
  },
  {
    name: 'list_reminders',
    description: 'List pending reminders.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { scheduler }) {
      const l = scheduler.list('reminder');
      return l.length ? l.map(describe).join('\n') : 'No reminders.';
    },
  },
  {
    name: 'cancel_scheduled',
    description: 'Cancel a reminder or scheduled item by id (from list_scheduled).',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async run(a, { scheduler }) {
      return scheduler.cancel(str(a.id)) ? 'Cancelled.' : 'Nothing with that id.';
    },
  },

  // ── macros ─────────────────────────────────────────────────
  {
    name: 'start_macro_recording',
    description: 'Start recording a macro. Every action BlueRed performs until stop_macro_recording is saved as a replayable macro.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(a, { macros }) {
      macros.startRecording(str(a.name));
      return `Recording macro "${a.name}". Tell me the steps one by one, then say "stop recording".`;
    },
  },
  {
    name: 'stop_macro_recording',
    description: 'Stop recording and save the macro.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { macros }) {
      const m = macros.stopRecording();
      return `Saved macro:\n${describeMacro(m)}`;
    },
  },
  {
    name: 'run_macro',
    description: 'Replay a saved macro step by step.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(a, ctx) {
      const m = ctx.macros.get(str(a.name));
      if (!m) return `No macro called "${a.name}".`;
      const out: string[] = [];
      for (const [i, s] of m.steps.entries()) {
        const r = await ctx.callTool(s.tool, s.args);
        out.push(`${i + 1}. ${s.tool}: ${r.split('\n')[0].slice(0, 120)}`);
        if (/^(Tool error|Unknown tool|The user declined)/.test(r)) { out.push('Stopped here.'); break; }
      }
      ctx.macros.markRun(m);
      return `Ran "${m.name}":\n${out.join('\n')}`;
    },
  },
  {
    name: 'list_macros',
    description: 'List saved macros with their steps.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { macros }) {
      const l = macros.list();
      return l.length ? l.map(describeMacro).join('\n\n') : 'No macros yet. Say "start recording a macro called …".';
    },
  },
  {
    name: 'delete_macro',
    description: 'Delete a macro.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(a, { macros }) { return macros.delete(str(a.name)) ? 'Deleted.' : 'No macro with that name.'; },
  },
  {
    name: 'duplicate_macro',
    description: 'Copy a macro under a new name.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, new_name: { type: 'string' } }, required: ['name', 'new_name'] },
    async run(a, { macros }) { return `Created:\n${describeMacro(macros.duplicate(str(a.name), str(a.new_name)))}`; },
  },
  {
    name: 'edit_macro_step',
    description: 'Change or remove one step of a macro (steps are numbered from 1). Pass args_json to change arguments.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, step: { type: 'number' }, remove: { type: 'boolean' }, args_json: { type: 'string', description: 'JSON object of arguments to change' } }, required: ['name', 'step'] },
    async run(a, { macros }) {
      let args: Record<string, unknown> | undefined;
      if (a.args_json) { try { args = JSON.parse(str(a.args_json)); } catch { return 'args_json is not valid JSON.'; } }
      return `Updated:\n${describeMacro(macros.editStep(str(a.name), Math.round(num(a.step, 0)), { remove: bool(a.remove), args }))}`;
    },
  },
  {
    name: 'schedule_macro',
    description: 'Run a macro at a time or on repeat.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, ...WHEN }, required: ['name'] },
    async run(a, { macros, scheduler }) {
      const m = macros.get(str(a.name));
      if (!m) return `No macro called "${a.name}".`;
      return `Scheduled: ${describe(scheduler.add({ kind: 'macro', text: m.name, ...whenArgs(a) }))}`;
    },
  },
  {
    name: 'export_macro',
    description: 'Save a macro to a .json file (default in the BlueRed folder) to share or back up.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' } }, required: ['name'] },
    async run(a, ctx) {
      const json = ctx.macros.exportJson(str(a.name));
      const p = str(a.path) || `Macros/${str(a.name).replace(/[^\w-]+/g, '_')}.json`;
      return ctx.callTool('write_text_file', { path: p, content: json });
    },
  },
  {
    name: 'import_macro',
    description: 'Import a macro from a .json file.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, ctx) {
      const text = await ctx.callTool('read_text_file', { path: str(a.path) });
      if (text.startsWith('Cannot read')) return text;
      return `Imported:\n${describeMacro(ctx.macros.importJson(text))}`;
    },
  },

  // ── skills & plugins ───────────────────────────────────────
  {
    name: 'compile_skill',
    description: 'Teach BlueRed a new reusable skill from a plain-language description. A coding model writes it, it gets a dry run, and it is saved so the user can run it by name later.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string', description: 'What the skill should do, in detail' } }, required: ['name', 'description'] },
    dangerous: true,
    confirmText: (a) => `Create a new skill "${a.name}"?\n\n${str(a.description).slice(0, 400)}\n\nBlueRed will write a small program that can use its own tools. Anything risky it does later still asks you first.`,
    async run(a, ctx) {
      const { code, params } = await writeSkill(ctx, str(a.name), str(a.description));
      const calls: string[] = [];
      let dry = '';
      try { dry = await runSkillCode(code, {}, skillApi(ctx, true, calls), 30_000); } catch (e: any) { dry = `dry run error: ${e.message}`; }
      const s = ctx.skills.upsert(str(a.name), str(a.description), code, params, 'created');
      return `Skill "${s.name}" saved (v${s.versions.length}). Parameters: ${params.join(', ') || 'none'}.\nDry run would call: ${calls.join('; ') || 'no tools'}\nDry run result: ${dry.slice(0, 300)}`;
    },
  },
  {
    name: 'run_skill',
    description: 'Run a learned skill by name.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, input_json: { type: 'string', description: 'JSON object of inputs, if the skill takes any' } }, required: ['name'] },
    async run(a, ctx) {
      const s = ctx.skills.get(str(a.name));
      if (!s) return `No skill called "${a.name}".`;
      let input = {};
      if (a.input_json) { try { input = JSON.parse(str(a.input_json)); } catch { return 'input_json is not valid JSON.'; } }
      const calls: string[] = [];
      const out = await runSkillCode(ctx.skills.current(s), input, skillApi(ctx, false, calls));
      ctx.skills.recordRun(s, out);
      return out;
    },
  },
  {
    name: 'dry_run_skill',
    description: 'Show what a skill would do without actually running any tools.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, input_json: { type: 'string' } }, required: ['name'] },
    async run(a, ctx) {
      const s = ctx.skills.get(str(a.name));
      if (!s) return `No skill called "${a.name}".`;
      const calls: string[] = [];
      let out: string;
      try { out = await runSkillCode(ctx.skills.current(s), a.input_json ? JSON.parse(str(a.input_json)) : {}, skillApi(ctx, true, calls), 30_000); } catch (e: any) { out = `error: ${e.message}`; }
      return `Would call:\n${calls.map((c) => `- ${c}`).join('\n') || '- nothing'}\nResult: ${out.slice(0, 500)}`;
    },
  },
  {
    name: 'correct_skill',
    description: 'Fix a skill that did the wrong thing. Describe what went wrong; a new version is written (the old one is kept for rollback).',
    parameters: { type: 'object', properties: { name: { type: 'string' }, problem: { type: 'string' } }, required: ['name', 'problem'] },
    dangerous: true,
    confirmText: (a) => `Rewrite the skill "${a.name}" to fix: ${str(a.problem).slice(0, 300)}?`,
    async run(a, ctx) {
      const s = ctx.skills.get(str(a.name));
      if (!s) return `No skill called "${a.name}".`;
      const { code, params } = await writeSkill(ctx, s.name, s.description, { previous: ctx.skills.current(s), issue: str(a.problem) });
      ctx.skills.upsert(s.name, s.description, code, params, `fix: ${str(a.problem).slice(0, 80)}`);
      return `Updated "${s.name}" to v${s.versions.length}. Say "roll back ${s.name}" if it got worse.`;
    },
  },
  {
    name: 'rollback_skill',
    description: 'Go back to the previous version of a skill.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(a, { skills }) { const s = skills.rollback(str(a.name)); return `"${s.name}" is back to v${s.versions.length}.`; },
  },
  {
    name: 'list_skills',
    description: 'List learned skills (optionally filtered by words).',
    parameters: { type: 'object', properties: { search: { type: 'string' } } },
    async run(a, { skills }) {
      const l = a.search ? skills.search(str(a.search)) : skills.list();
      return l.length ? l.map((s) => `${s.name} (v${s.versions.length}, run ${s.runs}×) — ${s.description}`).join('\n') : 'No skills yet. Say "learn a skill that …".';
    },
  },
  {
    name: 'inspect_skill',
    description: 'Show a skill\'s code and version history.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(a, { skills }) {
      const s = skills.get(str(a.name));
      if (!s) return `No skill called "${a.name}".`;
      return `${s.name} — ${s.description}\nVersions: ${s.versions.map((v, i) => `v${i + 1} ${new Date(v.at).toLocaleDateString('en-IN')} ${v.note}`).join(' · ')}\n\`\`\`js\n${skills.current(s)}\n\`\`\``;
    },
  },
  {
    name: 'delete_skill',
    description: 'Delete a learned skill.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(a, { skills }) { return skills.delete(str(a.name)) ? 'Deleted.' : 'No skill with that name.'; },
  },

  // ── personas ───────────────────────────────────────────────
  {
    name: 'switch_persona',
    description: `Switch BlueRed's personality and voice. Options: ${PERSONAS.map((p) => `${p.id} (${p.name})`).join(', ')}.`,
    parameters: { type: 'object', properties: { persona: { type: 'string', enum: PERSONAS.map((p) => p.id) } }, required: ['persona'] },
    async run(a, { personas }) { const p = personas.set(str(a.persona)); return `${p.greeting}`; },
  },
  {
    name: 'get_persona',
    description: 'Which personality is active.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { personas }) { const p = personas.active(); return `${p.name} is active. Others: ${PERSONAS.filter((x) => x.id !== p.id).map((x) => x.name).join(', ')}.`; },
  },

  // ── tasks ──────────────────────────────────────────────────
  {
    name: 'add_task',
    description: 'Add a to-do task, optionally in a project with a due date.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, project: { type: 'string' }, due: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['title'] },
    async run(a, { tasks }) { const t = tasks.add(str(a.title), str(a.project) || undefined, str(a.due) || undefined); return `Added "${t.title}" to ${t.project}${t.due ? `, due ${t.due}` : ''}.`; },
  },
  {
    name: 'list_tasks',
    description: 'Show open tasks, grouped by project.',
    parameters: { type: 'object', properties: { project: { type: 'string' } } },
    async run(a, { tasks }) { return a.project ? tasks.open(str(a.project)).map((t) => `- ${t.title}${t.due ? ` (due ${t.due})` : ''}`).join('\n') || 'No open tasks there.' : tasks.summary(); },
  },
  {
    name: 'complete_task',
    description: 'Mark a task done (by id or part of its title).',
    parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
    async run(a, { tasks }) { const t = tasks.complete(str(a.task)); return t ? `Done: ${t.title}.` : 'No open task matches that.'; },
  },
  {
    name: 'delete_task',
    description: 'Delete a task.',
    parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
    async run(a, { tasks }) { return tasks.remove(str(a.task)) ? 'Deleted.' : 'No task matches that.'; },
  },

  // ── parallel helpers ───────────────────────────────────────
  {
    name: 'delegate_parallel',
    description: 'Split independent sub-questions across parallel helper agents and combine the answers (e.g. compare 3 phones, summarise 4 pages at once). Each helper can search and read the web.',
    parameters: { type: 'object', properties: { tasks: { type: 'array', items: { type: 'string' }, description: '2–6 independent sub-tasks' } }, required: ['tasks'] },
    async run(a, ctx) {
      const list: string[] = (Array.isArray(a.tasks) ? a.tasks : []).map(String).slice(0, 6);
      if (list.length < 2) return 'Give at least two independent sub-tasks.';
      const web = ctx.allTools().filter((t) => t.name === 'web_search' || t.name === 'fetch_webpage');
      const results = await Promise.allSettled(list.map((t) =>
        ctx.runTask(t, { system: 'You are a focused helper agent. Answer the sub-task precisely and briefly, citing links you used.', tools: web, category: 'research', maxSteps: 8 })));
      return results.map((r, i) => `### ${i + 1}. ${list[i]}\n${r.status === 'fulfilled' ? r.value.text : `failed: ${(r.reason as Error)?.message}`}`).join('\n\n');
    },
  },
];

export const _test = { whenArgs, clamp };
