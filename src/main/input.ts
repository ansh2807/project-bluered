/**
 * Native mouse / keyboard / window / volume control on Windows through ONE
 * long-lived PowerShell process (the Win32 interop is compiled once at start),
 * so each action takes milliseconds instead of spawning a new process.
 *
 * Wire protocol (one line each way, ASCII only so console code pages never matter):
 *   node → ps : base64( UTF-8 JSON command )
 *   ps → node : "OK <base64 UTF-8 text>"  or  "ERR <base64 UTF-8 message>"
 *
 * Input goes through SendInput: Unicode text via KEYEVENTF_UNICODE (works with any
 * keyboard layout and for ₹ / Hindi / emoji, unlike SendKeys), proper extended-key
 * flags for arrows/Home/End/etc. (otherwise they act like numpad keys when NumLock is off).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InputCommand } from '../core/tools/types.ts';

/** Commands beyond the shared InputCommand type (available for tools that want them). */
export type ExtraInputCommand =
  | { op: 'volume'; level?: number; mute?: boolean }
  | { op: 'getVolume' }
  | { op: 'foreground' };
export type AnyInputCommand = InputCommand | ExtraInputCommand;

const CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;

public static class BR {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);

  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int SystemParametersInfo(int a, int b, string c, int d);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  public static void InitDpi() {
    // Per-monitor v2 so coordinates are real pixels on every monitor; fall back on older Windows.
    try { if (SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return; } catch (Exception) {}
    try { SetProcessDPIAware(); } catch (Exception) {}
  }

  static readonly HashSet<int> Extended = new HashSet<int> { 0x21,0x22,0x23,0x24,0x25,0x26,0x27,0x28,0x2C,0x2D,0x2E,0x5B,0x5C,0x5D,0x6F,0x90,0xA3,0xA5,
    0xAD,0xAE,0xAF,0xB0,0xB1,0xB2,0xB3,0xA6,0xA7,0xA8,0xA9,0xAA,0xAB,0xAC };

  static INPUT KeyInput(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i;
  }
  static INPUT VkInput(int vk, bool up) {
    uint flags = up ? 2u : 0u;
    if (Extended.Contains(vk)) flags |= 1u;
    return KeyInput((ushort)vk, (ushort)MapVirtualKey((uint)vk, 0), flags);
  }
  static void Send(List<INPUT> list) {
    if (list.Count == 0) return;
    INPUT[] arr = list.ToArray();
    uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
    if (sent != arr.Length) throw new Exception("Windows blocked the input (an elevated/admin window may be in front).");
  }

  public static void Combo(int[] vks) {
    List<INPUT> l = new List<INPUT>();
    foreach (int k in vks) l.Add(VkInput(k, false));
    for (int i = vks.Length - 1; i >= 0; i--) l.Add(VkInput(vks[i], true));
    Send(l);
  }

  public static void TypeText(string s) {
    List<INPUT> l = new List<INPUT>();
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == '\r') continue;
      if (c == '\n') { l.Add(VkInput(0x0D, false)); l.Add(VkInput(0x0D, true)); }
      else if (c == '\t') { l.Add(VkInput(0x09, false)); l.Add(VkInput(0x09, true)); }
      else { l.Add(KeyInput(0, c, 4u)); l.Add(KeyInput(0, c, 4u | 2u)); }
      // Small batches with a pause: some apps drop characters when flooded.
      if (l.Count >= 64) { Send(l); l.Clear(); Thread.Sleep(8); }
    }
    Send(l);
  }

  static INPUT MouseInput(uint flags, uint data) {
    INPUT i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; return i;
  }
  public static void Click(string button, int count) {
    uint d = 0x02, u = 0x04;
    if (button == "right") { d = 0x08; u = 0x10; } else if (button == "middle") { d = 0x20; u = 0x40; }
    for (int n = 0; n < count; n++) {
      List<INPUT> l = new List<INPUT>(); l.Add(MouseInput(d, 0)); l.Add(MouseInput(u, 0)); Send(l);
      if (n + 1 < count) Thread.Sleep(40);
    }
  }
  public static void Wheel(int clicks) {
    List<INPUT> l = new List<INPUT>(); l.Add(MouseInput(0x0800, unchecked((uint)(-120 * clicks)))); Send(l);
  }

  public class Win { public IntPtr H; public string T; public uint Pid; }
  public static List<Win> Windows() {
    List<Win> list = new List<Win>();
    EnumProc cb = delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true;           // WS_EX_TOOLWINDOW
      if (GetWindow(h, 4) != IntPtr.Zero) return true;                 // owned popups
      int cloaked = 0;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; // hidden UWP / other desktops
      StringBuilder sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      if (sb.Length == 0) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      Win w = new Win(); w.H = h; w.T = sb.ToString(); w.Pid = pid; list.Add(w);
      return true;
    };
    EnumWindows(cb, IntPtr.Zero);
    GC.KeepAlive(cb);
    return list;
  }

  // Bring a window to the front despite Windows' foreground lock.
  public static bool Focus(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9); else ShowWindow(h, 5);
    if (SetForegroundWindow(h) && GetForegroundWindow() == h) return true;
    // A synthetic Alt tap counts as user input and unlocks SetForegroundWindow.
    List<INPUT> l = new List<INPUT>(); l.Add(VkInput(0x12, false)); l.Add(VkInput(0x12, true)); Send(l);
    if (SetForegroundWindow(h) && GetForegroundWindow() == h) return true;
    uint pid;
    uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    uint me = GetCurrentThreadId();
    if (fgThread != 0 && fgThread != me) AttachThreadInput(me, fgThread, true);
    BringWindowToTop(h); SetForegroundWindow(h);
    if (fgThread != 0 && fgThread != me) AttachThreadInput(me, fgThread, false);
    return GetForegroundWindow() == h;
  }

  public static IntPtr Foreground() { return GetForegroundWindow(); }
  public static string Title(IntPtr h) { StringBuilder sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }

  // ── master volume (Core Audio) ──
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int flow, int mask, out IntPtr devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
  }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
  }
  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    [PreserveSig] int RegisterControlChangeNotify(IntPtr p);
    [PreserveSig] int UnregisterControlChangeNotify(IntPtr p);
    [PreserveSig] int GetChannelCount(out uint c);
    [PreserveSig] int SetMasterVolumeLevel(float db, ref Guid ctx);
    [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid ctx);
    [PreserveSig] int GetMasterVolumeLevel(out float db);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    [PreserveSig] int SetChannelVolumeLevel(uint ch, float db, ref Guid ctx);
    [PreserveSig] int SetChannelVolumeLevelScalar(uint ch, float level, ref Guid ctx);
    [PreserveSig] int GetChannelVolumeLevel(uint ch, out float db);
    [PreserveSig] int GetChannelVolumeLevelScalar(uint ch, out float level);
    [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
    [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
  }
  static IAudioEndpointVolume Endpoint() {
    IMMDeviceEnumerator en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
    IMMDevice dev;
    Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(0, 1, out dev));
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    object o;
    Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, IntPtr.Zero, out o));
    return (IAudioEndpointVolume)o;
  }
  public static string Volume(int level, int mute) {
    IAudioEndpointVolume v = Endpoint();
    Guid ctx = Guid.Empty;
    if (level >= 0) Marshal.ThrowExceptionForHR(v.SetMasterVolumeLevelScalar(Math.Min(100, level) / 100f, ref ctx));
    if (mute >= 0) Marshal.ThrowExceptionForHR(v.SetMute(mute == 1, ref ctx));
    float cur; bool muted;
    v.GetMasterVolumeLevelScalar(out cur); v.GetMute(out muted);
    return "volume=" + Math.Round(cur * 100) + (muted ? " muted" : "");
  }
}
`;

// NOTE: no backticks in here (it is a JS template). The C# goes in a single-quoted
// here-string so PowerShell never expands "$" inside it.
export const INPUT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
${CSHARP}
'@
[BR]::InitDpi()
$UTF8 = New-Object System.Text.UTF8Encoding($false)
$VK = @{ 'ctrl'=0x11; 'control'=0x11; 'lctrl'=0xA2; 'rctrl'=0xA3; 'shift'=0x10; 'alt'=0x12; 'altgr'=0xA5; 'win'=0x5B; 'windows'=0x5B; 'super'=0x5B;
  'enter'=0x0D; 'return'=0x0D; 'tab'=0x09; 'esc'=0x1B; 'escape'=0x1B; 'space'=0x20; 'backspace'=0x08; 'delete'=0x2E; 'del'=0x2E; 'insert'=0x2D; 'ins'=0x2D;
  'home'=0x24; 'end'=0x23; 'pageup'=0x21; 'pgup'=0x21; 'pagedown'=0x22; 'pgdn'=0x22;
  'left'=0x25; 'up'=0x26; 'right'=0x27; 'down'=0x28; 'printscreen'=0x2C; 'prtsc'=0x2C; 'capslock'=0x14; 'numlock'=0x90; 'scrolllock'=0x91; 'pause'=0x13; 'menu'=0x5D; 'apps'=0x5D;
  'volumeup'=0xAF; 'volumedown'=0xAE; 'mute'=0xAD; 'volumemute'=0xAD; 'playpause'=0xB3; 'stop'=0xB2; 'nexttrack'=0xB0; 'prevtrack'=0xB1;
  'browserback'=0xA6; 'browserforward'=0xA7; 'browserrefresh'=0xA8; 'browserhome'=0xAC;
  'plus'=0xBB; 'minus'=0xBD }
for ($i = 1; $i -le 24; $i++) { $VK["f$i"] = 0x6F + $i }
$PUNCT = @{ ';'=0xBA; '='=0xBB; ','=0xBC; '-'=0xBD; '.'=0xBE; '/'=0xBF; ([string][char]96)=0xC0; '['=0xDB; '\'=0xDC; ']'=0xDD; "'"=0xDE }
function KeyCode([string]$k) {
  $k = $k.ToLower().Trim()
  if ($VK.ContainsKey($k)) { return [int]$VK[$k] }
  if ($k.Length -eq 1) {
    $c = [int][char]$k.ToUpper()
    if (($c -ge 0x30 -and $c -le 0x39) -or ($c -ge 0x41 -and $c -le 0x5A)) { return $c }
    if ($PUNCT.ContainsKey($k)) { return [int]$PUNCT[$k] }
  }
  throw "unknown key '$k'"
}
function ProcName([uint32]$procId) { try { return (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { return '?' } }
function FindWin([string]$q) {
  $q = $q.ToLower().Trim(); if (-not $q) { return $null }
  $best = $null; $bestScore = 0
  foreach ($w in [BR]::Windows()) {
    $n = (ProcName $w.Pid).ToLower(); $t = $w.T.ToLower(); $s = 0
    if ($n -eq $q) { $s = 4 } elseif ($t.StartsWith($q)) { $s = 3 } elseif ($t.Contains($q)) { $s = 2 } elseif ($n.Contains($q)) { $s = 1 }
    if ($s -gt $bestScore) { $best = $w; $bestScore = $s }
  }
  return $best
}
function Reply([string]$kind, [string]$text) {
  [Console]::Out.WriteLine($kind + ' ' + [Convert]::ToBase64String($UTF8.GetBytes($text)))
  [Console]::Out.Flush()
}
Reply 'READY' 'ok'
while ($true) {
  $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  try {
    $c = $UTF8.GetString([Convert]::FromBase64String($line.Trim())) | ConvertFrom-Json
    $out = 'ok'
    switch ([string]$c.op) {
      'move' {
        if ($c.relative) { $p = New-Object BR+POINT; [void][BR]::GetCursorPos([ref]$p); [void][BR]::SetCursorPos($p.X + [int]$c.x, $p.Y + [int]$c.y) }
        else { [void][BR]::SetCursorPos([int]$c.x, [int]$c.y) } }
      'click' {
        if ($null -ne $c.x -and $null -ne $c.y) { [void][BR]::SetCursorPos([int]$c.x, [int]$c.y); Start-Sleep -Milliseconds 30 }
        $n = 1; if ($c.double) { $n = 2 }
        [BR]::Click([string]$c.button, $n) }
      'scroll' { [BR]::Wheel([int]$c.amount) }
      'keys' {
        $combo = [string]$c.combo
        $parts = @($combo -split '\+' | Where-Object { $_ -ne '' })
        if ($combo.EndsWith('++') -or $combo -eq '+') { $parts += 'plus' }
        [BR]::Combo([int[]]@($parts | ForEach-Object { KeyCode $_ })) }
      'type' { [BR]::TypeText([string]$c.text) }
      'windows' {
        $out = ([BR]::Windows() | ForEach-Object { (ProcName $_.Pid) + ': ' + $_.T }) -join [string][char]10
        if (-not $out) { $out = '(no windows)' } }
      'window' {
        $w = FindWin ([string]$c.title)
        if (-not $w) { $out = "No window matches '" + [string]$c.title + "'." } else {
          switch ([string]$c.action) {
            'minimize' { [void][BR]::ShowWindow($w.H, 6) }
            'maximize' { [void][BR]::ShowWindow($w.H, 3) }
            'restore' { [void][BR]::ShowWindow($w.H, 9) }
            'close' { [void][BR]::PostMessage($w.H, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
            'focus' { if (-not [BR]::Focus($w.H)) { throw ('Windows would not let me switch to ' + $w.T + '.') } }
            default { throw ('unknown window action ' + [string]$c.action) } }
          $out = [string]$c.action + ': ' + $w.T } }
      'foreground' { $h = [BR]::Foreground(); $procId = [uint32]0; [void][BR]::GetWindowThreadProcessId($h, [ref]$procId); $out = (ProcName $procId) + ': ' + [BR]::Title($h) }
      'wallpaper' {
        if (-not (Test-Path -LiteralPath ([string]$c.path) -PathType Leaf)) { throw 'Image file not found.' }
        if ([BR]::SystemParametersInfo(20, 0, [string]$c.path, 3) -eq 0) { throw 'Windows refused the wallpaper.' }
        $out = 'Wallpaper changed.' }
      'volume' {
        $lvl = -1; if ($null -ne $c.level) { $lvl = [Math]::Max(0, [Math]::Min(100, [int]$c.level)) }
        $m = -1; if ($null -ne $c.mute) { if ($c.mute) { $m = 1 } else { $m = 0 } }
        $out = [BR]::Volume($lvl, $m) }
      'getVolume' { $out = [BR]::Volume(-1, -1) }
      default { throw ('unknown op ' + [string]$c.op) }
    }
    Reply 'OK' ([string]$out)
  } catch { Reply 'ERR' ($_.Exception.Message -replace '\r?\n', ' ') }
}
`;

