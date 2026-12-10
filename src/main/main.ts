import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, net, Notification, protocol, screen, session, shell, Tray,
} from 'electron';
import { Agent, type AgentEvent, type AgentReply } from '../core/agent.ts';
import { JobManager, type Job } from '../core/jobs.ts';
import { MemoryStore, type MemoryItem, type MemoryKind } from '../core/memory.ts';
import { providers } from '../core/providers/index.ts';
import { ExpenseBook, type Transaction } from '../core/expenses.ts';
import { FaceStore, type KnownPerson } from '../core/faces.ts';
import { Guardian, type GuardianState } from '../core/guardian.ts';
import { MacroStore, type Macro } from '../core/macros.ts';
import { getPersona, PERSONAS } from '../core/personas.ts';
import { classify } from '../core/router/classifier.ts';
import { Scheduler, type ScheduledItem } from '../core/scheduler.ts';
import { SkillStore, type Skill } from '../core/skills.ts';
import { TaskBoard, type Task } from '../core/tasks.ts';
import { isSensitiveClip } from '../core/tools/files2.ts';
import { BudgetLedger, type LedgerData } from '../core/router/budget.ts';
import { Router } from '../core/router/router.ts';
import { ALL_TOOLS, type Host, type Tool, type UiBridge } from '../core/tools/index.ts';
import { transcribe } from '../core/transcribe.ts';
import { PROVIDERS, type ImagePart, type ProviderId } from '../core/types.ts';
import { InputHelper } from './input.ts';
import { ImapMailClient } from './mail.ts';
import { PhoneServer, type RemoteCommand } from './phone/server.ts';
import { UiRequests } from './uibridge.ts';
import { YouTube } from './youtube.ts';
import { loadDotEnv, SettingsStore, type SettingsPatch } from './settings.ts';
import { downloadModel, findModel, modelCandidates, WAKE_MODEL_FILE } from './wakeModel.ts';

const HOTKEY = 'CommandOrControl+Shift+Space';
const APP_URL = 'app://bluered/index.html';

// Renderer is served from app:// so its Web Worker (wake word) and WASM load like a normal site.
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

if (!app.requestSingleInstanceLock()) app.quit();

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;

// ── helpers ───────────────────────────────────────────────────
const dataDir = () => app.getPath('userData');
function jsonStore<T>(name: string, fallback: T) {
  const file = path.join(dataDir(), name);
  return {
    load(): T {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
    },
    save(v: T) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(v));
    },
  };
}

type RunResult = { stdout: string; stderr: string; code: number };

function powershell(script: string, env: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env: { ...process.env, ...env }, windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ stdout: String(stdout), stderr: String(stderr), code: err ? ((err as any).code ?? 1) : 0 }),
    );
  });
}

/** Run a command in a folder for the coding agent, capturing output and killing it on timeout. */
function runIn(command: string, cwd: string, timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const child = isWin
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { cwd, windowsHide: true })
      : spawn('sh', ['-c', command], { cwd });
    let stdout = '', stderr = '';
    const cap = (s: string, add: string) => (s + add).slice(-200_000);
    child.stdout.on('data', (d) => (stdout = cap(stdout, String(d))));
    child.stderr.on('data', (d) => (stderr = cap(stderr, String(d))));
    const timer = setTimeout(() => {
      stderr += `\n[killed after ${Math.round(timeoutMs / 1000)}s]`;
      if (isWin && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
      else child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, code: code ?? 1 }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ stdout, stderr: String(e.message), code: 1 }); });
  });
}

async function captureScreen(): Promise<ImagePart> {
  const wasVisible = win?.isVisible();
  win?.hide();
  await new Promise((r) => setTimeout(r, 250)); // let the HUD disappear before the shot
  try {
    const { width, height } = screen.getPrimaryDisplay().size;
    const scale = Math.min(1, 1600 / width);
    const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) } });
    if (!src) throw new Error('No screen source available');
    return { mimeType: 'image/jpeg', base64: src.thumbnail.toJPEG(80).toString('base64') };
  } finally {
    if (wasVisible) win?.showInactive();
  }
}

const send = (channel: string, payload?: unknown) => win?.webContents.send(channel, payload);
const wakeModelCandidates = () => modelCandidates({ resourcesPath: app.isPackaged ? process.resourcesPath : undefined, appPath: app.getAppPath(), userData: dataDir() });

