const { execFile, spawn } = require('child_process');
const os = require('os');
const path = require('path');

// ---------------------------------------------------------------------------
// Persistent PowerShell host (Windows). Compiles the Win32 helpers ONCE and runs
// every command in order through a single process, instead of spawning a new
// powershell.exe + Add-Type (0.5–2 s) for each region/media/key action.
// ---------------------------------------------------------------------------
const PS_INIT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class TiggoWin {
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtr")]
  public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtr")]
  public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("gdi32.dll")]
  public static extern IntPtr CreateRoundRectRgn(int l, int t, int r, int b, int w, int h);
  [DllImport("user32.dll")]
  public static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool bRedraw);
  [DllImport("user32.dll")]
  public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")]
  public static extern short GetKeyState(int nVirtKey);
}
"@
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
  $global:TiggoAsTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
  [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime] | Out-Null
} catch {}
function global:TiggoAwait($WinRtTask, $ResultType) {
  $t = $global:TiggoAsTask.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
  $t.Wait(-1) | Out-Null
  $t.Result
}
`;

class PowerShellHost {
  constructor() {
    this.proc = null;
    this.queue = [];
    this.current = null;
    this.buffer = '';
    this.seq = 0;
  }

  ensure() {
    if (this.proc) return;
    const proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
      { windowsHide: true }
    );
    this.proc = proc;
    this.buffer = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.onData(chunk));
    proc.stderr.on('data', () => {});
    proc.on('error', () => this.reset());
    proc.on('exit', () => {
      if (this.proc === proc) this.reset();
    });
    proc.stdin.on('error', () => {});
    this.writeLine(PS_INIT, null);
  }

  reset() {
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      try { proc.kill(); } catch {}
    }
    if (this.current) {
      clearTimeout(this.current.timer);
      this.current.resolve({ ok: false, stdout: '', error: 'PowerShell reiniciado' });
      this.current = null;
    }
    // Keep queued commands; they run on the next process.
    if (this.queue.length) setTimeout(() => this.pump(), 200);
  }

  writeLine(script, marker) {
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    const begin = marker ? `[Console]::Out.WriteLine('${marker}_BEGIN'); ` : '';
    const end = marker ? `; [Console]::Out.WriteLine('${marker}_END'); [Console]::Out.Flush()` : '';
    const line =
      `${begin}try { $__o = (Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))) | Out-String) } catch { $__o = '' }; ` +
      `[Console]::Out.Write($__o)${end}\n`;
    this.proc.stdin.write(line);
  }

  onData(chunk) {
    this.buffer += chunk;
    if (!this.current) return;
    // Output sits between "<marker>_BEGIN" and "<marker>_END"; anything else
    // (prompts, stray output from earlier commands) is ignored.
    const beginTag = `${this.current.marker}_BEGIN`;
    const endTag = `${this.current.marker}_END`;
    const endIdx = this.buffer.indexOf(endTag);
    if (endIdx === -1) return;
    const beginIdx = this.buffer.lastIndexOf(beginTag, endIdx);
    const out = this.buffer.slice(beginIdx === -1 ? 0 : beginIdx + beginTag.length, endIdx).trim();
    this.buffer = this.buffer.slice(endIdx + endTag.length);
    const done = this.current;
    this.current = null;
    clearTimeout(done.timer);
    done.resolve({ ok: true, stdout: out });
    this.pump();
  }

  /**
   * Run a PowerShell snippet. `key` coalesces: a newer queued job with the same
   * key replaces the older one (only the latest window region matters).
   */
  run(script, { key = null, timeout = 6000, priority = false } = {}) {
    return new Promise((resolve) => {
      if (key) {
        this.queue = this.queue.filter((job) => {
          if (job.key === key) {
            job.resolve({ ok: true, stdout: '', skipped: true });
            return false;
          }
          return true;
        });
      }
      const job = { script, key, timeout, resolve };
      if (priority) this.queue.unshift(job);
      else this.queue.push(job);
      this.pump();
    });
  }

  pump() {
    if (this.current || this.queue.length === 0) return;
    try {
      this.ensure();
    } catch (err) {
      const job = this.queue.shift();
      job.resolve({ ok: false, stdout: '', error: err.message });
      return;
    }
    const job = this.queue.shift();
    const marker = `__TIGGO_END_${++this.seq}__`;
    this.current = {
      marker,
      resolve: job.resolve,
      timer: setTimeout(() => this.reset(), job.timeout)
    };
    this.buffer = '';
    this.writeLine(job.script, marker);
  }

  stop() {
    this.queue = [];
    if (this.proc) {
      try { this.proc.stdin.end(); } catch {}
      try { this.proc.kill(); } catch {}
    }
    this.proc = null;
  }
}

const psHost = new PowerShellHost();

function hwndToString(hwndBuffer) {
  return hwndBuffer.length >= 8
    ? hwndBuffer.readBigUInt64LE(0).toString()
    : String(hwndBuffer.readUInt32LE(0));
}

/** Path of a file that electron-builder unpacked from app.asar (asarUnpack). */
function unpackedPath(p) {
  return p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

function getLocalIPv4Addresses() {
  const nets = os.networkInterfaces();
  const results = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        results.push({ iface: name, address: net.address });
      }
    }
  }
  return results;
}

function getPlatformLabel() {
  if (process.platform === 'darwin') return 'macOS';
  if (process.platform === 'win32') return 'Windows';
  return process.platform;
}

function execAsync(cmd, args, timeout = 3500) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 24 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        resolve({ ok: false, stdout: '', error: err.message });
        return;
      }
      resolve({ ok: true, stdout: (stdout || '').trim() });
    });
  });
}

/** Seconds, or null when the player doesn't say. AppleScript may write "12,5" in pt-BR. */
function parseProgress(position, duration) {
  const num = (v) => Number(String(v ?? '').replace(',', '.'));
  const dur = num(duration);
  const pos = num(position);
  if (!(dur > 0) || !Number.isFinite(pos)) return { position: null, duration: null };
  return { position: Math.max(0, Math.min(dur, pos)), duration: dur };
}

async function getNowPlayingWindows() {
  // WinRT SMTC through the persistent host; falls back to Spotify/YouTube window titles
  const psScript = `
