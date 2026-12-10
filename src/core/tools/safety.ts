/**
 * Shared guards for tools: SSRF-safe fetching, size-limited reads, shell quoting
 * and "is this path somewhere risky?" checks. Everything here is pure or takes
 * its I/O as a parameter so it can be unit-tested without a network or a PC.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import type { Host } from './types.ts';

// ── network ──────────────────────────────────────────────────

/** True for loopback, private, link-local, CGNAT, multicast and other non-public addresses. */
export function isPrivateIp(ip: string): boolean {
  let s = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  // IPv4-mapped / compatible IPv6 (::ffff:127.0.0.1, ::ffff:7f00:1)
  const mapped = s.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  const mappedHex = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
    return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (isIP(s) === 4) {
    const [a, b] = s.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (isIP(s) === 6) {
    if (s === '::' || s === '::1') return true;
    const first = parseInt(s.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00 /* fc00::/7 unique local */ ||
      (first & 0xffc0) === 0xfe80 /* link-local */ || (first & 0xff00) === 0xff00 /* multicast */ ||
      s.startsWith('64:ff9b:') /* NAT64 can reach private v4 */ || s.startsWith('2002:') /* 6to4 */;
  }
  return false;
}

/** Legacy numeric host forms browsers and fetch accept: 2130706433, 0x7f000001, 0177.0.0.1. */
function numericHostToIp(host: string): string | null {
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    const n = Number(host);
    if (Number.isFinite(n) && n >= 0 && n <= 0xffffffff) return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  if (/^[0-9a-fx.]+$/i.test(host) && host.split('.').length === 4 && host.split('.').some((p) => /^0[0-7]+$|^0x/i.test(p))) {
    const parts = host.split('.').map((p) => (/^0x/i.test(p) ? parseInt(p, 16) : /^0\d/.test(p) ? parseInt(p, 8) : Number(p)));
    if (parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 255)) return parts.join('.');
  }
  return null;
}

export type Resolver = (host: string) => Promise<string[]>;
const dnsResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((r) => r.address);

/**
 * Throws unless `raw` is an http(s) URL that points at the public internet.
 * Blocks localhost, private/LAN ranges, cloud metadata endpoints and odd encodings.
 */
export async function assertPublicUrl(raw: string, resolve: Resolver = dnsResolver): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`"${raw}" is not a valid URL.`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Only http and https links can be fetched (got ${u.protocol}).`);
  if (u.username || u.password) throw new Error('URLs with embedded usernames or passwords are not fetched.');
  const host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!host) throw new Error('The URL has no host.');
  const blocked = () => new Error(`Blocked: ${host} is a local or private network address. BlueRed only fetches public websites.`);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa') || host === 'metadata.google.internal') throw blocked();
  const numeric = numericHostToIp(host);
  if (numeric && isPrivateIp(numeric)) throw blocked();
  if (isIP(host)) {
    if (isPrivateIp(host)) throw blocked();
    return u;
  }
  let addrs: string[] = [];
  try { addrs = await resolve(host); } catch { return u; /* let fetch report the DNS failure */ }
  if (addrs.some(isPrivateIp)) throw blocked();
  return u;
}

/** Read a response body as text, stopping after maxBytes. */
export async function readLimited(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const len = Number(res.headers.get('content-length') ?? NaN);
  if (!res.body) { const t = await res.text(); return { text: t.slice(0, maxBytes), truncated: t.length > maxBytes }; }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0, truncated = Number.isFinite(len) && len > maxBytes;
  while (size < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  if (size >= maxBytes) { truncated = true; reader.cancel().catch(() => {}); }
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).subarray(0, maxBytes);
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(buf), truncated };
}

/**
 * fetch() for model-chosen URLs: every hop (redirects followed manually) must be public,
 * there is a timeout, and the body is capped.
 */
export async function safeFetch(
  host: Pick<Host, 'fetch'>,
  url: string,
  init: RequestInit & { maxBytes?: number; timeoutMs?: number; resolve?: Resolver } = {},
): Promise<{ status: number; ok: boolean; url: string; contentType: string; text: string; truncated: boolean }> {
  const { maxBytes = 2_000_000, timeoutMs = 20_000, resolve, ...rest } = init;
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublicUrl(current, resolve);
    const res = await host.fetch(current, { ...rest, redirect: 'manual', signal: rest.signal ?? AbortSignal.timeout(timeoutMs) });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      current = new URL(loc, current).toString();
      // A redirect must not turn a POST into a replayed POST somewhere else.
      if (rest.method && rest.method.toUpperCase() !== 'GET' && rest.method.toUpperCase() !== 'HEAD') { rest.method = 'GET'; delete rest.body; }
      continue;
    }
    const { text, truncated } = await readLimited(res, maxBytes);
    return { status: res.status, ok: res.ok, url: current, contentType: res.headers.get('content-type') ?? '', text, truncated };
  }
  throw new Error('Too many redirects.');
}

// ── shell quoting ────────────────────────────────────────────

/** Quote one argument for PowerShell: single quotes, so $, `, ; and " are literal. */
export const psQuote = (s: string) => `'${s.replace(/['‘’‚‛]/g, "''")}'`;
/** Quote one argument for POSIX sh. */
export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Split a user/model argument string into words, honouring "double" and 'single' quotes. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

/** A command line where every part is a literal argument (no expansion, no extra commands). */
export function literalCommand(platform: string, exe: string, args: string[]): string {
  return platform === 'win32' ? `& ${[exe, ...args].map(psQuote).join(' ')}` : [exe, ...args].map(shQuote).join(' ');
}

// ── paths ────────────────────────────────────────────────────

/** Case-insensitive on Windows. True when child is parent or inside it. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const EXEC_EXT = /\.(exe|msi|msix|appx|bat|cmd|com|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|scr|pif|lnk|url|reg|cpl|jar|appref-ms|application|msc|scf|inf)$/i;
/** Opening (double-clicking) one of these runs code. */
export const isExecutable = (p: string) => EXEC_EXT.test(p.trim());

/** Places whose contents are credentials or BlueRed's own secrets — reading needs approval. */
export function isSecretPath(p: string, host: Pick<Host, 'homeDir'>): boolean {
  const n = path.normalize(p).toLowerCase();
  const home = path.normalize(host.homeDir).toLowerCase();
  const base = path.basename(n);
  if (/^\.env(\..*)?$/.test(base) || /^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.pub)?$/.test(base) || /\.(pem|pfx|p12|key|kdbx|ppk)$/.test(base)) return true;
  if (/^(login data|cookies|web data|local state|key4\.db|logins\.json|cookies\.sqlite)$/.test(base)) return true;
  const rel = isInside(n, home) ? path.relative(home, n).toLowerCase() : '';
  return /^(\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker)([\\/]|$)/.test(rel) ||
    /^appdata[\\/]roaming[\\/](bluered|microsoft[\\/](credentials|protect|crypto))([\\/]|$)/.test(rel) ||
    /^appdata[\\/]local[\\/]microsoft[\\/]credentials/.test(rel) ||
    /[\\/]windows[\\/]system32[\\/]config([\\/]|$)/.test(n);
}

