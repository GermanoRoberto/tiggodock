// Command box, the cat's sign, weather, agenda, reminders, shelf, volume and AI settings.
// Loaded after app.js and shares its helpers (api, appState, setMood, showToast...).
const $id = (id) => document.getElementById(id);
const NOTIF_MS = { short: 3000, normal: 6500, long: 12000 };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------- quiet mode
function isQuiet() {
  return appState.quietUntil === -1 || Number(appState.quietUntil) > Date.now();
}
function renderQuiet() {
  const on = isQuiet();
  $id('quiet-dot').classList.toggle('hidden', !on);
  $id('chk-quiet').checked = on;
  $id('btn-quiet').setAttribute('aria-pressed', String(on));
  $id('quick-quiet').classList.toggle('on', on);
}
async function setQuiet(until) {
  appState = await api.updateState({ quietUntil: until });
  renderQuiet();
}
$id('chk-quiet').addEventListener('change', (e) => setQuiet(e.target.checked ? -1 : 0));
const toggleQuiet = async () => {
  await setQuiet(isQuiet() ? 0 : -1);
  showToast(isQuiet() ? 'Silêncio ligado: os alertas só ficam na lista.' : 'Silêncio desligado.');
};
$id('btn-quiet').addEventListener('click', toggleQuiet);
$id('quick-quiet').addEventListener('click', toggleQuiet);
setInterval(renderQuiet, 15000); // a timed silence ends by itself

// ---------------------------------------------------------------- the cat's sign
const signQueue = [];
let currentSign = null;
let signTimer = null;
let signMode = false;

/** { text, mood, actions: [{ label, primary, run }], ttl, key, asks }. With `asks` there is a field, and run() gets what was typed. One at a time; waits while the island is open. */
function showSign(sign) {
  if (sign.key && (currentSign?.key === sign.key || signQueue.some((s) => s.key === sign.key))) return;
  signQueue.push(sign);
  if (expanded) showToast(sign.text, 6000);
  nextSign();
}

async function nextSign() {
  if (currentSign || expanded || signQueue.length === 0) return;
  currentSign = signQueue.shift();
  $id('sign-text').textContent = currentSign.text;
  const input = $id('sign-input');
  const asks = Boolean(currentSign.asks);
  input.value = '';
  input.classList.toggle('hidden', !asks);
  island.classList.toggle('sign-asks', asks);
  const row = $id('sign-actions');
  row.replaceChildren(...currentSign.actions.map((action) => {
    const b = el('button', `btn sm${action.primary ? ' primary' : ''}`, action.label);
    b.addEventListener('click', () => closeSign(action.run && (() => action.run(input.value.trim()))));
    return b;
  }));
  const { shown } = await api.showSign(true, asks);
  if (!shown) {
    // The island was opened in between: keep the sign for later
    if (currentSign) signQueue.unshift(currentSign);
    currentSign = null;
    return;
  }
  setMood(currentSign.mood || 'happy');
  if (currentSign.ttl) signTimer = setTimeout(() => closeSign(), currentSign.ttl);
}

async function closeSign(run) {
  clearTimeout(signTimer);
  currentSign = null;
  if (run) run();
  if (signQueue.length) return nextSign();
  await api.showSign(false);
  refreshPillSummary();
}

function onIslandMode(mode) {
  const wasSign = signMode;
  signMode = mode === 'sign';
  if (wasSign && mode === 'compact' && currentSign) { // a game or an alert took its place: it comes back
    clearTimeout(signTimer);
    signQueue.unshift(currentSign);
    currentSign = null;
  }
  if (mode === 'expanded') {
    if (currentSign) {
      clearTimeout(signTimer);
      signQueue.unshift(currentSign);
      currentSign = null;
    }
    fitIslandHeight();
    refreshVolume();
  } else if (!signMode && signQueue.length) {
    setTimeout(nextSign, 600);
  }
}

// The sign's cat and the one that peeks out are the same drawing as the pill's cat (same coat, same moods)
for (const id of ['sign-cat', 'rest-cat', 'hello-cat', 'chat-cat', 'chat-thinking-cat']) {
  const cat = document.querySelector('.tiggo-svg').cloneNode(true);
  cat.querySelectorAll('g[id]').forEach((n) => n.removeAttribute('id'));
  // Its own face mask: the pill's one stops working while the pill is hidden
  cat.querySelector('clipPath').id = `${id}-face`;
  cat.querySelectorAll('[clip-path]').forEach((n) => n.setAttribute('clip-path', `url(#${id}-face)`));
  cat.removeAttribute('width');
  cat.removeAttribute('height');
  $id(id).append(cat);
}