$__json = $null
try {
  $mgr = TiggoAwait ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  $session = $mgr.GetCurrentSession()
  if ($session) {
    $props = TiggoAwait ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
    $playback = $session.GetPlaybackInfo()
    $pos = 0; $dur = 0
    try {
      $tl = $session.GetTimelineProperties()
      $dur = $tl.EndTime.TotalSeconds
      $pos = $tl.Position.TotalSeconds
      # Players report the position now and then: add the time since that report
      if ([string]$playback.PlaybackStatus -eq 'Playing' -and $tl.LastUpdatedTime.Year -gt 2000) { $pos += ([DateTimeOffset]::Now - $tl.LastUpdatedTime).TotalSeconds }
    } catch {}
    $__json = [PSCustomObject]@{ title = $props.Title; artist = $props.Artist; album = $props.AlbumTitle; status = [string]$playback.PlaybackStatus; source = $session.SourceAppUserModelId; position = [math]::Round($pos); duration = [math]::Round($dur) } | ConvertTo-Json -Compress
  }
} catch {}
if (-not $__json) {
  $proc = Get-Process | Where-Object { $_.ProcessName -match 'Spotify|YouTube' -and $_.MainWindowTitle -ne '' -and $_.MainWindowTitle -ne 'Spotify Free' -and $_.MainWindowTitle -ne 'Spotify Premium' } | Select-Object -First 1
  if ($proc) {
    $parts = $proc.MainWindowTitle -split ' - ', 2
    $artist = if ($parts.Count -ge 2) { $parts[0] } else { '' }
    $title = if ($parts.Count -ge 2) { $parts[1] } else { $parts[0] }
    $__json = [PSCustomObject]@{ title = $title; artist = $artist; album = ''; status = 'Playing'; source = $proc.ProcessName } | ConvertTo-Json -Compress
  }
}
$__json
`;
  const res = await psHost.run(psScript, { key: 'now-playing', timeout: 5000 });

  if (!res.ok || !res.stdout) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    if (!parsed || !parsed.title) return null;
    return {
      title: String(parsed.title || '').trim(),
      artist: String(parsed.artist || '').trim(),
      album: String(parsed.album || '').trim(),
      isPlaying: String(parsed.status || '').toLowerCase() === 'playing',
      source: String(parsed.source || 'Windows Media'),
      ...parseProgress(parsed.position, parsed.duration)
    };
  } catch {
    return null;
  }
}

async function getNowPlayingMac() {
  const script = `
if application "Spotify" is running then
  tell application "Spotify"
    if player state is playing or player state is paused then
      set trackName to name of current track
      set artistName to artist of current track
      set albumName to album of current track
      set pState to player state as string
      return "Spotify||" & trackName & "||" & artistName & "||" & albumName & "||" & pState & "||" & (player position as text) & "||" & (((duration of current track) / 1000) as text)
    end if
  end tell
end if
if application "Music" is running then
  tell application "Music"
    if player state is playing or player state is paused then
      set trackName to name of current track
      set artistName to artist of current track
      set albumName to album of current track
      set pState to player state as string
      return "Music||" & trackName & "||" & artistName & "||" & albumName & "||" & pState & "||" & (player position as text) & "||" & ((duration of current track) as text)
    end if
  end tell
