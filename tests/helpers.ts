// Shared fakes for tests: a full tool context with in-memory stores and a fake Windows host.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExpenseBook } from '../src/core/expenses.ts';
import { FaceStore } from '../src/core/faces.ts';
import { Guardian } from '../src/core/guardian.ts';
import { JobManager } from '../src/core/jobs.ts';
import { MacroStore } from '../src/core/macros.ts';
import { MemoryStore } from '../src/core/memory.ts';
import { getPersona, type Persona } from '../src/core/personas.ts';
import { Scheduler } from '../src/core/scheduler.ts';
import { SkillStore } from '../src/core/skills.ts';
import { TaskBoard } from '../src/core/tasks.ts';
import type { Host, MailClient, ToolContext } from '../src/core/tools/types.ts';

export const mem = <T>(init: T) => { let v = init; return { load: () => v, save: (x: T) => { v = x; } }; };
export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bluered-'));

export function fakeHost(workDir = tmp(), confirm = true) {
  const calls = { confirms: [] as string[], opened: [] as string[], ps: [] as string[], runs: [] as { cmd: string; cwd: string }[], input: [] as unknown[], spoken: [] as string[], notes: [] as string[] };
  const host: Host = {
    platform: 'win32', homeDir: workDir, workDir,
    openExternal: async (u) => { calls.opened.push(u); }, openPath: async (p) => { calls.opened.push(p); return ''; }, clipboardRead: () => '', clipboardWrite: () => {},
    notify: (t, b) => { calls.notes.push(`${t}: ${b}`); }, speak: (t) => { calls.spoken.push(t); },
    confirm: async (m) => { calls.confirms.push(m); return confirm; },
    captureScreen: async () => ({ mimeType: 'image/png', base64: 'AA==' }),
    powershell: async (s) => { calls.ps.push(s); return { stdout: 'sent ok', stderr: '', code: 0 }; },
    run: async (cmd, cwd) => { calls.runs.push({ cmd, cwd }); return { stdout: 'tests passed', stderr: '', code: 0 }; },
    fetch: globalThis.fetch,
    trash: async (p) => { fs.rmSync(p, { recursive: true, force: true }); },
    input: async (c) => { calls.input.push(c); return 'ok'; },
    screenSize: () => ({ width: 1920, height: 1080 }),
  };
  return { host, calls };
}

export function mailFake(): MailClient & { sent: string[] } {
  const sent: string[] = [];
  return { sent, configured: () => true, list: async () => [], read: async () => ({ from: '', to: '', subject: '', date: '', text: '' }), send: async (to) => { sent.push(to); return `Email sent to ${to}.`; } };
}

export const noMail: MailClient = { configured: () => false, list: async () => [], read: async () => { throw new Error('x'); }, send: async () => 'sent' };

/** Everything the agent needs in toolCtx, all in memory. */
export function baseCtx(host: Host, over: Partial<ToolContext> = {}) {
  let persona: Persona = getPersona('blue');
  return {
    host,
    scheduler: new Scheduler(mem([]), () => {}),
    memory: new MemoryStore(mem([])),
    jobs: new JobManager(mem([])),
    mail: noMail,
    macros: new MacroStore(mem([])),
    skills: new SkillStore(mem([])),
    tasks: new TaskBoard(mem([])),
    expenses: new ExpenseBook(mem([])),
    guardian: new Guardian(mem<import('../src/core/guardian.ts').GuardianState | null>(null)),
    faces: new FaceStore(mem([])),
    personas: { active: () => persona, set: (id: string) => (persona = getPersona(id)) },
    ui: {
      cameraFrames: async (n: number) => Array.from({ length: n }, () => ({ mimeType: 'image/jpeg', base64: 'AA==' })),
      recorder: async (a: string) => a, whiteboard: async (a: string) => `board ${a}`, hud: async (a: string) => a,
      setCommentary: async (on: boolean) => (on ? 'on' : 'off'), clipboardHistory: () => ['copied one', 'copied two'],
    },
    phone: { status: () => ({ enabled: false, paired: [] }), send: async () => 'sent', ring: async () => 'ringing', pairingInfo: async () => 'pair' },
    youtube: { configured: () => false, stats: async () => '', recentUploads: async () => '', comments: async () => [], upload: async () => '', connect: async () => '', snapshot: async () => '' },
    prefs: (() => { const m = new Map<string, string>(); return { get: (k: string) => m.get(k), set: (k: string, v: string) => void m.set(k, v) }; })(),
    ...over,
  };
}

/** A complete ToolContext for calling tools directly (no agent). */
export function ctxFor(host: Host, over: Partial<ToolContext> = {}): ToolContext {
  const b = baseCtx(host, over);
  const ctx: ToolContext = {
    ...b,
    request: { guest: false },
    askVision: async () => '',
    runTask: async () => ({ text: '', costUsd: 0, label: '' }),
    allTools: () => [],
    callTool: async (name) => `called ${name}`,
    ...over,
  } as ToolContext;
  return ctx;
}
