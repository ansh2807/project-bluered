/**
 * Small rotating log file in userData/logs. main.log grows to `maxBytes`, then
 * shifts to main.1.log … main.N.log (oldest dropped). No Electron imports, so
 * the rotation logic is unit-tested with a fake filesystem.
 */
import nodeFs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** The subset of node:fs the logger needs (lets tests inject an in-memory fs). */
export interface LogFs {
  existsSync(p: string): boolean;
  statSync(p: string): { size: number };
  renameSync(a: string, b: string): void;
  rmSync(p: string, o?: { force?: boolean }): void;
  appendFileSync(p: string, data: string): void;
  mkdirSync(p: string, o?: { recursive?: boolean }): unknown;
}

export interface LoggerOptions { dir: string; name?: string; maxBytes?: number; keep?: number; fs?: LogFs; now?: () => Date; echo?: boolean }

/** Rotation plan: file paths to move, newest first, given how many old files to keep. */
export function rotationMoves(base: string, keep: number): [string, string][] {
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const nth = (i: number) => (i === 0 ? base : `${stem}.${i}${ext}`);
  const moves: [string, string][] = [];
  for (let i = keep - 1; i >= 0; i--) moves.push([nth(i), nth(i + 1)]);
  return moves;
}

/** Shift main.log → main.1.log … when it has reached maxBytes. Returns true if it rotated. */
export function rotateIfNeeded(fs: LogFs, file: string, maxBytes: number, keep: number): boolean {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return false; }
  if (size < maxBytes) return false;
  const moves = rotationMoves(file, keep);
  if (keep > 0) fs.rmSync(moves[0][1], { force: true });
  for (const [from, to] of moves) if (fs.existsSync(from)) fs.renameSync(from, to);
  if (keep === 0) fs.rmSync(file, { force: true });
  return true;
}

/** Turn anything thrown into a single readable string (stack included). */
export function formatError(e: unknown): string {
  if (e instanceof Error) return e.stack || `${e.name}: ${e.message}`;
  if (typeof e === 'string') return e;
  try { return JSON.stringify(e); } catch { return String(e); }
}

/** Remove things that look like API keys / bearer tokens before they reach disk. */
export function redact(s: string): string {
  return s
    .replace(/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,})/g, (m) => `${m.slice(0, 6)}…[redacted]`)
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza…[redacted]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, '$1[redacted]')
    .replace(/(["']?(?:password|pass|api[_-]?key|token|secret)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[redacted]');
}

export class Logger {
  readonly file: string;
  private fs: LogFs;
  private maxBytes: number;
  private keep: number;
  private now: () => Date;
  private echo: boolean;
  private writes = 0;

  constructor(o: LoggerOptions) {
    this.fs = o.fs ?? nodeFs;
    this.file = path.join(o.dir, o.name ?? 'main.log');
    this.maxBytes = o.maxBytes ?? 1024 * 1024;
    this.keep = o.keep ?? 3;
    this.now = o.now ?? (() => new Date());
    this.echo = o.echo ?? false;
    try { this.fs.mkdirSync(o.dir, { recursive: true }); } catch { /* best effort */ }
  }

  log(level: LogLevel, ...parts: unknown[]) {
    const msg = parts.map((p) => (typeof p === 'string' ? p : formatError(p))).join(' ');
    const line = `${this.now().toISOString()} [${level.toUpperCase()}] ${redact(msg)}\n`;
    try {
      // Checking size on every write is cheap, but every 20 writes is plenty.
      if (this.writes++ % 20 === 0) rotateIfNeeded(this.fs, this.file, this.maxBytes, this.keep);
      this.fs.appendFileSync(this.file, line);
    } catch { /* never let logging crash the app */ }
    if (this.echo) (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line.trimEnd());
  }

  debug(...p: unknown[]) { this.log('debug', ...p); }
  info(...p: unknown[]) { this.log('info', ...p); }
  warn(...p: unknown[]) { this.log('warn', ...p); }
  error(...p: unknown[]) { this.log('error', ...p); }
}
