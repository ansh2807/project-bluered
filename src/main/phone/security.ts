/**
 * Small, pure security helpers for the phone companion server, kept separate so
 * they can be unit-tested without starting HTTPS.
 */
import crypto from 'node:crypto';
import path from 'node:path';

/** Programs, scripts, installers, shortcuts and Office macro formats are never accepted from the phone. */
export const BLOCKED_EXT = /\.(exe|msi|msix|msixbundle|appx|appxbundle|appinstaller|application|bat|cmd|ps1|psm1|psd1|ps1xml|vbs|vbe|js|jse|mjs|wsf|wsh|scr|com|pif|jar|reg|lnk|url|hta|cpl|msc|dll|sys|drv|ocx|inf|scf|iso|img|vhd|vhdx|xll|xlam|docm|xlsm|pptm|chm|settingcontent-ms|library-ms|diagcab|gadget|py|pyw|sh)$/i;

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Turn an untrusted name into a safe Windows file name.
 * Windows silently strips trailing dots/spaces ("evil.exe." becomes "evil.exe"),
 * so they are removed BEFORE the extension check — otherwise the block list can be bypassed.
 */
export function sanitizeFilename(raw: string | null | undefined): string {
  let n = String(raw ?? '').normalize('NFC');
  n = n.split(/[\\/]/).pop() ?? '';
  n = n.replace(/[<>:"|?*\x00-\x1f\x7f‪-‮⁦-⁩]/g, '_'); // incl. bidi overrides ("gpj.exe" tricks)
  n = n.replace(/[. ]+$/g, '').replace(/^[. ]+/g, '');
  if (!n) return 'file';
  if (RESERVED.test(n)) n = `file_${n}`;
  if (n.length > 150) {
    const ext = path.extname(n).slice(0, 20);
    n = n.slice(0, 150 - ext.length) + ext;
  }
  return n || 'file';
}

export const isBlockedName = (name: string) => BLOCKED_EXT.test(sanitizeFilename(name));

/** Resolve `rel` under `root`; null if it escapes (handles "..", absolute paths, sibling-prefix dirs). */
export function safeJoin(root: string, rel: string): string | null {
  const base = path.resolve(root);
  const f = path.resolve(base, rel.replace(/^[/\\]+/, ''));
  const r = path.relative(base, f);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) return r === '' ? base : null;
  return f;
}

/** Constant-time string compare that never throws on different lengths. */
export function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

/**
 * Browsers always send Origin on WebSocket upgrades and cross-site POSTs. If present it must be
 * this very server (same host:port over https/http). Native clients (no Origin) rely on the token.
 */
export function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true;
  if (!host) return false;
  try {
    const o = new URL(origin);
    return (o.protocol === 'https:' || o.protocol === 'http:') && o.host.toLowerCase() === host.toLowerCase();
  } catch { return false; }
}

/** Fixed-window failure counter (e.g. PIN guesses per IP). */
export class AttemptLimiter {
  private hits = new Map<string, { n: number; until: number }>();
  constructor(private max: number, private windowMs: number) {}
  blocked(key: string, now = Date.now()) {
    const h = this.hits.get(key);
    if (!h || h.until < now) return false;
    return h.n >= this.max;
  }
  fail(key: string, now = Date.now()) {
    const h = this.hits.get(key);
    if (!h || h.until < now) this.hits.set(key, { n: 1, until: now + this.windowMs });
    else h.n++;
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (v.until < now) this.hits.delete(k);
  }
  reset() { this.hits.clear(); }
}

/** Token bucket for WebSocket message floods (touchpad moves are chatty, so the burst is generous). */
export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(private rate: number, private burst: number, now = Date.now()) { this.tokens = burst; this.last = now; }
  take(now = Date.now()) {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens--;
    return true;
  }
}

const finite = (v: unknown, lo: number, hi: number, def = 0) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
const MEDIA = new Set(['play_pause', 'next', 'previous', 'mute', 'stop', 'volume_up', 'volume_down']);

/** Validate and clamp a remote-control command coming from the phone. Returns null if invalid. */
export function validRemote(c: any): any | null {
  if (!c || typeof c !== 'object') return null;
  switch (c.op) {
    case 'move': return { op: 'move', dx: Math.round(finite(c.dx, -400, 400)), dy: Math.round(finite(c.dy, -400, 400)) };
    case 'click': return { op: 'click', button: c.button === 'right' ? 'right' : 'left', double: c.double === true };
    case 'tapAt': return { op: 'tapAt', fx: finite(c.fx, 0, 1), fy: finite(c.fy, 0, 1) };
    case 'scroll': return { op: 'scroll', amount: Math.round(finite(c.amount, -10, 10)) };
    case 'keys': return typeof c.combo === 'string' && /^[a-z0-9+_ ]{1,40}$/i.test(c.combo) ? { op: 'keys', combo: c.combo } : null;
    case 'type': return typeof c.text === 'string' && c.text ? { op: 'type', text: c.text.slice(0, 2000) } : null;
    case 'media': return MEDIA.has(c.action) ? { op: 'media', action: c.action } : null;
    case 'volume': return { op: 'volume', level: Math.round(finite(c.level, 0, 100, 50)) };
    case 'lock': return { op: 'lock' };
    case 'app': return typeof c.name === 'string' && c.name.trim() ? { op: 'app', name: c.name.trim().slice(0, 80) } : null;
    default: return null;
  }
}

/** Phone numbers for tel:/sms: links — digits with an optional leading +, plus * and # for service codes. */
export function cleanNumber(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!/^[+\d*#(][\d\s().*#-]{1,24}$/.test(s)) return null;
  const n = s.replace(/[^\d+*#]/g, '');
  if (n.replace(/\D/g, '').length < 2 || n.lastIndexOf('+') > 0) return null;
  return n;
}

/** Push endpoints must be public HTTPS — never a LAN/loopback address (stops SSRF from a paired phone). */
export function validPushSubscription(s: any): boolean {
  if (!s || typeof s !== 'object' || typeof s.endpoint !== 'string' || s.endpoint.length > 2048) return false;
  if (!s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return false;
  let u: URL;
  try { u = new URL(s.endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port && u.port !== '443') return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.localhost') || !h.includes('.') && !h.includes(':')) return false;
  if (/^(\d+\.){3}\d+$/.test(h) || h.includes(':')) return false; // raw IPs are never real push services
  return true;
}