// ── core wiring ───────────────────────────────────────────────
function createCore() {
  loadDotEnv(path.join(app.getAppPath(), '.env'));
  loadDotEnv(path.join(dataDir(), '.env'));
  const settings = new SettingsStore(dataDir());
  const ledger = new BudgetLedger(jsonStore<LedgerData | null>('usage.json', null));
  const router = new Router(() => settings.routerConfig(), ledger);
  const memory = new MemoryStore(jsonStore<MemoryItem[]>('memory.json', []));
  const jobs = new JobManager(jsonStore<Job[]>('jobs.json', []));
  const mail = new ImapMailClient(() => settings.mailConfig());
  const macros = new MacroStore(jsonStore<Macro[]>('macros.json', []));
  const skills = new SkillStore(jsonStore<Skill[]>('skills.json', []));
  const tasks = new TaskBoard(jsonStore<Task[]>('tasks.json', []));
  const expenses = new ExpenseBook(jsonStore<Transaction[]>('expenses.json', []));
  const guardian = new Guardian(jsonStore<GuardianState | null>('guardian.json', null));
  const faces = new FaceStore(jsonStore<KnownPerson[]>('faces.json', []));
  const workDir = path.join(os.homedir(), 'BlueRed');
  fs.mkdirSync(workDir, { recursive: true });

  const host: Host = {
    platform: process.platform,
    homeDir: os.homedir(),
    workDir,
    openExternal: (url) => shell.openExternal(url),
    openPath: (p) => shell.openPath(p),
    clipboardRead: () => clipboard.readText(),
    clipboardWrite: (t) => clipboard.writeText(t),
    notify: (title, body) => new Notification({ title, body, icon: path.join(__dirname, 'icon.png') }).show(),
    speak: (text) => send('speak', text),
    async confirm(message) {
      if (win && !win.isVisible()) win.show();
      const opts = { type: 'question' as const, buttons: ['Allow', 'Cancel'], defaultId: 1, cancelId: 1, title: 'BlueRed', message };
      const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
      return r.response === 0;
    },
    captureScreen,
    powershell,
    run: runIn,
    fetch: globalThis.fetch,
    trash: (p) => shell.trashItem(p),
    reveal: (p) => shell.showItemInFolder(p),
    htmlToPdf,
    input: (cmd) => input.send(cmd),
    screenSize: () => {
      const d = screen.getPrimaryDisplay();
      return { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) };
    },
  };

  const personas = {
    active: () => getPersona(settings.get().persona),
    set: (id: string) => {
      const p = getPersona(id);
      settings.update({ persona: p.id });
      send('persona', p);
      return p;
    },
  };

  const prefs = {
    get: (k: string) => (k === 'appVersion' ? app.getVersion() : k === 'startWithWindows' ? String(settings.get().startWithWindows) : settings.pref(k)),
    set: (k: string, v: string) => {
      if (k === 'startWithWindows') { settings.update({ startWithWindows: v === 'true' }); applyLoginItem(v === 'true'); return; }
      settings.setPref(k, v);
    },
  };

  const youtube = new YouTube(
    () => settings.youtubeCreds(),
    (t) => settings.saveYoutubeRefresh(t),
    (u) => shell.openExternal(u),
    jsonStore<{ subs: number; views: number; at: number } | null>('youtube-snapshot.json', null),
  );

  // Clipboard history (passwords / codes are never kept).
  const clipHistory: string[] = [];
  let lastClip = '';
  setInterval(async () => {
    let t = '';
    try { t = await clipboard.readText(); } catch { return; }
    if (!t || t === lastClip) return;
    lastClip = t;
    if (isSensitiveClip(t) || t.length > 20_000) return;
    const i = clipHistory.indexOf(t);
    if (i >= 0) clipHistory.splice(i, 1);
    clipHistory.unshift(t);
    clipHistory.length = Math.min(clipHistory.length, 50);
  }, 1500);

  const ui: UiBridge = {
    async cameraFrames(count, purpose) {
      if (win && !win.isVisible()) win.showInactive();
      try { return await uiRequests.request<ImagePart[]>('camera', { count, purpose }, 25_000); } catch { return []; }
    },
    recorder: (action, opts) => recorder.control(action, opts),
    whiteboard: (action, payload) => board.control(action, payload),
    async hud(action, position) {
      if (!win) return 'Window not ready.';
      if (action === 'hide') { win.hide(); return 'Hidden — press Ctrl+Shift+Space to bring me back.'; }
      if (action === 'show') { win.show(); return 'Here.'; }
      const wa = screen.getPrimaryDisplay().workArea;
      const [w, h] = win.getSize();
      const pos: Record<string, [number, number]> = {
        'top-left': [wa.x + 24, wa.y + 24], 'top-right': [wa.x + wa.width - w - 24, wa.y + 24],
        'bottom-left': [wa.x + 24, wa.y + wa.height - h - 24], 'bottom-right': [wa.x + wa.width - w - 24, wa.y + wa.height - h - 24],
        center: [wa.x + Math.round((wa.width - w) / 2), wa.y + Math.round((wa.height - h) / 2)],
      };
      const p = pos[position ?? 'bottom-right'] ?? pos['bottom-right'];
      win.setPosition(p[0], p[1]);
      return `Moved to the ${position}.`;
    },
    setCommentary: async (on, style) => commentary.set(on, style),
    clipboardHistory: () => [...clipHistory],
  };

  const plugins = pluginManager(settings, host);
  plugins.load(false).catch(() => {});
  let agentRef: Agent | null = null;
  const phone: PhoneServer = new PhoneServer({
    dataDir: dataDir(),
    webDir: path.join(__dirname, 'phone'),
    transfersDir: path.join(app.getPath('downloads'), 'BlueRed Transfers'),
    ask: (text, opts) => askSerial(text, { fromPhone: true, onEvent: opts.onEvent }),
    transcribe: (audio, mime, seconds) => transcribe(new Uint8Array(audio), mime, seconds, (p) => settings.getKey(p), ledger),
    vision: (q, img) => agentRef!.askVision(q, img),
    confirmPair: async (name) => {
      win?.show();
      const r = await dialog.showMessageBox(win!, { type: 'question', buttons: ['Allow', 'Cancel'], defaultId: 0, cancelId: 1, title: 'BlueRed', message: `Pair "${name}" with BlueRed?`, detail: 'It will be able to chat with BlueRed, control this PC (mouse, keyboard, media), see the screen when you open View screen, and exchange files.' });
      return r.response === 0;
    },
    remote: (cmd) => phoneRemote(cmd),
    captureFrame: async () => {
      const { width, height } = screen.getPrimaryDisplay().size;
      const scale = Math.min(1, 1100 / width);
      const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) } });
      return src.thumbnail.toJPEG(55);
    },
    notifyDesktop: (t, b) => host.notify(t, b),
    clipboardWrite: (t) => clipboard.writeText(t),
    clipboardRead: async () => await clipboard.readText(),
    onViewing: (on) => send('phone:viewing', on),
    onPairing: (info) => { if (info) { win?.show(); } send('phone:pairing', info); },
  });

  const agent: Agent = new Agent({
    router,
    ledger,
    providers,
    getKey: (p) => settings.getKey(p),
    tools: () => [...ALL_TOOLS, ...plugins.tools, ...pluginTools],
    toolCtx: { host, scheduler: null as unknown as Scheduler, memory, jobs, mail, macros, skills, tasks, expenses, guardian, faces, personas, ui, phone, youtube, prefs },
    userName: () => settings.get().userName,
    persona: () => personas.active(),
    memoryContext: () => memory.promptSummary(),
  });
  agentRef = agent;

  // One request at a time across the HUD, the phone and scheduled actions.
  let chain: Promise<unknown> = Promise.resolve();
  function askSerial(text: string, opts: { fromPhone?: boolean; voiceProfile?: number[]; images?: ImagePart[]; onEvent?: (e: any) => void; signal?: AbortSignal }): Promise<AgentReply & { guest: boolean }> {
    const run = (): Promise<AgentReply & { guest: boolean }> => agent.ask(text, opts);
    const next: Promise<AgentReply & { guest: boolean }> = chain.then(run, run);
    chain = next.catch(() => {});
    return next;
  }

  async function phoneRemote(cmd: RemoteCommand): Promise<string> {
    const ctx = agent.context;
    switch (cmd.op) {
      case 'move': return input.send({ op: 'move', x: cmd.dx, y: cmd.dy, relative: true });
      case 'click': return input.send({ op: 'click', button: cmd.button ?? 'left', double: cmd.double });
      case 'tapAt': { const s = host.screenSize!(); return input.send({ op: 'click', x: Math.round(cmd.fx * s.width), y: Math.round(cmd.fy * s.height) }); }
      case 'scroll': return input.send({ op: 'scroll', amount: Math.max(-10, Math.min(10, cmd.amount)) });
      case 'keys': return input.send({ op: 'keys', combo: String(cmd.combo).slice(0, 40) });
      case 'type': return input.send({ op: 'type', text: String(cmd.text).slice(0, 2000) });
      case 'media': return ctx.callTool('media_control', { action: cmd.action });
      case 'volume': return ctx.callTool('set_volume', { level: cmd.level });
      case 'lock': await powershell("& rundll32.exe 'user32.dll,LockWorkStation'"); return 'lock';
      case 'app': return ctx.callTool('open_app', { name: cmd.name });
      default: return 'Unknown remote command.';
    }
  }

  // Scheduled reminders / actions / macros / briefings.
  const scheduler = new Scheduler(jsonStore<ScheduledItem[]>('schedule.json', migrateReminders()), async (item) => {
    if (item.kind === 'reminder') {
      host.notify('BlueRed reminder', item.text);
      host.speak(`Reminder: ${item.text}`);
      send('reminder', { text: item.text });
      if (phone.status().paired.length) phone.send('text', item.text, '⏰ Reminder').catch(() => {});
      return;
    }
    let result = '';
    if (item.kind === 'macro') result = await agent.context.callTool('run_macro', { name: item.text });
    else {
      const prompt = item.kind === 'briefing' ? 'Give me my daily briefing.' : item.text;
      const tools = item.kind === 'briefing' ? agent.allTools().filter((t: Tool) => t.name === 'daily_briefing' || t.name === 'get_weather') : agent.allTools();
      const r = await agent.runTask(prompt, {
        system: item.kind === 'briefing'
          ? 'Call daily_briefing, then deliver it as a warm, natural spoken summary in under 120 words.'
          : 'You are BlueRed carrying out a task the user scheduled earlier. Do it now with your tools, then report the outcome in one or two sentences.',
        tools, category: classify(prompt).category, maxSteps: 12,
      });
      result = r.text;
    }
    host.speak(result.slice(0, 600));
    host.notify(item.kind === 'briefing' ? 'Daily briefing' : 'Scheduled task done', result.slice(0, 200));
    send('scheduled', { kind: item.kind, text: item.text, result });
  });
  (agent.context as any).scheduler = scheduler;

  jobs.onChange((j) => {
    send('jobs:update', j);
    if (j.status === 'done') {
      host.notify(j.kind === 'research' ? 'Research report ready' : 'Background job finished', j.title);
      host.speak(j.kind === 'research' ? `Your research on ${j.title} is ready.` : `${j.title} is finished.`);
    } else if (j.status === 'failed') {
      host.notify('Background job failed', `${j.title}: ${j.summary ?? ''}`.slice(0, 200));
    }
  });

  const commentary = new Commentary(agent, host, () => personas.active());
  return { settings, ledger, router, agent, memory, jobs, mail, host, scheduler, phone, youtube, personas, askSerial, guardian };
}

