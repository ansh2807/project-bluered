/**
 * Phone companion server.
 *  - HTTPS :4443 serves the installable phone app (PWA), a small REST API and a WebSocket.
 *  - HTTP  :4580 serves a setup page and the local CA certificate to install on the phone.
 * Pairing: scan the QR code (one-time secret) or type the 6-digit PIN, then approve on the PC.
 * Each phone gets its own token (only a hash is stored). No cloud relay — LAN only.
 *
 * Phone-side actions (call, SMS, flashlight, battery/network, find-my-phone) are done the web way:
 * the PC sends a request over the WebSocket and the phone shows a big button the user taps
 * (tel:/sms: links can't be opened without a tap, which is also the confirmation step).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import QRCode from 'qrcode';
import * as webpush from 'web-push';
import { WebSocketServer, type WebSocket } from 'ws';
import type { PhoneBridge } from '../../core/tools/types.ts';
import { caDer, caFingerprint, ensureCerts, lanIps } from './certs.ts';
import { AttemptLimiter, cleanNumber, isBlockedName, originAllowed, safeEqual, safeJoin, sanitizeFilename, TokenBucket, validPushSubscription, validRemote } from './security.ts';

export const HTTPS_PORT = 4443;
export const HTTP_PORT = 4580;

export interface PhoneInfo {
  at: number;
  battery?: { level: number; charging: boolean; chargingTime?: number | null; dischargingTime?: number | null } | null;
  network?: { online: boolean; type?: string; effectiveType?: string; downlinkMbps?: number; rttMs?: number; saveData?: boolean } | null;
  standalone?: boolean;
  torch?: boolean | null;
}

export interface PhoneDevice { id: string; name: string; tokenHash: string; created: number; lastSeen: number; push?: webpush.PushSubscription; info?: PhoneInfo }

export interface SharedItem { at: number; from: string; title?: string; text?: string; url?: string; file?: string }

export type RemoteCommand =
  | { op: 'move'; dx: number; dy: number }
  | { op: 'click'; button?: 'left' | 'right'; double?: boolean }
  | { op: 'tapAt'; fx: number; fy: number }
  | { op: 'scroll'; amount: number }
  | { op: 'keys'; combo: string }
  | { op: 'type'; text: string }
  | { op: 'media'; action: string }
  | { op: 'volume'; level: number }
  | { op: 'lock' }
  | { op: 'app'; name: string };

export interface PhoneDeps {
  dataDir: string;
  /** Folder with index.html, app.js, sw.js … */
  webDir: string;
  transfersDir: string;
  ask(text: string, opts: { onEvent: (e: unknown) => void; voiceProfile?: number[] }): Promise<{ text: string; label: string; costUsd: number }>;
  transcribe(audio: Buffer, mime: string, seconds: number): Promise<string>;
  vision(question: string, image: { mimeType: string; base64: string }): Promise<string>;
  confirmPair(name: string): Promise<boolean>;
  remote(cmd: RemoteCommand): Promise<string>;
  captureFrame(): Promise<Buffer>;
  notifyDesktop(title: string, body: string): void;
  clipboardWrite(text: string): void;
  clipboardRead(): Promise<string>;
  onViewing(on: boolean): void;
  onPairing(info: { qr: string; url: string; pin: string; caUrl: string; fingerprint?: string } | null): void;
  /** Something was shared to the PC from another app on the phone (Android share sheet). */
  onShared?(item: SharedItem): void;
  /** Override ports (tests, or a second instance). */
  ports?: { https: number; http: number };
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const SENSITIVE = /\b(otp|password|passcode)\b|^\d{4,8}$|^\d{12,19}$/i;
const PAIR_MINUTES = 10;
const PIN_FAILS_PER_IP = 5;
const PIN_FAILS_TOTAL = 20;
/** Paired phones that haven't connected for this long are forgotten (token expires). */
export const DEVICE_IDLE_EXPIRY_MS = 180 * 86_400_000;
const ACTION_TTL_MS = 5 * 60_000;
const MAX_UPLOAD = 2 * 1024 ** 3;
const MAX_UPLOADS_PER_DEVICE = 3;
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

type PendingAction = { id: string; msg: Record<string, unknown>; until: number };

export class PhoneServer implements PhoneBridge {
  private devices: PhoneDevice[] = [];
  private sockets = new Map<string, Set<WebSocket>>();
  private https: https.Server | http.Server | null = null;
  private http: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private pair: { secret: string; pin: string; until: number; fails: number } | null = null;
  private pairBusy = false;
  private pinLimiter = new AttemptLimiter(PIN_FAILS_PER_IP, PAIR_MINUTES * 60_000);
  private downloads = new Map<string, { file: string; name: string; until: number }>();
  private viewers = new Map<WebSocket, ReturnType<typeof setInterval>>();
  private actions = new Map<string, PendingAction>();
  private waiters = new Map<string, (m: any) => void>();
  private uploading = new Map<string, number>();
  private inbox: SharedItem[] = [];
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private caPem = '';
  private secure = false;
  private vapid: { publicKey: string; privateKey: string } | null = null;

