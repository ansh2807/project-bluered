import type { ImagePart, TaskCategory, ToolSpec } from '../types.ts';
import type { MemoryStore } from '../memory.ts';
import type { JobManager } from '../jobs.ts';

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
}

export interface ToolContext {
  host: Host;
  /** One-off vision question routed through the model router. */
  askVision(question: string, image: ImagePart): Promise<string>;
  reminders: { add(atMs: number, text: string): string; list(): { id: string; at: number; text: string }[]; cancel(id: string): boolean };
  memory: MemoryStore;
  jobs: JobManager;
  mail: MailClient;
  /** Run a stateless sub-agent (used by background jobs). */
  runTask(prompt: string, opts: { system: string; tools: Tool[]; category: TaskCategory; maxSteps?: number; signal?: AbortSignal; onEvent?: (e: any) => void }): Promise<{ text: string; costUsd: number; label: string }>;
}

export interface MailSummary { uid: number; from: string; subject: string; date: string; unread: boolean; snippet: string }
export interface MailClient {
  configured(): boolean;
  list(opts: { unreadOnly?: boolean; limit?: number; search?: string }): Promise<MailSummary[]>;
  read(uid: number): Promise<{ from: string; to: string; subject: string; date: string; text: string }>;
  send(to: string, subject: string, body: string): Promise<string>;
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
