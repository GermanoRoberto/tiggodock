// Ask an AI from the notch with the person's own key (Groq, Gemini, Claude or OpenAI).
// Keys are encrypted by the system (Keychain / DPAPI) and never reach the window.
const fs = require('fs');
const path = require('path');

const SYSTEM =
  'Você responde dentro do Tiggo Notch, um painel pequeno no topo da tela. Responda em português do Brasil, direto e curto: ' +
  'até uns 5 períodos, salvo se pedirem mais. Use texto simples, sem Markdown.';
const TIMEOUT_MS = 90000;

// Gemini: when the chosen model takes longer than this, the light one is asked too
const SLOW_MS = 6000;
const GEMINI_LIGHT = 'gemini-flash-lite-latest';

class AiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

// "O Google está", "limite do Google"
const COMPANY = {
  'api.anthropic.com': { the: 'O Claude', of: 'do Claude' },
  'api.openai.com': { the: 'A OpenAI', of: 'da OpenAI' },
  'generativelanguage.googleapis.com': { the: 'O Google', of: 'do Google' },
  'api.groq.com': { the: 'O Groq', of: 'do Groq' }
};

/** Seconds from a retry-after header as "40 segundos", "7 min", "3 h"; '' when there is none. */
function waitText(seconds) {
  const s = Math.ceil(Number(seconds));
  if (!(s > 0)) return '';
  if (s < 60) return s === 1 ? '1 segundo' : `${s} segundos`;
  return s < 3600 ? `${Math.ceil(s / 60)} min` : `${Math.ceil(s / 3600)} h`;
}

/** Says what went wrong in words the person can act on. */
function explain(host, status, body, retryAfter) {
  const { the, of } = COMPANY[host];
  const error = body.error || {};
  const detail = String(error.message || '');
  const all = JSON.stringify(error);
  if (status === 401 || status === 403 || /API_KEY_INVALID|api key not valid/i.test(all)) return 'A chave não foi aceita. Confira nos Ajustes.';
  if (status === 402 || /insufficient_quota|billing_hard_limit|credit balance is too low/i.test(all)) return `O crédito da sua chave ${of} acabou. Coloque crédito ou use outro serviço.`;
  if (status === 429) {
    // Google names the quota: only say "grátis" when it is the free one
    const free = /free[_-]?tier/i.test(all) ? ' grátis' : '';
    const wait = waitText(retryAfter);
    return `Você chegou ao limite${free} ${of}. Tente ${wait ? `de novo em ${wait}` : 'mais tarde'} ou use outro serviço.`;
  }
  if (status === 413 || /context_length_exceeded|prompt is too long|exceeds the maximum number of tokens/i.test(all)) return `A conversa ficou grande demais para o seu plano ${of}. Comece uma nova conversa.`;
  if (/model_not_found|model_decommissioned/i.test(all) || (status === 404 && /model/i.test(all))) return 'Esse modelo não está mais disponível. Escolha outro nos Ajustes.';
  if (status >= 500) return `${the} está sobrecarregado agora. Tente de novo em instantes.`.replace(/^(A .+) sobrecarregado/, '$1 sobrecarregada');
  return `${the} respondeu com erro ${status}${detail ? `: ${detail.slice(0, 160)}` : ''}`;
}

async function request(url, options) {
  let res;
  try {
    res = await fetch(url, { ...options, signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]) });
  } catch (err) {
    throw new AiError(err.name === 'TimeoutError' ? 'A IA demorou demais. Tente de novo.' : 'Sem internet.');
  }
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  throw new AiError(explain(new URL(url).host, res.status, body, res.headers?.get('retry-after')), res.status);
}

