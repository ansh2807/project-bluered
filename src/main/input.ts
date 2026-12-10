/**
 * Native mouse / keyboard / window control on Windows through ONE long-lived
 * PowerShell process (user32 is compiled once at start), so each action takes
 * milliseconds instead of spawning a new process — the same idea as a resident
 * input helper, which is what makes phone touchpad control feel instant.
 * Commands go in as one JSON line on stdin; one line comes back.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InputCommand } from '../core/tools/types.ts';

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class BR {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint f, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int SystemParametersInfo(int a, int b, string c, int d);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
}
"@
[BR]::SetProcessDPIAware() | Out-Null
$VK = @{ 'ctrl'=0x11; 'control'=0x11; 'shift'=0x10; 'alt'=0x12; 'win'=0x5B; 'windows'=0x5B; 'enter'=0x0D; 'return'=0x0D; 'tab'=0x09; 'esc'=0x1B; 'escape'=0x1B;
  'space'=0x20; 'backspace'=0x08; 'delete'=0x2E; 'del'=0x2E; 'insert'=0x2D; 'home'=0x24; 'end'=0x23; 'pageup'=0x21; 'pagedown'=0x22;
  'left'=0x25; 'up'=0x26; 'right'=0x27; 'down'=0x28; 'printscreen'=0x2C; 'capslock'=0x14; 'menu'=0x5D;
  'volumeup'=0xAF; 'volumedown'=0xAE; 'mute'=0xAD; 'playpause'=0xB3; 'nexttrack'=0xB0; 'prevtrack'=0xB1 }
for ($i = 1; $i -le 12; $i++) { $VK["f$i"] = 0x6F + $i }
function KeyCode($k) {
  $k = $k.ToLower().Trim()
  if ($VK.ContainsKey($k)) { return [byte]$VK[$k] }
  if ($k.Length -eq 1) { $c = [int][char]$k.ToUpper(); if (($c -ge 0x30 -and $c -le 0x39) -or ($c -ge 0x41 -and $c -le 0x5A)) { return [byte]$c } }
  $map = @{ ';'=0xBA; '='=0xBB; ','=0xBC; '-'=0xBD; '.'=0xBE; '/'=0xBF; ([string][char]96)=0xC0; '['=0xDB; '\'=0xDC; ']'=0xDD; "'"=0xDE; 'plus'=0xBB; 'minus'=0xBD }
  if ($map.ContainsKey($k)) { return [byte]$map[$k] }
  throw "unknown key '$k'"
}
function Windows() {
  $list = New-Object System.Collections.ArrayList
  $cb = [BR+EnumProc]{ param($h, $l)
    if ([BR]::IsWindowVisible($h)) { $sb = New-Object System.Text.StringBuilder 512; [void][BR]::GetWindowText($h, $sb, 512)
      $t = $sb.ToString(); if ($t.Length -gt 0) { $p = 0; [void][BR]::GetWindowThreadProcessId($h, [ref]$p)
        try { $n = (Get-Process -Id $p).ProcessName } catch { $n = '?' }; [void]$list.Add([pscustomobject]@{ H = $h; T = $t; N = $n }) } }
    return $true }
  [void][BR]::EnumWindows($cb, [IntPtr]::Zero); return $list
}
while ($true) {
  $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }
  try {
    $c = $line | ConvertFrom-Json; $out = 'ok'
    switch ($c.op) {
      'move' { if ($c.relative) { $p = New-Object BR+POINT; [void][BR]::GetCursorPos([ref]$p); [void][BR]::SetCursorPos($p.X + [int]$c.x, $p.Y + [int]$c.y) } else { [void][BR]::SetCursorPos([int]$c.x, [int]$c.y) } }
      'click' {
        if ($null -ne $c.x -and $null -ne $c.y) { [void][BR]::SetCursorPos([int]$c.x, [int]$c.y); Start-Sleep -Milliseconds 40 }
        $d = 0x02; $u = 0x04; if ($c.button -eq 'right') { $d = 0x08; $u = 0x10 } elseif ($c.button -eq 'middle') { $d = 0x20; $u = 0x40 }
        $n = 1; if ($c.double) { $n = 2 }
        for ($i = 0; $i -lt $n; $i++) { [BR]::mouse_event($d, 0, 0, 0, [UIntPtr]::Zero); [BR]::mouse_event($u, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 60 } }
      'scroll' { [BR]::mouse_event(0x0800, 0, 0, -120 * [int]$c.amount, [UIntPtr]::Zero) }
      'keys' {
        $keys = @($c.combo -split '\+' | Where-Object { $_ -ne '' } | ForEach-Object { KeyCode $_ })
        foreach ($k in $keys) { [BR]::keybd_event($k, 0, 0, [UIntPtr]::Zero) }
        [array]::Reverse($keys); foreach ($k in $keys) { [BR]::keybd_event($k, 0, 2, [UIntPtr]::Zero) } }
      'type' {
        $t = [string]$c.text -replace '([+^%~(){}\[\]])', '{$1}'
        $t = $t -replace "\r?\n", '{ENTER}'
        [System.Windows.Forms.SendKeys]::SendWait($t) }
      'windows' { $out = ((Windows) | ForEach-Object { "$($_.N): $($_.T)" }) -join "\n"; if (-not $out) { $out = '(no windows)' } }
      'window' {
        $q = ([string]$c.title).ToLower()
        $w = (Windows) | Where-Object { $_.T.ToLower().Contains($q) -or $_.N.ToLower().Contains($q) } | Select-Object -First 1
        if (-not $w) { $out = "No window matches '$($c.title)'." } else {
          switch ($c.action) { 'minimize' { [void][BR]::ShowWindow($w.H, 6) } 'maximize' { [void][BR]::ShowWindow($w.H, 3) } 'restore' { [void][BR]::ShowWindow($w.H, 9) }
            'close' { [void][BR]::PostMessage($w.H, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
            'focus' { [void][BR]::ShowWindow($w.H, 9); [void][BR]::SetForegroundWindow($w.H) } }
          $out = "$($c.action): $($w.T)" } }
      'wallpaper' { [void][BR]::SystemParametersInfo(20, 0, [string]$c.path, 3); $out = 'Wallpaper changed.' }
      default { $out = "unknown op $($c.op)" }
    }
    [Console]::Out.WriteLine(([string]$out) -replace "\r?\n", '\n')
  } catch { [Console]::Out.WriteLine("ERR " + ($_.Exception.Message -replace "\r?\n", ' ')) }
  [Console]::Out.Flush()
}
`;

export class InputHelper {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private queue: { resolve: (s: string) => void; reject: (e: Error) => void }[] = [];
  private buf = '';
  private chain: Promise<unknown> = Promise.resolve();

  private ensure() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
    // Script runs from a file so stdin carries only JSON commands.
    const file = path.join(os.tmpdir(), 'bluered-input-helper.ps1');
    fs.writeFileSync(file, '\ufeff' + SCRIPT, 'utf8');
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { windowsHide: true });
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d: string) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        const w = this.queue.shift();
        if (!w) continue;
        if (line.startsWith('ERR ')) w.reject(new Error(line.slice(4)));
        else w.resolve(line.replace(/\\n/g, '\n'));
      }
    });
    p.on('exit', () => {
      for (const w of this.queue.splice(0)) w.reject(new Error('Input helper stopped.'));
      this.proc = null;
    });
    this.proc = p;
    return p;
  }

  send(cmd: InputCommand): Promise<string> {
    if (process.platform !== 'win32') return Promise.reject(new Error('Keyboard and mouse control is only available on Windows.'));
    const run = () => new Promise<string>((resolve, reject) => {
      const p = this.ensure();
      const timer = setTimeout(() => reject(new Error('Input helper timed out.')), 20_000);
      this.queue.push({ resolve: (s) => { clearTimeout(timer); resolve(s); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      p.stdin.write(JSON.stringify(cmd) + '\n');
    });
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  dispose() {
    this.proc?.kill();
  }
}