function migrateReminders(): ScheduledItem[] {
  // v1 kept plain reminders in reminders.json — carry them over once.
  try {
    const old: { id: string; at: number; text: string }[] = JSON.parse(fs.readFileSync(path.join(dataDir(), 'reminders.json'), 'utf8'));
    return old.filter((r) => r.at > Date.now()).map((r) => ({ id: r.id, kind: 'reminder', text: r.text, next: r.at, recurrence: 'once', created: Date.now() }));
  } catch {
    return [];
  }
}

/** HTML → PDF with Chromium's own print engine (perfect Unicode, ₹, Hindi). */
async function htmlToPdf(html: string, out: string) {
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } });
  try {
    await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    const pdf = await w.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 } });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, pdf);
  } finally {
    w.destroy();
  }
}

/** Screen recordings: the HUD captures (screen + system audio + mic) and streams chunks here. */
class Recorder {
  private file: fs.WriteStream | null = null;
  private filePath = '';
  private started = 0;
  private pausedAt = 0;
  private pausedTotal = 0;

  async control(action: 'start' | 'pause' | 'resume' | 'stop' | 'status', opts?: { audio?: boolean }): Promise<string> {
    const elapsed = () => {
      const ms = (this.pausedAt || Date.now()) - this.started - this.pausedTotal;
      return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
    };
    if (action === 'status') return this.file ? `Recording${this.pausedAt ? ' (paused)' : ''} — ${elapsed()} so far → ${this.filePath}` : 'Not recording.';
    if (action === 'start') {
      if (this.file) return 'Already recording.';
      const dir = path.join(app.getPath('videos'), 'BlueRed Recordings');
      fs.mkdirSync(dir, { recursive: true });
      this.filePath = path.join(dir, `Recording ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.webm`);
      this.file = fs.createWriteStream(this.filePath);
      this.started = Date.now(); this.pausedAt = 0; this.pausedTotal = 0;
      try {
        await uiRequests.request('recorder', { action: 'start', audio: opts?.audio !== false }, 20_000);
      } catch (e) {
        this.file.close(); this.file = null; fs.rmSync(this.filePath, { force: true });
        return `Could not start recording: ${(e as Error).message}`;
      }
      send('rec:state', 'recording');
      return 'Recording the screen. Say "stop recording" when you\'re done.';
    }
    if (!this.file) return 'Not recording.';
    if (action === 'pause') { await uiRequests.request('recorder', { action: 'pause' }); this.pausedAt = Date.now(); send('rec:state', 'paused'); return 'Paused.'; }
    if (action === 'resume') { await uiRequests.request('recorder', { action: 'resume' }); this.pausedTotal += Date.now() - this.pausedAt; this.pausedAt = 0; send('rec:state', 'recording'); return 'Recording again.'; }
    // stop
    const length = elapsed();
    await uiRequests.request('recorder', { action: 'stop' }, 30_000).catch(() => {});
    await new Promise<void>((r) => this.file!.end(r));
    this.file = null;
    send('rec:state', 'idle');
    shell.showItemInFolder(this.filePath);
    return `Saved ${length} recording to ${this.filePath}`;
  }