/** "Bom dia, Ana": the letters land one after the other. */
function writeHello() {
  const hour = new Date().getHours();
  const name = String(appState.helloName || '').trim();
  const text = `${hour >= 5 && hour < 12 ? 'Bom dia' : hour >= 12 && hour < 18 ? 'Boa tarde' : 'Boa noite'}${name ? `, ${name}` : '!'}`;
  const node = $id('hello-text');
  node.setAttribute('aria-label', text);
  node.classList.toggle('long', text.length > 17);
  node.replaceChildren(...[...text].map((ch, i) => {
    const letter = el('span', '', ch);
    letter.style.animationDelay = `${350 + i * 45}ms`;
    return letter;
  }));
  setMood('happy');
}

async function saveName(name) {
  appState = await api.updateState({ ...(name && { helloName: name.slice(0, 14) }), askName: 'done' });
  $id('inp-hello-name').value = appState.helloName || '';
  if (name) api.wakeIsland();
  if (name) showMicroBanner(`Prazer, ${appState.helloName}!`, '', 'happy', 4000);
}
api.onEvent('name:ask', ({ first }) => showSign({
  key: 'name',
  asks: true,
  text: first ? 'Oi, eu sou o Tiggo! E você, como se chama?' : 'Fiquei mais espertinho! Queria saber com quem eu divido este computador.',
  mood: 'happy',
  actions: [{ label: 'Pronto', primary: true, run: saveName }, { label: 'Pular', run: () => saveName('') }]
}));
$id('sign-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing && e.target.value.trim()) $id('sign-actions').firstElementChild.click();
});

api.onEvent('reminder:due', (item) => {
  playNotifChime();
  showSign({
    text: item.late ? `${item.text} (era às ${hhmm(item.at)})` : item.text,
    mood: 'happy',
    actions: [
      { label: 'Feito', primary: true },
      { label: 'Mais 10 min', run: () => api.addReminder({ text: item.text, at: Date.now() + 10 * 60000 }) }
    ]
  });
});
api.onEvent('agenda:soon', (ev) => {
  playNotifChime();
  showSign({ text: `${ev.title} em ${ev.minutes} min`, mood: 'happy', actions: [{ label: 'Ok', primary: true }] });
});

// ---------------------------------------------------------------- command box
const cmdInput = $id('cmd-input');
let cmdBusy = false;
let previewSeq = 0;

function focusCommandBox() {
  if (activeTab !== 'home' && pendingPermissions.length === 0) switchTab('home');
  setTimeout(() => cmdInput.focus(), 60);
}

function showAnswer(label, text) {
  $id('cmd-answer-label').textContent = label;
  $id('cmd-answer-text').textContent = text;
  $id('cmd-answer').classList.remove('hidden');
  $id('home-main').classList.add('hidden');
  fitIslandHeight();
}
function closeAnswer() {
  $id('cmd-answer').classList.add('hidden');
  $id('home-main').classList.remove('hidden');
  applyHomeCards();
}
$id('cmd-close').addEventListener('click', closeAnswer);
$id('cmd-copy').addEventListener('click', async () => {
  await api.copyText($id('cmd-answer-text').textContent);
  showToast('Copiado!');
});

const HELP = [
  'abrir Spotify, abrir downloads, abrir youtube.com',
  'volume 40, aumentar volume, mudo',
  'pausar, próxima, anterior',
  'timer 10 minutos, cronômetro, foco 25',
  'lembrar tirar o bolo em 20 min',
  'lembrar reunião amanhã às 9, lembrar alongar a cada 2 horas',
  'silêncio, silêncio 1 hora, parar silêncio',
  'print, bebi água, clima, agenda',
  '350*3, 1.200 + 15%, (80-12)/4'
].join('\n');