end if
return ""
`;
  const res = await execAsync('osascript', ['-e', script]);
  if (!res.ok || !res.stdout) return null;
  const parts = res.stdout.split('||');
  if (parts.length < 5 || !parts[1]) return null;
  return {
    source: parts[0],
    title: parts[1].trim(),
    artist: parts[2].trim(),
    album: parts[3].trim(),
    isPlaying: parts[4].trim().toLowerCase() === 'playing',
    ...parseProgress(parts[5], parts[6])
  };
}

async function getNowPlaying() {
  if (process.platform === 'win32') return getNowPlayingWindows();
  if (process.platform === 'darwin') return getNowPlayingMac();
  return null;
}

async function sendMediaKey(action) {
  if (process.platform === 'win32') {
    // Virtual key codes: Play/Pause=0xB3 (179), Next=0xB0 (176), Prev=0xB1 (177)
    const keyMap = { playpause: 0xB3, next: 0xB0, prev: 0xB1 };
    const vk = keyMap[action];
    if (!vk) return { ok: false };
    return psHost.run(
      `[TiggoWin]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero); [TiggoWin]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero)`,
      { priority: true }
    );
  }

  if (process.platform === 'darwin') {
    const cmdMap = {
      playpause: 'playpause',
      next: 'next track',
      prev: 'previous track'
    };
    const appleCmd = cmdMap[action];
    if (!appleCmd) return { ok: false };
    const script = `
if application "Spotify" is running then
  tell application "Spotify" to ${appleCmd}
else if application "Music" is running then
  tell application "Music" to ${appleCmd}
end if
`;
    return execAsync('osascript', ['-e', script]);
  }
  return { ok: false };
}

async function pasteToActiveApp() {
  if (process.platform === 'win32') {
    const ps = `$wshell = New-Object -ComObject wscript.shell; Start-Sleep -Milliseconds 120; $wshell.SendKeys('^v')`;
    return execAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
  }
  if (process.platform === 'darwin') {
    const script = `delay 0.12\ntell application "System Events" to keystroke "v" using command down`;
    return execAsync('osascript', ['-e', script]);
  }
  return { ok: false };
}

async function stripWindowsCaption(hwndBuffer) {
  if (process.platform !== 'win32' || !hwndBuffer) return { ok: false };
  const hwndStr = hwndToString(hwndBuffer);
  // Remove WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU, add WS_POPUP,
  // then SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED (0x0027)
  const ps = `
$hwnd = [IntPtr]::new([Int64]${hwndStr})
$style = [TiggoWin]::GetWindowLongPtr($hwnd, -16).ToInt64()
$newStyle = ($style -band (-bnot ([Int64]0x00CF0000))) -bor ([Int64]0x80000000)
[TiggoWin]::SetWindowLongPtr($hwnd, -16, [IntPtr]::new($newStyle)) | Out-Null
[TiggoWin]::SetWindowPos($hwnd, [IntPtr]::Zero, 0, 0, 0, 0, 0x0027) | Out-Null
`;
  return psHost.run(ps, { priority: true });
}

async function applyWindowsRoundRegion(hwndBuffer, width, height, radius, scaleFactor = 1) {
  if (process.platform !== 'win32' || !hwndBuffer) return { ok: false };
  const hwndStr = hwndToString(hwndBuffer);
  const w = Math.round(width * scaleFactor);
  const h = Math.round(height * scaleFactor);
  const r = Math.round(radius * 2 * scaleFactor);
  // Runs in order on one process and coalesces by key, so the last requested
  // size always wins (no more stale region applied after a fast mode change).
  const ps = `
