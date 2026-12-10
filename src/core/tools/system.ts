import os from 'node:os';
import { isExecutable } from './safety.ts';
import { clamp, num, str, type Tool } from './types.ts';

/** Friendly names → what Windows can actually launch. */
const APP_ALIASES: Record<string, string> = {
  chrome: 'chrome', 'google chrome': 'chrome', edge: 'msedge', firefox: 'firefox', brave: 'brave',
  notepad: 'notepad', calculator: 'calc', calc: 'calc', paint: 'mspaint', explorer: 'explorer', 'file explorer': 'explorer',
  'task manager': 'taskmgr', cmd: 'cmd', 'command prompt': 'cmd', terminal: 'wt', powershell: 'powershell',
  'vs code': 'code', vscode: 'code', 'visual studio code': 'code',
  word: 'winword', excel: 'excel', powerpoint: 'powerpnt', outlook: 'outlook',
  whatsapp: 'whatsapp:', spotify: 'spotify:', settings: 'ms-settings:', camera: 'microsoft.windows.camera:',
  store: 'ms-windows-store:', mail: 'outlookmail:', calendar: 'outlookcal:', 'snipping tool': 'ms-screenclip:',
};

const MEDIA_KEYS: Record<string, number> = { play_pause: 179, next: 176, previous: 177, stop: 178, mute: 173, volume_up: 175, volume_down: 174 };
/** Names the native input helper understands for the same media keys. */
const MEDIA_COMBOS: Record<string, string> = { play_pause: 'playpause', next: 'nexttrack', previous: 'prevtrack', stop: 'stop', mute: 'volumemute', volume_up: 'volumeup', volume_down: 'volumedown' };

const sendKeysScript = `
$w = New-Object -ComObject WScript.Shell
foreach ($k in $env:BR_KEYS.Split(',')) { if ($k) { $w.SendKeys([string][char][int]$k) } }`;

const winOnly = (platform: string) => (platform === 'win32' ? null : 'This action works on Windows only.');