/**
 * Where a write, move or rename deserves an extra "are you sure": outside the user's folder,
 * inside system/program folders or AppData (autostart, app configs), or creating an executable.
 * Returns the reason, or '' when the location is ordinary.
 */
export function riskyWriteReason(p: string, host: Pick<Host, 'homeDir' | 'workDir'>, opts: { outsideHomeIsRisky?: boolean } = {}): string {
  const n = path.normalize(p);
  const lower = n.toLowerCase();
  if (isInside(n, host.workDir)) return isExecutable(n) ? 'it creates a program or script file' : '';
  if (/^[a-z]:\\(windows|program files|program files \(x86\)|programdata)(\\|$)/i.test(n) || /^\/(etc|usr|bin|sbin|boot|sys|proc)(\/|$)/.test(n)) return 'it is inside a system or program folder';
  if (path.parse(n).root === n) return 'it is the root of a drive';
  if (!isInside(n, host.homeDir)) return opts.outsideHomeIsRisky === false ? (isExecutable(n) ? 'it creates a program or script file' : '') : 'it is outside your user folder';
  if (path.relative(host.homeDir, n) === '') return 'it is your whole user folder';
  const rel = path.relative(host.homeDir, n).toLowerCase();
  if (/start menu[\\/]programs[\\/]startup([\\/]|$)/i.test(lower) || /^appdata([\\/]|$)/.test(rel)) return 'it is inside AppData (app settings and startup programs)';
  if (/(^|[\\/])\.[^\\/]+[\\/]/.test(rel)) return 'it is inside a hidden configuration folder';
  if (isExecutable(n)) return 'it creates a program or script file';
  return '';
}

/** Characters Windows forbids in file names, plus reserved device names. */
export function badFileName(name: string): string {
  if (!name.trim()) return 'The new name is empty.';
  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) return `"${name}" contains a character Windows does not allow in file names (< > : " / \\ | ? *).`;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) return `"${name}" is a reserved Windows device name.`;
  if (/[. ]$/.test(name)) return 'Windows file names cannot end with a dot or a space.';
  if (name.length > 255) return 'That name is longer than Windows allows (255 characters).';
  return '';
}

/** Short, model-friendly text for a Node file-system error. */
export function fsError(e: any, p: string): string {
  const code = e?.code as string | undefined;
  const map: Record<string, string> = {
    ENOENT: `${p} does not exist. Check the spelling or use search_files to find it.`,
    EACCES: `Windows denied access to ${p}.`,
    EPERM: `Windows denied access to ${p} (it may be in use, read-only or protected).`,
    EBUSY: `${p} is in use by another program. Close it and try again.`,
    EISDIR: `${p} is a folder, not a file.`,
    ENOTDIR: `Part of ${p} is a file, not a folder.`,
    EEXIST: `${p} already exists.`,
    ENOSPC: 'The disk is full.',
  };
  return (code && map[code]) || `${p}: ${e?.message ?? e}`;
}