async function submitCommand() {
  const text = cmdInput.value.trim();
  if (!text || cmdBusy) return;
  cmdBusy = true;
  $id('cmd-box').classList.add('busy');
  let r;
  try {
    r = await api.runCommand(text);
  } catch {
    r = { type: 'error', message: 'Algo deu errado. Tente de novo.' };
  }
  cmdBusy = false;
  $id('cmd-box').classList.remove('busy');
  $id('cmd-preview').textContent = '';
  if (r.type === 'chat') {
    if (chatBusy) {
      showToast('Ainda estou pensando na pergunta anterior.');
      return;
    }
    cmdInput.value = '';
    switchTab('chat');
    $id('chat-input').focus();
    askChat(r.text);
    return;
  }
  if (r.type === 'error') { // keep the text, so it can be fixed
    showToast(r.message, 5000);
    return;
  }
  cmdInput.value = '';
  switch (r.type) {
    case 'calc':
      await api.copyText(r.text);
      showAnswer(text.replace(/\s*=\s*$/, ''), r.text);
      showToast('Resultado copiado');
      break;
    case 'help': showAnswer('O que dá para pedir', HELP); break;
    case 'focus':
      if (r.stop) resetFocus();
      else startFocus('foco', r.minutes || appState.focusMinutes || 25);
      showToast(r.stop ? 'Foco zerado' : 'Foco iniciado');
      break;
    case 'water':
      await drinkWater();
      showToast(`Boa! ${appState.waterToday}/${appState.waterGoal} copos hoje.`);
      break;
    case 'stopwatch': toggleStopwatch(r.on); break;
    case 'quiet':
      appState = await api.getState();
      renderQuiet();
      showToast(r.message);
      break;
    case 'weather':
    case 'agenda': switchTab('day'); break;
    default:
      if (r.volume) renderVolume(r.volume);
      if (r.message) showToast(r.message);
      if (r.close && !pinned) setExpanded(false);
      setMood('happy', 1200);
  }
}
cmdInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) submitCommand();
  // First Esc clears the box; the next one closes the island (handled in app.js)
  if (e.key === 'Escape' && (cmdInput.value || !$id('cmd-answer').classList.contains('hidden'))) {
    e.stopPropagation();
    cmdInput.value = '';
    $id('cmd-preview').textContent = '';
    if (!$id('cmd-answer').classList.contains('hidden')) closeAnswer();
  }
});
cmdInput.addEventListener('input', async () => {
  const seq = ++previewSeq;
  const r = await api.previewCommand(cmdInput.value);
  if (seq === previewSeq) $id('cmd-preview').textContent = r ? `= ${r.text}` : '';
});
$id('cmd-mic').addEventListener('click', async () => {
  cmdInput.focus();
  const r = await api.dictate();
  if (!r.ok) showToast('No Mac, aperte a tecla de ditado (microfone) e fale. O texto entra aqui.', 5000);
});

// ---------------------------------------------------------------- chat with the AI
const chatList = $id('chat-list');
const chatInput = $id('chat-input');
const chatThinking = el('div', 'chat-thinking');
chatThinking.append($id('chat-thinking-cat'), el('span', '', 'Pensando...'));
// Each wait draws a scene, never the same one twice in a row; a long wait goes through several
const THINK_SCENES = ['detective', 'reader', 'laptop', 'idea', 'yarn'];
const THINK_SCENE_MS = 9000;
let thinkTimer = null;
function nextThinkScene() {
  const others = THINK_SCENES.filter((s) => s !== chatThinking.dataset.scene);
  chatThinking.dataset.scene = others[Math.floor(Math.random() * others.length)];
}
let chatBusy = false;
let chatSeq = 0; // a new conversation drops the answer still on its way

function addToChat(node) {
  chatList.append(node);
  $id('chat-empty').classList.add('hidden');
  $id('btn-chat-new').classList.remove('hidden');
  chatList.classList.remove('hidden');
  fitIslandHeight();
  chatList.scrollTop = chatList.scrollHeight;
}
function setChatBusy(busy) {
  chatBusy = busy;
  $id('btn-chat-send').disabled = busy;
  clearInterval(thinkTimer);
  if (busy) {
    nextThinkScene();
    addToChat(chatThinking);
    thinkTimer = setInterval(() => {
      if (!island.classList.contains('still')) nextThinkScene();
    }, THINK_SCENE_MS);
  } else {
    chatThinking.remove();
  }
}

async function askChat(text) {
  if (chatBusy) return;
  addToChat(el('div', 'chat-msg mine', text));
  await answerChat(text);
}

async function answerChat(text) {
  const seq = chatSeq;
  setChatBusy(true);
  const r = await api.askAi(text).catch(() => ({ ok: false, error: 'Algo deu errado. Tente de novo.' }));
  if (seq !== chatSeq) return;
  setChatBusy(false);
  const msg = el('div', `chat-msg${r.ok ? '' : ' failed'}`, r.ok ? r.text : r.error);
  const row = el('div', 'btn-row');
  const action = (label, run) => {
    const b = el('button', 'link-btn', label);
    b.addEventListener('click', run);
    row.append(b);
  };
  if (r.ok) {
    action('Copiar', async () => {
      await api.copyText(r.text);
      showToast('Copiado!');
    });
  } else {
    action('Tentar de novo', () => {
      if (chatBusy) return;
      msg.remove();
      answerChat(text);
    });
    action('Ajustes da IA', openAiSettings);
  }
  msg.append(row);
  addToChat(msg);
  if (r.ok) setMood('happy', 1200);
  if (!expanded && !isQuiet()) {
    api.wakeIsland();
    showMicroBanner(r.ok ? `${r.label} respondeu` : 'A IA não respondeu', appState.notifHideContent === true ? '' : (r.text || r.error).slice(0, 80), 'happy', 5000);
  }
}