export const systemTools: Tool[] = [
  {
    name: 'get_datetime',
    description: 'Current local date, time and weekday.',
    parameters: { type: 'object', properties: {} },
    async run() {
      const d = new Date();
      return d.toLocaleString('en-IN', { dateStyle: 'full', timeStyle: 'short' });
    },
  },
  {
    name: 'open_app',
    description: 'Open a desktop application by name, e.g. "chrome", "notepad", "whatsapp", "vs code", "excel", "spotify". Searches the Start menu if the name is not a known command. For files use open_path; for Windows settings use open_settings_page.',
    parameters: { type: 'object', properties: { name: { type: 'string', description: 'App name as the user said it' } }, required: ['name'] },
    async run(a, { host }) {
      const err = winOnly(host.platform);
      if (err) return err;
      const raw = str(a.name).trim().replace(/^["']|["']$/g, '');
      if (!raw) return 'Which app?';
      const target = APP_ALIASES[raw.toLowerCase()] ?? raw;
      // A path to a program is "run this file", not "open an app": ask first.
      if (/[\\/]/.test(target) && isExecutable(target) && !(await host.confirm(`Run this program?\n${target}\n\nOnly allow it if you trust where it came from.`))) return 'The user declined to run it.';
      // Try direct launch, then fall back to a Start-menu shortcut search.
      const r = await host.powershell(
        `try { Start-Process -FilePath $env:BR_APP -ErrorAction Stop; 'ok' } catch {
  $roots = @("$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs", "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs")
  $lnk = Get-ChildItem -Path $roots -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -like ('*' + [WildcardPattern]::Escape($env:BR_NAME) + '*') } | Select-Object -First 1
  if ($lnk) { Start-Process -FilePath $lnk.FullName; "ok:$($lnk.BaseName)" } else { 'notfound' } }`,
        { BR_APP: target, BR_NAME: raw },
      );
      const out = r.stdout.trim();
      if (out.startsWith('ok')) return `Opened ${out.includes(':') ? out.split(':')[1] : raw}.`;
      return `Could not find an app called "${raw}". It may not be installed — try web_search to find it, or list_windows if it is already open.`;
    },
  },
  {
    name: 'media_control',
    description: 'Control whatever is playing (Spotify, YouTube, any player) and system sound: play/pause, stop, next, previous track, mute toggle, volume up/down. For an exact volume use set_volume.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: Object.keys(MEDIA_KEYS) }, times: { type: 'number', description: 'Repeat count, default 1' } }, required: ['action'] },
    async run(a, { host }) {
      const err = winOnly(host.platform);
      if (err) return err;
      const action = str(a.action);
      const key = MEDIA_KEYS[action];
      if (!key) return `Unknown media action "${action}". Options: ${Object.keys(MEDIA_KEYS).join(', ')}.`;
      const times = clamp(Math.round(num(a.times, 1)), 1, 50);
      if (host.input) {
        // Native key events reach the system media session even when BlueRed has focus.
        for (let i = 0; i < times; i++) await host.input({ op: 'keys', combo: MEDIA_COMBOS[action] });
      } else await host.powershell(sendKeysScript, { BR_KEYS: Array(times).fill(key).join(',') });
      return `Done: ${a.action}${times > 1 ? ` ×${times}` : ''}.`;
    },
  },
  {
    name: 'set_volume',
    description: 'Set master volume to an exact level from 0 to 100, and/or mute or unmute.',
    parameters: { type: 'object', properties: { level: { type: 'number', description: '0–100' }, mute: { type: 'boolean', description: 'true = mute, false = unmute; omit to leave as is' } }, required: ['level'] },
    async run(a, { host }) {
      const err = winOnly(host.platform);
      if (err) return err;
      const level = clamp(Math.round(num(a.level, 50)), 0, 100);
      const mute = a.mute === undefined || a.mute === null ? undefined : a.mute === true || a.mute === 'true';
      if (host.input) {
        // Core Audio sets the exact level in one call (no key-press stepping, no on-screen flicker).
        const r = await host.input({ op: 'volume', level, ...(mute === undefined ? {} : { mute }) });
        const got = r.match(/volume=(\d+)( muted)?/);
        if (got) return `Volume set to ${got[1]}%${got[2] ? ' (muted)' : ''}.`;
        if (/^(ok)?$/i.test(r.trim())) return `Volume set to ${level}%${mute ? ' (muted)' : ''}.`;
        return `Couldn't set the volume: ${r.slice(0, 150)}`;
      }
      // Each volume key press moves 2%: drop to zero, then step up.
      const keys = [...Array(50).fill(174), ...Array(Math.round(level / 2)).fill(175)];
      await host.powershell(sendKeysScript, { BR_KEYS: keys.join(',') });
      return `Volume set to about ${level}%.`;
    },
  },
  {
    name: 'set_brightness',
    description: 'Set screen brightness 0–100 (laptop/built-in displays).',
    parameters: { type: 'object', properties: { level: { type: 'number', description: '0–100' } }, required: ['level'] },
    async run(a, { host }) {
      const err = winOnly(host.platform);
      if (err) return err;
      const level = clamp(Math.round(num(a.level, 50)), 0, 100);
      const r = await host.powershell(
        `try { (Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1) | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{Timeout=1; Brightness=[int]$env:BR_LEVEL} | Out-Null; 'ok' } catch { 'unsupported' }`,
        { BR_LEVEL: String(level) },
      );
      return r.stdout.includes('ok') ? `Brightness set to ${level}%.` : 'This display does not support software brightness control (external monitors usually don\'t).';
    },
  },
  {
    name: 'system_status',
    description: 'Battery, CPU load, memory use and uptime of this PC.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { host }) {
      const total = os.totalmem(), free = os.freemem();
      const lines = [
        `CPU: ${os.cpus()[0]?.model ?? 'unknown'} (${os.cpus().length} threads)`,
        `Memory: ${((total - free) / 1e9).toFixed(1)} / ${(total / 1e9).toFixed(1)} GB used`,
        `Uptime: ${(os.uptime() / 3600).toFixed(1)} h`,
      ];
      if (host.platform === 'win32') {
        const r = await host.powershell(
          `$b = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
$c = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
"cpu=$c"; if ($b) { "battery=$($b.EstimatedChargeRemaining) status=$($b.BatteryStatus)" }`,
        );
        const cpu = r.stdout.match(/cpu=(\d+)/)?.[1];
        const bat = r.stdout.match(/battery=(\d+) status=(\d+)/);
        if (cpu) lines.push(`CPU load: ${cpu}%`);
        // Win32_Battery.BatteryStatus: 2 = on AC power, 6–9 = charging variants, 1/4/5 = discharging/low/critical.
        if (bat) lines.push(`Battery: ${bat[1]}%${['2', '6', '7', '8', '9'].includes(bat[2]) ? ' (plugged in)' : ' (on battery)'}`);
      }
      return lines.join('\n');
    },
  },
  {
    name: 'clipboard_read',
    description: 'Read the text currently on the clipboard.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { host }) {
      const t = await host.clipboardRead();
      return t ? t.slice(0, 6000) : '(clipboard is empty)';
    },
  },
  {
    name: 'clipboard_write',
    description: 'Copy text to the clipboard.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run(a, { host }) {
      await host.clipboardWrite(str(a.text));
      return 'Copied to clipboard.';
    },
  },
  {
    name: 'look_at_screen',
    description: 'Take a screenshot of the main display and answer a question about what is visible.',
    parameters: { type: 'object', properties: { question: { type: 'string', description: 'What to look for or answer' } }, required: ['question'] },
    async run(a, ctx) {
      const img = await ctx.host.captureScreen();
      return ctx.askVision(str(a.question, 'Describe what is on the screen.'), img);
    },
  },
  {
    name: 'power_action',
    description: 'Lock, sleep, restart or shut down the PC. The user will be asked to confirm.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['lock', 'sleep', 'restart', 'shutdown'] } }, required: ['action'] },
    dangerous: true,
    confirmText: (a) => ({ lock: 'Lock the PC now?', sleep: 'Put the PC to sleep now?', restart: 'Restart the PC in 5 seconds? Save your work first — unsaved changes will be lost.', shutdown: 'Shut down the PC in 5 seconds? Save your work first — unsaved changes will be lost.' } as Record<string, string>)[str(a.action)] ?? `Power action "${str(a.action)}"?`,
    async run(a, { host }) {
      const err = winOnly(host.platform);
      if (err) return err;
      const cmd: Record<string, string> = {
        lock: "& rundll32.exe 'user32.dll,LockWorkStation'",
        // Real sleep (S3 / modern standby). rundll32 SetSuspendState hibernates instead when
        // hibernation is enabled; Application.SetSuspendState(Suspend) honours the user's power plan.
        sleep: "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)",
        restart: 'shutdown.exe /r /t 5',
        shutdown: 'shutdown.exe /s /t 5',
      };
      const c = cmd[str(a.action)];
      if (!c) return 'Unknown power action.';
      await host.powershell(c);
      return `${a.action} started.`;
    },
  },
];
