// Volume, album art, seek, app launcher and screenshots for Windows and macOS.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { psHost, execAsync } = require('./os-adapter');
const { matchApp } = require('./commands');

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const clampPct = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));

// ---------------------------------------------------------------- volume
// Windows Core Audio (IAudioEndpointVolume). Compiled once inside the persistent PowerShell.
const AUDIO_TYPES = `
if (-not ('TiggoAudio' -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ITiggoVolume {
  int a(); int b(); int c(); int d();
  int SetMasterVolumeLevelScalar(float level, Guid ctx);
  int e();
  int GetMasterVolumeLevelScalar(out float level);
  int f(); int g(); int h(); int i();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, Guid ctx);
  int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ITiggoDevice {
  int Activate(ref Guid id, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ITiggoEnumerator {
  int a();
  int GetDefaultAudioEndpoint(int flow, int role, out ITiggoDevice dev);
}
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class TiggoEnumerator { }
public static class TiggoAudio {
  static ITiggoVolume Vol() {
    ITiggoDevice dev; object o; Guid id = typeof(ITiggoVolume).GUID;
    Marshal.ThrowExceptionForHR(((ITiggoEnumerator)(new TiggoEnumerator())).GetDefaultAudioEndpoint(0, 1, out dev));
    Marshal.ThrowExceptionForHR(dev.Activate(ref id, 23, IntPtr.Zero, out o));
    return (ITiggoVolume)o;
  }
  public static int Get() { float v; Vol().GetMasterVolumeLevelScalar(out v); return (int)Math.Round(v * 100); }
  public static void Set(int pct) { Vol().SetMasterVolumeLevelScalar(pct / 100f, Guid.Empty); }
  public static bool Muted() { bool m; Vol().GetMute(out m); return m; }
  public static void Mute(bool m) { Vol().SetMute(m, Guid.Empty); }
}
"@
}
`;

function parseVolume(stdout) {
  const m = /(\d{1,3})[|,]\s*(true|false)/i.exec(String(stdout || ''));
  return m ? { level: clampPct(m[1]), muted: m[2].toLowerCase() === 'true' } : null;
}

const WIN_READ = `"$([TiggoAudio]::Get())|$([TiggoAudio]::Muted())"`;
const MAC_READ = 'set v to get volume settings\nreturn ((output volume of v) as text) & "|" & ((output muted of v) as text)';

async function runVolume(winScript, macScript) {
  if (isWin) return parseVolume((await psHost.run(`${AUDIO_TYPES}\n${winScript}\n${WIN_READ}`, { priority: true, timeout: 9000 })).stdout);
  if (isMac) return parseVolume((await execAsync('osascript', ['-e', `${macScript}\n${MAC_READ}`])).stdout);
  return null;
}
const getVolume = () => runVolume('', '');
/** Setting a level also unmutes, like the keyboard keys do. */
function setVolume(level) {
  const n = clampPct(level);
  return runVolume(`[TiggoAudio]::Set(${n}); [TiggoAudio]::Mute($false)`, `set volume output volume ${n} without output muted`);
}
function setMuted(on) {
  return runVolume(`[TiggoAudio]::Mute($${Boolean(on)})`, `set volume ${on ? 'with' : 'without'} output muted`);
}

// ---------------------------------------------------------------- album art + seek
const MAX_ART = 6 * 1024 * 1024;

function toDataUrl(buf) {
  if (!buf || buf.length < 100 || buf.length > MAX_ART) return null;
  const mime = buf[0] === 0x89 ? 'image/png' : buf[0] === 0xff ? 'image/jpeg' : buf.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : null;
  return mime ? `data:${mime};base64,${buf.toString('base64')}` : null;
}

/** Apple Music answers «data tdta<hex>»; the first image signature marks where the picture starts. */
function parseAppleData(stdout) {
  const m = /«data ....([0-9A-F]+)»/i.exec(String(stdout || ''));
  return m ? Buffer.from(m[1], 'hex') : null;
}