function openAiSettings() {
  switchTab('settings');
  $id('sel-ai').scrollIntoView({ block: 'center' });
}
$id('btn-chat-setup').addEventListener('click', openAiSettings);
$id('btn-chat-new').addEventListener('click', () => {
  chatSeq += 1;
  setChatBusy(false);
  api.resetAi();
  chatList.replaceChildren();
  chatList.classList.add('hidden');
  $id('btn-chat-new').classList.add('hidden');
  $id('chat-empty').classList.remove('hidden');
  chatInput.focus();
});
$id('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text || chatBusy) return;
  chatInput.value = '';
  askChat(text);
});

function renderChatStatus({ ready, label }) {
  $id('chat-label').textContent = ready ? `Conversa com ${label}` : 'Conversa com a IA';
  $id('chat-form').classList.toggle('hidden', !ready);
  $id('btn-chat-setup').classList.toggle('hidden', ready);
  $id('chat-empty-title').textContent = ready ? 'Pode perguntar!' : 'Falta ligar a IA';
  $id('chat-empty-sub').textContent = ready ? 'A conversa fica aqui até você fechar o Tiggo.' : 'O Groq e o Gemini têm plano grátis.';
  fitIslandHeight();
}

let stopwatchTimer = null;
function toggleStopwatch(on) {
  clearInterval(stopwatchTimer);
  if (on) {
    stopwatchStart = Date.now();
    stopwatchTimer = setInterval(refreshPillSummary, 1000);
    showToast('Cronômetro rodando na ilha. Para encerrar: "parar cronômetro".');
  } else if (stopwatchStart) {
    showAnswer('Cronômetro', formatTime(Math.floor((Date.now() - stopwatchStart) / 1000)));
    stopwatchStart = 0;
  }
  refreshPillSummary();
}

// ---------------------------------------------------------------- weather
const WEATHER_PATHS = {
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4"/>',
  part: '<path d="M8.5 6.2A3.6 3.6 0 0 1 15 8.4M9.8 2.8v1.4M4.6 5l1 1M14.9 5l-1 1"/><path d="M7.5 19.5h9a3.7 3.7 0 0 0 .5-7.4 5.2 5.2 0 0 0-10-.6 4 4 0 0 0 .5 8z"/>',
  cloud: '<path d="M7 18.5h10a4 4 0 0 0 .5-8A5.6 5.6 0 0 0 6.7 9.8 4.4 4.4 0 0 0 7 18.5z"/>',
  fog: '<path d="M7 13.5h10a3.7 3.7 0 0 0 .4-7.3A5.4 5.4 0 0 0 7 5.6a4 4 0 0 0 0 7.9zM4 17h16M7 20.5h10"/>',
  rain: '<path d="M7 14.5h10a3.7 3.7 0 0 0 .4-7.3A5.4 5.4 0 0 0 7 6.6a4 4 0 0 0 0 7.9zM8.5 17.5l-1 3M12.5 17.5l-1 3M16.5 17.5l-1 3"/>',
  snow: '<path d="M7 14.5h10a3.7 3.7 0 0 0 .4-7.3A5.4 5.4 0 0 0 7 6.6a4 4 0 0 0 0 7.9zM8 18.5h.01M12 20.5h.01M16 18.5h.01"/>',
  storm: '<path d="M7 14.5h10a3.7 3.7 0 0 0 .4-7.3A5.4 5.4 0 0 0 7 6.6a4 4 0 0 0 0 7.9zM12.5 14.5l-2.5 3.5h4L11.5 21.5"/>'
};
// Fixed drawings from the table above; no outside text reaches innerHTML
const weatherIcon = (name) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${WEATHER_PATHS[name] || WEATHER_PATHS.cloud}</svg>`;

function weatherCell(top, icon, main, sub) {
  const cell = el('div', 'weather-cell');
  cell.innerHTML = weatherIcon(icon);
  cell.prepend(el('small', '', top));
  cell.append(el('span', '', main));
  if (sub) cell.append(el('small', '', sub));
  return cell;
}

async function refreshWeather() {
  const w = await api.getWeather();
  const ok = Boolean(w && !w.error);
  $id('home-weather-icon').innerHTML = weatherIcon(ok ? w.icon : 'part');
  $id('home-weather-temp').textContent = ok ? `${w.temp}° ${w.text}` : 'Clima';
  $id('home-weather-sub').textContent = ok
    ? `${w.city} · ${w.days[0].min}° a ${w.days[0].max}°`
    : w ? w.error : 'Escolher cidade';

  const now = $id('weather-now');
  now.classList.toggle('hidden', !w);
  $id('city-form').classList.toggle('hidden', Boolean(w));
  $id('btn-city-change').classList.toggle('hidden', !w);
  $id('weather-hours').replaceChildren();
  $id('weather-days').replaceChildren();
  if (w && w.error) now.replaceChildren(el('span', 'muted', `${w.city}: ${w.error}`));
  if (ok) {
    now.innerHTML = weatherIcon(w.icon);
    const info = el('div', 'day-main');
    info.append(el('strong', '', w.text), el('span', '', `${w.city} · sensação de ${w.feels}°${w.days[0].rain ? ` · chuva ${w.days[0].rain}%` : ''}`));
    now.append(el('div', 'weather-temp', `${w.temp}°`), info);
    $id('weather-hours').append(...w.hours.map((h) => weatherCell(`${parseInt(h.time, 10)}h`, h.icon, `${h.temp}°`)));
    $id('weather-days').append(...w.days.map((d, i) => weatherCell(
      i === 0 ? 'hoje' : new Date(`${d.date}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', ''),
      d.icon, `${d.max}°`, `${d.min}°`
    )));
  }
  fitIslandHeight();
}
$id('btn-city-change').addEventListener('click', () => {
  $id('city-form').classList.remove('hidden');
  $id('inp-city').focus();
});
$id('city-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const list = $id('city-results');
  const r = await api.searchCity($id('inp-city').value);
  if (!r.ok || r.items.length === 0) {
    list.replaceChildren(el('div', 'muted', r.ok ? 'Não achei essa cidade. Confira o nome.' : r.error));
    return;
  }
  list.replaceChildren(...r.items.map((c) => {
    const b = el('button', 'line-item');
    b.append(el('span', 'what', `${c.name}${c.region ? `, ${c.region}` : ''}`));
    b.addEventListener('click', async () => {
      appState = await api.setCity(c);
      list.replaceChildren();
      $id('inp-city').value = '';
      refreshWeather();
    });
    return b;
  }));
});
$id('home-weather').addEventListener('click', () => switchTab('day'));