  chunk(data: ArrayBuffer) {
    this.file?.write(Buffer.from(data));
  }
}

/** Whiteboard lessons in their own window. */
class Board {
  private w: BrowserWindow | null = null;
  private ready: Promise<void> | null = null;
  private markReady: (() => void) | null = null;

  constructor(private voice: () => { rate: number; pitch: number; prefer: string[] }) {}

  onReady() { this.markReady?.(); }

  private open() {
    if (this.w && !this.w.isDestroyed()) { this.w.show(); return this.ready!; }
    this.w = new BrowserWindow({
      width: 1180, height: 800, title: 'BlueRed Whiteboard', backgroundColor: '#0b0f14', autoHideMenuBar: true,
      icon: path.join(__dirname, 'icon.png'),
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
    });
    this.ready = new Promise((r) => (this.markReady = r));
    this.w.loadURL('app://bluered/whiteboard/index.html');
    this.w.on('closed', () => { this.w = null; });
    return this.ready;
  }

  async control(action: 'open' | 'draw' | 'clear' | 'save' | 'close', payload?: unknown): Promise<string> {
    if (action === 'close') { this.w?.close(); return 'Whiteboard closed.'; }
    if (action === 'save') {
      if (!this.w) return 'The whiteboard is not open.';
      const img = await this.w.webContents.capturePage();
      const dir = path.join(app.getPath('pictures'), 'BlueRed Whiteboards');
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, `Whiteboard ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.png`);
      fs.writeFileSync(f, img.toPNG());
      return `Saved ${f}`;
    }
    await this.open();
    if (action === 'open') this.w!.webContents.send('board', { action: 'open', lesson: payload, voice: this.voice() });
    else if (action === 'draw') this.w!.webContents.send('board', { action: 'draw', step: payload, voice: this.voice() });
    else this.w!.webContents.send('board', { action: 'clear' });
    return 'Done.';
  }
}

