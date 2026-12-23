// macOS: Caps Lock, camera and microphone in use, and battery.
// One small osascript process stays open and prints a line whenever it looks (about every second);
// starting a new one for each check would cost far more CPU.
const { spawn, execFile } = require('child_process');

const JXA = `
ObjC.import('AppKit');
ObjC.import('AVFoundation');
ObjC.import('CoreGraphics');
// A normal window covering nearly all of the main screen (maximized or full screen)
function topBusy() {
  try {
    const screen = $.CGDisplayBounds($.CGMainDisplayID()).size;
    const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0)));
    return list.some((w) => {
      const b = w.kCGWindowBounds;
      return w.kCGWindowLayer === 0 && w.kCGWindowAlpha > 0 && b.X >= -2 && b.X < 8 && b.Y >= -2 && b.Y < 45 &&
        b.Width >= screen.width * 0.97 && b.Height >= screen.height * 0.8;
    });
  } catch (e) { return false; }
}
// The app in front says it is a game (or comes from Steam) and one of its windows covers the whole screen
function inGame() {
  try {
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    const url = front.bundleURL;
    if (url.isNil()) return false;
    const kind = ObjC.unwrap($.NSBundle.bundleWithURL(url).objectForInfoDictionaryKey('LSApplicationCategoryType')) || '';
    if (!/games/.test(kind) && !/\\/steamapps\\//.test(ObjC.unwrap(url.path))) return false;
    const pid = Number(front.processIdentifier);
    const screen = $.CGDisplayBounds($.CGMainDisplayID()).size;
    const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0)));
    return list.some((w) => {
      const b = w.kCGWindowBounds;
      // A Mac with a camera notch keeps the game just below it
      return w.kCGWindowOwnerPID === pid && b.X >= -2 && b.X < 8 && b.Y >= -2 && b.Y < 45 &&
        b.Width >= screen.width - 2 && b.Y + b.Height >= screen.height - 2;
    });
  } catch (e) { return false; }
}
function busy(type) {
  try {
    const list = $.AVCaptureDevice.devicesWithMediaType(type);
    for (let i = 0; i < list.count; i++) if (list.objectAtIndex(i).isInUseByAnotherApplication) return true;
  } catch (e) {}
  return false;
}
const out = $.NSFileHandle.fileHandleWithStandardOutput;
while (true) {
  const game = inGame();
  const line = JSON.stringify({
    caps: (Number($.NSEvent.modifierFlags) & 65536) !== 0,
    cam: busy($('vide')),
    mic: busy($('soun')),
    full: game || topBusy(),
    game
  }) + '\\n';
  out.writeData($(line).dataUsingEncoding($.NSUTF8StringEncoding));
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(game ? 3 : 1.2));
}
`;

/** "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=...)\t85%; discharging; ..." */
function parsePmset(text) {
  const m = /InternalBattery[^\n]*?(\d{1,3})%/.exec(String(text || ''));
  if (!m) return { hasBattery: false, charging: false, batteryPct: null };
  return { hasBattery: true, charging: /'AC Power'/.test(text), batteryPct: Math.min(100, Number(m[1])) };
}

function parseLine(line) {
  try {
    const p = JSON.parse(line);
    return { camActive: Boolean(p.cam), micActive: Boolean(p.mic), capsLock: Boolean(p.caps), topState: p.game ? 'game' : p.full ? 'full' : 'free' };
  } catch {
    return null;
  }
}

class MacHardware {
  constructor(onStatus) {
    this.onStatus = onStatus;
    this.battery = parsePmset('');
    this.failures = 0;
  }

  start() {
    this.stopped = false;
    this.readBattery();
    this.batteryTimer = setInterval(() => this.readBattery(), 60000);
    this.spawn();
  }

  spawn() {
    if (this.stopped) return;
    const proc = spawn('osascript', ['-l', 'JavaScript', '-e', JXA], { stdio: ['ignore', 'pipe', 'ignore'] });
    this.proc = proc;
    let buffer = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      const last = parseLine(lines[lines.length - 1]);
      if (!last) return;
      this.failures = 0;
      this.onStatus({ camApp: '', micApp: '', numLock: false, ...last, ...this.battery });
    });
    const again = () => {
      if (this.proc !== proc) return;
      this.proc = null;
      // Give up after a few quick failures instead of looping forever
      if (!this.stopped && ++this.failures <= 5) setTimeout(() => this.spawn(), 15000);
    };
    proc.on('error', again);
    proc.on('exit', again);
  }

  readBattery() {
    execFile('pmset', ['-g', 'batt'], { timeout: 4000 }, (err, stdout) => {
      if (!err) this.battery = parsePmset(stdout);
    });
  }

  stop() {
    this.stopped = true;
    clearInterval(this.batteryTimer);
    if (this.proc) this.proc.kill();
  }
}

module.exports = { MacHardware, parsePmset, parseLine };
