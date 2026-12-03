import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, net, Notification, protocol, screen, session, shell, Tray,
} from 'electron';
import { Agent, type AgentEvent } from '../core/agent.ts';
import { JobManager, type Job } from '../core/jobs.ts';
import { MemoryStore, type MemoryItem, type MemoryKind } from '../core/memory.ts';
import { providers } from '../core/providers/index.ts';
import { Reminders, type Reminder } from '../core/reminders.ts';
import { BudgetLedger, type LedgerData } from '../core/router/budget.ts';
import { Router } from '../core/router/router.ts';
import { ALL_TOOLS, type Host } from '../core/tools/index.ts';
import { transcribe } from '../core/transcribe.ts';
import { PROVIDERS, type ImagePart, type ProviderId } from '../core/types.ts';
import { ImapMailClient } from './mail.ts';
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
  };

  const reminders = new Reminders(jsonStore<Reminder[]>('reminders.json', []), (r) => {
    host.notify('BlueRed reminder', r.text);
    host.speak(`Reminder: ${r.text}`);
    send('reminder', r);
  });

  jobs.onChange((j) => {
    send('jobs:update', j);
    if (j.status === 'done') {
      host.notify(j.kind === 'research' ? 'Research report ready' : 'Coding project finished', j.title);
      host.speak(j.kind === 'research' ? `Your research on ${j.title} is ready.` : `The ${j.title} project is finished.`);
    } else if (j.status === 'failed') {
      host.notify('Background job failed', `${j.title}: ${j.summary ?? ''}`.slice(0, 200));
    }
  });

  const agent = new Agent({
    router,
    ledger,
    providers,
    getKey: (p) => settings.getKey(p),
    tools: ALL_TOOLS,
    toolCtx: { host, reminders: { add: (at, t) => reminders.add(at, t), list: () => reminders.list(), cancel: (id) => reminders.cancel(id) }, memory, jobs, mail },
    userName: () => settings.get().userName,
    memoryContext: () => memory.promptSummary(),
  });

  return { settings, ledger, router, agent, reminders, memory, jobs, mail, host };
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
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media' || permission === 'clipboard-sanitized-write'));

  const core = createCore();
  applyLoginItem(core.settings.get().startWithWindows);
  let controller: AbortController | null = null;

  ipcMain.handle('agent:ask', async (_e, text: string, images?: ImagePart[]) => {
    if (controller) throw new Error('Still working on the last request.');
    controller = new AbortController();
    try {
      return await core.agent.ask(String(text), { images, signal: controller.signal, onEvent: (ev: AgentEvent) => send('agent:event', ev) });
    } finally {
      controller = null;
    }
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
  ipcMain.handle('app:info', () => ({ version: app.getVersion(), hotkey: HOTKEY.replace('CommandOrControl', 'Ctrl'), packaged: app.isPackaged }));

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
  app.on('before-quit', () => { quitting = true; core.reminders.dispose(); });
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => { /* stay in tray */ });