// ---------------------------------------------------------------- agenda
const hhmm = (ms) => new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const isToday = (ms) => new Date(ms).toDateString() === new Date().toDateString();

async function refreshAgenda(force = false) {
  const sources = appState.agendas || [];
  const { events, error } = sources.length ? await api.getAgenda(force) : { events: [], error: null };
  const now = Date.now();
  const next = events.find((e) => !e.allDay && e.end > now) || events.find((e) => e.allDay && e.end > now);
  $id('home-agenda-title').textContent = next ? next.title : sources.length ? 'Nada marcado' : 'Agenda';
  $id('home-agenda-sub').textContent = next
    ? next.allDay ? (isToday(Math.max(next.start, now)) ? 'dia todo' : 'amanhã, dia todo')
      : next.start <= now ? `agora, até ${hhmm(next.end)}` : `${isToday(next.start) ? 'hoje' : 'amanhã'} às ${hhmm(next.start)}`
    : error || (sources.length ? 'hoje e amanhã livres' : 'Conectar agenda');

  const list = $id('agenda-list');
  list.replaceChildren();
  if (error) list.append(el('div', 'muted', error));
  if (!sources.length) list.append(el('div', 'muted', 'Conecte a agenda do Google, Outlook ou iCloud pelo link iCal.'));
  else if (!events.length && !error) list.append(el('div', 'muted', 'Nada marcado para hoje e amanhã.'));
  let tomorrowShown = false;
  events.forEach((ev) => {
    if (!tomorrowShown && ev.start > now && !isToday(ev.start)) {
      tomorrowShown = true;
      list.append(el('div', 'muted', 'Amanhã'));
    }
    const row = el('div', `line-item${ev.end <= now ? ' past' : ''}`);
    row.append(el('span', 'when', ev.allDay ? 'dia' : hhmm(ev.start)), el('span', 'what', ev.title));
    row.title = [ev.title, ev.place].filter(Boolean).join(' · ');
    list.append(row);
  });

  $id('agenda-sources').replaceChildren(...sources.map((s) => {
    const row = el('div', 'line-item');
    const rm = el('button', 'link-btn', 'Remover');
    rm.addEventListener('click', async () => {
      appState = await api.removeAgenda(s.url);
      refreshAgenda();
    });
    row.append(el('span', 'what', s.name), rm);
    return row;
  }));
  fitIslandHeight();
}
$id('btn-agenda-edit').addEventListener('click', () => {
  $id('agenda-setup').classList.toggle('hidden');
  fitIslandHeight();
});
$id('agenda-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $id('inp-agenda');
  if (!input.value.trim()) return;
  showToast('Conectando a agenda...');
  const r = await api.addAgenda(input.value);
  if (!r.ok) {
    showToast(r.error, 5000);
    return;
  }
  appState = r.state;
  input.value = '';
  $id('agenda-setup').classList.add('hidden');
  showToast('Agenda conectada!');
  refreshAgenda();
});
$id('home-agenda').addEventListener('click', () => {
  switchTab('day');
  if (!(appState.agendas || []).length) $id('agenda-setup').classList.remove('hidden');
});

