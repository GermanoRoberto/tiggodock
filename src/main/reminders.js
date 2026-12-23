// Reminders and timers: saved in the store, checked every second, survive a restart.
const crypto = require('crypto');

class Reminders {
  constructor(store, onDue) {
    this.store = store;
    this.onDue = onDue;
  }

  list() {
    const items = this.store.getAll().reminders;
    return (Array.isArray(items) ? items : []).slice().sort((a, b) => a.at - b.at);
  }

  save(items) {
    this.store.update({ reminders: items.slice(0, 50) });
  }

  add({ text, at, repeatMs = 0, timer = false }) {
    const clean = String(text || '').trim().slice(0, 120);
    if (!clean || !Number.isFinite(at)) return null;
    const item = { id: crypto.randomBytes(6).toString('hex'), text: clean, at, repeatMs: Number(repeatMs) || 0, timer: Boolean(timer) };
    this.save([...this.list(), item]);
    return item;
  }

  remove(id) {
    this.save(this.list().filter((r) => r.id !== id));
  }

  tick(now = Date.now()) {
    const items = this.list();
    const due = items.filter((r) => r.at <= now);
    if (due.length === 0) return [];
    const keep = items.filter((r) => r.at > now);
    due.forEach((r) => {
      if (!r.repeatMs) return;
      // After a night asleep: one notice, then back to the normal rhythm
      const missed = Math.floor((now - r.at) / r.repeatMs) + 1;
      keep.push({ ...r, at: r.at + missed * r.repeatMs });
    });
    this.save(keep);
    due.forEach((r) => this.onDue({ ...r, late: now - r.at > 60000 }));
    return due;
  }

  start() {
    this.timer = setInterval(() => this.tick(), 1000);
  }

  stop() {
    clearInterval(this.timer);
  }
}

module.exports = { Reminders };
