// Command box: understands short pt-BR commands and quick math, without AI.
// Everything here is pure (text in, object out) so it can be tested on any system.

const strip = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

// --- Quick math -------------------------------------------------------------

/** "1.234,5" and "1234.5" -> 1234.5 (pt-BR first: a dot followed by 3 digits is a thousands mark). */
function parseNumber(raw) {
  if (raw.includes(',')) return Number(raw.replace(/\./g, '').replace(',', '.'));
  if (/^\d{1,3}(\.\d{3})+$/.test(raw)) return Number(raw.replace(/\./g, ''));
  return Number(raw);
}

function tokenize(text) {
  const tokens = [];
  const re = /\s*(?:(\d[\d.,]*|[.,]\d+)|(\*\*|[-+*/^()%x×÷−:]))/giy;
  let pos = 0;
  while (pos < text.length) {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (!m) return text.slice(pos).trim() ? null : tokens;
    pos = re.lastIndex;
    if (m[1]) {
      const n = parseNumber(m[1]);
      if (!Number.isFinite(n)) return null;
      tokens.push(n);
    } else {
      const op = m[2].toLowerCase();
      tokens.push({ x: '*', '×': '*', '÷': '/', ':': '/', '−': '-', '**': '^' }[op] || op);
    }
  }
  return tokens;
}

/** Returns the result of a sum, or null when the text is not one. Never uses eval. */
function calc(input) {
  const text = String(input || '').trim().replace(/=\s*$/, '').replace(/r\$/gi, '');
  if (!text || text.length > 200) return null;
  const tokens = tokenize(text);
  if (!tokens || !tokens.some((t) => typeof t === 'number') || !tokens.some((t) => '+-*/^%'.includes(t))) return null;
  let i = 0;
  let depth = 0;
  const fail = () => { throw new Error('conta invalida'); };

  // A percentage remembers itself so that 200+10% means 220
  function primary() {
    const t = tokens[i++];
    if (typeof t === 'number') return { v: t };
    if (t === '(') {
      if (++depth > 50) fail();
      const v = sum();
      if (tokens[i++] !== ')') fail();
      depth--;
      return { v };
    }
    return fail();
  }
  function postfix() {
    const node = primary();
    // "10%" is a percentage; "10 % 3" (a value right after) is not supported on purpose
    while (tokens[i] === '%') { i++; node.v /= 100; node.pct = true; }
    return node;
  }
  function unary() {
    if (tokens[i] === '-' || tokens[i] === '+') {
      const neg = tokens[i++] === '-';
      const node = unary();
      return neg ? { v: -node.v, pct: node.pct } : node;
    }
    const base = postfix();
    if (tokens[i] === '^') { i++; return { v: base.v ** unary().v }; }
    return base;
  }
  function product() {
    let node = unary();
    while (tokens[i] === '*' || tokens[i] === '/') {
      const op = tokens[i++];
      const right = unary().v;
      node = { v: op === '*' ? node.v * right : node.v / right };
    }
    return node;
  }
  function sum() {
    let v = product().v;
    while (tokens[i] === '+' || tokens[i] === '-') {
      const sign = tokens[i++] === '-' ? -1 : 1;
      const right = product();
      v += sign * (right.pct ? v * right.v : right.v);
    }
    return v;
  }

  try {
    const v = sum();
    if (i !== tokens.length || !Number.isFinite(v)) return null;
    const value = Number(v.toPrecision(14)); // hides 0.1+0.2 noise
    return { value, text: value.toLocaleString('pt-BR', { maximumFractionDigits: 10 }) };
  } catch {
    return null;
  }
}

// --- Times ------------------------------------------------------------------

const WORDS = { um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, dez: 10, quinze: 15, vinte: 20, trinta: 30, meia: 0.5 };
const NUM = '(\\d+(?:[.,]\\d+)?|um|uma|dois|duas|tres|quatro|cinco|dez|quinze|vinte|trinta|meia)';
const UNIT = '(segundos?|seg|s|minutos?|min|m|horas?|h|dias?)';
const toNumber = (s) => WORDS[s] ?? Number(s.replace(',', '.'));
const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000 };

