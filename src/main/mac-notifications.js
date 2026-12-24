// Reads macOS Notification Center history (needs Full Disk Access for Tiggo).
// The database is copied to a temp folder first, like the Windows reader does.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const DB_DIR = path.join(os.homedir(), 'Library', 'Group Containers', 'group.com.apple.usernoted', 'db2');
// Core Data dates count seconds from 2001-01-01
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);

/** Minimal binary plist (bplist00) parser: enough for notification records. */
function parseBplist(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 40 || buf.toString('ascii', 0, 8) !== 'bplist00') return null;
  const t = buf.length - 32;
  const offSize = buf[t + 6];
  const refSize = buf[t + 7];
  const numObjects = Number(buf.readBigUInt64BE(t + 8));
  const top = Number(buf.readBigUInt64BE(t + 16));
  const tableOff = Number(buf.readBigUInt64BE(t + 24));
  const readUInt = (pos, size) => {
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + buf[pos + i];
    return v;
  };
  const offsets = [];
  for (let i = 0; i < numObjects; i++) offsets.push(readUInt(tableOff + i * offSize, offSize));
  const seen = new Set();

  function lengthAt(pos, info) {
    if (info !== 0xf) return { len: info, start: pos + 1 };
    const size = 1 << (buf[pos + 1] & 0xf);
    return { len: readUInt(pos + 2, size), start: pos + 2 + size };
  }

  function obj(ref) {
    if (ref >= numObjects || seen.has(ref)) return null; // guard against loops
    const pos = offsets[ref];
    const marker = buf[pos];
    const type = marker >> 4;
    const info = marker & 0xf;
    switch (type) {
      case 0x0:
        return info === 0x9 ? true : info === 0x8 ? false : null;
      case 0x1: {
        const size = 1 << info;
        return size === 8 ? Number(buf.readBigInt64BE(pos + 1)) : readUInt(pos + 1, size);
      }
      case 0x2:
        return info === 2 ? buf.readFloatBE(pos + 1) : buf.readDoubleBE(pos + 1);
      case 0x3:
        return new Date(APPLE_EPOCH_MS + buf.readDoubleBE(pos + 1) * 1000);
      case 0x4: {
        const { len, start } = lengthAt(pos, info);
        return buf.subarray(start, start + len);
      }
      case 0x5: {
        const { len, start } = lengthAt(pos, info);
        return buf.toString('latin1', start, start + len);
      }
      case 0x6: {
        const { len, start } = lengthAt(pos, info);
        const b = Buffer.from(buf.subarray(start, start + len * 2));
        b.swap16();
        return b.toString('utf16le');
      }
      case 0x8:
        return readUInt(pos + 1, info + 1);
      case 0xa: {
        const { len, start } = lengthAt(pos, info);
        seen.add(ref);
        const out = [];
        for (let i = 0; i < len; i++) out.push(obj(readUInt(start + i * refSize, refSize)));
        seen.delete(ref);
        return out;
      }
      case 0xd: {
        const { len, start } = lengthAt(pos, info);
        seen.add(ref);
        const out = {};
        for (let i = 0; i < len; i++) {
          const k = obj(readUInt(start + i * refSize, refSize));
          out[String(k)] = obj(readUInt(start + (len + i) * refSize, refSize));
        }
        seen.delete(ref);
        return out;
      }
      default:
        return null;
    }
  }
  try {
    return obj(top);
  } catch {
    return null;
  }
}

const KNOWN_APPS = {
  'net.whatsapp.whatsapp': 'WhatsApp',
  'desktop.whatsapp': 'WhatsApp',
  'ru.keepcoder.telegram': 'Telegram',
  'org.telegram.desktop': 'Telegram',
  'com.hnc.discord': 'Discord',
  'com.tinyspeck.slackmacgap': 'Slack',
  'com.apple.mail': 'Mail',
  'com.apple.mobilesms': 'Mensagens',
  'com.apple.ical': 'Calendário',
  'com.apple.reminders': 'Lembretes',
  'com.google.chrome': 'Chrome',
  'com.apple.safari': 'Safari',
  'com.microsoft.teams2': 'Teams'
};
const appNameCache = new Map();