/** Live commentary: glances at the screen every ~25 s and reacts out loud, like a co-host. */
class Commentary {
  private timer: ReturnType<typeof setInterval> | null = null;
  private style = '';
  private last = '';
  private until = 0;
  private busy = false;

  constructor(private agent: Agent, private host: Host, private persona: () => { name: string; style: string }) {}

  set(on: boolean, style?: string): string {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!on) return 'Commentary off.';
    this.style = style ?? 'an upbeat co-host';
    this.until = Date.now() + 45 * 60_000;
    this.timer = setInterval(() => this.tick(), 25_000);
    setTimeout(() => this.tick(), 1500);
    return `Commentary on — I'll react as ${this.style}. It switches itself off after 45 minutes.`;
  }

  private async tick() {
    if (this.busy) return;
    if (Date.now() > this.until) { this.set(false); return; }
    this.busy = true;
    try {
      const shot = await captureScreenQuiet();
      const reply = await this.agent.askVision(
        `You are live commentary for the user's screen, in the voice of ${this.style}. ${this.persona().style} ` +
        `Previous line: "${this.last}". Say ONE short, specific, natural reaction (max 20 words) to what is happening now. If nothing meaningful changed, reply exactly SKIP.`, shot);
      const line = reply.trim();
      if (line && !/^skip\.?$/i.test(line) && line !== this.last) { this.last = line; this.host.speak(line); }
    } catch { /* skip this round */ } finally { this.busy = false; }
  }
}