async function getAlbumArt() {
  if (isWin) {
    const res = await psHost.run(`
try {
  $mgr = TiggoAwait ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  $session = $mgr.GetCurrentSession()
  $props = TiggoAwait ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  if ($props.Thumbnail) {
    [Windows.Storage.Streams.IRandomAccessStreamWithContentType,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
    $ras = TiggoAwait ($props.Thumbnail.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
    # PowerShell sees $ras as a bare COM object and finds no overload for it, so call the method by reflection
    [Windows.Storage.Streams.IInputStream,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
    $net = [System.IO.WindowsRuntimeStreamExtensions].GetMethod('AsStreamForRead', [Type[]]@([Windows.Storage.Streams.IInputStream])).Invoke($null, @($ras))
    $ms = New-Object System.IO.MemoryStream
    $net.CopyTo($ms)
    [Convert]::ToBase64String($ms.ToArray())
    $net.Dispose()
  }
} catch {}
`, { key: 'album-art', timeout: 8000 });
    return res.stdout ? toDataUrl(Buffer.from(res.stdout, 'base64')) : null;
  }
  if (isMac) {
    const spotify = await execAsync('osascript', ['-e', `
if application "Spotify" is running then
  tell application "Spotify" to if player state is not stopped then return artwork url of current track
end if
return ""`]);
    if (/^https:\/\/[\w.-]+\.(scdn\.co|spotifycdn\.com)\//.test(spotify.stdout)) {
      try {
        const res = await fetch(spotify.stdout, { signal: AbortSignal.timeout(8000) });
        return res.ok ? toDataUrl(Buffer.from(await res.arrayBuffer())) : null;
      } catch { return null; }
    }
    const music = await execAsync('osascript', ['-e', `
if application "Music" is running then
  tell application "Music" to if player state is not stopped and (count of artworks of current track) > 0 then return raw data of artwork 1 of current track
end if
return ""`], 8000);
    return toDataUrl(parseAppleData(music.stdout));
  }
  return null;
}

async function seekMedia(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (isWin) {
    return psHost.run(`
try {
  $mgr = TiggoAwait ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  TiggoAwait ($mgr.GetCurrentSession().TryChangePlaybackPositionAsync([int64]${s} * 10000000)) ([bool]) | Out-Null
} catch {}
`, { priority: true });
  }
  if (isMac) {
    return execAsync('osascript', ['-e', `
if application "Spotify" is running then
  tell application "Spotify" to set player position to ${s}
else if application "Music" is running then
  tell application "Music" to set player position to ${s}
end if`]);
  }
  return { ok: false };
}

// ---------------------------------------------------------------- apps
let appCache = null;
async function listApps() {
  if (appCache && Date.now() - appCache.at < 5 * 60 * 1000) return appCache.items;
  let items = [];
  if (isWin) {
    const res = await psHost.run('Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress', { timeout: 15000 });
    try {
      items = [].concat(JSON.parse(res.stdout || '[]')).map((a) => ({ name: String(a.Name), id: String(a.AppID) }));
    } catch {}
  } else if (isMac) {
    const dirs = ['/Applications', '/Applications/Utilities', '/System/Applications', '/System/Applications/Utilities', path.join(os.homedir(), 'Applications')];
    for (const dir of dirs) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch {}
      names.filter((n) => n.endsWith('.app')).forEach((n) => items.push({ name: n.slice(0, -4), id: path.join(dir, n) }));
    }
  }
  if (items.length) appCache = { at: Date.now(), items };
  return items;
}

