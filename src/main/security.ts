/**
 * Security helpers for the main process. Everything here is pure (no Electron
 * imports) so it can be unit-tested under plain Node.
 */
import path from 'node:path';

export const APP_ORIGIN = 'app://bluered';

/**
 * Baseline Content-Security-Policy sent as a response header for every HTML page
 * served from app://. Pages may tighten it further with their own <meta> CSP
 * (the browser enforces both). Keep this at least as permissive as the HUD needs:
 * inline styles, WASM for the wake-word engine, blob/mediastream for camera + recorder.
 */
export const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: mediastream:",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** PowerShell -EncodedCommand payload: base64 of the UTF-16LE script. Immune to command-line quoting bugs. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Windows' hard limit for a whole command line is 32 767 chars; leave room for the exe path and flags. */
export const MAX_ENCODED_COMMAND = 30_000;

/**
 * Prelude added to every PowerShell script we run: UTF-8 output (so non-English window
 * titles / file names survive) and no progress records (which otherwise leak CLIXML to stderr).
 */
export const PS_PRELUDE = "$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8\n";

/** Quote any string as a PowerShell single-quoted literal (the only escape inside '' is doubling the quote, including the Unicode “smart” variants PowerShell also treats as quotes). */
export function psQuote(value: string): string {
  return `'${String(value).replace(/['‘’‚‛]/g, (q) => q + q)}'`;
}

/**
 * Names used as environment variables for passing untrusted values into scripts.
 * Only simple identifiers are allowed so nothing can collide with PATH, COMSPEC, etc.
 */
export function safeEnvVars(env: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!/^BR_[A-Z0-9_]{1,40}$/.test(k)) throw new Error(`Refusing to set environment variable "${k}" (must look like BR_NAME).`);
    out[k] = String(v ?? '').replace(/\0/g, '');
  }
  return out;
}

/** Resolve `rel` inside `root`, or return null if it would escape (handles .., absolute paths, sibling-prefix tricks and Windows case-insensitivity). */
export function resolveInside(root: string, rel: string, p: typeof path = path): string | null {
  if (rel.includes('\0')) return null;
  const base = p.resolve(root);
  const full = p.resolve(base, rel.replace(/^[/\\]+/, ''));
  const relative = p.relative(base, full);
  if (relative === '') return full;
  if (relative.startsWith('..') || p.isAbsolute(relative)) return null;
  return full;
}

/** URLs we are willing to hand to the OS shell (shell.openExternal). Blocks file:, ms-msdt:, search-ms:, javascript:, etc. */
export function isSafeExternalUrl(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol === 'https:' || u.protocol === 'http:') return !!u.hostname && !u.username && !u.password;
  if (u.protocol === 'mailto:') return true;
  return false;
}

/** True when an IPC message comes from one of our own pages. */
export function isTrustedSender(frameUrl: string | undefined | null): boolean {
  if (!frameUrl) return false;
  try {
    const u = new URL(frameUrl);
    return u.protocol === 'app:' && u.host === 'bluered';
  } catch {
    return false;
  }
}

// ── IPC argument validation ───────────────────────────────────
export class IpcValidationError extends Error {}

export function asString(v: unknown, name: string, max = 100_000): string {
  if (typeof v !== 'string') throw new IpcValidationError(`${name} must be text.`);
  if (v.length > max) throw new IpcValidationError(`${name} is too long (max ${max} characters).`);
  return v;
}

export function asEnum<T extends string>(v: unknown, allowed: readonly T[], name: string): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw new IpcValidationError(`${name} must be one of ${allowed.join(', ')}.`);
  return v as T;
}

export function asBinary(v: unknown, name: string, maxBytes: number): Uint8Array {
  let u8: Uint8Array;
  if (v instanceof ArrayBuffer) u8 = new Uint8Array(v);
  else if (ArrayBuffer.isView(v)) u8 = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  else throw new IpcValidationError(`${name} must be binary data.`);
  if (u8.byteLength > maxBytes) throw new IpcValidationError(`${name} is too large.`);
  return u8;
}

const IMAGE_MIME = /^image\/(png|jpe?g|webp|gif)$/;

