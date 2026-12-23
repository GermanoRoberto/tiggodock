// Ask an AI from the notch with the person's own key (Claude, OpenAI or Gemini).
// Keys are encrypted by the system (Keychain / DPAPI) and never reach the window.
const fs = require('fs');
const path = require('path');

const SYSTEM =
  'Você responde dentro do Tiggo Notch, um painel pequeno no topo da tela. Responda em português do Brasil, direto e curto: ' +
  'até uns 5 períodos, salvo se pedirem mais. Use texto simples, sem Markdown.';
const TIMEOUT_MS = 90000;

async function request(url, options) {
  let res;
  try {
    res = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new Error(err.name === 'TimeoutError' ? 'A IA demorou demais. Tente de novo.' : 'Sem conexão com a IA.');
  }
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  const detail = String(body.error?.message || '').slice(0, 160);
  if (res.status === 401 || res.status === 403 || /api key/i.test(detail)) throw new Error('A chave não foi aceita. Confira em Ajustes.');
  if (res.status === 429) throw new Error('Limite ou crédito da sua chave acabou por agora.');
  throw new Error(`A IA respondeu com erro ${res.status}${detail ? `: ${detail}` : ''}`);
}

const claudeHeaders = (key) => ({ 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2026-10-21' });

const PROVIDERS = {
  claude: {
    label: 'Claude',
    async models(key) {
      const r = await request('https://api.anthropic.com/v1/models?limit=100', { headers: claudeHeaders(key) });
      return (r.data || []).map((m) => m.id);
    },
    pick: (ids) => (ids.includes('claude-opus-5-6') ? 'claude-opus-5-6' : ids[0]),
    async ask(key, model, turns) {
      const headers = claudeHeaders(key);
      const body = { model, max_tokens: 16000, system: SYSTEM, messages: turns };
      // Short answers: low effort. Models before the 5 family may not take it.
      if (/^claude-(opus|sonnet|haiku|fable)-5/.test(model)) body.output_config = { effort: 'low' };
      // If a safety filter declines, let the API try its own fallback model in the same call
      if (/^claude-(opus-5|fable-5-[12]|sonnet-5-[56])/.test(model)) {
        headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
        body.fallbacks = 'default';
      }
      const r = await request('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(body) });
      if (r.stop_reason === 'refusal') throw new Error('A IA preferiu não responder a isso.');
      return (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    }
  },
  openai: {
    label: 'OpenAI',
    async models(key) {
      const r = await request('https://api.openai.com/v1/models', { headers: { authorization: `Bearer ${key}` } });
      return (r.data || [])
        .filter((m) => /^(gpt-|o\d)/.test(m.id) && !/audio|realtime|image|tts|transcribe|search|instruct|embedding|codex/.test(m.id))
        .sort((a, b) => b.created - a.created)
        .map((m) => m.id);
    },
    pick: (ids) => ids.find((id) => /^gpt-[\d.]+-mini$/.test(id)) || ids.find((id) => /^gpt-[\d.]+$/.test(id)) || ids[0],
    async ask(key, model, turns) {
      const r = await request('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [{ role: 'system', content: SYSTEM }, ...turns] })
      });
      return r.choices?.[0]?.message?.content || '';
    }
  },
  gemini: {
    label: 'Gemini',
    async models(key) {
      const r = await request('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
      return (r.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent') && /gemini/.test(m.name) && !/image|tts|audio|live|embedding/.test(m.name))
        .map((m) => m.name.replace(/^models\//, ''));
    },
    pick: (ids) => ids.find((id) => id === 'gemini-flash-latest') || ids.filter((id) => /^gemini-[\d.]+-flash$/.test(id)).sort().pop() || ids[0],
    async ask(key, model, turns) {
      const r = await request(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents: turns.map((t) => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.content }] }))
        })
      });
      return (r.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
    }
  }
};

class Ai {
  constructor({ dir, safeStorage, store }) {
    this.file = path.join(dir, 'ai-keys.json');
    this.safe = safeStorage;
    this.store = store;
    this.turns = []; // short memory, so "e em inglês?" works; cleared when the box closes
    try { this.keys = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.keys = {}; }
  }

  provider() {
    const id = this.store.getAll().aiProvider;
    return PROVIDERS[id] ? id : 'claude';
  }

  readKey(id) {
    try { return this.keys[id] ? this.safe.decryptString(Buffer.from(this.keys[id], 'base64')) : ''; } catch { return ''; }
  }

  status() {
    const id = this.provider();
    return { provider: id, label: PROVIDERS[id].label, ready: Boolean(this.readKey(id)), model: this.model(id) };
  }

  model(id = this.provider()) {
    return (this.store.getAll().aiModels || {})[id] || '';
  }

  setModel(model) {
    const clean = String(model || '').slice(0, 100);
    if (!/^[\w.:-]+$/.test(clean)) return this.status();
    this.store.update({ aiModels: { ...(this.store.getAll().aiModels || {}), [this.provider()]: clean } });
    return this.status();
  }

  writeKeys() {
    fs.writeFileSync(this.file, JSON.stringify(this.keys), { encoding: 'utf8', mode: 0o600 });
  }

  /** Checks the key by listing the models it can use, then saves it. Empty key = forget. */
  async setKey(rawKey) {
    const id = this.provider();
    const key = String(rawKey || '').trim();
    this.turns = [];
    if (!key) {
      delete this.keys[id];
      this.writeKeys();
      return { ok: true, ...this.status() };
    }
    if (!this.safe.isEncryptionAvailable()) return { ok: false, error: 'Este computador não oferece um cofre para guardar a chave.' };
    try {
      const models = await PROVIDERS[id].models(key);
      if (!models.length) return { ok: false, error: 'Essa chave não tem nenhum modelo liberado.' };
      this.keys[id] = this.safe.encryptString(key).toString('base64');
      this.writeKeys();
      if (!models.includes(this.model(id))) this.setModel(PROVIDERS[id].pick(models));
      return { ok: true, models, ...this.status() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async models() {
    const id = this.provider();
    const key = this.readKey(id);
    if (!key) return [];
    try { return await PROVIDERS[id].models(key); } catch { return this.model(id) ? [this.model(id)] : []; }
  }

  reset() {
    this.turns = [];
  }

  async ask(question) {
    const id = this.provider();
    const key = this.readKey(id);
    if (!key) return { ok: false, error: 'Coloque a sua chave de IA em Ajustes.' };
    const turns = [...this.turns.slice(-6), { role: 'user', content: String(question).slice(0, 8000) }];
    try {
      const text = (await PROVIDERS[id].ask(key, this.model(id), turns)).trim();
      if (!text) return { ok: false, error: 'A IA não devolveu texto. Tente de novo.' };
      this.turns = [...turns, { role: 'assistant', content: text }];
      return { ok: true, text, label: PROVIDERS[id].label };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}

module.exports = { Ai, PROVIDERS };
