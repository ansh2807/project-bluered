/**
 * Windows desktop controls people ask for by voice: open a specific Settings page,
 * Wi-Fi / Bluetooth on-off, snap windows into place, network status.
 * Model-provided values only ever reach PowerShell through environment variables.
 */
import os from 'node:os';
import { str, type Tool, type ToolContext } from './types.ts';

export const SETTINGS_PAGES: Record<string, string> = {
  home: 'ms-settings:', wifi: 'ms-settings:network-wifi', bluetooth: 'ms-settings:bluetooth', network: 'ms-settings:network-status',
  vpn: 'ms-settings:network-vpn', airplane_mode: 'ms-settings:network-airplanemode', mobile_hotspot: 'ms-settings:network-mobilehotspot',
  display: 'ms-settings:display', night_light: 'ms-settings:nightlight', sound: 'ms-settings:sound', notifications: 'ms-settings:notifications',
  do_not_disturb: 'ms-settings:quiethours', battery: 'ms-settings:batterysaver', power_sleep: 'ms-settings:powersleep', storage: 'ms-settings:storagesense',
  windows_update: 'ms-settings:windowsupdate', apps: 'ms-settings:appsfeatures', default_apps: 'ms-settings:defaultapps', startup_apps: 'ms-settings:startupapps',
  wallpaper: 'ms-settings:personalization-background', dark_mode: 'ms-settings:personalization-colors', lock_screen: 'ms-settings:lockscreen',
  taskbar: 'ms-settings:taskbar', mouse: 'ms-settings:mousetouchpad', keyboard: 'ms-settings:keyboard', language: 'ms-settings:regionlanguage',
  date_time: 'ms-settings:dateandtime', camera_privacy: 'ms-settings:privacy-webcam', microphone_privacy: 'ms-settings:privacy-microphone',
  location: 'ms-settings:privacy-location', accounts: 'ms-settings:yourinfo', sign_in_options: 'ms-settings:signinoptions', about_pc: 'ms-settings:about',
  printers: 'ms-settings:printers', multitasking: 'ms-settings:multitasking', clipboard: 'ms-settings:clipboard', troubleshoot: 'ms-settings:troubleshoot',
  windows_security: 'windowsdefender:', accessibility: 'ms-settings:easeofaccess',
};