// ---------------------------------------------------------------- reminders
function renderReminders(items) {
  $id('reminder-list').replaceChildren(...items.map((r) => {
    const row = el('div', 'line-item');
    const rm = el('button', 'link-btn', 'Apagar');
    rm.addEventListener('click', async () => renderReminders(await api.removeReminder(r.id)));
    const day = isToday(r.at) ? '' : `${new Date(r.at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} `;
    row.append(el('span', 'when', day + hhmm(r.at)), el('span', 'what', r.text + (r.repeatMs ? ' (repete)' : '')), rm);
    return row;
  }));
  fitIslandHeight();
}
api.onEvent('reminders:updated', renderReminders);
$id('reminder-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $id('inp-reminder');
  if (!input.value.trim()) return;
  const r = await api.runCommand(`lembrar ${input.value.replace(/^\s*(?:me )?lembr\w*\s*(?:me )?/i, '')}`);
  showToast(r.message, 4000);
  if (r.type === 'done') input.value = '';
});

// ---------------------------------------------------------------- music: cover, progress, volume
let artKey = '';
let mediaAt = 0;
let seeking = false;

const SILVER = 'rgb(214, 217, 224)';
/** The strongest colour of a cover, bright enough to read on black; silver when it is black and white. */
function coverColor(img) {
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, size, size);
  const { data } = ctx.getImageData(0, 0, size, size);
  const hues = Array.from({ length: 24 }, () => ({ weight: 0, r: 0, g: 0, b: 0 }));
  let coloured = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    const max = Math.max(r, g, b);
    const chroma = max - Math.min(r, g, b);
    // Relative to its brightness, so dark and muted covers count too; greys (and their JPEG noise) do not
    if (data[i + 3] < 128 || chroma < 8 || chroma < max * 0.08) continue;
    coloured += 1;
    const h = max === r ? ((g - b) / chroma + 6) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
    const slot = hues[Math.floor(h * 4) % 24];
    slot.weight += chroma;
    slot.r += r * chroma;
    slot.g += g * chroma;
    slot.b += b * chroma;
  }
  const best = hues.reduce((a, b) => (b.weight > a.weight ? b : a));
  if (coloured < size * size * 0.02) return SILVER;
  let rgb = [best.r, best.g, best.b].map((v) => v / best.weight);
  // Muted colours would look grey on such small bars: bring the saturation up to at least 55%
  const [top, low] = [Math.max(...rgb), Math.min(...rgb)];
  const spread = Math.max(1, (0.55 * top) / (top - low));
  rgb = rgb.map((v) => top - (top - v) * spread);
  // Lift dark colours, first by brightness and then towards white, until they read on black
  const lift = 225 / Math.max(...rgb);
  if (lift > 1) rgb = rgb.map((v) => v * lift);
  const light = () => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  while (light() < 125) rgb = rgb.map((v) => v + (255 - v) * 0.1);
  return `rgb(${rgb.map(Math.round).join(', ')})`;
}

function setTint(color) {
  island.classList.toggle('silver', color === SILVER);
  if (color) island.style.setProperty('--cover', color);
  else island.style.removeProperty('--cover'); // back to Tiggo's orange
}

function setArt(url) {
  if (url) {
    const img = new Image();
    img.onload = () => { if (document.querySelector('[data-art]').src === url) setTint(coverColor(img)); };
    img.src = url;
  }
  document.querySelectorAll('[data-art]').forEach((img) => {
    if (url) img.src = url;
    else img.removeAttribute('src');
    img.classList.toggle('hidden', !url);
  });
  fitIslandHeight();
}

async function onMediaInfo(info) {
  mediaAt = Date.now();
  renderProgress();
  const key = info && info.title ? `${info.title}|${info.artist}` : '';
  if (key === artKey) return;
  artKey = key;
  setArt(null);
  if (!key) return setTint(null);
  // The last colour stays until the new cover answers, so it glides from one to the other
  // Players publish the cover a moment after the title, and until then may still answer with the previous one
  let shown = null;
  for (const wait of [300, 1500, 4000]) {
    await new Promise((r) => setTimeout(r, wait));
    if (artKey !== key) return;
    const url = await api.getAlbumArt();
    if (artKey !== key) return;
    if (url && url !== shown) setArt(url);
    shown = url || shown;
  }
  if (!shown) setTint(null);
}