/** "1h30", "10 minutos", "2 horas e 15 min" -> ms, or null */
function parseDuration(text) {
  const t = strip(text);
  let m = /^(\d+)\s*h\s*(\d{1,2})(?:\s*(?:min|m))?$/.exec(t);
  if (m) return m[1] * UNIT_MS.h + m[2] * UNIT_MS.m;
  if (/^\d+$/.test(t)) return Number(t) * UNIT_MS.m;
  const re = new RegExp(`^${NUM}\\s*${UNIT}(?:\\s*(?:e\\s*)?${NUM}\\s*${UNIT})?(\\s*e meia)?$`);
  m = re.exec(t);
  if (!m) return null;
  let ms = toNumber(m[1]) * UNIT_MS[m[2][0]];
  if (m[3]) ms += toNumber(m[3]) * UNIT_MS[m[4][0]];
  if (m[5]) ms += UNIT_MS[m[2][0]] / 2;
  return ms > 0 && ms <= 366 * UNIT_MS.d ? ms : null;
}

function describeDuration(ms) {
  const min = Math.round(ms / 60000);
  if (ms < 60000) return `${Math.round(ms / 1000)} segundos`;
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h}h${String(min % 60).padStart(2, '0')}` : `${h} h`;
}

/** Pulls "em 20 min", "a cada 2 horas", "amanha as 9" or "as 15:30" out of a reminder. */
function parseReminder(body, now = new Date()) {
  // Work on an accent-free copy with the same length, so the original text keeps its accents
  const src = body.replace(/\s+/g, ' ').trim();
  const flat = [...src].map((c) => strip(c) || c).join('').toLowerCase();
  if (flat.length !== src.length) return null;
  const durPart = `(?:${NUM}\\s*${UNIT}(?:\\s*e\\s*${NUM}\\s*${UNIT})?(?:\\s*e meia)?|\\d+h\\d{1,2})`;
  const cut = (m) =>
    `${src.slice(0, m.index)} ${src.slice(m.index + m[0].length)}`
      .replace(/\s+/g, ' ').trim()
      .replace(/^(?:de|que|para|pra)\s+/i, '').replace(/[,;]+$/, '').trim();

  let m = new RegExp(`(?:^|\\s)a cada (${durPart}|hora|dia)(?=\\s|$)`).exec(flat);
  if (m) {
    const every = m[1] === 'hora' ? UNIT_MS.h : m[1] === 'dia' ? UNIT_MS.d : parseDuration(m[1]);
    if (!every || every < 5 * UNIT_MS.m) return { error: 'O intervalo mínimo é de 5 minutos.' };
    return { text: cut(m), at: now.getTime() + every, repeatMs: every };
  }
  m = new RegExp(`(?:^|\\s)(?:em|daqui a?|dentro de) (${durPart})(?=\\s|$)`).exec(flat);
  if (m) {
    const ms = parseDuration(m[1]);
    return ms ? { text: cut(m), at: now.getTime() + ms } : null;
  }
  m = /(?:^|\s)(?:(hoje|amanha) )?(?:as|a) (\d{1,2})(?:[:h](\d{2})|h)?(?: horas)?(?: (hoje|amanha))?(?=\s|$)/.exec(flat);
  if (m) {
    const h = Number(m[2]);
    const min = Number(m[3] || 0);
    if (h > 23 || min > 59) return { error: 'Não entendi o horário.' };
    const at = new Date(now);
    at.setHours(h, min, 0, 0);
    const day = m[1] || m[4];
    if (day === 'amanha' || (!day && at <= now)) at.setDate(at.getDate() + 1);
    if (at <= now) return { error: 'Esse horário já passou.' };
    return { text: cut(m), at: at.getTime() };
  }
  return null;
}

// --- Commands ---------------------------------------------------------------

/** Text typed by the person -> { type, ... }. type "unknown" means: not a command. */
function parseCommand(input, now = new Date()) {
  const raw = String(input || '').trim().slice(0, 2000);
  const t = strip(raw).replace(/[.!]+$/, '');
  if (!t) return { type: 'empty' };

  const math = calc(raw);
  if (math) return { type: 'calc', ...math };

  let m;
  if (/^(ajuda|comandos|help|\?)$/.test(t)) return { type: 'help' };

  // Volume
  if ((m = /^(?:volume|vol|som)(?: (?:em|para|pra|a|no))? (\d{1,3})\s*%?$/.exec(t))) return { type: 'volume', level: Math.min(100, Number(m[1])) };
  if (/^(aumentar?|subir?|sobe|mais) (?:o )?(volume|som)$|^volume mais$/.test(t)) return { type: 'volume', delta: 10 };
  if (/^(diminuir?|abaixar?|baixar?|menos) (?:o )?(volume|som)$|^volume menos$/.test(t)) return { type: 'volume', delta: -10 };
  if (/^(mudo|mutar?|sem som|tirar? o som)$/.test(t)) return { type: 'mute', on: true };
  if (/^(desmutar?|com som|voltar? o som|ligar o som)$/.test(t)) return { type: 'mute', on: false };

  // Music
  if (/^(pausar?|play|tocar|continuar)(?: (?:a )?musica)?$/.test(t)) return { type: 'media', action: 'playpause' };
  if (/^(proxima|pular)(?: (?:a )?musica)?$/.test(t)) return { type: 'media', action: 'next' };
  if (/^(anterior|musica anterior|voltar musica)$/.test(t)) return { type: 'media', action: 'prev' };

  // Focus, water, stopwatch
  if ((m = /^(?:iniciar |comecar )?(?:foco|pomodoro)(?: (?:de |por )?(\d{1,3})(?: ?min(?:utos?)?)?)?$/.exec(t))) {
    return { type: 'focus', minutes: m[1] ? Math.max(1, Math.min(180, Number(m[1]))) : null };
  }
  if (/^(parar|pausar|zerar) (?:o )?(foco|pomodoro)$/.test(t)) return { type: 'focus', stop: true };
  if (/^(bebi(?: agua)?|agua|registrar agua|tomei agua)$/.test(t)) return { type: 'water' };
  if (/^(?:iniciar |comecar )?cronometro$/.test(t)) return { type: 'stopwatch', on: true };
  if (/^(parar|zerar) (?:o )?cronometro$/.test(t)) return { type: 'stopwatch', on: false };

  // Timer and reminders
  if ((m = /^(?:timer|temporizador|alarme)(?: (?:de|para|pra|em))? (.+)$/.exec(t))) {
    const ms = parseDuration(m[1]);
    if (ms) return { type: 'reminder', text: `Acabou o timer de ${describeDuration(ms)}`, at: now.getTime() + ms, timer: true };
  }
  if ((m = /^(?:me )?(?:lembrar?|lembre(?:-me)?|lembra|lembrete)\s*(?:me )?[: ]\s*(.+)$/i.exec(raw))) {
    const r = parseReminder(m[1], now);
    if (r && r.error) return { type: 'error', message: r.error };
    if (r && !r.text) return { type: 'error', message: 'Escreva também o que devo lembrar.' };
    if (r) return { type: 'reminder', ...r };
    return { type: 'error', message: 'Diga quando: "em 20 min", "às 15:30" ou "a cada 2 horas".' };
  }

  // Screen, quiet mode, weather
  if (/^(print|printar|captura(?:r)?(?: de)?(?: a)? tela|tirar print|screenshot)$/.test(t)) return { type: 'screenshot' };
  if (/^(parar? silencio|desligar silencio|sair do silencio|silencio off|fim do silencio)$/.test(t)) return { type: 'quiet', until: 0 };
  if ((m = /^(?:modo )?(?:silencio|nao perturbe|silenciar)(?: (?:por )?(.+))?$/.exec(t))) {
    if (!m[1]) return { type: 'quiet', until: -1 };
    const ms = parseDuration(m[1]);
    if (ms) return { type: 'quiet', until: now.getTime() + ms };
  }
  if (/^(clima|tempo|previsao)(?: (?:de |para )?(?:hoje|agora))?$/.test(t)) return { type: 'weather' };
  if (/^agenda$/.test(t)) return { type: 'agenda' };

  // Open app, folder or site
  if ((m = /^(?:abrir?|abre|abra|iniciar|executar)\s+(?:o |a |os |as )?(.+)$/i.exec(raw))) {
    const target = m[1].trim();
    if (/^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/\S*)?$/i.test(target)) {
      return { type: 'open-url', url: /^https?:\/\//i.test(target) ? target : `https://${target}` };
    }
    return { type: 'open-app', name: target };
  }
  return { type: 'unknown', text: raw };
}

/** Best match for an app name in a list of { name }. Exact, then prefix, then word, then contains. */
function matchApp(name, apps) {
  const q = strip(name);
  if (!q) return null;
  let best = null;
  let bestScore = 0;
  for (const app of apps) {
    const n = strip(app.name);
    const score =
      n === q ? 4 : n.startsWith(q) ? 3 : n.split(/[\s-]+/).some((w) => w.startsWith(q)) ? 2 : q.length > 2 && n.includes(q) ? 1 : 0;
    // Same score: the shorter name is the closer one ("Word" over "Word Viewer")
    if (score > bestScore || (score && score === bestScore && n.length < strip(best.name).length)) {
      best = app;
      bestScore = score;
    }
  }
  return best;
}

module.exports = { calc, parseCommand, parseDuration, parseReminder, describeDuration, matchApp, strip };