/** Encode one command for the helper's stdin. */
export function encodeCommand(cmd: unknown): string {
  return Buffer.from(JSON.stringify(cmd), 'utf8').toString('base64');
}

/** Decode one reply line from the helper. Returns null for lines that are not replies. */
export function decodeReply(line: string): { kind: 'OK' | 'ERR' | 'READY'; text: string } | null {
  const m = line.trim().match(/^(OK|ERR|READY) ([A-Za-z0-9+/=]*)$/);
  if (!m) return null;
  return { kind: m[1] as 'OK' | 'ERR' | 'READY', text: Buffer.from(m[2], 'base64').toString('utf8') };
}

/** Clamp/clean a command before it reaches the OS (phone and model input are both untrusted). */
export function sanitizeInputCommand(cmd: AnyInputCommand): AnyInputCommand {
  const n = (v: unknown, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
  switch (cmd.op) {
    case 'move': return { op: 'move', x: n(cmd.x, -100_000, 100_000), y: n(cmd.y, -100_000, 100_000), relative: !!cmd.relative };
    case 'click': return {
      op: 'click', button: cmd.button === 'right' || cmd.button === 'middle' ? cmd.button : 'left', double: !!cmd.double,
      ...(cmd.x !== undefined && cmd.y !== undefined ? { x: n(cmd.x, -100_000, 100_000), y: n(cmd.y, -100_000, 100_000) } : {}),
    };
    case 'scroll': return { op: 'scroll', amount: n(cmd.amount, -50, 50) };
    case 'keys': return { op: 'keys', combo: String(cmd.combo ?? '').slice(0, 60) };
    case 'type': return { op: 'type', text: String(cmd.text ?? '').slice(0, 20_000) };
    case 'window': return { op: 'window', action: cmd.action, title: String(cmd.title ?? '').slice(0, 200) };
    case 'wallpaper': return { op: 'wallpaper', path: String(cmd.path ?? '').slice(0, 1000) };
    case 'volume': return { op: 'volume', ...(cmd.level !== undefined ? { level: n(cmd.level, 0, 100) } : {}), ...(cmd.mute !== undefined ? { mute: !!cmd.mute } : {}) };
    default: return cmd;
  }
}

export class InputHelper {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private queue: { resolve: (s: string) => void; reject: (e: Error) => void }[] = [];
  private buf = '';
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private opts: { dir?: string; log?: (msg: string) => void } = {}) {}

  private ensure() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
    // Script runs from a file so stdin carries only commands. The name carries the
    // content hash, so an old copy from a previous version is never reused.
    const hash = crypto.createHash('sha256').update(INPUT_SCRIPT).digest('hex').slice(0, 12);
    const dir = this.opts.dir ?? os.tmpdir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `bluered-input-${hash}.ps1`);
    fs.writeFileSync(file, '﻿' + INPUT_SCRIPT, 'utf8');
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { windowsHide: true });
    this.buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d: string) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        const r = decodeReply(line);
        if (!r || r.kind === 'READY') continue;
        const w = this.queue.shift();
        if (!w) continue;
        if (r.kind === 'ERR') w.reject(new Error(r.text));
        else w.resolve(r.text);
      }
    });
    // Drain stderr so a chatty helper can never block on a full pipe.
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d: string) => this.opts.log?.(`input helper: ${d.trim().slice(0, 500)}`));
    p.stdin.on('error', () => { /* helper died; 'exit' rejects the waiters */ });
    const fail = (why: string) => {
      if (this.proc !== p) return;
      this.proc = null;
      for (const w of this.queue.splice(0)) w.reject(new Error(why));
    };
    p.on('error', (e) => fail(`Input helper could not start: ${e.message}`));
    p.on('exit', () => fail('Input helper stopped.'));
    this.proc = p;
    return p;
  }

  send(cmd: AnyInputCommand): Promise<string> {
    if (process.platform !== 'win32') return Promise.reject(new Error('Keyboard and mouse control is only available on Windows.'));
    const clean = sanitizeInputCommand(cmd);
    const run = () => new Promise<string>((resolve, reject) => {
      const p = this.ensure();
      // The first command also waits for the one-off C# compile (~1–3 s).
      const timer = setTimeout(() => {
        // Replies are matched by order, so a stuck helper must be restarted, not reused.
        this.queue = this.queue.filter((w) => w !== entry);
        reject(new Error('Input helper timed out.'));
        if (this.proc === p) this.proc = null;
        for (const w of this.queue.splice(0)) w.reject(new Error('Input helper restarted.'));
        p.kill();
      }, 25_000);
      const entry = { resolve: (s: string) => { clearTimeout(timer); resolve(s); }, reject: (e: Error) => { clearTimeout(timer); reject(e); } };
      this.queue.push(entry);
      p.stdin.write(encodeCommand(clean) + '\n');
    });
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  /** Start the helper early so the first real command doesn't pay the ~3–7 s C# compile. */
  warm() {
    if (process.platform !== 'win32') return;
    try { this.ensure(); } catch (e) { this.opts.log?.(`input helper warm-up failed: ${(e as Error).message}`); }
  }

  dispose() {
    const p = this.proc;
    this.proc = null;
    p?.stdin.end();
    p?.kill();
  }
}