const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function setRange(input, value, max = 100) {
  input.max = String(max);
  input.value = String(value);
  input.style.setProperty('--fill', `${max ? (value / max) * 100 : 0}%`);
}
function renderProgress() {
  const m = currentMedia;
  const show = Boolean(m && m.duration);
  if ($id('media-progress').classList.toggle('hidden', !show) === show) fitIslandHeight();
  if (!show) $id('home-bar').style.width = '0';
  if (!show || seeking) return;
  const pos = Math.min(m.duration, m.position + (m.isPlaying ? (Date.now() - mediaAt) / 1000 : 0));
  $id('home-bar').style.width = `${(100 * pos) / m.duration}%`;
  setRange($id('rng-seek'), Math.round(pos), Math.round(m.duration));
  $id('media-pos').textContent = mmss(pos);
  $id('media-dur').textContent = mmss(m.duration);
}
setInterval(() => { if (expanded && ['home', 'media'].includes(activeTab)) renderProgress(); }, 1000);
$id('rng-seek').addEventListener('input', (e) => {
  seeking = true;
  setRange(e.target, Number(e.target.value), Number(e.target.max));
  $id('media-pos').textContent = mmss(Number(e.target.value));
});
$id('rng-seek').addEventListener('change', async (e) => {
  const s = Number(e.target.value);
  if (currentMedia) currentMedia.position = s;
  mediaAt = Date.now();
  seeking = false;
  await api.seekMedia(s);
});

let volumeTimer = null;
let volumeState = null;
let volumeTouched = 0;
function renderVolume(vol) {
  $id('media-volume').classList.toggle('hidden', !vol);
  if (!vol) return;
  volumeState = vol;
  setRange($id('rng-volume'), vol.level);
  $id('vol-text').textContent = vol.muted ? 'mudo' : `${vol.level}%`;
  $id('btn-mute').classList.toggle('muted-sound', vol.muted);
  fitIslandHeight();
}
async function refreshVolume() {
  if (!expanded || activeTab !== 'media' || Date.now() - volumeTouched < 1500) return;
  const vol = await api.getVolume();
  if (Date.now() - volumeTouched >= 1500) renderVolume(vol);
}
$id('rng-volume').addEventListener('input', (e) => {
  volumeTouched = Date.now();
  const level = Number(e.target.value);
  renderVolume({ level, muted: false });
  clearTimeout(volumeTimer);
  volumeTimer = setTimeout(() => api.setVolume(level), 90);
});
$id('btn-mute').addEventListener('click', async () => {
  volumeTouched = Date.now();
  renderVolume(await api.setMuted(!(volumeState && volumeState.muted)));
});
setInterval(refreshVolume, 4000);

// ---------------------------------------------------------------- shelf + screenshot
let draggingFromShelf = false;
const fileSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function renderShelf(items) {
  $id('btn-shelf-clear').classList.toggle('hidden', items.length === 0);
  const list = $id('shelf-list');
  if (items.length === 0) {
    list.replaceChildren(el('span', 'muted', 'Solte arquivos aqui e arraste para onde precisar depois.'));
    return;
  }
  list.replaceChildren(...items.map((it) => {
    const card = el('div', `shelf-item${it.missing ? ' missing' : ''}`);
    card.title = it.missing ? 'Esse arquivo foi movido ou apagado' : `${it.name}\nArraste para usar, dois cliques para abrir`;
    card.append(el('strong', '', it.name), el('span', '', it.missing ? 'não encontrado' : it.dir ? 'pasta' : fileSize(it.size)));
    const x = el('button', 'x', '×');
    x.title = 'Tirar da prateleira (o arquivo continua no lugar)';
    x.addEventListener('click', async () => renderShelf(await api.removeFromShelf(it.id)));
    card.append(x);
    if (!it.missing) {
      card.draggable = true;
      card.addEventListener('dragstart', (e) => {
        e.preventDefault(); // the system takes over the drag, with the real file
        draggingFromShelf = true;
        setTimeout(() => { draggingFromShelf = false; }, 4000);
        api.dragShelfItem(it.id);
      });
      card.addEventListener('dblclick', () => api.openShelfItem(it.id));
      card.addEventListener('contextmenu', () => api.revealShelfItem(it.id));
    }
    return card;
  }));
  fitIslandHeight();
}
async function addFilesToShelf(files) {
  renderShelf(await api.addToShelf(files.map((f) => api.getFilePath(f)).filter(Boolean)));
}
$id('btn-shelf-clear').addEventListener('click', async () => renderShelf(await api.clearShelf()));
const printScreen = async () => {
  const r = await api.takeScreenshot();
  if (r.error) showToast(r.error, 5000);
};
$id('btn-print').addEventListener('click', printScreen);
$id('quick-print').addEventListener('click', printScreen);

// The record shows the cover in the middle; a click switches to the plain cover and back
$id('record').classList.toggle('cover', localStorage.getItem('musicLook') === 'cover');
$id('record').addEventListener('click', () => {
  const cover = $id('record').classList.toggle('cover');
  localStorage.setItem('musicLook', cover ? 'cover' : 'record');
});
api.onEvent('shelf:updated', ({ items, shot }) => {
  renderShelf(items);
  if (shot) showMicroBanner('Print salvo', 'copiado e na prateleira', 'happy', 4000);
});
api.onEvent('toast', (msg) => showToast(String(msg), 5000));

