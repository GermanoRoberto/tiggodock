// Reads the Windows notification history with the SQLite that ships inside Electron,
// so nobody needs Python (or anything else) installed. No Windows permission is needed.
const fs = require('fs');
const path = require('path');
const { listApps } = require('./system-control');

const DB_PATH = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Notifications', 'wpndatabase.db');

// ArrivalTime is a FILETIME (100 ns since 1601): turned into Unix ms here, it is too big for a JS number
const SQL = `
SELECT n.Id AS id, h.PrimaryId AS appId, n.ArrivalTime / 10000 - 11644473600000 AS at, n.Payload AS payload
FROM Notification n JOIN NotificationHandler h ON n.HandlerId = h.RecordId
WHERE n.Type = 'toast' AND n.Id > ? ORDER BY n.Id DESC LIMIT ?`;

const KNOWN = [
  // Store WhatsApp ships as 5319275A.51895FA4EA97F (no "whatsapp" in the id)
  [/whatsapp|^5319275a\./, 'WhatsApp', 'whatsapp'],
  [/outlook|windowscommunicationsapps|thunderbird|mail/, 'E-mail', 'mail'],
  [/telegram/, 'Telegram', 'telegram'],
  [/discord/, 'Discord', 'discord'],
  [/teams/, 'Teams', 'teams'],
  [/slack/, 'Slack', 'slack'],
  [/chrome/, 'Chrome', 'browser'],
  [/edge/, 'Edge', 'browser'],
  [/firefox/, 'Firefox', 'browser'],
  [/spotify/, 'Spotify', 'music']
];

const startNames = new Map(); // app id -> Start menu name, or null when it has none
async function appFor(appId) {
  const id = String(appId || '');
  const known = KNOWN.find(([re]) => re.test(id.toLowerCase()));
  if (known) return { app: known[1], category: known[2] };
  if (!startNames.has(id)) {
    const hit = (await listApps()).find((a) => a.id === id);
    startNames.set(id, hit ? hit.name : null);
  }
  const parts = id.split('!')[0].split('_')[0].split('.').filter((p) => p && !/^\d+$/.test(p));
  return { app: startNames.get(id) || parts[parts.length - 1] || 'Sistema', category: 'app' };
}

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
function decodeXml(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, t) => t.replace(/&/g, '&amp;'))
    .replace(/&(?:#x([\da-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi, (m, hex, dec, name) => {
      if (name) return ENTITIES[name.toLowerCase()];
      const code = hex ? parseInt(hex, 16) : Number(dec);
      return code <= 0x10ffff ? String.fromCodePoint(code) : m;
    });
}

/** First <text> is the title, the next two are the body. */
function parseToast(payload) {
  const xml = typeof payload === 'string' ? payload : Buffer.from(payload || []).toString('utf8');
  const texts = [...xml.matchAll(/<text(?:\s[^>]*[^/>])?>([\s\S]*?)<\/text>/gi)].map((m) => decodeXml(m[1]).trim()).filter(Boolean);
  return { title: texts[0] || '', body: texts.slice(1, 3).join(' — ') };
}

/** Returns { ok, items, error } like the Mac reader; error 'unreadable' means Windows didn't let us read it. */
async function readWindowsNotifications(sinceId = 0, limit = 15, dbPath = DB_PATH) {
  if (!fs.existsSync(dbPath)) return { ok: false, items: [], error: 'unreadable' };
  let db;
  let rows;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    rows = db.prepare(SQL).all(Number(sinceId) || 0, Number(limit) || 15);
  } catch (err) {
    // Windows is writing right now: the next poll gets it
    return { ok: false, items: [], error: /locked|busy/i.test(err.message) ? 'busy' : 'unreadable' };
  } finally {
    if (db) db.close();
  }
  const items = [];
  for (const row of rows.reverse()) {
    const { title, body } = parseToast(row.payload);
    if (!title) continue;
    let { app, category } = await appFor(row.appId);
    if (category === 'browser') {
      const all = `${title} ${body}`.toLowerCase();
      if (all.includes('whatsapp')) [app, category] = ['WhatsApp Web', 'whatsapp'];
      else if (/gmail|outlook/.test(all) || title.includes('@')) [app, category] = ['E-mail Web', 'mail'];
    }
    items.push({ id: row.id, app, category, primaryId: row.appId || '', title: title.slice(0, 120), body: body.slice(0, 240), arrivalTime: row.at });
  }
  return { ok: true, items };
}

module.exports = { readWindowsNotifications, parseToast };
