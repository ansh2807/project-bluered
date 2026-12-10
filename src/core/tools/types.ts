import type { ExpenseBook } from '../expenses.ts';
import type { Guardian } from '../guardian.ts';
import type { JobManager } from '../jobs.ts';
import type { MacroStore } from '../macros.ts';
import type { MemoryStore } from '../memory.ts';
import type { Persona } from '../personas.ts';
import type { Scheduler } from '../scheduler.ts';
import type { SkillStore } from '../skills.ts';
import type { TaskBoard } from '../tasks.ts';
import type { ImagePart, TaskCategory, ToolSpec } from '../types.ts';

/** Everything a tool may touch on the machine. Electron implements it; tests use a fake. */
export interface Host {
  platform: string;
  homeDir: string;
  /** BlueRed's own folder for notes, files it creates, etc. (~/BlueRed) */
  workDir: string;
  openExternal(url: string): Promise<void>;
  /** Returns '' on success or an error string. */
  openPath(path: string): Promise<string>;
  clipboardRead(): string | Promise<string>;
  clipboardWrite(text: string): void | Promise<void>;
  notify(title: string, body: string): void;
  speak(text: string): void;
  /** Ask the user to approve a risky action. */
  confirm(message: string): Promise<boolean>;
  captureScreen(): Promise<ImagePart>;
  /** Values are passed via environment variables, never spliced into the script. */
  powershell(script: string, env?: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number }>;
  /** Run a shell command in a folder (PowerShell on Windows, sh elsewhere). */
  run(command: string, cwd: string, timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number }>;
  fetch: typeof fetch;
  /** Move to Recycle Bin (reversible). */
  trash?(path: string): Promise<void>;
  reveal?(path: string): void;
  /** Render HTML to a PDF file. */
  htmlToPdf?(html: string, outPath: string): Promise<void>;
  /** Native mouse / keyboard / window control (persistent helper on Windows). */
  input?(cmd: InputCommand): Promise<string>;
  screenSize?(): { width: number; height: number };
}

export type InputCommand =
  | { op: 'move'; x: number; y: number; relative?: boolean }
  | { op: 'click'; x?: number; y?: number; button?: 'left' | 'right' | 'middle'; double?: boolean }
  | { op: 'scroll'; amount: number }
  | { op: 'keys'; combo: string }
  | { op: 'type'; text: string }
  | { op: 'window'; action: 'minimize' | 'maximize' | 'restore' | 'close' | 'focus'; title: string }
  | { op: 'windows' }
  | { op: 'wallpaper'; path: string }
  /** Master volume via Core Audio: level 0–100 and/or mute; replies "volume=NN[ muted]". */
  | { op: 'volume'; level?: number; mute?: boolean }
  | { op: 'getVolume' }
  | { op: 'foreground' };

/** Things that happen inside the BlueRed window (camera, recorder, whiteboard, HUD). */
export interface UiBridge {
  cameraFrames(count: number, purpose: string): Promise<ImagePart[]>;
  recorder(action: 'start' | 'pause' | 'resume' | 'stop' | 'status', opts?: { audio?: boolean }): Promise<string>;
  whiteboard(action: 'open' | 'draw' | 'clear' | 'save' | 'close', payload?: unknown): Promise<string>;
  hud(action: 'move' | 'show' | 'hide', position?: string): Promise<string>;
  setCommentary(on: boolean, style?: string): Promise<string>;
  clipboardHistory(): string[];
}

export interface PhoneBridge {
  status(): { enabled: boolean; paired: { id: string; name: string; online: boolean; lastSeen: number }[]; url?: string };
  send(kind: 'text' | 'link' | 'file', value: string, title?: string): Promise<string>;
  ring(): Promise<string>;
  pairingInfo(): Promise<string>;
  call?(number: string, label?: string): Promise<string>;
  sms?(number: string, body: string, label?: string): Promise<string>;
  torch?(on: boolean): Promise<string>;
  stopRing?(): Promise<string>;
  info?(): Promise<any>;
  sharedInbox?(limit?: number): { at: number; from: string; title?: string; text?: string; url?: string; file?: string }[];
}

export interface YouTubeBridge {
  configured(): boolean;
  stats(): Promise<string>;
  recentUploads(limit: number): Promise<string>;
  comments(videoId: string, limit: number): Promise<string[]>;
  upload(file: string, title: string, description: string, privacy: string, onProgress?: (p: number) => void): Promise<string>;
  connect(): Promise<string>;
  snapshot(): Promise<string>;
}

export interface Prefs {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export interface ToolContext {
  host: Host;
  /** One-off vision question routed through the model router (several images allowed). */
  askVision(question: string, image: ImagePart, more?: ImagePart[]): Promise<string>;
  scheduler: Scheduler;
  memory: MemoryStore;
  jobs: JobManager;
  mail: MailClient;
  macros: MacroStore;
  skills: SkillStore;
  tasks: TaskBoard;
  expenses: ExpenseBook;
  guardian: Guardian;
  personas: { active(): Persona; set(id: string): Persona };
  ui: UiBridge;
  phone: PhoneBridge;
  youtube: YouTubeBridge;
  prefs: Prefs;
  faces: import('../faces.ts').FaceStore;
  request: RequestInfo;
  /** Every tool currently available (built-in + skills + plugins). */
  allTools(): Tool[];
  /** Run a tool by name with the normal confirmation rules. */
  callTool(name: string, args: Record<string, unknown>): Promise<string>;
  /** Run a stateless sub-agent (used by background jobs). */
  runTask(prompt: string, opts: { system: string; tools: Tool[]; category: TaskCategory; maxSteps?: number; signal?: AbortSignal; onEvent?: (e: any) => void }): Promise<{ text: string; costUsd: number; label: string }>;
}

export interface MailSummary { uid: number; from: string; subject: string; date: string; unread: boolean; snippet: string }
export interface MailClient {
  configured(): boolean;
  list(opts: { unreadOnly?: boolean; limit?: number; search?: string; days?: number }): Promise<MailSummary[]>;
  read(uid: number): Promise<{ from: string; to: string; subject: string; date: string; text: string }>;
  send(to: string, subject: string, body: string, opts?: { inReplyTo?: string; attachments?: string[] }): Promise<string>;
  /** Move everything in the Junk/Spam folder to Trash. */
  clearJunk?(): Promise<number>;
}

export interface Tool extends ToolSpec {
  /** Needs explicit user approval before running. */
  dangerous?: boolean;
  /** Human-readable confirmation prompt for dangerous tools. */
  confirmText?(args: Record<string, any>): string;
  run(args: Record<string, any>, ctx: ToolContext): Promise<string>;
}

export const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : v == null ? fallback : String(v));
export const num = (v: unknown, fallback: number): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : fallback;
};
export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
export const bool = (v: unknown) => v === true || v === 'true' || v === 1 || v === 'yes';

/** Per-request facts the agent knows (voice profile of this utterance, guest mode). */
export interface RequestInfo { voiceProfile?: number[]; guest: boolean; fromPhone?: boolean }