function launchApp(app) {
  // Arguments go straight to the program (no shell), so a name can't become a command
  const [cmd, args] = isWin ? ['explorer.exe', [`shell:AppsFolder\\${app.id}`]] : ['open', [app.id]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

// ---------------------------------------------------------------- the app behind a notification
// Opening a browser again gives a new window, so the one already open comes to the front instead
const BROWSERS = [
  [/chrome/i, 'chrome'], [/edge/i, 'msedge'], [/firefox|^308046B0AF4A39CB$/i, 'firefox'],
  [/brave/i, 'brave'], [/opera/i, 'opera'], [/vivaldi/i, 'vivaldi']
];
/** Process name of the browser that sent it; '' for other apps and for sites installed as apps. */
function browserProcess(appId) {
  const id = String(appId || '');
  if (/_crx_|!/i.test(id)) return '';
  return (BROWSERS.find(([re]) => re.test(id)) || [])[1] || '';
}

/** The installed app that sent the notice, by its id or, failing that, by name. */
function noticeApp(notice, apps) {
  const id = String(notice.primaryId || '').toLowerCase();
  return (id && apps.find((a) => a.id.toLowerCase() === id)) || (notice.app === 'Sistema' ? null : matchApp(String(notice.app || ''), apps));
}

/** Bundle to open on the Mac. Browsers send their alerts through a helper inside the app. */
function noticeBundle(primaryId) {
  const id = String(primaryId || '').replace(/^(com\.google\.Chrome|com\.microsoft\.edgemac|com\.brave\.Browser)\.(?:helper|framework)\b.*$/i, '$1');
  return /^[a-z0-9][\w-]*(\.[\w-]+)+$/i.test(id) ? id : '';
}

async function focusProcess(name) {
  const { stdout } = await psHost.run(`
if (-not ('TiggoFront' -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class TiggoFront {
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  public static bool Bring(IntPtr h) { if (IsIconic(h)) ShowWindow(h, 9); return SetForegroundWindow(h); }
}
"@
}
$p = Get-Process -Name '${name}' | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($p) { "$([TiggoFront]::Bring($p.MainWindowHandle))" }
`, { priority: true, timeout: 5000 });
  return /true/i.test(stdout || '');
}

/** Opens (or brings to the front) the app a notice came from. */
async function openNoticeApp(notice) {
  if (isMac) {
    const bundle = noticeBundle(notice.primaryId);
    if (bundle && (await execAsync('open', ['-b', bundle])).ok) return true;
  } else if (isWin) {
    const browser = browserProcess(notice.primaryId);
    if (browser && (await focusProcess(browser))) return true;
  }
  const hit = noticeApp(notice, await listApps());
  if (hit) launchApp(hit);
  return Boolean(hit);
}

// ---------------------------------------------------------------- screenshot
function shotPath(dir) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `Print ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}.png`);
}

const imageKey = (img) => {
  if (img.isEmpty()) return '';
  const { width, height } = img.getSize();
  return `${width}x${height}:${crypto.createHash('sha1').update(img.resize({ width: 160 }).toBitmap()).digest('hex')}`;
};

/** The person picks the area with the system's own tool. Resolves with the saved file, or null if cancelled. */
async function takeScreenshot({ dir, clipboard, openExternal }) {
  if (isMac) {
    const file = shotPath(dir);
    await execAsync('/usr/sbin/screencapture', ['-i', '-x', file], 120000);
    return fs.existsSync(file) ? file : null;
  }
  if (!isWin) return null;
  const before = imageKey(clipboard.readImage());
  await openExternal('ms-screenclip:');
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 700));
    const img = clipboard.readImage();
    if (!img.isEmpty() && imageKey(img) !== before) {
      const file = shotPath(dir);
      fs.writeFileSync(file, img.toPNG());
      return file;
    }
  }
  return null;
}

// Windows voice typing (Win+H) writes into whatever field has the focus
async function openSystemDictation() {
  if (!isWin) return { ok: false };
  const key = (vk, up) => `[TiggoWin]::keybd_event(${vk}, 0, ${up ? 2 : 0}, [UIntPtr]::Zero)`;
  await psHost.run([key(0x5b), key(0x48), key(0x48, 1), key(0x5b, 1)].join('; '), { priority: true });
  return { ok: true };
}