// ---------------------------------------------------------------- settings
function applyHomeExtras() {
  document.querySelectorAll('[data-home-extra]').forEach((node) => {
    node.classList.toggle('hidden', appState[node.dataset.homeExtra] === false);
  });
  $id('home-day').classList.toggle('hidden', appState.homeWeather === false && appState.homeAgenda === false);
}
document.querySelectorAll('[data-setting]').forEach((chk) =>
  chk.addEventListener('change', async () => {
    appState = await api.updateState({ [chk.dataset.setting]: chk.checked });
    if (chk.dataset.setting.startsWith('home')) applyHomeCards();
    if (chk.dataset.setting === 'notifHideContent') renderNotifications();
  })
);
$id('sel-open-mode').addEventListener('change', async (e) => {
  appState = await api.updateState({ openMode: e.target.value });
});
$id('sel-motion').addEventListener('change', async (e) => {
  appState = await api.updateState({ motion: e.target.value });
  applyMotion();
});
$id('inp-hello-name').addEventListener('change', async (e) => {
  appState = await api.updateState({ helloName: e.target.value.trim().slice(0, 14), askName: 'done' });
  const waiting = signQueue.findIndex((s) => s.key === 'name');
  if (waiting >= 0) signQueue.splice(waiting, 1);
});
$id('sel-notif-duration').addEventListener('change', async (e) => {
  appState = await api.updateState({ notifDuration: e.target.value });
});

const AI_NOTE = $id('ai-status').textContent;
const AI_PLANS = {
  groq: 'Tem plano grátis, com limite de perguntas por dia.',
  gemini: 'Tem plano grátis, com limite de uso. Nele, o Google pode usar as suas perguntas para melhorar os produtos dele.',
  claude: 'Pago por uso. A assinatura do Claude não serve como chave.',
  openai: 'Pago por uso. A assinatura do ChatGPT não serve como chave.'
};
$id('btn-ai-key-page').addEventListener('click', () => api.openAiKeyPage());
async function renderAi(status, models = null) {
  $id('sel-ai').value = status.provider;
  $id('ai-plan').textContent = AI_PLANS[status.provider];
  renderChatStatus(status);
  $id('inp-ai-key').placeholder = status.ready ? 'Chave salva. Cole outra para trocar' : 'Cole a sua chave de API';
  $id('btn-ai-save').textContent = 'Salvar';
  $id('ai-model-row').classList.toggle('hidden', !status.ready);
  $id('ai-status').textContent = AI_NOTE;
  $id('ai-status').classList.remove('error');
  if (!status.ready) return;
  const ids = models || (await api.getAiModels());
  if (status.model && !ids.includes(status.model)) ids.unshift(status.model);
  $id('sel-ai-model').replaceChildren(...ids.map((id) => {
    const o = el('option', '', id);
    o.value = id;
    return o;
  }));
  $id('sel-ai-model').value = status.model;
}
$id('sel-ai').addEventListener('change', async (e) => {
  appState = await api.updateState({ aiProvider: e.target.value });
  renderAi(await api.getAiStatus());
});
$id('sel-ai-model').addEventListener('change', (e) => api.setAiModel(e.target.value));
$id('ai-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $id('inp-ai-key');
  $id('btn-ai-save').textContent = 'Testando...';
  const r = await api.setAiKey(input.value);
  if (!r.ok) {
    $id('btn-ai-save').textContent = 'Salvar';
    $id('ai-status').textContent = r.error; // stays until the next try
    $id('ai-status').classList.add('error');
    return;
  }
  const removed = !input.value.trim();
  input.value = '';
  showToast(removed ? 'Chave apagada.' : `${r.label} pronto! Pergunte na tela Conversa.`);
  renderAi(r, r.models);
});

async function initDaily() {
  document.querySelectorAll('[data-setting]').forEach((chk) => {
    const v = appState[chk.dataset.setting];
    chk.checked = chk.dataset.setting === 'notifHideContent' ? v === true : v !== false;
  });
  $id('sel-notif-duration').value = appState.notifDuration || 'normal';
  $id('sel-open-mode').value = appState.openMode || 'hover';
  $id('sel-motion').value = appState.motion || 'system';
  $id('inp-hello-name').value = appState.helloName || '';
  renderQuiet();
  renderReminders(await api.getReminders());
  renderShelf(await api.getShelf());
  // These wait for the network: don't hold the rest of the island
  renderAi(await api.getAiStatus()).catch(() => {});
  refreshWeather().catch(() => {});
  refreshAgenda().catch(() => {});
  setInterval(() => refreshWeather().catch(() => {}), 15 * 60000);
  setInterval(() => refreshAgenda().catch(() => {}), 60000);
  api.sayHello();
}

init();
