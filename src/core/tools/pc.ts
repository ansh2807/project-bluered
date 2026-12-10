import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveUserPath } from './files.ts';
import { bool, clamp, num, str, type Tool, type ToolContext } from './types.ts';

const needInput = (ctx: ToolContext) => {
  if (!ctx.host.input) throw new Error('Keyboard and mouse control is only available on Windows.');
  return ctx.host.input;
};

/** Ask the vision model where something is on screen; returns pixel coordinates. */
export async function locateOnScreen(ctx: ToolContext, target: string): Promise<{ x: number; y: number; note: string } | null> {
  const shot = await ctx.host.captureScreen();
  const reply = await ctx.askVision(
    `Find this on the screenshot: "${target}". Reply with ONLY "x,y" — the centre of it as numbers from 0 to 1000 ` +
    '(0,0 = top-left, 1000,1000 = bottom-right of the image) — or "none" if it is not visible.', shot);
  const m = reply.match(/(\d{1,4}(?:\.\d+)?)\s*,\s*(\d{1,4}(?:\.\d+)?)/);
  if (!m) return null;
  const size = ctx.host.screenSize?.() ?? { width: 1920, height: 1080 };
  return { x: Math.round((clamp(Number(m[1]), 0, 1000) / 1000) * size.width), y: Math.round((clamp(Number(m[2]), 0, 1000) / 1000) * size.height), note: reply };
}

const BROWSER_KEYS: Record<string, string> = {
  new_tab: 'ctrl+t', close_tab: 'ctrl+w', next_tab: 'ctrl+tab', previous_tab: 'ctrl+shift+tab', reopen_tab: 'ctrl+shift+t',
  back: 'alt+left', forward: 'alt+right', reload: 'f5', scroll_down: 'pagedown', scroll_up: 'pageup', find: 'ctrl+f', fullscreen: 'f11',
};

