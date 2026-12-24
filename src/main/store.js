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
    lanEnabled: false, // connection with another computer
    waterGoal: 8,
    waterIntervalMin: 45,
    waterEnabled: true,
    waterLog: { [getTodayKey()]: 0 },
    focusMinutes: 25,
    breakMinutes: 5,
    pairedPeers: [], // { id, key, name, address }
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
    helloName: '', // only what the person types
    askName: 'first', // the cat still has to ask: 'first' (new here) | 'update' (used Tiggo before it asked) | 'done'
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
// lanEnabled, port, histories...) is only changed by the main process.
const RENDERER_KEYS = new Set([
  'waterGoal', 'waterIntervalMin', 'waterEnabled', 'focusMinutes', 'breakMinutes',
  'autoExpandOnAgent', 'voiceLang', 'notificationsEnabled', 'mirrorNotificationsLan',
  'autoCollapseOnBlur', 'openMode', 'hideInGames', 'motion', 'sayHello', 'helloName', 'askName', 'tiggoCoat', 'notifSound', 'autoSyncClipboard',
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

// Written encrypted by the system's vault (DPAPI / Keychain), like the AI keys: secret calendar links,
// the keys shared with other computers and what was copied.
const SEALED_KEYS = ['agendas', 'pairedPeers', 'clipboardHistory'];

// API keys and tokens people copy to paste somewhere: never kept, shown or synced by Tiggo
const SECRET_TEXT = new RegExp([
  'sk-[\\w-]{20,}', 'AIza[\\w-]{30,}', 'AQ\\.[\\w-]{30,}', '(?:gsk|hf|r8|npm)_\\w{20,}', 'xai-\\w{20,}',
  'gh[pousr]_\\w{30,}', 'github_pat_\\w{20,}', 'glpat-[\\w-]{20,}', 'xox[abeprs]-[\\w-]{10,}', '(?:AKIA|ASIA)[0-9A-Z]{16}',
  'eyJ[\\w-]{8,}\\.eyJ[\\w-]{8,}\\.', '-----BEGIN [A-Z ]*PRIVATE KEY'
].map((p) => `(?<![\\w-])${p}`).join('|'));
const looksLikeSecret = (value) => SECRET_TEXT.test(String(value || ''));

const WATER_LOG_DAYS = 60;
const SAVE_DELAY_MS = 400;

class LocalStore {
  /** @param vault { seal(text) -> base64, open(base64) -> text }, or null where the system has none */
  constructor(baseDir, vault = null) {
    this.filePath = path.join(baseDir, 'tiggo-state.json');
    this.vault = vault;
    this.lostSeal = null; // sealed data that couldn't be opened this time
    this.state = this.load();
  }

  load() {
    const defaults = defaultState();
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        const merged = { ...defaults, ...parsed, ...this.unseal(parsed.sealed) };
        delete merged.sealed;
        if (parsed.askName === undefined) merged.askName = 'update';
        // Before 1.2.1 computers were joined with a PIN; they pair again with a code
        delete merged.pairPin;
        delete merged.savedPeers;
        if (parsed.lanEnabled === undefined && Array.isArray(parsed.savedPeers)) merged.lanEnabled = parsed.savedPeers.length > 0;
        merged.clipboardHistory = [].concat(merged.clipboardHistory || []).filter((c) => c && !looksLikeSecret(c.text));
        if (!merged.waterLog || typeof merged.waterLog !== 'object') {
          merged.waterLog = { [getTodayKey()]: 0 };
        }
        if (merged.waterLog[getTodayKey()] === undefined) {
          merged.waterLog[getTodayKey()] = 0;
        }
        const days = Object.keys(merged.waterLog).sort();
        days.slice(0, Math.max(0, days.length - WATER_LOG_DAYS)).forEach((d) => delete merged.waterLog[d]);
        if (parsed.pairPin || (this.vault && SEALED_KEYS.some((k) => k in parsed))) {
          this.state = merged;
          this.flush(); // rewrite the older file right away
        }
        return merged;
      }
    } catch {
      // Fallback to defaults if file is corrupted
    }
    this.state = defaults;
    this.flush();
    return defaults;
  }

  unseal(sealed) {
    if (!sealed) return {};
    try {
      return JSON.parse(this.vault.open(sealed));
    } catch {
      this.lostSeal = sealed;
      return {};
    }
  }

  /** The state as it goes to disk. */
  toDisk() {
    if (!this.vault) return this.state;
    const open = { ...this.state };
    const secret = {};
    for (const key of SEALED_KEYS) {
      secret[key] = open[key];
      delete open[key];
    }
    // The vault refused to open once (e.g. Keychain denied): keep what is there until there is something new
    const empty = SEALED_KEYS.every((k) => !(secret[k] || []).length);
    if (this.lostSeal && empty) return { ...open, sealed: this.lostSeal };
    this.lostSeal = null;
    return { ...open, sealed: this.vault.seal(JSON.stringify(secret)) };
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
    fs.writeFileSync(tmp, JSON.stringify(this.toDisk(), null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  getAll() {
    const today = getTodayKey();
    if (this.state.waterLog[today] === undefined) {
      this.state.waterLog[today] = 0;
    }
    const { pairedPeers, ...open } = this.state; // the keys inside never leave this file
    return {
      ...open,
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

  // --- Paired computers ---
  getPairKey(id) {
    const hit = this.state.pairedPeers.find((p) => p.id === id);
    return hit ? Buffer.from(hit.key, 'base64') : null;
  }

  listPaired() {
    return this.state.pairedPeers.map(({ id, name, address }) => ({ id, name, address }));
  }

  savePaired({ id, key, name, address = '' }) {
    const others = this.state.pairedPeers.filter((p) => p.id !== id);
    this.state.pairedPeers = [{ id, key: key.toString('base64'), name, address }, ...others].slice(0, 10);
    this.save();
  }

  renamePaired(id, name) {
    const hit = this.state.pairedPeers.find((p) => p.id === id);
    if (!hit || hit.name === name) return;
    hit.name = name;
    this.save();
  }

  forgetPaired(id) {
    this.state.pairedPeers = this.state.pairedPeers.filter((p) => p.id !== id);
    this.save();
  }

  addClipboardEntry(text, from = 'Local') {
    const clean = String(text || '').trim();
    if (!clean || looksLikeSecret(clean)) return this.getAll();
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

  /** A key just saved in its own vault doesn't need a copy here. */
  forgetClipboardText(value) {
    const clean = String(value || '').trim();
    if (!clean) return;
    this.state.clipboardHistory = this.state.clipboardHistory.filter((c) => !c.text.includes(clean.slice(0, 2000)));
    this.save();
  }

  clearClipboardHistory() {
    this.state.clipboardHistory = [];
    this.save();
    return this.getAll();
  }
}

module.exports = { LocalStore, getTodayKey, pickRendererKeys, looksLikeSecret };