  constructor(private deps: PhoneDeps) {
    try { this.devices = JSON.parse(fs.readFileSync(this.file('phones.json'), 'utf8')); } catch { /* none yet */ }
    try { this.inbox = JSON.parse(fs.readFileSync(this.file('phone-inbox.json'), 'utf8')); } catch { /* none yet */ }
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d && typeof d.tokenHash === 'string' && Date.now() - (d.lastSeen || d.created || 0) < DEVICE_IDLE_EXPIRY_MS);
    if (this.devices.length !== before) try { this.saveDevices(); } catch { /* data dir may not exist yet */ }
  }

  get httpsPort() { return this.deps.ports?.https ?? HTTPS_PORT; }
  get httpPort() { return this.deps.ports?.http ?? HTTP_PORT; }
  private file(n: string) { return path.join(this.deps.dataDir, n); }
  private saveDevices() { fs.writeFileSync(this.file('phones.json'), JSON.stringify(this.devices), { mode: 0o600 }); }
  private saveInbox() { try { fs.writeFileSync(this.file('phone-inbox.json'), JSON.stringify(this.inbox.slice(0, 30)), { mode: 0o600 }); } catch { /* ignore */ } }
  get running() { return !!this.https; }

  url(): string {
    const ip = lanIps()[0] ?? '127.0.0.1';
    return `${this.secure ? 'https' : 'http'}://${ip}:${this.httpsPort}`;
  }

  async start() {
    if (this.https) return;
    fs.mkdirSync(this.deps.dataDir, { recursive: true });
    let tls: { key: string; cert: string } | null = null;
    try {
      const c = ensureCerts(this.file('phone-certs.json'));
      tls = { key: c.serverKey, cert: c.serverCert };
      this.caPem = c.caCert;
    } catch (e) { console.warn('Phone HTTPS unavailable, using HTTP:', e); }
    try {
      const vf = this.file('phone-vapid.json');
      this.vapid = fs.existsSync(vf) ? JSON.parse(fs.readFileSync(vf, 'utf8')) : webpush.generateVAPIDKeys();
      fs.writeFileSync(vf, JSON.stringify(this.vapid), { mode: 0o600 });
      webpush.setVapidDetails('mailto:bluered@localhost', this.vapid!.publicKey, this.vapid!.privateKey);
    } catch { this.vapid = null; }

    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => this.route(req, res).catch((e) => {
      if (!res.headersSent) this.json(res, e instanceof SyntaxError ? 400 : e?.code === 413 ? 413 : 500, { error: e instanceof SyntaxError ? 'Bad request' : String(e?.message ?? e) });
      else res.destroy();
    });
    this.secure = !!tls;
    this.https = tls ? https.createServer({ ...tls, minVersion: 'TLSv1.2' }, handler) : http.createServer(handler);
    this.https.headersTimeout = 30_000;
    this.wss = new WebSocketServer({
      noServer: true, maxPayload: 25 * 1024 * 1024,
      handleProtocols: (protocols) => (protocols.has('bluered') ? 'bluered' : false),
    });
    this.https.on('upgrade', (req, sock, head) => {
      const u = new URL(req.url ?? '/', 'https://x');
      // Browsers always send Origin: only this app's own page may open the socket.
      if (u.pathname !== '/ws' || !originAllowed(req.headers.origin, req.headers.host)) { sock.destroy(); return; }
      const dev = this.auth(this.protocolToken(req) ?? u.searchParams.get('token'));
      if (!dev) { sock.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); sock.destroy(); return; }
      this.wss!.handleUpgrade(req, sock, head, (ws) => this.onSocket(ws, dev));
    });
    await new Promise<void>((resolve, reject) => { this.https!.once('error', reject); this.https!.listen(this.httpsPort, '0.0.0.0', () => resolve()); });
    this.http = http.createServer((req, res) => this.setupPage(req, res));
    this.http.on('error', (e) => console.warn('Phone setup page unavailable:', e));
    this.http.listen(this.httpPort, '0.0.0.0');
    // Drop dead sockets so "online" is accurate and pending actions fall back to push.
    this.heartbeat = setInterval(() => {
      this.wss?.clients.forEach((c: any) => { if (c.isAlive === false) return c.terminate(); c.isAlive = false; try { c.ping(); } catch { /* closed */ } });
      const now = Date.now();
      for (const [k, v] of this.downloads) if (v.until < now) this.downloads.delete(k);
      for (const [k, v] of this.actions) if (v.until < now) this.actions.delete(k);
    }, 30_000);
    this.heartbeat.unref?.();
  }

  stop() {
    for (const t of this.viewers.values()) clearInterval(t);
    this.viewers.clear();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.wss?.clients.forEach((c) => c.terminate());
    this.https?.close();
    this.http?.close();
    (this.https as any)?.closeAllConnections?.();
    this.https = this.http = null;
    this.wss = null;
    this.deps.onViewing(false);
  }

  // ── auth & pairing ─────────────────────────────────────────
  private protocolToken(req: http.IncomingMessage): string | null {
    const p = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim()).find((s) => s.startsWith('tok.'));
    return p ? p.slice(4) : null;
  }

  private auth(token: string | null | undefined): PhoneDevice | null {
    if (!token || token.length > 200) return null;
    const h = sha(token);
    let found: PhoneDevice | null = null;
    for (const d of this.devices) if (safeEqual(d.tokenHash, h)) found = d; // no early exit: constant work
    if (found) found.lastSeen = Date.now();
    return found;
  }

  /** Bearer header everywhere; the ?token= query is only accepted for download links (an <a download> can't set headers). */
  private bearer(req: http.IncomingMessage, u: URL) {
    const h = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    return this.auth(h || (u.pathname.startsWith('/api/download/') ? u.searchParams.get('token') : null));
  }

  async pairingInfo(): Promise<string> {
    if (!this.running) await this.start();
    this.pair = { secret: crypto.randomBytes(24).toString('base64url'), pin: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'), until: Date.now() + PAIR_MINUTES * 60_000, fails: 0 };
    this.pinLimiter.reset();
    const url = `${this.url()}/#pair=${this.pair.secret}`;
    const qr = await QRCode.toDataURL(url, { margin: 1, width: 360, color: { dark: '#0b0d14', light: '#ffffff' } });
    const caUrl = `http://${lanIps()[0] ?? '127.0.0.1'}:${this.httpPort}`;
    const fingerprint = this.caPem ? caFingerprint(this.caPem) : undefined;
    this.deps.onPairing({ qr, url, pin: this.pair.pin, caUrl, fingerprint });
    return `Pairing is open for ${PAIR_MINUTES} minutes — the QR code is showing in the BlueRed window.\n` +
      `On the phone (same Wi-Fi): 1) open ${caUrl} and install the certificate once, 2) scan the QR code, or open ${this.url()} and enter PIN ${this.pair.pin}.` +
      (fingerprint ? `\nCertificate fingerprint (SHA-256) starts with ${fingerprint.slice(0, 23)}.` : '');
  }

  private closePairing() { this.pair = null; this.deps.onPairing(null); }

  private async doPair(body: any, ip: string): Promise<{ ok: true; token: string; id: string } | { ok: false; code: number; error: string }> {
    const p = this.pair;
    const wrong = { ok: false as const, code: 403, error: 'Pairing code wrong or expired — open pairing again on the PC.' };
    if (!p || p.until < Date.now()) return wrong;
    if (this.pinLimiter.blocked(ip)) return { ok: false, code: 429, error: 'Too many wrong codes. Wait a few minutes, or open pairing again on the PC.' };
    const ok = (typeof body.secret === 'string' && safeEqual(body.secret, p.secret)) || (body.pin != null && safeEqual(String(body.pin), p.pin));
    if (!ok) {
      this.pinLimiter.fail(ip);
      if (++p.fails >= PIN_FAILS_TOTAL) {
        this.closePairing();
        this.deps.notifyDesktop('Phone pairing closed', 'Too many wrong PINs were tried. Open pairing again if that was you.');
      }
      return wrong;
    }
    if (this.pairBusy) return { ok: false, code: 409, error: 'Another phone is waiting for approval on the PC.' };
    this.pairBusy = true;
    try {
      const name = String(body.name ?? 'Phone').replace(/[\x00-\x1f<>]/g, '').trim().slice(0, 40) || 'Phone';
      if (!(await this.deps.confirmPair(name))) return { ok: false, code: 403, error: 'Pairing was declined on the PC.' };
      if (this.pair !== p) return wrong; // pairing was closed/replaced while waiting
      this.closePairing();
      const token = crypto.randomBytes(32).toString('base64url');
      const dev: PhoneDevice = { id: crypto.randomBytes(6).toString('hex'), name, tokenHash: sha(token), created: Date.now(), lastSeen: Date.now() };
      this.devices.push(dev);
      this.saveDevices();
      this.deps.notifyDesktop('Phone paired', `${name} can now control BlueRed.`);
      return { ok: true, token, id: dev.id };
    } finally { this.pairBusy = false; }
  }

  unpair(id: string) {
    this.devices = this.devices.filter((d) => d.id !== id);
    this.saveDevices();
    this.sockets.get(id)?.forEach((s) => s.close(4001, 'unpaired'));
  }

  status() {
    return {
      enabled: this.running,
      url: this.running ? this.url() : undefined,
      paired: this.devices.map((d) => ({ id: d.id, name: d.name, online: (this.sockets.get(d.id)?.size ?? 0) > 0, lastSeen: d.lastSeen, info: d.info })),
    };
  }

  // ── messaging to phones ────────────────────────────────────
  private online() { return this.devices.filter((d) => (this.sockets.get(d.id)?.size ?? 0) > 0); }

  private broadcast(msg: object, pushFallback?: { title: string; body: string; tag?: string; ring?: boolean; url?: string }) {
    let delivered = 0;
    const data = JSON.stringify(msg);
    for (const d of this.devices) {
      const socks = this.sockets.get(d.id);
      if (socks?.size) { socks.forEach((s) => s.readyState === s.OPEN && s.send(data)); delivered++; continue; }
      if (pushFallback && d.push && this.vapid) {
        webpush.sendNotification(d.push, JSON.stringify(pushFallback), { TTL: 600, urgency: 'high' }).catch((e) => {
          if (e?.statusCode === 404 || e?.statusCode === 410) { delete d.push; this.saveDevices(); }
        });
        delivered++;
      }
    }
    return delivered;
  }

  /** Send to online phones and wait for the first reply with the same id. */
  private request(msg: Record<string, unknown>, timeoutMs: number): Promise<any | null> {
    const id = `q${crypto.randomBytes(6).toString('hex')}`;
    return new Promise((resolve) => {
      if (!this.broadcast({ ...msg, id })) return resolve(null);
      const t = setTimeout(() => { this.waiters.delete(id); resolve(null); }, timeoutMs);
      this.waiters.set(id, (m) => { clearTimeout(t); this.waiters.delete(id); resolve(m); });
    });
  }

  /** A request the user must tap on the phone. Kept until done/expired and re-sent when a phone reconnects. */
  private queueAction(msg: Record<string, unknown>, push: { title: string; body: string }) {
    const id = `a${crypto.randomBytes(6).toString('hex')}`;
    const full = { t: 'action', id, ...msg };
    this.actions.set(id, { id, msg: full, until: Date.now() + ACTION_TTL_MS });
    const n = this.broadcast(full, { ...push, tag: `act-${id}`, url: '/#actions' });
    return { id, delivered: n > 0, online: this.online().length > 0 };
  }

  async send(kind: 'text' | 'link' | 'file', value: string, title?: string): Promise<string> {
    if (!this.devices.length) return 'No phone is paired yet.';
    if (kind === 'file') {
      if (!fs.existsSync(value) || !fs.statSync(value).isFile()) return `File not found: ${value}`;
      const id = crypto.randomBytes(16).toString('base64url');
      const name = path.basename(value);
      this.downloads.set(id, { file: value, name, until: Date.now() + 24 * 3600_000 });
      const n = this.broadcast({ t: 'file', id, name, size: fs.statSync(value).size }, { title: title ?? 'File from your PC', body: name, url: `/#files` });
      return n ? `Sent ${name} to your phone.` : 'Your phone is offline and push notifications are not set up.';
    }
    const isLink = kind === 'link' && /^https?:\/\//i.test(value);
    const n = this.broadcast({ t: 'notify', title: title ?? (isLink ? 'Link from your PC' : 'From your PC'), body: value, url: isLink ? value : undefined },
      { title: title ?? 'BlueRed', body: value, url: isLink ? value : undefined });
    return n ? 'Sent to your phone.' : 'Your phone is offline and push notifications are not set up.';
  }

  async ring(): Promise<string> {
    if (!this.devices.length) return 'No phone is paired yet.';
    const n = this.broadcast({ t: 'ring' }, { title: '📍 Find my phone', body: 'Tap to stop the alarm', ring: true, tag: 'ring' });
    return n ? 'Ringing your phone now — it will play a loud alarm and vibrate until someone taps "I found it".' : 'Your phone is offline and push notifications are not set up, so I can\'t reach it.';
  }

  async stopRing(): Promise<string> {
    if (!this.devices.length) return 'No phone is paired yet.';
    return this.broadcast({ t: 'ring-stop' }) ? 'Stopped the alarm on your phone.' : 'Your phone is offline.';
  }

  /** Ask the phone to place a call. The phone shows a big "Call" button; the user's tap is the confirmation. */
  async call(number: string, label?: string): Promise<string> {
    if (!this.devices.length) return 'No phone is paired yet.';
    const n = cleanNumber(number);
    if (!n) return `"${number}" doesn't look like a phone number.`;
    const who = (label || n).slice(0, 60);
    const r = this.queueAction({ kind: 'call', number: n, label: who }, { title: `📞 Call ${who}?`, body: 'Tap to open the call screen' });
    if (!r.delivered) return 'Your phone is offline and push notifications are not set up.';
    return r.online ? `Your phone is showing "Call ${who}" — tap it there to start the call.` : `Sent a notification to your phone — tap it, then tap Call to ring ${who}.`;
  }

  /** Open the phone's SMS app with the message filled in; the user taps Send there. */
  async sms(number: string, body: string, label?: string): Promise<string> {
    if (!this.devices.length) return 'No phone is paired yet.';
    const n = cleanNumber(number);
    if (!n) return `"${number}" doesn't look like a phone number.`;
    const who = (label || n).slice(0, 60);
    const text = String(body ?? '').slice(0, 1000);
    const r = this.queueAction({ kind: 'sms', number: n, label: who, body: text }, { title: `💬 Text ${who}?`, body: text.slice(0, 120) || 'Tap to open Messages' });
    if (!r.delivered) return 'Your phone is offline and push notifications are not set up.';
    return r.online ? `Your phone is showing the text to ${who} — tap "Open Messages", then Send.` : `Sent a notification to your phone — tap it to open the text to ${who}.`;
  }

  async torch(on: boolean): Promise<string> {
    if (!this.devices.length) return 'No phone is paired yet.';
    if (!this.online().length) return 'Your phone needs the BlueRed app open to switch the flashlight.';
    const r = await this.request({ t: 'torch', on }, 8000);
    if (!r) return 'The phone didn\'t answer — open the BlueRed app on it and try again.';
    if (r.ok) return `Flashlight ${on ? 'on' : 'off'}.`;
    if (r.needsTap) return `Tap the flashlight button on your phone to turn it ${on ? 'on' : 'off'} (the browser needs one tap the first time).`;
    return r.error ? `Couldn't switch the flashlight: ${String(r.error).slice(0, 200)}` : 'This phone\'s browser can\'t control the flashlight (works in Chrome on Android).';
  }

  /** Battery and network, live if the phone is online, otherwise the last report. */
  async info(): Promise<(PhoneInfo & { name: string; live: boolean }) | null> {
    if (!this.devices.length) return null;
    const r = this.online().length ? await this.request({ t: 'info-req' }, 4000) : null;
    if (r?.info) {
      const d = this.devices.find((x) => x.id === r.__dev) ?? this.online()[0];
      return { ...this.sanitizeInfo(r.info), name: d?.name ?? 'Phone', live: true };
    }
    const last = [...this.devices].filter((d) => d.info).sort((a, b) => b.info!.at - a.info!.at)[0];
    return last ? { ...last.info!, name: last.name, live: false } : null;
  }

  sharedInbox(limit = 10): SharedItem[] { return this.inbox.slice(0, Math.max(1, Math.min(30, limit))); }

  private sanitizeInfo(i: any): PhoneInfo {
    const num = (v: any, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : undefined);
    const s = (v: any) => (typeof v === 'string' ? v.slice(0, 20) : undefined);
    const b = i?.battery && typeof i.battery === 'object' ? { level: num(i.battery.level, 0, 1) ?? 0, charging: !!i.battery.charging, chargingTime: num(i.battery.chargingTime, 0, 1e7) ?? null, dischargingTime: num(i.battery.dischargingTime, 0, 1e7) ?? null } : null;
    const n = i?.network && typeof i.network === 'object' ? { online: i.network.online !== false, type: s(i.network.type), effectiveType: s(i.network.effectiveType), downlinkMbps: num(i.network.downlinkMbps, 0, 1e5), rttMs: num(i.network.rttMs, 0, 1e5), saveData: !!i.network.saveData } : null;
    return { at: Date.now(), battery: b, network: n, standalone: !!i?.standalone, torch: typeof i?.torch === 'boolean' ? i.torch : null };
  }

  // ── WebSocket ──────────────────────────────────────────────
  private onSocket(ws: WebSocket, dev: PhoneDevice) {
    const set = this.sockets.get(dev.id) ?? new Set();
    set.add(ws);
    this.sockets.set(dev.id, set);
    this.saveDevices();
    (ws as any).isAlive = true;
    ws.on('pong', () => { (ws as any).isAlive = true; });
    const bucket = new TokenBucket(60, 150);
    ws.send(JSON.stringify({ t: 'hello', name: dev.name, vapid: this.vapid?.publicKey ?? null }));
    // Requests the user hasn't acted on yet (e.g. phone was asleep when "call mum" was said).
    const now = Date.now();
    for (const a of this.actions.values()) if (a.until > now) ws.send(JSON.stringify(a.msg));
    ws.on('close', () => {
      set.delete(ws);
      this.stopView(ws);
    });
    ws.on('message', (raw, isBinary) => {
      if (isBinary || !bucket.take()) return;
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (!m || typeof m !== 'object') return;
      this.onMessage(ws, dev, m).catch((e) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ t: 'error', id: m?.id, message: String(e?.message ?? e) })));
    });
  }

  private stopView(ws: WebSocket) {
    const t = this.viewers.get(ws);
    if (t) clearInterval(t);
    this.viewers.delete(ws);
    if (!this.viewers.size) this.deps.onViewing(false);
  }

  private addShared(item: SharedItem) {
    this.inbox.unshift(item);
    this.inbox = this.inbox.slice(0, 30);
    this.saveInbox();
    this.deps.onShared?.(item);
  }

  private async onMessage(ws: WebSocket, dev: PhoneDevice, m: any) {
    const reply = (o: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(o));
    const id = typeof m.id === 'string' ? m.id.slice(0, 40) : undefined;
    switch (m.t) {
      case 'ping': reply({ t: 'pong' }); break;
      case 'ask': {
        const text = String(m.text ?? '').slice(0, 8000);
        if (!text.trim()) return;
        const r = await this.deps.ask(text, { onEvent: (ev) => reply({ t: 'event', id, ev }) });
        reply({ t: 'reply', id, text: r.text, label: r.label, cost: r.costUsd });
        break;
      }
      case 'remote': {
        const cmd = validRemote(m.cmd);
        if (!cmd) { reply({ t: 'remote-ok', id, result: 'Unknown remote command.' }); break; }
        reply({ t: 'remote-ok', id, result: await this.deps.remote(cmd as RemoteCommand) });
        break;
      }
      case 'view': {
        this.stopView(ws);
        if (m.on) {
          this.deps.onViewing(true);
          const every = Math.max(250, Math.min(2000, Number(m.interval) || 600));
          let busy = false;
          this.viewers.set(ws, setInterval(async () => {
            if (busy || ws.bufferedAmount > 2_000_000) return;
            busy = true;
            try { reply({ t: 'frame', data: (await this.deps.captureFrame()).toString('base64') }); } catch { /* skip frame */ }
            busy = false;
          }, every));
        }
        break;
      }
      case 'clipboard': this.deps.clipboardWrite(String(m.text ?? '').slice(0, 100_000)); reply({ t: 'clipboard-ok' }); break;
      case 'clip-get': {
        const text = await this.deps.clipboardRead();
        const hidden = SENSITIVE.test(text.trim());
        reply({ t: 'clipboard', text: hidden ? '' : text.slice(0, 100_000), hidden });
        break;
      }
      case 'camera': {
        const mime = IMAGE_MIME.has(m.mime) ? m.mime : 'image/jpeg';
        const image = String(m.image ?? '');
        if (!image || !/^[A-Za-z0-9+/=]+$/.test(image.slice(0, 200))) { reply({ t: 'error', id, message: 'No photo received.' }); break; }
        const text = await this.deps.vision(String(m.question || 'What is this? Describe it and tell me anything useful.').slice(0, 1000), { mimeType: mime, base64: image });
        reply({ t: 'reply', id, text, label: 'vision' });
        break;
      }
      case 'push-subscribe':
        if (!validPushSubscription(m.subscription)) { reply({ t: 'error', message: 'Push subscription rejected.' }); break; }
        dev.push = { endpoint: m.subscription.endpoint, keys: { p256dh: m.subscription.keys.p256dh, auth: m.subscription.keys.auth } } as webpush.PushSubscription;
        this.saveDevices();
        reply({ t: 'push-ok' });
        break;
      case 'found': this.broadcast({ t: 'ring-stop' }); this.deps.notifyDesktop('Phone found', `${dev.name} stopped ringing.`); break;
      case 'info': {
        dev.info = this.sanitizeInfo(m.info);
        this.saveDevices();
        if (id && this.waiters.has(id)) this.waiters.get(id)!({ ...m, __dev: dev.id });
        break;
      }
      case 'torch-result': if (id && this.waiters.has(id)) this.waiters.get(id)!(m); break;
      case 'action-done': {
        const a = id ? this.actions.get(id) : undefined;
        if (!a) break;
        this.actions.delete(id!);
        this.broadcast({ t: 'action-clear', id }); // other phones drop the same card
        const kind = a.msg.kind === 'sms' ? 'text' : 'call';
        if (m.result === 'opened') this.deps.notifyDesktop('Phone', `Opened the ${kind} to ${a.msg.label} on ${dev.name}.`);
        break;
      }
      case 'share': {
        const s = (v: any, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
        const item: SharedItem = { at: Date.now(), from: dev.name, title: s(m.title, 200), text: s(m.text, 20_000), url: s(m.url, 2000) };
        // Android often puts the link in "text"; pull it out.
        if (!item.url && item.text) { const u = item.text.match(/https?:\/\/\S+/); if (u && u[0].length === item.text.length) { item.url = u[0]; item.text = undefined; } }
        if (item.url && !/^https?:\/\//i.test(item.url)) item.url = undefined;
        if (!item.text && !item.url && !item.title) break;
        this.addShared(item);
        const clip = item.url ?? item.text;
        if (clip) this.deps.clipboardWrite(clip);
        this.deps.notifyDesktop(`Shared from ${dev.name}`, `${item.title ? `${item.title} — ` : ''}${(clip ?? '').slice(0, 140)}${clip ? '\n(copied to the clipboard)' : ''}`);
        reply({ t: 'share-ok', id });
        break;
      }
    }
  }

  // ── HTTP routes ────────────────────────────────────────────
  private json(res: http.ServerResponse, code: number, body: unknown) {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  private readBody(req: http.IncomingMessage, limit = 2 * 1024 * 1024): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length']);
      if (declared > limit) { reject(Object.assign(new Error('Too large'), { code: 413 })); req.resume(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => { size += c.length; if (size > limit) { req.destroy(); reject(Object.assign(new Error('Too large'), { code: 413 })); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  private securityHeaders(req: http.IncomingMessage, res: http.ServerResponse) {
    const host = /^[a-z0-9.\-[\]:]+$/i.test(req.headers.host ?? '') ? req.headers.host : '';
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cross-origin-opener-policy', 'same-origin');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    res.setHeader('content-security-policy',
      `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; ` +
      `connect-src 'self'${host ? ` wss://${host} ws://${host}` : ''}; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; manifest-src 'self'; worker-src 'self'`);
    res.setHeader('permissions-policy', 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()');
  }

  private clientIp(req: http.IncomingMessage) { return (req.socket.remoteAddress ?? '?').replace(/^::ffff:/, ''); }

  private async route(req: http.IncomingMessage, res: http.ServerResponse) {
    const u = new URL(req.url ?? '/', 'https://x');
    const p = u.pathname;
    this.securityHeaders(req, res);
    // State-changing requests from a browser must come from this app's own page (no CSRF from other sites).
    if (req.method !== 'GET' && req.method !== 'HEAD' && !originAllowed(req.headers.origin, req.headers.host)) { req.resume(); return this.json(res, 403, { error: 'Cross-site request blocked.' }); }
    if (p === '/api/pair' && req.method === 'POST') {
      const body = JSON.parse((await this.readBody(req, 4096)).toString() || '{}');
      const r = await this.doPair(body && typeof body === 'object' ? body : {}, this.clientIp(req));
      return r.ok ? this.json(res, 200, { token: r.token, id: r.id }) : this.json(res, r.code, { error: r.error });
    }
    if (p === '/api/vapid') return this.json(res, 200, { key: this.vapid?.publicKey ?? null });
    // Share-target POST normally never reaches us (the service worker handles it). If it does
    // (SW not installed yet), send the user back to the app rather than accepting unauthenticated data.
    if (p === '/share') { req.resume(); res.writeHead(303, { location: '/#share-failed' }); res.end(); return; }
    if (p.startsWith('/api/')) {
      const dev = this.bearer(req, u);
      if (!dev) { req.resume(); return this.json(res, 401, { error: 'Not paired' }); }
      if (p === '/api/ping') return this.json(res, 200, { ok: true, name: dev.name });
      if (p === '/api/transcribe' && req.method === 'POST') {
        const audio = await this.readBody(req, 25 * 1024 * 1024);
        const mime = String(req.headers['content-type'] ?? 'audio/webm').slice(0, 60);
        const text = await this.deps.transcribe(audio, mime, Math.max(0.5, Math.min(300, Number(u.searchParams.get('seconds')) || 5)));
        return this.json(res, 200, { text });
      }
      if (p === '/api/upload' && req.method === 'POST') return this.upload(req, res, u, dev);
      if (p.startsWith('/api/download/')) {
        const d = this.downloads.get(p.slice(14));
        if (!d || d.until < Date.now() || !fs.existsSync(d.file)) return this.json(res, 404, { error: 'Expired' });
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(d.file).size, 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(d.name)}` });
        fs.createReadStream(d.file).pipe(res);
        return;
      }
      return this.json(res, 404, { error: 'Unknown endpoint' });
    }
    // static PWA
    if (req.method !== 'GET' && req.method !== 'HEAD') { req.resume(); res.writeHead(405); res.end(); return; }
    let rel: string;
    try { rel = p === '/' ? 'index.html' : decodeURIComponent(p.slice(1)); } catch { res.writeHead(400); res.end('Bad path'); return; }
    const f = rel.includes('\0') ? null : safeJoin(this.deps.webDir, rel);
    if (!f || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end('Not found'); return; }
    const type: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
    res.writeHead(200, { 'content-type': type[path.extname(f)] ?? 'application/octet-stream', 'cache-control': 'no-cache', ...(p.endsWith('sw.js') ? { 'service-worker-allowed': '/' } : {}) });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(f).pipe(res);
  }

  private async upload(req: http.IncomingMessage, res: http.ServerResponse, u: URL, dev: PhoneDevice) {
    const name = sanitizeFilename(u.searchParams.get('name'));
    if (isBlockedName(name)) { req.resume(); return this.json(res, 415, { error: 'For safety, programs and scripts can\'t be sent to the PC.' }); }
    if (Number(req.headers['content-length']) > MAX_UPLOAD) { req.resume(); return this.json(res, 413, { error: 'Files over 2 GB are not supported.' }); }
    const busy = this.uploading.get(dev.id) ?? 0;
    if (busy >= MAX_UPLOADS_PER_DEVICE) { req.resume(); return this.json(res, 429, { error: 'Too many uploads at once — wait for the others to finish.' }); }
    const expected = u.searchParams.get('sha256');
    const dir = path.resolve(this.deps.transfersDir);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.incoming-${crypto.randomBytes(8).toString('hex')}.part`);
    const hash = crypto.createHash('sha256');
    let size = 0;
    this.uploading.set(dev.id, busy + 1);
    try {
      await new Promise<void>((resolve, reject) => {
        const out = fs.createWriteStream(tmp, { flags: 'wx' });
        const fail = (e: Error) => { out.destroy(); reject(e); };
        req.on('data', (c: Buffer) => { size += c.length; hash.update(c); if (size > MAX_UPLOAD) { req.unpipe(out); req.destroy(); fail(Object.assign(new Error('Files over 2 GB are not supported.'), { code: 413 })); } });
        req.on('aborted', () => fail(new Error('Upload cancelled.')));
        req.pipe(out);
        out.on('finish', resolve);
        out.on('error', fail);
        req.on('error', fail);
      });
    } catch (e: any) {
      fs.rmSync(tmp, { force: true });
      if (!res.writableEnded && !req.destroyed) return this.json(res, e?.code === 413 ? 413 : 400, { error: e.message });
      return;
    } finally { this.uploading.set(dev.id, (this.uploading.get(dev.id) ?? 1) - 1); }
    const digest = hash.digest('hex');
    if (expected && !safeEqual(expected.toLowerCase(), digest)) { fs.rmSync(tmp, { force: true }); return this.json(res, 422, { error: 'File got corrupted in transit — try again.' }); }
    // Reserve a free name atomically ('wx'), then move the finished file over the placeholder.
    let target = '';
    for (let i = 1; i < 1000; i++) {
      const cand = i === 1 ? name : `${path.parse(name).name} (${i})${path.extname(name)}`;
      const full = safeJoin(dir, cand);
      if (!full) break;
      try { fs.closeSync(fs.openSync(full, 'wx')); target = full; break; } catch { /* taken */ }
    }
    if (!target) { fs.rmSync(tmp, { force: true }); return this.json(res, 409, { error: 'Could not pick a file name.' }); }
    fs.renameSync(tmp, target);
    const saved = path.basename(target);
    if (u.searchParams.get('shared') === '1') this.addShared({ at: Date.now(), from: dev.name, file: target });
    this.deps.notifyDesktop(`Received from ${dev.name}`, saved);
    return this.json(res, 200, { saved, size, sha256: digest });
  }

  /** Plain-HTTP page: how to install the CA, plus the certificate itself. */
  private setupPage(req: http.IncomingMessage, res: http.ServerResponse) {
    const u = new URL(req.url ?? '/', 'http://x');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    if (u.pathname === '/bluered-ca.crt' && this.caPem) {
      res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="BlueRed-CA.crt"' });
      res.end(caDer(this.caPem));
      return;
    }
    const app = this.url();
    const fp = this.caPem ? caFingerprint(this.caPem) : '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:" });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#f6f8ff"><title>BlueRed phone setup</title>
<style>body{font:16px/1.55 system-ui,-apple-system,Roboto,sans-serif;background:#f6f8ff;color:#141a33;margin:0;padding:28px 22px;max-width:560px}h1{font-size:26px;letter-spacing:-.02em;margin:0 0 6px}
.orbs{height:56px;position:relative;margin-bottom:12px}.orbs i{position:absolute;width:48px;height:48px;border-radius:50%;top:4px}.orbs .b{left:0;background:radial-gradient(circle at 35% 35%,#c7dbff,#2f6bff)}.orbs .r{left:30px;background:radial-gradient(circle at 35% 35%,#ffd0d0,#ff4757);mix-blend-mode:multiply}
a.b{display:block;text-align:center;padding:16px;border-radius:16px;background:linear-gradient(120deg,#2f6bff,#ff4757);color:#fff;text-decoration:none;font-weight:650;margin:16px 0;box-shadow:0 10px 24px -10px rgba(47,107,255,.6)}
ol{padding-left:20px}li{margin:8px 0}small{color:#5b6488}code{background:#e8edff;padding:2px 6px;border-radius:6px;word-break:break-all}</style></head><body>
<div class="orbs"><i class="b"></i><i class="r"></i></div>
<h1>Connect your phone to BlueRed</h1>
<p>Do this once. Everything stays on your Wi-Fi.</p>
<a class="b" href="/bluered-ca.crt">1 · Download the BlueRed certificate</a>
<ol>
<li><b>Android:</b> Settings → Security → More security settings → Encryption &amp; credentials → Install a certificate → <i>CA certificate</i> → pick <code>BlueRed-CA.crt</code>.</li>
<li><b>iPhone:</b> open the download → Settings → <i>Profile Downloaded</i> → Install. Then Settings → General → About → Certificate Trust Settings → turn on <i>BlueRed Local CA</i>.</li>
</ol>
${fp ? `<p><small>Check the certificate is really from your PC: its SHA-256 fingerprint must be<br><code>${fp}</code><br>(the same one is shown on the PC's pairing card).</small></p>` : ''}
<a class="b" href="${app}">2 · Open the BlueRed phone app</a>
<p><small>Then scan the QR code shown on your PC, or enter the PIN. Tap “Install” / “Add to Home screen” to use it like an app — that also lets you share photos and links from any app straight to your PC.</small></p>
</body></html>`);
  }
}