async function captureScreenQuiet(): Promise<ImagePart> {
  const { width, height } = screen.getPrimaryDisplay().size;
  const scale = Math.min(1, 1280 / width);
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) } });
  return { mimeType: 'image/jpeg', base64: src.thumbnail.toJPEG(70).toString('base64') };
}

const uiRequests = new UiRequests(() => win?.webContents ?? null);
const input = new InputHelper();
const recorder = new Recorder();
const board = new Board(() => getPersona(currentPersonaId).voice);
let currentPersonaId = 'blue';
let pluginTools: Tool[] = [];

/**
 * Plugins: hand-written .js files in ~/BlueRed/plugins exporting
 * { name, description, parameters?, run(args, api) }. A plugin runs with full
 * Node access, so each file must be approved once (by content hash) before it loads.
 */
function pluginManager(settings: SettingsStore, host: Host) {
  const dir = path.join(host.workDir, 'plugins');
  const approved = () => new Set((settings.pref('approvedPlugins') ?? '').split(',').filter(Boolean));
  const load = async (askNew: boolean): Promise<string[]> => {
    fs.mkdirSync(dir, { recursive: true });
    const report: string[] = [];
    const ok = approved();
    const loaded: Tool[] = [];
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
      const full = path.join(dir, f);
      const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').slice(0, 16);
      if (!ok.has(hash)) {
        if (!askNew || !(await host.confirm(`Load the plugin "${f}"?\n\nPlugins are programs with full access to this PC. Only allow files you wrote or trust.`))) { report.push(`${f}: not approved`); continue; }
        ok.add(hash);
        settings.setPref('approvedPlugins', [...ok].join(','));
      }
      try {
        const req = createRequire(full);
        delete req.cache[req.resolve(full)];
        const mod = req(full);
        const p = mod.default ?? mod;
        if (typeof p?.run !== 'function' || !p.name) throw new Error('must export { name, description, run(args, api) }');
        const name = `plugin_${String(p.name).toLowerCase().replace(/[^a-z0-9_]+/g, '_')}`;
        loaded.push({
          name,
          description: `[plugin] ${p.description ?? p.name}`,
          parameters: p.parameters?.type === 'object' ? p.parameters : { type: 'object', properties: {} },
          async run(args, ctx) {
            const out = await p.run(args, { callTool: ctx.callTool, fetch: globalThis.fetch, notify: host.notify, speak: host.speak, workDir: host.workDir });
            return typeof out === 'string' ? out : JSON.stringify(out ?? 'Done.');
          },
        });
        report.push(`${f}: loaded as ${name}`);
      } catch (e: any) {
        report.push(`${f}: failed — ${e.message}`);
      }
    }
    pluginTools = loaded;
    return report;
  };
  const tools: Tool[] = [
    {
      name: 'load_plugins',
      description: 'Load or reload plugins from the BlueRed\\plugins folder (new files ask for approval first).',
      parameters: { type: 'object', properties: {} },
      async run() { const r = await load(true); return r.length ? r.join('\n') : `No plugins found. Put .js files in ${dir}.`; },
    },
    {
      name: 'list_plugins',
      description: 'List loaded plugins.',
      parameters: { type: 'object', properties: {} },
      async run() { return pluginTools.length ? pluginTools.map((t) => `${t.name} — ${t.description}`).join('\n') : `No plugins loaded. Folder: ${dir}`; },
    },
  ];
  return { load, tools };
}

function applyLoginItem(enabled: boolean) {
  if (!app.isPackaged) return; // dev builds would register electron.exe itself
  app.setLoginItemSettings({ openAtLogin: enabled, args: ['--hidden'] });
}

