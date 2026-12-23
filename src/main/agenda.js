// Read-only agenda from iCalendar links (Google, Outlook, iCloud: "endereço secreto em formato iCal").
const ICAL = require('ical.js');

const REFRESH_MS = 10 * 60 * 1000;
const MAX_BYTES = 8 * 1024 * 1024;

function normalizeUrl(raw) {
  const text = String(raw || '').trim().replace(/^webcals?:\/\//i, 'https://');
  let url;
  try { url = new URL(text); } catch { return null; }
  return url.protocol === 'https:' ? url.href : null;
}

/** Events between two dates, with repeating ones expanded. */
function eventsBetween(icsText, from, to) {
  const root = new ICAL.Component(ICAL.parse(icsText));
  root.getAllSubcomponents('vtimezone').forEach((tz) => ICAL.TimezoneService.register(tz));
  const out = [];
  const push = (event, start, end) => {
    if (String(event.component.getFirstPropertyValue('status') || '').toUpperCase() === 'CANCELLED') return;
    const s = start.toJSDate();
    const e = end ? end.toJSDate() : s;
    if (s >= to || (e <= from && s < from)) return;
    out.push({ title: event.summary || '(sem título)', place: event.location || '', start: s.getTime(), end: e.getTime(), allDay: Boolean(start.isDate) });
  };
  const all = root.getAllSubcomponents('vevent').map((c) => new ICAL.Event(c));
  const masters = new Map();
  all.filter((e) => !e.isRecurrenceException()).forEach((e) => masters.set(e.uid, e));
  all.filter((e) => e.isRecurrenceException()).forEach((e) => {
    const master = masters.get(e.uid);
    if (master) master.relateException(e);
    else push(e, e.startDate, e.endDate);
  });
  for (const event of masters.values()) {
    try {
      if (!event.isRecurring()) {
        push(event, event.startDate, event.endDate);
        continue;
      }
      const it = event.iterator();
      // Cap: a daily event created 25 years ago still reaches today
      for (let n = 0, next; n < 10000 && (next = it.next()); n++) {
        if (next.toJSDate() >= to) break;
        const occ = event.getOccurrenceDetails(next);
        push(occ.item, occ.startDate, occ.endDate);
      }
    } catch {
      // One broken event must not hide the rest of the calendar
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function calendarName(icsText) {
  const m = /^X-WR-CALNAME(?:;[^:\r\n]*)?:(.+)$/m.exec(icsText);
  return m ? m[1].trim().replace(/\\,/g, ',').slice(0, 60) : '';
}

async function download(url) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  } catch {
    throw new Error('Não consegui abrir a agenda. Confira o link e a internet.');
  }
  if (!res.ok) throw new Error(`O link da agenda respondeu com erro ${res.status}.`);
  if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new Error('Essa agenda é grande demais.');
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error('Essa agenda é grande demais.');
  if (!text.includes('BEGIN:VCALENDAR')) throw new Error('Esse link não é de uma agenda iCal (.ics).');
  return text;
}

class Agenda {
  constructor(getSources) {
    this.getSources = getSources;
    this.cache = new Map(); // url -> { at, text, error }
  }

  async refresh(force = false) {
    await Promise.all(this.getSources().map(async ({ url }) => {
      const old = this.cache.get(url);
      if (!force && old && Date.now() - old.at < REFRESH_MS) return;
      try {
        this.cache.set(url, { at: Date.now(), text: await download(url), error: null });
      } catch (err) {
        this.cache.set(url, { at: Date.now(), text: old ? old.text : null, error: err.message });
      }
    }));
  }

  /** Today and tomorrow, plus the first problem found (if any). */
  async upcoming(force = false) {
    await this.refresh(force);
    const from = new Date();
    const to = new Date(from);
    to.setHours(0, 0, 0, 0);
    to.setDate(to.getDate() + 2);
    const events = [];
    let error = null;
    for (const { url } of this.getSources()) {
      const c = this.cache.get(url);
      if (!c) continue;
      if (c.error) error = c.error;
      if (!c.text) continue;
      try {
        events.push(...eventsBetween(c.text, from, to));
      } catch {
        error = 'Não consegui ler uma das agendas.';
      }
    }
    events.sort((a, b) => a.start - b.start);
    return { events: events.slice(0, 20), error };
  }
}

module.exports = { Agenda, eventsBetween, normalizeUrl, calendarName, download };
