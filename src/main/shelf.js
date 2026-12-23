// File shelf: a short list of files to pick up later. It keeps references, never copies or deletes files.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX = 24;

class Shelf {
  constructor(store) {
    this.store = store;
  }

  list() {
    const items = this.store.getAll().shelf;
    return (Array.isArray(items) ? items : []).map((it) => ({ ...it, missing: !fs.existsSync(it.path) }));
  }

  save(items) {
    this.store.update({ shelf: items.slice(0, MAX).map(({ missing, ...it }) => it) });
    return this.list();
  }

  add(paths) {
    const current = this.list();
    const fresh = [];
    for (const raw of new Set([].concat(paths))) {
      const p = String(raw || '');
      if (!p || !path.isAbsolute(p)) continue;
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      fresh.push({ id: crypto.randomBytes(6).toString('hex'), name: path.basename(p), path: p, size: st.isFile() ? st.size : null, dir: st.isDirectory() });
    }
    const added = new Set(fresh.map((f) => f.path));
    return this.save([...fresh, ...current.filter((it) => !added.has(it.path))]);
  }

  get(id) {
    return this.list().find((it) => it.id === id) || null;
  }

  remove(id) {
    return this.save(this.list().filter((it) => it.id !== id));
  }

  clear() {
    return this.save([]);
  }
}

module.exports = { Shelf };