function createWindow(startHidden: boolean) {
  const { workArea } = screen.getPrimaryDisplay();
  const width = 440, height = 680;
  win = new BrowserWindow({
    width, height, minWidth: 360, minHeight: 420,
    x: workArea.x + workArea.width - width - 24,
    y: workArea.y + workArea.height - height - 24,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    show: false,
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.loadURL(APP_URL);
  win.once('ready-to-show', () => { if (!startHidden) win?.show(); });
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win?.hide(); }
  });
  // Links clicked inside replies open in the real browser, never inside the HUD.
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) e.preventDefault(); });
}

function toggleWindow(listen = false) {
  if (!win) return;
  if (win.isVisible() && win.isFocused() && !listen) win.hide();
  else { win.show(); win.focus(); if (listen) send('hotkey:listen'); }
}

app.whenReady().then(() => {
  // Serve the HUD and the wake-word model.
  const rendererDir = path.join(__dirname, 'renderer');
  protocol.handle('app', (req) => {
    const rel = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '');
    let file: string | null;
    if (rel === `models/${WAKE_MODEL_FILE}`) file = findModel(wakeModelCandidates());
    else {
      file = path.normalize(path.join(rendererDir, rel || 'index.html'));
      if (!file.startsWith(rendererDir)) file = null;
    }
    if (!file || !fs.existsSync(file)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  // Microphone for voice input / wake word; nothing else.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media' || permission === 'display-capture' || permission === 'clipboard-sanitized-write'));

  const core = createCore();
  applyLoginItem(core.settings.get().startWithWindows);
  currentPersonaId = core.personas.active().id;
  core.scheduler.start();
  if (core.settings.get().phoneEnabled) core.phone.start().catch((e) => console.warn('Phone companion failed to start:', e));
  // Screen recording: grant the HUD the primary screen + system audio without a picker.
  session.defaultSession.setDisplayMediaRequestHandler((_req, cb) => {
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => cb({ video: sources[0], audio: process.platform === 'win32' ? 'loopback' : undefined }));
  });
  let controller: AbortController | null = null;

  ipcMain.handle('agent:ask', async (_e, text: string, images?: ImagePart[], voiceProfile?: number[]) => {
    if (controller) throw new Error('Still working on the last request.');
    controller = new AbortController();
    try {
      const profile = Array.isArray(voiceProfile) && voiceProfile.length < 200 ? voiceProfile.map(Number) : undefined;
      return await core.askSerial(String(text), { images, voiceProfile: profile, signal: controller.signal, onEvent: (ev: AgentEvent) => send('agent:event', ev) });
    } finally {
      controller = null;
    }
  });
  ipcMain.handle('ui:response', (_e, id: string, ok: boolean, data: unknown) => uiRequests.respond(String(id), !!ok, data));
  ipcMain.handle('rec:chunk', (_e, data: ArrayBuffer) => recorder.chunk(data));
  ipcMain.handle('board:ready', () => board.onReady());
  ipcMain.handle('personas:list', () => PERSONAS.map(({ id, name, greeting, accent, voice }) => ({ id, name, greeting, accent, voice })));
  ipcMain.handle('phone:status', () => core.phone.status());
  ipcMain.handle('phone:pair', async () => {
    if (!core.settings.get().phoneEnabled) core.settings.update({ phoneEnabled: true });
    return core.phone.pairingInfo();
  });
  ipcMain.handle('phone:unpair', (_e, id: string) => core.phone.unpair(String(id)));
  ipcMain.handle('youtube:connect', async () => {
    try { return { ok: true, message: await core.youtube.connect() }; } catch (e: any) { return { ok: false, message: e.message }; }
  });
  ipcMain.handle('agent:cancel', () => { controller?.abort(); });
  ipcMain.handle('agent:reset', () => core.agent.reset());

  ipcMain.handle('voice:transcribe', (_e, audio: ArrayBuffer, mime: string, seconds: number) =>
    transcribe(new Uint8Array(audio), String(mime), Number(seconds) || 0, (p) => core.settings.getKey(p), core.ledger));

  ipcMain.handle('wake:ensureModel', async () => {
    if (findModel(wakeModelCandidates())) return { ready: true };
    const dest = path.join(dataDir(), 'models', WAKE_MODEL_FILE);
    let last = 0;
    await downloadModel(dest, (p) => { if (p - last > 0.02 || p === 1) { last = p; send('wake:progress', p); } });
    return { ready: true };
  });

  ipcMain.handle('settings:get', () => core.settings.public());
  ipcMain.handle('settings:save', (_e, patch: SettingsPatch) => {
    core.settings.update(patch);
    core.router.resetCooldowns();
    if (patch.startWithWindows !== undefined) applyLoginItem(patch.startWithWindows);
    if (patch.persona) { currentPersonaId = core.personas.active().id; send('persona', core.personas.active()); }
    if (patch.phoneEnabled === true) core.phone.start().catch((e) => core.host.notify('Phone companion', `Could not start: ${e.message}`));
    if (patch.phoneEnabled === false) core.phone.stop();
    return core.settings.public();
  });
  ipcMain.handle('settings:test', async (_e, p: ProviderId) => {
    if (!PROVIDERS.includes(p)) throw new Error('Unknown provider');
    const key = core.settings.getKey(p);
    if (!key) return { ok: false, message: 'No key saved.' };
    const model = core.settings.models().filter((m) => m.provider === p).sort((a, b) => a.inputPrice - b.inputPrice)[0];
    if (!model) return { ok: false, message: 'No model configured for this provider.' };
    try {
      const r = await providers[p].chat(key, { model: model.id, system: 'Reply with exactly: OK', messages: [{ role: 'user', content: 'ping' }], maxTokens: 16 });
      return { ok: true, message: `${model.label} replied: ${r.text.slice(0, 40) || '(empty)'}` };
    } catch (e: any) {
      return { ok: false, message: `${e.kind ?? 'error'}: ${e.message}` };
    }
  });
  ipcMain.handle('email:test', async () => {
    try {
      return { ok: true, message: await core.mail.test() };
    } catch (e: any) {
      const msg = String(e?.responseText ?? e?.message ?? e);
      return { ok: false, message: /auth|credential|invalid|login/i.test(msg) ? `Sign-in failed — use an app password, not your normal password. (${msg.slice(0, 120)})` : msg.slice(0, 200) };
    }
  });

  ipcMain.handle('usage:get', () => ({ ledger: core.ledger.snapshot(), health: core.router.health() }));

  ipcMain.handle('jobs:list', () => core.jobs.list());
  ipcMain.handle('jobs:cancel', (_e, id: string) => core.jobs.cancel(String(id)));
  ipcMain.handle('jobs:open', (_e, id: string) => {
    const j = core.jobs.get(String(id));
    return j?.output ? shell.openPath(j.output) : 'No output yet.';
  });

  ipcMain.handle('memory:list', () => core.memory.all());
  ipcMain.handle('memory:delete', (_e, id: string) => core.memory.remove(String(id)));
  ipcMain.handle('memory:add', (_e, m: { kind: MemoryKind; name: string; details?: string; phone?: string; email?: string }) =>
    core.memory.upsert(m.kind, String(m.name), { details: m.details, phone: m.phone, email: m.email }));

  ipcMain.handle('folder:open', (_e, which: 'reports' | 'projects' | 'home') =>
    shell.openPath(path.join(core.host.workDir, which === 'reports' ? 'Reports' : which === 'projects' ? 'Projects' : '')));
  ipcMain.handle('window:hide', () => win?.hide());
  ipcMain.handle('window:show', () => { win?.show(); win?.focus(); });
  ipcMain.handle('window:pin', (_e, on: boolean) => win?.setAlwaysOnTop(!!on));
  ipcMain.handle('app:info', () => ({ version: app.getVersion(), hotkey: HOTKEY.replace('CommandOrControl', 'Ctrl'), packaged: app.isPackaged, persona: core.personas.active() }));

  createWindow(process.argv.includes('--hidden'));

  const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('BlueRed');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show BlueRed', click: () => toggleWindow() },
    { label: 'Start listening', click: () => toggleWindow(true) },
    { label: 'Open reports folder', click: () => shell.openPath(path.join(core.host.workDir, 'Reports')) },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', () => toggleWindow());

  if (!globalShortcut.register(HOTKEY, () => toggleWindow(true))) console.warn(`Hotkey ${HOTKEY} is taken by another app.`);

  app.on('second-instance', () => toggleWindow());
  app.on('before-quit', () => { quitting = true; core.scheduler.stop(); core.phone.stop(); input.dispose(); });
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => { /* stay in tray */ });