/** Images attached to a request: at most 6, each ≤ 8 MB of base64, known image types only. */
export function asImages(v: unknown): { mimeType: string; base64: string }[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new IpcValidationError('images must be a list.');
  if (v.length > 6) throw new IpcValidationError('At most 6 images per request.');
  return v.map((img, i) => {
    if (!img || typeof img !== 'object') throw new IpcValidationError(`image ${i + 1} is invalid.`);
    const { mimeType, base64 } = img as Record<string, unknown>;
    if (typeof mimeType !== 'string' || !IMAGE_MIME.test(mimeType)) throw new IpcValidationError(`image ${i + 1} has an unsupported type.`);
    if (typeof base64 !== 'string' || base64.length > 8 * 1024 * 1024 || !/^[A-Za-z0-9+/=\r\n]*$/.test(base64)) throw new IpcValidationError(`image ${i + 1} data is invalid.`);
    return { mimeType, base64 };
  });
}

export function asNumberArray(v: unknown, maxLen: number): number[] | undefined {
  if (!Array.isArray(v) || v.length === 0 || v.length > maxLen) return undefined;
  const out = v.map(Number);
  return out.every(Number.isFinite) ? out : undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const optStr = (v: unknown, max = 2000) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const optBool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);

/**
 * Keep only well-typed fields of a settings patch coming from the renderer.
 * Unknown keys are dropped; wrong types are dropped rather than coerced.
 */
export function sanitizeSettingsPatch(raw: unknown, providerIds: readonly string[], routingModes: readonly string[]): Record<string, unknown> {
  if (!isObj(raw)) throw new IpcValidationError('Settings must be an object.');
  const out: Record<string, unknown> = {};
  const s = optStr(raw.userName, 80); if (s !== undefined) out.userName = s;
  if (typeof raw.routingMode === 'string' && routingModes.includes(raw.routingMode)) out.routingMode = raw.routingMode;
  for (const k of ['voiceReplies', 'wakeWord', 'startWithWindows', 'phoneEnabled'] as const) {
    const b = optBool(raw[k]); if (b !== undefined) out[k] = b;
  }
  if (raw.pinnedModel === null || typeof raw.pinnedModel === 'string') out.pinnedModel = raw.pinnedModel === null ? null : raw.pinnedModel.slice(0, 200);
  const persona = optStr(raw.persona, 60); if (persona) out.persona = persona;
  if (raw.email === null) out.email = null;
  else if (isObj(raw.email)) {
    const e: Record<string, string> = {};
    for (const k of ['address', 'password', 'imapHost', 'smtpHost']) { const v = optStr(raw.email[k], 400); if (v !== undefined) e[k] = v; }
    out.email = e;
  }
  if (raw.youtube === null) out.youtube = null;
  else if (isObj(raw.youtube)) {
    const y: Record<string, unknown> = {};
    for (const k of ['clientId', 'clientSecret']) { const v = optStr(raw.youtube[k], 400); if (v !== undefined) y[k] = v; }
    const u = optBool(raw.youtube.unlink); if (u !== undefined) y.unlink = u;
    out.youtube = y;
  }
  if (isObj(raw.prefs)) {
    const prefs: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.prefs).slice(0, 100)) {
      if (/^[\w.-]{1,60}$/.test(k) && typeof v === 'string' && k !== 'approvedPlugins') prefs[k] = v.slice(0, 2000);
    }
    out.prefs = prefs;
  }
  if (isObj(raw.providers)) {
    const provs: Record<string, Record<string, unknown>> = {};
    for (const id of providerIds) {
      const p = raw.providers[id];
      if (!isObj(p)) continue;
      const o: Record<string, unknown> = {};
      const key = optStr(p.key, 500); if (key !== undefined) o.key = key;
      if (typeof p.monthlyBudgetUsd === 'number' && Number.isFinite(p.monthlyBudgetUsd)) o.monthlyBudgetUsd = Math.min(100_000, Math.max(0, p.monthlyBudgetUsd));
      const ft = optBool(p.freeTier); if (ft !== undefined) o.freeTier = ft;
      provs[id] = o;
    }
    out.providers = provs;
  }
  if (raw.models === null) out.models = null;
  else if (Array.isArray(raw.models)) {
    out.models = raw.models
      .filter((m): m is Record<string, unknown> => isObj(m) && typeof m.id === 'string' && typeof m.provider === 'string' && providerIds.includes(m.provider))
      .slice(0, 200);
  }
  return out;
}
