const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function getTodayKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function defaultState() {
  const hostname = os.hostname() || (process.platform === 'darwin' ? 'Mac' : 'Windows-PC');
  return {
    deviceId: crypto.randomBytes(6).toString('hex'),
    deviceName: hostname,
    port: 3847,
    pairPin: String(Math.floor(1000 + Math.random() * 9000)),
    waterGoal: 8,
    waterIntervalMin: 45,
    waterEnabled: true,
    waterLog: { [getTodayKey()]: 0 },
    focusMinutes: 25,
    breakMinutes: 5,
    savedPeers: [],
    conversions: [],
    autoExpandOnAgent: true,
    voiceLang: 'pt-BR',
    launchAtLogin: true,
    notificationsEnabled: true,
    mirrorNotificationsLan: true,
    mutedApps: [],
    autoCollapseOnBlur: true,
    autoHide: true,
    motion: 'system', // 'system' | 'always'
    sayHello: true,
    helloName: '', // only what the person types in Ajustes
    lastVersion: '',
    hideInGames: true, // full-screen game: disappear and hold the alerts
    openMode: 'hover', // 'hover' (rest the mouse on it) | 'click' | 'shortcut'
    tiggoCoat: 'white',
    notifSound: true,
    autoSyncClipboard: false,
    homeMedia: true,
    homeFocus: true,
    homeWater: true,
    homeAgents: true,
    clipboardPreview: true,
    hardwareIndicators: true,
    autoUpdate: true,
    homeCommand: true,
    homeWeather: true,
    homeAgenda: true,
    notifHideContent: false,
    notifDuration: 'normal',
    quietUntil: 0, // 0 = off, -1 = until turned off, else a timestamp
    agendaAlert: true,
    aiProvider: 'claude',
    aiModels: {},
    weatherCity: null,
    agendas: [],
    reminders: [],
    shelf: [],
    clipboardHistory: []
  };
}

// Keys the renderer may change through store:update. Anything else (deviceId,
// pairPin, port, histories...) is only changed by the main process.
const RENDERER_KEYS = new Set([
  'waterGoal', 'waterIntervalMin', 'waterEnabled', 'focusMinutes', 'breakMinutes',
  'autoExpandOnAgent', 'voiceLang', 'notificationsEnabled', 'mirrorNotificationsLan',
  'autoCollapseOnBlur', 'openMode', 'hideInGames', 'motion', 'sayHello', 'helloName', 'tiggoCoat', 'notifSound', 'autoSyncClipboard',
  'homeMedia', 'homeFocus', 'homeWater', 'homeAgents',
  'clipboardPreview', 'hardwareIndicators', 'autoUpdate',
  'homeCommand', 'homeWeather', 'homeAgenda', 'notifHideContent', 'notifDuration', 'quietUntil',
  'agendaAlert', 'aiProvider'
]);

function pickRendererKeys(partial) {
  const out = {};
  if (!partial || typeof partial !== 'object') return out;
  for (const key of Object.keys(partial)) {
    const val = partial[key];
    if (RENDERER_KEYS.has(key) && ['string', 'number', 'boolean'].includes(typeof val)) {
      out[key] = val;
    }
  }
  return out;
}

const WATER_LOG_DAYS = 60;
const SAVE_DELAY_MS = 400;

class LocalStore {
  constructor(baseDir) {
    this.filePath = path.join(baseDir, 'tiggo-state.json');
    this.state = this.load();
  }

  load() {
    const defaults = defaultState();
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        const merged = { ...defaults, ...parsed };
        if (!merged.waterLog || typeof merged.waterLog !== 'object') {
          merged.waterLog = { [getTodayKey()]: 0 };
        }
        if (merged.waterLog[getTodayKey()] === undefined) {
          merged.waterLog[getTodayKey()] = 0;
        }
        const days = Object.keys(merged.waterLog).sort();
        days.slice(0, Math.max(0, days.length - WATER_LOG_DAYS)).forEach((d) => delete merged.waterLog[d]);
        return merged;
      }
    } catch {
      // Fallback to defaults if file is corrupted
    }
    this.state = defaults;
    this.flush();
    return defaults;
  }

  // Writes are batched (many clipboard/water updates -> one disk write).
  save(nextState = this.state) {
    this.state = nextState;
    if (!this.saveTimer) {
      this.saveTimer = setTimeout(() => this.flush(), SAVE_DELAY_MS);
      if (this.saveTimer.unref) this.saveTimer.unref();
    }
    return this.state;
  }

  // Atomic write: temp file + rename, so a crash never leaves a half-written JSON.
  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  getAll() {
    const today = getTodayKey();
    if (this.state.waterLog[today] === undefined) {
      this.state.waterLog[today] = 0;
    }
    return {
      ...this.state,
      todayKey: today,
      waterToday: this.state.waterLog[today] || 0
    };
  }

  updateFromRenderer(partial) {
    return this.update(pickRendererKeys(partial));
  }

  update(partial) {
    this.state = { ...this.state, ...partial };
    this.save();
    return this.getAll();
  }

  incrementWater(delta = 1) {
    const today = getTodayKey();
    const current = this.state.waterLog[today] || 0;
    const next = Math.max(0, current + delta);
    this.state.waterLog[today] = next;
    this.save();
    return this.getAll();
  }

  addConversion(entry) {
    const list = Array.isArray(this.state.conversions) ? this.state.conversions : [];
    list.unshift({ ...entry, timestamp: Date.now() });
    this.state.conversions = list.slice(0, 20);
    this.save();
    return this.getAll();
  }

  savePeer(peer) {
    const list = Array.isArray(this.state.savedPeers) ? this.state.savedPeers : [];
    const filtered = list.filter((p) => p.address !== peer.address);
    filtered.unshift({ ...peer, lastSeen: Date.now() });
    this.state.savedPeers = filtered.slice(0, 10);
    this.save();
    return this.getAll();
  }

  addClipboardEntry(text, from = 'Local') {
    const clean = String(text || '').trim();
    if (!clean) return this.getAll();
    const list = Array.isArray(this.state.clipboardHistory) ? this.state.clipboardHistory : [];
    const filtered = list.filter((item) => item.text !== clean);
    filtered.unshift({
      text: clean.slice(0, 2000),
      from,
      timestamp: Date.now()
    });
    this.state.clipboardHistory = filtered.slice(0, 15);
    this.save();
    return this.getAll();
  }

  clearClipboardHistory() {
    this.state.clipboardHistory = [];
    this.save();
    return this.getAll();
  }
}

module.exports = { LocalStore, getTodayKey, pickRendererKeys };