$hwnd = [IntPtr]::new([Int64]${hwndStr})
$rgn = [TiggoWin]::CreateRoundRectRgn(0, 0, ${w} + 1, ${h} + 1, ${r}, ${r})
[TiggoWin]::SetWindowRgn($hwnd, $rgn, $true) | Out-Null
`;
  return psHost.run(ps, { key: 'region', priority: true });
}

async function readWindowsNotifications(sinceId = 0, limit = 15) {
  if (process.platform !== 'win32') return { ok: false, items: [] };
  const scriptPath = unpackedPath(path.join(__dirname, 'win-notifications.py'));
  const res = await execAsync('python', [scriptPath, String(sinceId), String(limit)], 4500);
  if (!res.ok || !res.stdout) return { ok: false, items: [] };
  try {
    return JSON.parse(res.stdout);
  } catch {
    return { ok: false, items: [] };
  }
}

async function createDesktopShortcut(appPath, execPath, isPackaged = false) {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Atalho automático disponível no Windows.' };
  }
  const safeExec = execPath.replace(/'/g, "''");
  const safeApp = appPath.replace(/'/g, "''");
  // Installed app: the .exe alone. Dev: electron.exe + project folder.
  const args = isPackaged ? '' : `"${safeApp}"`;
  const workDir = isPackaged ? path.dirname(execPath).replace(/'/g, "''") : safeApp;
  const iconIco = unpackedPath(path.join(appPath, 'assets', 'icon.ico')).replace(/'/g, "''");
  // GetFolderPath respects a Desktop redirected to OneDrive
  const ps = `
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop 'Tiggo.lnk'
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnk)
$sc.TargetPath = '${safeExec}'
$sc.Arguments = '${args}'
$sc.WorkingDirectory = '${workDir}'
$sc.Description = 'Tiggo Notch'
if (Test-Path '${iconIco}') { $sc.IconLocation = '${iconIco}, 0' }
$sc.Save()
$lnk
`;
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  const res = await execAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]);
  return res.ok ? { ok: true, path: res.stdout } : { ok: false, error: res.error || 'Falha ao criar atalho.' };
}

function cleanDeviceAppName(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  // NonPackaged keys use '#' instead of '\' (e.g. C:#Program Files#...#chrome.exe)
  const norm = s.replace(/#/g, '\\');
  const base = norm.split(/[\\/]/).pop() || norm;
  // Store packages look like "Microsoft.WindowsCamera_8wekyb3d8bbwe"
  const noExe = base.replace(/\.exe$/i, '').split('_')[0];
  const parts = noExe.split('.');
  return (parts.length > 1 ? parts[parts.length - 1] : noExe).slice(0, 32);
}

function parseHardwareStatus(raw) {
  if (!raw) return null;
  try {
    const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!p || typeof p !== 'object') return null;
    const batteryPct = typeof p.batteryPct === 'number' && Number.isFinite(p.batteryPct)
      ? Math.max(0, Math.min(100, Math.round(p.batteryPct)))
      : null;
    return {
      camActive: Boolean(p.camActive),
      camApp: cleanDeviceAppName(p.camApp),
      micActive: Boolean(p.micActive),
      micApp: cleanDeviceAppName(p.micApp),
      capsLock: Boolean(p.capsLock),
      numLock: Boolean(p.numLock),
      hasBattery: Boolean(p.hasBattery),
      charging: Boolean(p.charging),
      batteryPct
    };
  } catch {
    return null;
  }
}

async function getHardwareStatus() {
  if (process.platform !== 'win32') return null;
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
function Find-ActiveDevice($dev) {
  $roots = @(
    "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\$dev",
    "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\$dev\\NonPackaged"
  )
  foreach ($r in $roots) {
    if (-not (Test-Path $r)) { continue }
    foreach ($k in (Get-ChildItem $r)) {
      if ($k.PSChildName -eq 'NonPackaged') { continue }
      $p = Get-ItemProperty $k.PSPath
      if ($null -ne $p.LastUsedTimeStart -and [int64]$p.LastUsedTimeStart -gt 0 -and [int64]$p.LastUsedTimeStop -eq 0) {
        return $k.PSChildName
      }
    }
  }
  return ''
}
$camApp = Find-ActiveDevice 'webcam'
$micApp = Find-ActiveDevice 'microphone'
$caps = (([TiggoWin]::GetKeyState(0x14) -band 1) -ne 0)
$num  = (([TiggoWin]::GetKeyState(0x90) -band 1) -ne 0)
$hasBat = $false; $chg = $false; $pct = $null
try {
  Add-Type -AssemblyName System.Windows.Forms | Out-Null
  $ps = [System.Windows.Forms.SystemInformation]::PowerStatus
  if ($ps.BatteryChargeStatus -ne [System.Windows.Forms.BatteryChargeStatus]::NoSystemBattery -and $ps.BatteryLifePercent -le 1.0) {
    $hasBat = $true
    $chg = ($ps.PowerLineStatus -eq [System.Windows.Forms.PowerLineStatus]::Online)
    $pct = [math]::Round($ps.BatteryLifePercent * 100)
  }
} catch {}
[PSCustomObject]@{
  camActive = ($camApp -ne '')
  camApp = $camApp
  micActive = ($micApp -ne '')
  micApp = $micApp
  capsLock = $caps
  numLock = $num
  hasBattery = $hasBat
  charging = $chg
  batteryPct = $pct
} | ConvertTo-Json -Compress
`;
  const res = await psHost.run(psScript, { key: 'hw-status', timeout: 4500 });
  if (!res.ok || !res.stdout) return null;
  return parseHardwareStatus(res.stdout);
}

module.exports = {
  psHost,
  execAsync,
  parseProgress,
  getLocalIPv4Addresses,
  getPlatformLabel,
  getNowPlaying,
  sendMediaKey,
  pasteToActiveApp,
  stripWindowsCaption,
  applyWindowsRoundRegion,
  readWindowsNotifications,
  createDesktopShortcut,
  getHardwareStatus,
  parseHardwareStatus,
  unpackedPath,
  stopPowerShellHost: () => psHost.stop()
};