export const pcTools: Tool[] = [
  {
    name: 'type_text',
    description: 'Type text into whatever window has focus (like the user typing). Use press_keys for Enter/shortcuts.',
    parameters: { type: 'object', properties: { text: { type: 'string' }, press_enter: { type: 'boolean' } }, required: ['text'] },
    async run(a, ctx) {
      const input = needInput(ctx);
      await input({ op: 'type', text: str(a.text) });
      if (bool(a.press_enter)) await input({ op: 'keys', combo: 'enter' });
      return `Typed ${str(a.text).length} characters.`;
    },
  },
  {
    name: 'press_keys',
    description: 'Press a key or shortcut, e.g. "enter", "ctrl+s", "alt+tab", "win+d", "ctrl+shift+esc", "f5".',
    parameters: { type: 'object', properties: { keys: { type: 'string' }, times: { type: 'number' } }, required: ['keys'] },
    async run(a, ctx) {
      const input = needInput(ctx);
      const n = clamp(Math.round(num(a.times, 1)), 1, 20);
      for (let i = 0; i < n; i++) await input({ op: 'keys', combo: str(a.keys) });
      return `Pressed ${a.keys}${n > 1 ? ` ×${n}` : ''}.`;
    },
  },
  {
    name: 'click_on_screen',
    description: 'Click something visible on screen by describing it ("the blue Submit button", "the search box", "the second video"). BlueRed looks at the screen, finds it and clicks.',
    parameters: { type: 'object', properties: { target: { type: 'string' }, button: { type: 'string', enum: ['left', 'right'] }, double: { type: 'boolean' } }, required: ['target'] },
    async run(a, ctx) {
      const input = needInput(ctx);
      const p = await locateOnScreen(ctx, str(a.target));
      if (!p) return `I couldn't find "${a.target}" on the screen.`;
      await input({ op: 'click', x: p.x, y: p.y, button: a.button === 'right' ? 'right' : 'left', double: bool(a.double) });
      return `Clicked "${a.target}" at ${p.x},${p.y}.`;
    },
  },
  {
    name: 'mouse_click',
    description: 'Click at exact screen pixel coordinates (use click_on_screen when you only know what the thing looks like).',
    parameters: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean' } } },
    async run(a, ctx) {
      await needInput(ctx)({ op: 'click', x: a.x === undefined ? undefined : num(a.x, 0), y: a.y === undefined ? undefined : num(a.y, 0), button: (a.button ?? 'left') as any, double: bool(a.double) });
      return 'Clicked.';
    },
  },
  {
    name: 'mouse_move',
    description: 'Move the mouse to x,y (or by dx,dy when relative is true).',
    parameters: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, relative: { type: 'boolean' } }, required: ['x', 'y'] },
    async run(a, ctx) { await needInput(ctx)({ op: 'move', x: num(a.x, 0), y: num(a.y, 0), relative: bool(a.relative) }); return 'Moved.'; },
  },
  {
    name: 'mouse_scroll',
    description: 'Scroll the window under the mouse. Positive = down.',
    parameters: { type: 'object', properties: { amount: { type: 'number', description: 'Notches, e.g. 5 or -5' } }, required: ['amount'] },
    async run(a, ctx) { await needInput(ctx)({ op: 'scroll', amount: clamp(Math.round(num(a.amount, 3)), -50, 50) }); return 'Scrolled.'; },
  },
  {
    name: 'browser_action',
    description: 'Control the browser window in front: new/close/next/previous/reopen tab, back, forward, reload, scroll, find, fullscreen.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: Object.keys(BROWSER_KEYS) } }, required: ['action'] },
    async run(a, ctx) {
      const combo = BROWSER_KEYS[str(a.action)];
      if (!combo) return 'Unknown browser action.';
      await needInput(ctx)({ op: 'keys', combo });
      return `Done: ${a.action}.`;
    },
  },
  {
    name: 'list_windows',
    description: 'List open windows (app and title).',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) { return needInput(ctx)({ op: 'windows' }); },
  },
  {
    name: 'window_action',
    description: 'Minimize, maximize, restore, close or switch to (focus) a window by part of its title or app name.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['minimize', 'maximize', 'restore', 'close', 'focus'] }, title: { type: 'string' } }, required: ['action', 'title'] },
    async run(a, ctx) { return needInput(ctx)({ op: 'window', action: str(a.action) as any, title: str(a.title) }); },
  },
  {
    name: 'close_app',
    description: 'Force-close an application by name (e.g. "chrome", "notepad"). Unsaved work may be lost, so the user confirms.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    dangerous: true,
    confirmText: (a) => `Close every "${a.name}" window? Unsaved work in it may be lost.`,
    async run(a, { host }) {
      if (host.platform !== 'win32') return 'Windows only.';
      const r = await host.powershell(`$p = Get-Process | Where-Object { $_.ProcessName -like "*$env:BR_NAME*" -and $_.MainWindowHandle -ne 0 }; if ($p) { $p | Stop-Process -Force; "closed:" + ($p | Select-Object -ExpandProperty ProcessName -Unique) -join ',' } else { 'none' }`, { BR_NAME: str(a.name).replace(/\.exe$/i, '') });
      return r.stdout.includes('closed:') ? `Closed ${r.stdout.trim().slice(7)}.` : `No running app matches "${a.name}".`;
    },
  },
  {
    name: 'take_screenshot',
    description: 'Save a screenshot to Pictures\\BlueRed Screenshots and return its path.',
    parameters: { type: 'object', properties: { open: { type: 'boolean' } } },
    async run(a, { host }) {
      const img = await host.captureScreen();
      const dir = path.join(host.homeDir, 'Pictures', 'BlueRed Screenshots');
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, `Screenshot ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.${img.mimeType.includes('png') ? 'png' : 'jpg'}`);
      await fs.writeFile(file, Buffer.from(img.base64, 'base64'));
      if (bool(a.open)) await host.openPath(file);
      return `Saved ${file}`;
    },
  },
  {
    name: 'set_wallpaper',
    description: 'Set the desktop wallpaper to an image file.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, ctx) {
      const p = resolveUserPath(str(a.path), ctx.host);
      await fs.access(p);
      return needInput(ctx)({ op: 'wallpaper', path: p });
    },
  },
  {
    name: 'hardware_info',
    description: 'Detailed PC info: Windows version, CPU, GPU, RAM, disks with free space, temperatures when available.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { host }) {
      const lines = [`OS: ${os.type()} ${os.release()} (${os.arch()})`, `CPU: ${os.cpus()[0]?.model} × ${os.cpus().length}`, `RAM: ${(os.totalmem() / 1e9).toFixed(1)} GB (${(os.freemem() / 1e9).toFixed(1)} GB free)`];
      if (host.platform === 'win32') {
        const r = await host.powershell(`
$o = Get-CimInstance Win32_OperatingSystem; "WIN=$($o.Caption) $($o.Version)"
Get-CimInstance Win32_VideoController | ForEach-Object { "GPU=$($_.Name) | $([math]::Round($_.AdapterRAM/1GB,1)) GB" }
Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { "DISK=$($_.DeviceID) $([math]::Round($_.FreeSpace/1GB)) GB free of $([math]::Round($_.Size/1GB)) GB" }
try { Get-CimInstance -Namespace root/WMI -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop | ForEach-Object { "TEMP=$([math]::Round($_.CurrentTemperature/10 - 273.15)) C" } } catch {}`);
        for (const l of r.stdout.split(/\r?\n/)) {
          const m = l.match(/^(WIN|GPU|DISK|TEMP)=(.*)$/);
          if (m) lines.push(`${({ WIN: 'Windows', GPU: 'GPU', DISK: 'Disk', TEMP: 'Temperature' } as any)[m[1]]}: ${m[2].trim()}`);
        }
      }
      return lines.join('\n');
    },
  },
  {
    name: 'run_python_script',
    description: 'Run a Python script file, or a short snippet of Python code, and return its output. The user approves first.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, code: { type: 'string' }, args: { type: 'string' } } },
    dangerous: true,
    confirmText: (a) => (a.path ? `Run the Python script ${a.path}?` : `Run this Python code?\n\n${str(a.code).slice(0, 600)}`),
    async run(a, { host }) {
      let file = a.path ? resolveUserPath(str(a.path), host) : '';
      if (!file) {
        const dir = path.join(host.workDir, 'Scripts');
        await fs.mkdir(dir, { recursive: true });
        file = path.join(dir, `snippet-${Date.now()}.py`);
        await fs.writeFile(file, str(a.code), 'utf8');
      }
      const py = host.platform === 'win32' ? 'python' : 'python3';
      const r = await host.run(`${py} "${file}" ${str(a.args)}`, path.dirname(file), 120_000);
      const out = `${r.stdout}\n${r.stderr}`.trim();
      return `exit code ${r.code}\n${out.length > 6000 ? '…' + out.slice(-6000) : out || '(no output)'}`;
    },
  },
  {
    name: 'set_autostart',
    description: 'Turn "start BlueRed with Windows" on or off.',
    parameters: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] },
    async run(a, { prefs }) { prefs.set('startWithWindows', bool(a.on) ? 'true' : 'false'); return bool(a.on) ? 'BlueRed will start with Windows.' : 'BlueRed won\'t start with Windows any more.'; },
  },
  {
    name: 'move_hud',
    description: 'Move BlueRed\'s own window (top-left, top-right, bottom-left, bottom-right, center) or hide/show it.',
    parameters: { type: 'object', properties: { position: { type: 'string', enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center', 'hide', 'show'] } }, required: ['position'] },
    async run(a, { ui }) {
      const p = str(a.position);
      return p === 'hide' || p === 'show' ? ui.hud(p) : ui.hud('move', p);
    },
  },
];