function appNameFor(bundleId) {
  const id = String(bundleId || '');
  const key = id.toLowerCase();
  if (KNOWN_APPS[key]) return KNOWN_APPS[key];
  if (appNameCache.has(key)) return appNameCache.get(key);
  // Last part of the bundle id, e.g. com.spotify.client -> Spotify
  const parts = id.split('.').filter((p) => !/^(com|net|org|app|io|client|mac|macos|desktop)$/i.test(p));
  const raw = parts[parts.length - 1] || parts[0] || id || 'App';
  const name = raw.charAt(0).toUpperCase() + raw.slice(1);
  appNameCache.set(key, name);
  return name;
}

/** Turns one decoded record plist into a Tiggo notification item. */
function recordToItem(recId, bundleId, plist, deliveredDate) {
  const req = (plist && plist.req) || {};
  const title = [req.titl, req.subt].filter(Boolean).join(' · ');
  const body = req.body || '';
  if (!title && !body) return null;
  const app = appNameFor(plist.app || bundleId);
  const when = Number(deliveredDate);
  return {
    id: Number(recId),
    app,
    category: 'mac',
    primaryId: String(plist.app || bundleId || ''),
    title: String(title || app).slice(0, 120),
    body: String(body).slice(0, 240),
    arrivalTime: Number.isFinite(when) && when > 0 ? Math.round(APPLE_EPOCH_MS + when * 1000) : Date.now()
  };
}

function run(cmd, args, timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') });
    });
  });
}

/** Returns { ok, items, error } where error 'permission' means Full Disk Access is missing. */
async function readMacNotifications(sinceId = 0, limit = 15, dbDir = DB_DIR) {
  const dbPath = path.join(dbDir, 'db');
  try {
    fs.accessSync(dbPath, fs.constants.R_OK);
  } catch (err) {
    const denied = err && (err.code === 'EPERM' || err.code === 'EACCES');
    return { ok: false, items: [], error: denied ? 'permission' : 'not-found' };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tiggo_mac_notif_'));
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.copyFileSync(dbPath + suffix, path.join(tmp, 'db' + suffix));
      } catch (err) {
        if (suffix === '') {
          const denied = err && (err.code === 'EPERM' || err.code === 'EACCES');
          return { ok: false, items: [], error: denied ? 'permission' : err.message };
        }
      }
    }
    const since = Math.max(0, Math.floor(Number(sinceId) || 0));
    const max = Math.min(50, Math.max(1, Math.floor(Number(limit) || 15)));
    // macOS deletes a record when its notification is dismissed, and SQLite then hands the next
    // one the same rec_id. So the id grows with the delivery time instead (ms * 100 + rec_id % 100):
    // with rec_id alone, every alert after a dismissed one looked old and was skipped.
    const when = 'COALESCE(r.delivered_date, r.request_date, 0)';
    const sql =
      `SELECT CAST(${when} * 1000 AS INTEGER) * 100 + (r.rec_id % 100) AS id, ` +
      `a.identifier AS app, ${when} AS d, hex(r.data) AS data ` +
      'FROM record r LEFT JOIN app a ON a.app_id = r.app_id ' +
      `WHERE CAST(${when} * 1000 AS INTEGER) * 100 + (r.rec_id % 100) > ${since} ` +
      `ORDER BY id DESC LIMIT ${max};`;
    const res = await run('/usr/bin/sqlite3', ['-json', path.join(tmp, 'db'), sql]);
    if (!res.ok) return { ok: false, items: [], error: res.stderr.trim() || 'sqlite3 failed' };
    const rows = res.stdout.trim() ? JSON.parse(res.stdout) : [];
    const items = [];
    for (const row of rows) {
      const plist = parseBplist(Buffer.from(String(row.data || ''), 'hex'));
      const item = recordToItem(row.id, row.app, plist || {}, row.d);
      if (item) items.push(item);
    }
    items.sort((a, b) => a.id - b.id);
    return { ok: true, items };
  } catch (err) {
    return { ok: false, items: [], error: err.message };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { readMacNotifications, parseBplist, recordToItem, appNameFor };
