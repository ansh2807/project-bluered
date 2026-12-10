/**
 * Phone companion server.
 *  - HTTPS :4443 serves the installable phone app (PWA), a small REST API and a WebSocket.
 *  - HTTP  :4580 serves a setup page and the local CA certificate to install on the phone.
 * Pairing: scan the QR code (one-time secret) or type the 6-digit PIN, then approve on the PC.
 * Each phone gets its own token (only a hash is stored). No cloud relay — LAN only.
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
import { caDer, ensureCerts, lanIps } from './certs.ts';

export const HTTPS_PORT = 4443;
export const HTTP_PORT = 4580;

export interface PhoneDevice { id: string; name: string; tokenHash: string; created: number; lastSeen: number; push?: webpush.PushSubscription }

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
  onPairing(info: { qr: string; url: string; pin: string; caUrl: string } | null): void;
}

const BLOCKED_EXT = /\.(exe|msi|bat|cmd|ps1|vbs|vbe|js|jse|wsf|scr|com|pif|jar|reg|lnk|hta|cpl|msc)$/i;
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const SENSITIVE = /\b(otp|password|passcode)\b|^\d{4,8}$|^\d{12,19}$/i;

export class PhoneServer implements PhoneBridge {
  private devices: PhoneDevice[] = [];
  private sockets = new Map<string, Set<WebSocket>>();
  private https: https.Server | http.Server | null = null;
  private http: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private pair: { secret: string; pin: string; until: number } | null = null;
  private downloads = new Map<string, { file: string; name: string; until: number }>();
  private viewers = new Map<WebSocket, ReturnType<typeof setInterval>>();
  private caPem = '';
  private secure = false;
  private vapid: { publicKey: string; privateKey: string } | null = null;

  constructor(private deps: PhoneDeps) {
    try { this.devices = JSON.parse(fs.readFileSync(this.file('phones.json'), 'utf8')); } catch { /* none yet */ }
  }

  private file(n: string) { return path.join(this.deps.dataDir, n); }
  private saveDevices() { fs.writeFileSync(this.file('phones.json'), JSON.stringify(this.devices), { mode: 0o600 }); }
  get running() { return !!this.https; }

  url(): string {
    const ip = lanIps()[0] ?? '127.0.0.1';
    return `${this.secure ? 'https' : 'http'}://${ip}:${HTTPS_PORT}`;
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

    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => this.route(req, res).catch((e) => this.json(res, 500, { error: String(e?.message ?? e) }));
    this.secure = !!tls;
    this.https = tls ? https.createServer(tls, handler) : http.createServer(handler);
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 25 * 1024 * 1024 });
    this.https.on('upgrade', (req, sock, head) => {
      const u = new URL(req.url ?? '/', 'https://x');
      const dev = u.pathname === '/ws' ? this.auth(u.searchParams.get('token')) : null;
      if (!dev) { sock.destroy(); return; }
      this.wss!.handleUpgrade(req, sock, head, (ws) => this.onSocket(ws, dev));
    });
    await new Promise<void>((resolve, reject) => { this.https!.once('error', reject); this.https!.listen(HTTPS_PORT, '0.0.0.0', () => resolve()); });
    this.http = http.createServer((req, res) => this.setupPage(req, res));
    this.http.listen(HTTP_PORT, '0.0.0.0');
  }

  stop() {
    for (const t of this.viewers.values()) clearInterval(t);
    this.viewers.clear();
    this.wss?.clients.forEach((c) => c.close());
    this.https?.close();
    this.http?.close();
    this.https = this.http = null;
    this.wss = null;
    this.deps.onViewing(false);
  }

  // ── auth & pairing ─────────────────────────────────────────
  private auth(token: string | null | undefined): PhoneDevice | null {
    if (!token) return null;
    const h = sha(token);
    const d = this.devices.find((x) => crypto.timingSafeEqual(Buffer.from(x.tokenHash), Buffer.from(h)));
    if (d) d.lastSeen = Date.now();
    return d ?? null;
  }

  private bearer(req: http.IncomingMessage, u: URL) {
    return this.auth((req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || u.searchParams.get('token'));
  }

  async pairingInfo(): Promise<string> {
    if (!this.running) await this.start();
    this.pair = { secret: crypto.randomBytes(18).toString('base64url'), pin: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'), until: Date.now() + 10 * 60_000 };
    const url = `${this.url()}/#pair=${this.pair.secret}`;
    const qr = await QRCode.toDataURL(url, { margin: 1, width: 360, color: { dark: '#0b0d14', light: '#ffffff' } });
    const caUrl = `http://${lanIps()[0] ?? '127.0.0.1'}:${HTTP_PORT}`;
    this.deps.onPairing({ qr, url, pin: this.pair.pin, caUrl });
    return `Pairing is open for 10 minutes — the QR code is showing in the BlueRed window.\n` +
      `On the phone (same Wi-Fi): 1) open ${caUrl} and install the certificate once, 2) scan the QR code, or open ${this.url()} and enter PIN ${this.pair.pin}.`;
  }

  private async doPair(body: any): Promise<{ token: string; id: string } | null> {
    const p = this.pair;
    if (!p || p.until < Date.now()) return null;
    const ok = (body.secret && body.secret === p.secret) || (body.pin && String(body.pin) === p.pin);
    if (!ok) return null;
    const name = String(body.name ?? 'Phone').slice(0, 40);
    if (!(await this.deps.confirmPair(name))) return null;
    this.pair = null;
    this.deps.onPairing(null);
    const token = crypto.randomBytes(32).toString('base64url');
    const dev: PhoneDevice = { id: crypto.randomBytes(6).toString('hex'), name, tokenHash: sha(token), created: Date.now(), lastSeen: Date.now() };
    this.devices.push(dev);
    this.saveDevices();
    this.deps.notifyDesktop('Phone paired', `${name} can now control BlueRed.`);
    return { token, id: dev.id };
  }

  unpair(id: string) {
    this.devices = this.devices.filter((d) => d.id !== id);
    this.saveDevices();
    this.sockets.get(id)?.forEach((s) => s.close());
  }

  status() {
    return {
      enabled: this.running,
      url: this.running ? this.url() : undefined,
      paired: this.devices.map((d) => ({ id: d.id, name: d.name, online: (this.sockets.get(d.id)?.size ?? 0) > 0, lastSeen: d.lastSeen })),
    };
  }

  // ── messaging to phones ────────────────────────────────────
  private broadcast(msg: object, pushFallback?: { title: string; body: string; tag?: string; ring?: boolean; url?: string }) {
    let delivered = 0;
    for (const d of this.devices) {
      const socks = this.sockets.get(d.id);
      if (socks?.size) { socks.forEach((s) => s.send(JSON.stringify(msg))); delivered++; continue; }
      if (pushFallback && d.push && this.vapid) {
        webpush.sendNotification(d.push, JSON.stringify(pushFallback), { TTL: 600, urgency: 'high' }).catch((e) => {
          if (e?.statusCode === 404 || e?.statusCode === 410) { delete d.push; this.saveDevices(); }
        });
        delivered++;
      }
    }
    return delivered;
  }

  async send(kind: 'text' | 'link' | 'file', value: string, title?: string): Promise<string> {
    if (!this.devices.length) return 'No phone is paired yet.';
    if (kind === 'file') {
      if (!fs.existsSync(value)) return `File not found: ${value}`;
      const id = crypto.randomBytes(12).toString('base64url');
      const name = path.basename(value);
      this.downloads.set(id, { file: value, name, until: Date.now() + 24 * 3600_000 });
      const n = this.broadcast({ t: 'file', id, name, size: fs.statSync(value).size }, { title: title ?? 'File from your PC', body: name, url: `/#files` });
      return n ? `Sent ${name} to your phone.` : 'Your phone is offline and push notifications are not set up.';
    }
    const n = this.broadcast({ t: 'notify', title: title ?? (kind === 'link' ? 'Link from your PC' : 'From your PC'), body: value, url: kind === 'link' ? value : undefined },
      { title: title ?? 'BlueRed', body: value, url: kind === 'link' ? value : undefined });
    return n ? 'Sent to your phone.' : 'Your phone is offline and push notifications are not set up.';
  }

  async ring(): Promise<string> {
    if (!this.devices.length) return 'No phone is paired yet.';
    const n = this.broadcast({ t: 'ring' }, { title: '📍 Find my phone', body: 'Tap to stop the alarm', ring: true, tag: 'ring' });
    return n ? 'Ringing your phone now.' : 'Your phone is offline and push notifications are not set up, so I can\'t reach it.';
  }

  // ── WebSocket ──────────────────────────────────────────────
  private onSocket(ws: WebSocket, dev: PhoneDevice) {
    const set = this.sockets.get(dev.id) ?? new Set();
    set.add(ws);
    this.sockets.set(dev.id, set);
    this.saveDevices();
    ws.send(JSON.stringify({ t: 'hello', name: dev.name, vapid: this.vapid?.publicKey ?? null }));
    ws.on('close', () => {
      set.delete(ws);
      this.stopView(ws);
    });
    ws.on('message', (raw) => {
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      this.onMessage(ws, dev, m).catch((e) => ws.send(JSON.stringify({ t: 'error', id: m?.id, message: String(e?.message ?? e) })));
    });
  }

  private stopView(ws: WebSocket) {
    const t = this.viewers.get(ws);
    if (t) clearInterval(t);
    this.viewers.delete(ws);
    if (!this.viewers.size) this.deps.onViewing(false);
  }

  private async onMessage(ws: WebSocket, dev: PhoneDevice, m: any) {
    const reply = (o: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(o));
    switch (m.t) {
      case 'ping': reply({ t: 'pong' }); break;
      case 'ask': {
        const r = await this.deps.ask(String(m.text ?? ''), { onEvent: (ev) => reply({ t: 'event', id: m.id, ev }) });
        reply({ t: 'reply', id: m.id, text: r.text, label: r.label, cost: r.costUsd });
        break;
      }
      case 'remote': reply({ t: 'remote-ok', id: m.id, result: await this.deps.remote(m.cmd as RemoteCommand) }); break;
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
      case 'clipboard': this.deps.clipboardWrite(String(m.text ?? '')); reply({ t: 'clipboard-ok' }); break;
      case 'clip-get': {
        const text = await this.deps.clipboardRead();
        reply({ t: 'clipboard', text: SENSITIVE.test(text.trim()) ? '' : text, hidden: SENSITIVE.test(text.trim()) });
        break;
      }
      case 'camera': {
        const text = await this.deps.vision(String(m.question || 'What is this? Describe it and tell me anything useful.'), { mimeType: m.mime || 'image/jpeg', base64: String(m.image) });
        reply({ t: 'reply', id: m.id, text, label: 'vision' });
        break;
      }
      case 'push-subscribe': dev.push = m.subscription; this.saveDevices(); reply({ t: 'push-ok' }); break;
      case 'found': this.deps.notifyDesktop('Phone found', `${dev.name} stopped ringing.`); break;
    }
  }

  // ── HTTP routes ────────────────────────────────────────────
  private json(res: http.ServerResponse, code: number, body: unknown) {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  private readBody(req: http.IncomingMessage, limit = 2 * 1024 * 1024): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => { size += c.length; if (size > limit) { req.destroy(); reject(new Error('Too large')); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse) {
    const u = new URL(req.url ?? '/', 'https://x');
    const p = u.pathname;
    res.setHeader('x-content-type-options', 'nosniff');
    if (p === '/api/pair' && req.method === 'POST') {
      const body = JSON.parse((await this.readBody(req)).toString() || '{}');
      const r = await this.doPair(body);
      return r ? this.json(res, 200, r) : this.json(res, 403, { error: 'Pairing code wrong or expired — open pairing again on the PC.' });
    }
    if (p === '/api/vapid') return this.json(res, 200, { key: this.vapid?.publicKey ?? null });
    if (p.startsWith('/api/')) {
      const dev = this.bearer(req, u);
      if (!dev) return this.json(res, 401, { error: 'Not paired' });
      if (p === '/api/ping') return this.json(res, 200, { ok: true, name: dev.name });
      if (p === '/api/transcribe' && req.method === 'POST') {
        const audio = await this.readBody(req, 25 * 1024 * 1024);
        const text = await this.deps.transcribe(audio, String(req.headers['content-type'] ?? 'audio/webm'), Number(u.searchParams.get('seconds')) || 5);
        return this.json(res, 200, { text });
      }
      if (p === '/api/upload' && req.method === 'POST') return this.upload(req, res, u, dev);
      if (p.startsWith('/api/download/')) {
        const d = this.downloads.get(p.slice(14));
        if (!d || d.until < Date.now() || !fs.existsSync(d.file)) return this.json(res, 404, { error: 'Expired' });
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(d.file).size, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(d.name)}` });
        fs.createReadStream(d.file).pipe(res);
        return;
      }
      return this.json(res, 404, { error: 'Unknown endpoint' });
    }
    // static PWA
    const rel = p === '/' ? 'index.html' : decodeURIComponent(p.slice(1));
    const f = path.normalize(path.join(this.deps.webDir, rel));
    if (!f.startsWith(this.deps.webDir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end('Not found'); return; }
    const type: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
    res.writeHead(200, { 'content-type': type[path.extname(f)] ?? 'application/octet-stream', 'cache-control': p.endsWith('sw.js') ? 'no-cache' : 'no-cache' });
    fs.createReadStream(f).pipe(res);
  }

  private async upload(req: http.IncomingMessage, res: http.ServerResponse, u: URL, dev: PhoneDevice) {
    const name = path.basename(u.searchParams.get('name') ?? 'file').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 150) || 'file';
    if (BLOCKED_EXT.test(name)) return this.json(res, 415, { error: 'For safety, programs and scripts can\'t be sent to the PC.' });
    const expected = u.searchParams.get('sha256');
    fs.mkdirSync(this.deps.transfersDir, { recursive: true });
    let target = path.join(this.deps.transfersDir, name);
    for (let i = 2; fs.existsSync(target); i++) target = path.join(this.deps.transfersDir, `${path.parse(name).name} (${i})${path.extname(name)}`);
    const tmp = `${target}.part`;
    const hash = crypto.createHash('sha256');
    let size = 0;
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(tmp);
      req.on('data', (c: Buffer) => { size += c.length; hash.update(c); if (size > 2 * 1024 ** 3) { req.destroy(); reject(new Error('Files over 2 GB are not supported.')); } });
      req.pipe(out);
      out.on('finish', resolve);
      out.on('error', reject);
      req.on('error', reject);
    });
    const digest = hash.digest('hex');
    if (expected && expected !== digest) { fs.rmSync(tmp, { force: true }); return this.json(res, 422, { error: 'File got corrupted in transit — try again.' }); }
    fs.renameSync(tmp, target);
    this.deps.notifyDesktop(`Received from ${dev.name}`, path.basename(target));
    return this.json(res, 200, { saved: path.basename(target), size, sha256: digest });
  }

  /** Plain-HTTP page: how to install the CA, plus the certificate itself. */
  private setupPage(req: http.IncomingMessage, res: http.ServerResponse) {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/bluered-ca.crt' && this.caPem) {
      res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="BlueRed-CA.crt"' });
      res.end(caDer(this.caPem));
      return;
    }
    const app = this.url();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>BlueRed phone setup</title>
<style>body{font:16px/1.5 system-ui;background:#0b0d14;color:#e5e7eb;margin:0;padding:24px;max-width:560px}h1{font-size:24px}a.b{display:block;text-align:center;padding:14px;border-radius:12px;background:linear-gradient(135deg,#3b82f6,#8b5cf6,#ef4444);color:#fff;text-decoration:none;font-weight:600;margin:14px 0}ol{padding-left:20px}li{margin:8px 0}small{color:#94a3b8}code{background:#1e2233;padding:2px 6px;border-radius:6px}</style></head><body>
<h1>Connect your phone to BlueRed</h1>
<p>Do this once. Everything stays on your Wi-Fi.</p>
<a class="b" href="/bluered-ca.crt">1 · Download the BlueRed certificate</a>
<ol>
<li><b>Android:</b> Settings → Security → More security settings → Encryption &amp; credentials → Install a certificate → <i>CA certificate</i> → pick <code>BlueRed-CA.crt</code>.</li>
<li><b>iPhone:</b> open the download → Settings → <i>Profile Downloaded</i> → Install. Then Settings → General → About → Certificate Trust Settings → turn on <i>BlueRed Local CA</i>.</li>
</ol>
<a class="b" href="${app}">2 · Open the BlueRed phone app</a>
<p><small>Then scan the QR code shown on your PC, or enter the PIN. Tap “Add to Home screen” to install it like an app.</small></p>
</body></html>`);
  }
}