/** WinRT Radio API: works for Wi-Fi and Bluetooth without admin rights. */
const RADIO_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
  function WaitFor($op, [Type]$type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result }
  [Windows.Devices.Radios.Radio, Windows.System.Devices, ContentType = WindowsRuntime] | Out-Null
  $access = WaitFor ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus])
  if ("$access" -ne 'Allowed') { "denied:$access"; exit }
  $radios = WaitFor ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
  if ($env:BR_STATE -eq 'status') { foreach ($r in $radios) { "radio:$($r.Kind)=$($r.State)" }; exit }
  $radio = $radios | Where-Object { "$($_.Kind)" -eq $env:BR_KIND } | Select-Object -First 1
  if (-not $radio) { 'none'; exit }
  $res = WaitFor ($radio.SetStateAsync([Windows.Devices.Radios.RadioState]$env:BR_STATE)) ([Windows.Devices.Radios.RadioAccessStatus])
  "result:$res"
} catch { "error:$($_.Exception.Message)" }`;

const winOnly = (ctx: ToolContext) => (ctx.host.platform === 'win32' ? '' : 'This works on Windows only.');

const SNAP: Record<string, string[]> = {
  left: ['win+left'], right: ['win+right'], top_left: ['win+left', 'win+up'], top_right: ['win+right', 'win+up'],
  bottom_left: ['win+left', 'win+down'], bottom_right: ['win+right', 'win+down'],
};

export const desktopTools: Tool[] = [
  {
    name: 'open_settings_page',
    description: 'Open a specific Windows Settings page (Wi-Fi, Bluetooth, display, sound, do-not-disturb/focus, battery, Windows Update, default apps, privacy…). Use when the user wants to change a setting BlueRed cannot change directly.',
    parameters: { type: 'object', properties: { page: { type: 'string', enum: Object.keys(SETTINGS_PAGES) } }, required: ['page'] },
    async run(a, ctx) {
      const no = winOnly(ctx);
      if (no) return no;
      const key = str(a.page).toLowerCase().replace(/[\s-]+/g, '_');
      const uri = SETTINGS_PAGES[key];
      if (!uri) return `Unknown settings page "${a.page}". Options: ${Object.keys(SETTINGS_PAGES).join(', ')}.`;
      await ctx.host.openExternal(uri);
      return `Opened ${key.replace(/_/g, ' ')} settings.`;
    },
  },
  {
    name: 'set_radio',
    description: 'Turn Wi-Fi or Bluetooth on or off, or report their status. Turning Wi-Fi off disconnects BlueRed from the AI, so the user confirms that.',
    parameters: {
      type: 'object',
      properties: { radio: { type: 'string', enum: ['wifi', 'bluetooth'] }, state: { type: 'string', enum: ['on', 'off', 'status'] } },
      required: ['radio', 'state'],
    },
    async run(a, ctx) {
      const no = winOnly(ctx);
      if (no) return no;
      const radio = str(a.radio).toLowerCase().includes('blue') ? 'bluetooth' : 'wifi';
      const state = (['on', 'off', 'status'].includes(str(a.state).toLowerCase()) ? str(a.state).toLowerCase() : 'status') as 'on' | 'off' | 'status';
      const label = radio === 'wifi' ? 'Wi-Fi' : 'Bluetooth';
      if (radio === 'wifi' && state === 'off' && !(await ctx.host.confirm('Turn Wi-Fi off? BlueRed will lose its internet connection until Wi-Fi is back on (you\'ll have to do that yourself).'))) return 'The user kept Wi-Fi on.';
      const r = await ctx.host.powershell(RADIO_SCRIPT, { BR_KIND: radio === 'wifi' ? 'WiFi' : 'Bluetooth', BR_STATE: state === 'status' ? 'status' : state === 'on' ? 'On' : 'Off' });
      const out = r.stdout.trim();
      if (state === 'status') {
        const lines = [...out.matchAll(/radio:(\w+)=(\w+)/g)].map((m) => `${m[1] === 'WiFi' ? 'Wi-Fi' : m[1]}: ${m[2].toLowerCase()}`);
        return lines.length ? lines.join('\n') : `Couldn't read radio status${out ? ` (${out.slice(0, 120)})` : ''}.`;
      }
      if (/result:Allowed/.test(out)) return `${label} turned ${state}.`;
      const why = out.startsWith('none') ? `no ${label} adapter was found` : out.startsWith('denied') ? 'Windows denied access (check Settings → Privacy → Radios)' : out.replace(/^error:/, '').slice(0, 150) || 'unknown error';
      await ctx.host.openExternal(SETTINGS_PAGES[radio]);
      return `Couldn't switch ${label} ${state}: ${why}. I opened the ${label} settings page instead.`;
    },
  },
  {
    name: 'snap_window',
    description: 'Arrange a window: snap it to the left/right half or a corner, maximize, minimize or restore it, or show the desktop (minimise everything). Finds the window by part of its title or app name.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Part of the window title or app name, e.g. "Chrome", "Excel". Not needed for show_desktop' },
        position: { type: 'string', enum: ['left', 'right', 'top_left', 'top_right', 'bottom_left', 'bottom_right', 'maximize', 'minimize', 'restore', 'show_desktop'] },
      },
      required: ['position'],
    },
    async run(a, ctx) {
      const input = ctx.host.input;
      if (!input) return 'Window control is only available on Windows.';
      const pos = str(a.position).toLowerCase().replace(/[\s-]+/g, '_');
      if (pos === 'show_desktop') { await input({ op: 'keys', combo: 'win+d' }); return 'Showing the desktop.'; }
      const title = str(a.title).trim();
      if (!title) return 'Which window? Give part of its title or the app name (see list_windows).';
      if (pos === 'maximize' || pos === 'minimize' || pos === 'restore') return input({ op: 'window', action: pos as 'maximize' | 'minimize' | 'restore', title });
      const keys = SNAP[pos];
      if (!keys) return `Unknown position "${a.position}".`;
      const focused = await input({ op: 'window', action: 'focus', title });
      if (/^no window/i.test(focused)) return `${focused} Use list_windows to see what is open.`;
      await input({ op: 'window', action: 'restore', title });
      for (const k of keys) await input({ op: 'keys', combo: k });
      return `Snapped "${title}" to the ${pos.replace('_', ' ')}.`;
    },
  },
  {
    name: 'network_info',
    description: 'Network status: whether the internet works, the Wi-Fi network name and signal strength, and this PC\'s local IP addresses.',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) {
      const lines: string[] = [];
      const t0 = Date.now();
      try {
        const r = await ctx.host.fetch('https://www.msftconnecttest.com/connecttest.txt', { signal: AbortSignal.timeout(6000) });
        lines.push(r.ok ? `Internet: connected (${Date.now() - t0} ms)` : `Internet: reachable but returned HTTP ${r.status} (maybe a login page)`);
      } catch {
        lines.push('Internet: not reachable');
      }
      if (ctx.host.platform === 'win32') {
        const r = await ctx.host.powershell('netsh wlan show interfaces');
        const field = (name: string) => r.stdout.match(new RegExp(`^\\s*${name}\\s*:\\s*(.+)$`, 'mi'))?.[1]?.trim();
        const ssid = field('SSID'), signal = field('Signal'), state = field('State'), rate = field('Receive rate \\(Mbps\\)');
        if (ssid) lines.push(`Wi-Fi: ${ssid}${signal ? `, signal ${signal}` : ''}${rate ? `, ${rate} Mbps` : ''}`);
        else if (state) lines.push(`Wi-Fi: ${state}`);
      }
      const addrs = Object.entries(os.networkInterfaces())
        .flatMap(([name, list]) => (list ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map((i) => `${i.address} (${name})`));
      lines.push(addrs.length ? `Local IP: ${addrs.join(', ')}` : 'Local IP: none (not connected to a network)');
      return lines.join('\n');
    },
  },
];