// ---------------------------------------------------------------- is a full window under the notch?
const WINDOW_TYPES = `
if (-not ('TiggoTop' -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TiggoTop {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct INFO { public int Size; public RECT Monitor; public RECT Work; public uint Flags; }
  delegate bool Each(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each cb, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref INFO i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int n);
  static bool OnPrimary(IntPtr h, out RECT screen) {
    INFO i = new INFO(); i.Size = Marshal.SizeOf(typeof(INFO));
    bool ok = GetMonitorInfo(MonitorFromWindow(h, 2), ref i);
    screen = i.Monitor;
    return ok && (i.Flags & 1) == 1;
  }
  static bool FullScreen(IntPtr h) {
    RECT s, r;
    // See-through overlays (screen capture, remote control, recorders) cover the screen without being in use
    if ((GetWindowLong(h, -20) & 0x080800A0) != 0) return false;
    if (h == IntPtr.Zero || !OnPrimary(h, out s) || !GetWindowRect(h, out r)) return false;
    StringBuilder c = new StringBuilder(64); GetClassName(h, c, 64);
    string n = c.ToString();
    if (n == "Progman" || n == "WorkerW" || n.StartsWith("Shell_") || n == "XamlExplorerHostIslandWindow") return false;
    return r.L <= s.L && r.T <= s.T && r.R >= s.R && r.B >= s.B;
  }
  // Full screen, but not a game: browsers, players, slides, remote desktops, and Windows' own full-screen panels
  const string NotGames = "|chrome|msedge|firefox|opera|brave|vivaldi|arc|zen|librewolf|waterfox|chromium|iexplore|duckduckgo|" +
    "vlc|mpv|mpc-hc|mpc-hc64|mpc-be64|potplayermini64|wmplayer|microsoft.media.player|netflix|spotify|obs64|" +
    "powerpnt|winword|excel|acrobat|acrord32|teams|ms-teams|zoom|discord|slack|code|cursor|windowsterminal|" +
    "mstsc|msrdc|anydesk|teamviewer|rustdesk|parsecd|vmware|vmware-view|virtualboxvm|vmconnect|" +
    "lockapp|logonui|searchhost|searchapp|startmenuexperiencehost|shellexperiencehost|textinputhost|" +
    "snippingtool|screenclippinghost|screensketch|photos|explorer|electron|claude|tiggo|";
  static IntPtr game = IntPtr.Zero;
  static IntPtr checkedWindow = IntPtr.Zero;
  static bool checkedIsGame = false;
  static bool IsGame(IntPtr h) {
    if (h == checkedWindow) return checkedIsGame;
    checkedWindow = h;
    int style = GetWindowLong(h, -16);
    // With the taskbar hidden, a maximized app also covers the screen; it still has a title bar or a sizing border
    if ((style & 0x00C00000) == 0x00C00000 || (IsZoomed(h) && (style & 0x00040000) != 0)) return checkedIsGame = false;
    string name = "";
    try {
      uint pid; GetWindowThreadProcessId(h, out pid);
      using (System.Diagnostics.Process p = System.Diagnostics.Process.GetProcessById((int)pid)) name = p.ProcessName.ToLowerInvariant();
    } catch { }
    return checkedIsGame = !name.EndsWith(".scr") && NotGames.IndexOf("|" + name + "|") < 0;
  }
  public static string State() {
    IntPtr front = GetForegroundWindow();
    bool full = FullScreen(front);
    if (full && IsGame(front)) { game = front; return "game"; }
    // Using the other monitor while the game stays open on this one
    RECT s;
    if (game != IntPtr.Zero && front != IntPtr.Zero && !OnPrimary(front, out s) && IsWindowVisible(game) && !IsIconic(game) && FullScreen(game)) return "game";
    game = IntPtr.Zero;
    return full || AnyMaximized() ? "full" : "free";
  }
  static bool AnyMaximized() {
    bool found = false;
    EnumWindows(delegate(IntPtr h, IntPtr p) {
      if (!IsWindowVisible(h) || IsIconic(h) || !IsZoomed(h)) return true;
      int cloaked = 0; DwmGetWindowAttribute(h, 14, out cloaked, 4); // other desktops, suspended apps
      RECT s;
      if (cloaked != 0 || !OnPrimary(h, out s)) return true;
      found = true;
      return false;
    }, IntPtr.Zero);
    return found;
  }
}
"@
}
`;

let windowTypesReady = false;
/** Windows: 'game' | 'full' | 'free', or null when it could not be read. The Mac answer comes from mac-hardware.js. */
async function getTopState() {
  if (!isWin) return null;
  const ask = '[TiggoTop]::State()';
  // The type stays loaded in the open PowerShell, so later questions are one short line
  const { stdout } = await psHost.run(windowTypesReady ? ask : `${WINDOW_TYPES}\n${ask}`, { key: 'top-state', timeout: 8000 });
  const state = String(stdout || '').trim();
  windowTypesReady = ['game', 'full', 'free'].includes(state);
  return windowTypesReady ? state : null;
}

module.exports = {
  getTopState,
  getVolume, setVolume, setMuted, parseVolume,
  getAlbumArt, seekMedia, toDataUrl, parseAppleData,
  listApps, launchApp, openNoticeApp, noticeApp, noticeBundle, browserProcess, takeScreenshot, openSystemDictation
};