const claudeHeaders = (key) => ({ 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2026-10-21' });

// keyPage: where the person creates the key
const PROVIDERS = {
  groq: {
    label: 'Groq',
    keyPage: 'https://console.groq.com/keys',
    async models(key) {
      const r = await request('https://api.groq.com/openai/v1/models', { headers: { authorization: `Bearer ${key}` } });
      return (r.data || [])
        .filter((m) => m.active !== false && !/whisper|guard|orpheus|tts/.test(m.id))
        .map((m) => m.id)
        .sort();
    },
    pick: (ids) => ids.find((id) => id === 'openai/gpt-oss-120b') || ids.find((id) => /^openai\/gpt-oss/.test(id)) || ids[0],
    async ask(key, model, turns) {
      const body = { model, messages: [{ role: 'system', content: SYSTEM }, ...turns] };
      if (/^openai\/gpt-oss-\d+b$/.test(model)) body.reasoning_effort = 'low';
      const r = await request('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body)
      });
      // Some open models write their reasoning before the answer
      return (r.choices?.[0]?.message?.content || '').replace(/^\s*<think>[\s\S]*?<\/think>/, '');
    }
  },
  claude: {
    label: 'Claude',
    keyPage: 'https://platform.claude.com/settings/keys',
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
    keyPage: 'https://platform.openai.com/api-keys',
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
    keyPage: 'https://aistudio.google.com/apikey',
    async models(key) {
      const r = await request('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
      return (r.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent') && /gemini/.test(m.name) && !/image|tts|audio|live|embedding/.test(m.name))
        .map((m) => m.name.replace(/^models\//, ''));
    },
    pick: (ids) => ids.find((id) => id === 'gemini-flash-latest') || ids.filter((id) => /^gemini-[\d.]+-flash$/.test(id)).sort().pop() || ids[0],
    /** When Google is overloaded or slow, the light model is asked too: the first answer wins. */
    async ask(key, model, turns) {
      const stop = new AbortController();
      const first = this.askModel(key, model, turns, stop.signal);
      let timer;
      const slow = new Promise((resolve) => { timer = setTimeout(() => resolve({ slow: true }), SLOW_MS); });
      const early = await Promise.race([first.then((text) => ({ text }), (err) => ({ err })), slow]);
      clearTimeout(timer);
      if (early.err && early.err.status < 500) throw early.err;
      if (!early.slow && !early.err) return early.text;
      const other = model === GEMINI_LIGHT ? 'gemini-flash-latest' : GEMINI_LIGHT;
      try {
        return await Promise.any([first, this.askModel(key, other, turns, stop.signal)]);
      } catch (err) {
        throw err.errors[0]; // both failed: say what happened to the chosen one
      } finally {
        stop.abort(); // drops the one still on its way
      }
    },
    async askModel(key, model, turns, signal) {
      const r = await request(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        signal,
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

const MAX_TURNS = 20;
const MAX_CHARS = 12000; // free plans count every word sent again with each question
/** The end of the conversation that still fits, always starting with a question. */
function recent(turns) {
  let from = turns.length;
  let chars = 0;
  while (from >= 2 && turns.length - from < MAX_TURNS) {
    chars += turns[from - 1].content.length + turns[from - 2].content.length;
    if (chars > MAX_CHARS) break;
    from -= 2;
  }
  return turns.slice(from);
}

class Ai {
  constructor({ dir, safeStorage, store }) {
    this.file = path.join(dir, 'ai-keys.json');
    this.safe = safeStorage;
    this.store = store;
    this.chat = 0; // goes up with a new conversation: a late answer doesn't come back into the memory
    this.turns = []; // the conversation, only in memory: gone when Tiggo closes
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

  keyPage() {
    return PROVIDERS[this.provider()].keyPage;
  }

  model(id = this.provider()) {
    return (this.store.getAll().aiModels || {})[id] || '';
  }

  setModel(model) {
    const clean = String(model || '').slice(0, 100);
    if (!/^[\w.:/-]+$/.test(clean)) return this.status();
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
    this.chat += 1;
    this.turns = [];
  }

  async ask(question) {
    const id = this.provider();
    const key = this.readKey(id);
    if (!key) return { ok: false, error: 'Coloque a sua chave de IA em Ajustes.' };
    const chat = this.chat;
    const turns = [...recent(this.turns), { role: 'user', content: String(question).slice(0, 8000) }];
    try {
      const text = (await PROVIDERS[id].ask(key, this.model(id), turns)).trim();
      if (!text) return { ok: false, error: 'A IA não devolveu texto. Tente de novo.' };
      if (chat === this.chat) this.turns = [...turns, { role: 'assistant', content: text }];
      return { ok: true, text, label: PROVIDERS[id].label };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}

module.exports = { Ai, PROVIDERS };
