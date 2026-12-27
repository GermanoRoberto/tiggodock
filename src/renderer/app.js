const api = window.tiggoAPI;

// Escape anything that came from outside (LAN peers, notifications, hook requests)
// before it goes into innerHTML.
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}

const island = document.getElementById('island');
const pillBar = document.getElementById('pill-bar');
const pillTitle = document.getElementById('pill-title');
const pillSub = document.getElementById('pill-sub');
const pillBadge = document.getElementById('pill-badge');
const eqBars = document.getElementById('eq-bars');
const lanDot = document.getElementById('lan-dot');
const camDot = document.getElementById('cam-dot');
const micDot = document.getElementById('mic-dot');
const eyesNormal = document.getElementById('tiggo-eyes-normal');
const toastEl = document.getElementById('toast');

let expanded = false;
let pinned = false;
let activeTab = 'home';
let appState = {};
let pendingPermissions = [];
let tabBeforeAgent = null; // tab to go back to once agent requests are answered
let notifications = [];
let clipboardHistory = [];
let unreadNotifs = 0;
let activeNotifBanner = null;
let notifBannerTimer = null;
let activeMicroBanner = null;
let microBannerTimer = null;
let activeGreeting = null;
let greetingTimer = null;
const TAB_ORDER = ['home', 'chat', 'media', 'focus', 'day', 'notifs', 'agents', 'tools', 'settings'];
let lastWheelSwitch = 0;

const TIGGO_GREETINGS = [
  { title: 'Miau! Tudo certo por aí?', sub: 'Tiggo de olho no topo 🐱' },
  { title: 'E aí, bora produzir?', sub: 'Clique pra abrir ou arraste um arquivo' },
  { title: 'Opa! Chamou o Tiggo?', sub: 'Tô aqui se precisar 🐾' },
  { title: 'Já bebeu água hoje? 💧', sub: 'Cuidando de você lá de cima' },
  { title: 'Ronronando no topo...', sub: 'Pronto pros seus alertas e músicas' },
  { title: 'Salve! Tudo tranquilo?', sub: 'Frajolinha em modo sentinela 👀' },
  { title: 'Foco total hoje! 🚀', sub: 'Qualquer coisa é só clicar em mim' }
];

function triggerRandomGreeting() {
  const pick = TIGGO_GREETINGS[Math.floor(Math.random() * TIGGO_GREETINGS.length)];
  activeGreeting = pick;
  clearTimeout(greetingTimer);
  greetingTimer = setTimeout(() => {
    activeGreeting = null;
    refreshPillSummary();
  }, 2600);
  refreshPillSummary();
}
let peerSnapshot = { self: {}, connected: [], discovered: [] };
let currentMedia = null;

// Focus & Water timers
let focusSeconds = 25 * 60;
let focusTotal = 25 * 60;
let focusKind = 'foco'; // 'foco' | 'pausa'
let focusEndsAt = 0;
let focusRunning = false;
let focusInterval = null;
let stopwatchStart = 0;
let waterInterval = null;

// Voice recognition
let recognition = null;
let voiceListening = false;

// Selected file for converter / LAN drop
let selectedFile = null;

// --- Utility UI helpers ---
let toastTimer = null;
function showToast(msg, duration = 3200) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), duration);
}

// Gentle synthesized chime via Web Audio API (zero external audio files)
let chimeCtx = null;
let gaming = false; // hidden during a full-screen game
function playNotifChime() {
  if (gaming || appState.notifSound === false || isQuiet()) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    // One shared context: Chromium caps how many can exist, so creating one per chime breaks sound
    if (!chimeCtx) chimeCtx = new AudioCtx();
    const ctx = chimeCtx;
    if (ctx.state === 'suspended') ctx.resume();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.exponentialRampToValueAtTime(990, now + 0.09);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.06, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.24);
  } catch {}
}

// Windows and macOS have a setting for less motion. Tiggo follows it, unless the person wants it animated anyway.
const lessMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
function applyMotion() {
  island.classList.toggle('still', lessMotion.matches && appState.motion !== 'always');
}
lessMotion.addEventListener('change', applyMotion);

function applyCoat(coat) {
  const valid = ['white', 'snow', 'calico', 'tortie', 'orange', 'black', 'gray'].includes(coat) ? coat : 'white';
  island.dataset.coat = valid;
  document.querySelectorAll('.coat-dot').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.coat === valid);
  });
}

function renderClipboardHistory() {
  const list = document.getElementById('clip-history-list');
  if (!list) return;
  list.innerHTML = '';
  if (!clipboardHistory || clipboardHistory.length === 0) {
    list.innerHTML = '<div class="muted">Copie qualquer texto para aparecer aqui.</div>';
    return;
  }
  clipboardHistory.slice(0, 8).forEach((entry) => {
    const row = document.createElement('div');
    row.className = 'clip-item';
    row.title = 'Clique para copiar novamente';
    const textSpan = document.createElement('span');
    textSpan.className = 'clip-text';
    textSpan.textContent = entry.text;
    const meta = document.createElement('span');
    meta.className = 'muted';
    meta.textContent = entry.from === 'Local' ? 'Local' : `📡 ${entry.from}`;
    row.appendChild(textSpan);
    row.appendChild(meta);
    row.addEventListener('click', async () => {
      await api.copyText(entry.text);
      showToast('Copiado do histórico!');
      setMood('happy', 1000);
    });
    list.appendChild(row);
  });
}

function setMood(mood, revertMs = 0) {
  island.dataset.mood = mood;
  if (revertMs > 0) {
    setTimeout(() => {
      if (island.dataset.mood === mood) {
        refreshPillSummary();
      }
    }, revertMs);
  }
}

async function setExpanded(next) {
  expanded = Boolean(next);
  island.classList.toggle('collapsed', !expanded);
  await api.setExpanded(expanded);
}

// Older screens were merged: voice/files -> tools, lan -> settings
const TAB_ALIASES = { voice: 'tools', files: 'tools', lan: 'settings' };
function switchTab(requested) {
  const tabName = TAB_ALIASES[requested] || requested;
  activeTab = tabName;
  island.dataset.tab = tabName;
  if (tabName === 'notifs') {
    unreadNotifs = 0;
    refreshPillSummary();
  }
  document.querySelectorAll('.tab').forEach((btn) => {
    const on = btn.dataset.tab === tabName;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
    if (on) document.getElementById('head-page').textContent = btn.title;
  });
  document.querySelectorAll('.panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${tabName}`);
  });
  fitIslandHeight();
}

// The open island is always as short as its page
const MAX_HEIGHT = 400;
let fittedHeight = null;
function fitIslandHeight() {
  let height = MAX_HEIGHT;
  const panel = document.getElementById(`panel-${activeTab}`);
  if (panel) {
    const items = [...panel.children].filter((el) => el.offsetParent !== null);
    const body = document.getElementById('expanded-body');
    if (items.length > 0 && body) {
      // Layout offsets, not screen rects: the body may be mid-animation (scaled/shifted)
      const bottomIn = (el) => {
        let y = el.offsetHeight;
        for (let n = el; n && n !== body; n = n.offsetParent) y += n.offsetTop;
        return y;
      };
      const bottom = Math.max(...items.map(bottomIn));
      height = Math.min(MAX_HEIGHT, Math.ceil(44 + bottom + 30)); // header above, page dots below
    }
  }
  if (height === fittedHeight) return;
  fittedHeight = height;
  island.style.setProperty('--expanded-h', `${height}px`);
  api.setIslandHeight(height);
}

// Lists fill up at any time (alerts, requests, reminders): follow the content
new MutationObserver(() => requestAnimationFrame(fitIslandHeight)).observe(document.getElementById('expanded-body'), {
  subtree: true, childList: true, attributes: true, attributeFilter: ['class']
});

// Home cards the user can switch on/off in Settings
function applyHomeCards() {
  document.querySelectorAll('[data-home]').forEach((node) => {
    node.classList.toggle('hidden', appState[node.dataset.home] === false);
  });
  applyHomeExtras();
  document.querySelectorAll('[data-home-toggle]').forEach((chk) => {
    chk.checked = appState[chk.dataset.homeToggle] !== false;
  });
  fitIslandHeight();
}
document.querySelectorAll('[data-home-toggle]').forEach((chk) =>
  chk.addEventListener('change', async () => {
    appState = await api.updateState({ [chk.dataset.homeToggle]: chk.checked });
    applyHomeCards();
  })
);

// Play/pause buttons show what a click will do
const PLAY_PATH = 'M8 5.5v13l11-6.5z';
const PAUSE_PATH = 'M7 5.5h3.6v13H7zM13.4 5.5H17v13h-3.6z';
let shownPlaying = null;
function renderPlayButtons(playing) {
  if (playing === shownPlaying) return;
  shownPlaying = playing;
  document.querySelectorAll('.play-icon').forEach((path) => path.setAttribute('d', playing ? PAUSE_PATH : PLAY_PATH));
  document.querySelectorAll('.play-btn').forEach((btn) => (btn.title = playing ? 'Pausar' : 'Tocar'));
}

function formatTime(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

// Pill grows when it has a message (alert, agent, music) so the text is not cut
const SONG_INTRO_MS = 4500;
let introducedSong = '';
let introUntil = 0;
let pillSize = '';
function refreshPillSummary() {
  refreshPillContent();
  const text = `${pillTitle.textContent} ${pillSub.textContent}`.trim();
  const size = island.classList.contains('clock') && !island.classList.contains('playing') ? 'rest' : text.length > 22 ? 'wide' : 'normal';
  island.classList.toggle('wide', size === 'wide');
  if (size !== pillSize) {
    pillSize = size;
    api.setPillSize(size);
  }
}

// Line icons instead of emoji: they can take the colour of the cover
const CHAT_ICON = 'M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.6A7.5 7.5 0 1 1 20 11.5z';
const NOTICE_ICONS = {
  bell: 'M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15zM10 20.5h4',
  whatsapp: CHAT_ICON,
  discord: CHAT_ICON,
  teams: CHAT_ICON,
  slack: CHAT_ICON,
  mail: 'M4 6.5h16v11H4zM4.5 7l7.5 6 7.5-6',
  telegram: 'M20.5 4L3.5 11l6 2.5L12 20zM9.5 13.5L20.5 4',
  browser: 'M4 12a8 8 0 1 0 16 0a8 8 0 1 0-16 0zM4 12h16M12 4c-5 5-5 11 0 16c5-5 5-11 0-16z',
  music: 'M9 17.5V6l10-2v11.5M9 17.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0zM19 15.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0z',
  copy: 'M9 9h10v11H9zM15 9V4H5v11h4'
};
const pillIcon = document.getElementById('pill-icon');
function setPillIcon(name) {
  pillIcon.classList.toggle('hidden', !name);
  if (name) pillIcon.firstElementChild.setAttribute('d', NOTICE_ICONS[name] || NOTICE_ICONS.bell);
}

function refreshPillContent() {
  renderHome();
  island.classList.remove('clock', 'playing', 'notice');
  // While something plays, notices wear the colour of its cover
  island.classList.toggle('tuned', Boolean(currentMedia && currentMedia.title && currentMedia.isPlaying));
  setPillIcon(null);
  const count = pendingPermissions.length + unreadNotifs;
  pillBadge.textContent = String(count);
  pillBadge.classList.toggle('hidden', count === 0);
  pillBadge.classList.toggle('urgent', pendingPermissions.length > 0);

  if (count > 0 && pendingPermissions.length > 0) {
    setMood('alert');
    pillTitle.textContent = `${pendingPermissions[0].agent} pede permissão`;
    pillSub.textContent = pendingPermissions[0].command.slice(0, 200);
    eqBars.classList.add('hidden');
    return;
  }

  if (activeNotifBanner) {
    setMood('happy');
    island.classList.add('notice');
    setPillIcon(activeNotifBanner.category || 'bell');
    const nTitle = activeNotifBanner.title && activeNotifBanner.title !== activeNotifBanner.app ? ` • ${activeNotifBanner.title}` : '';
    const hide = appState.notifHideContent === true;
    pillTitle.textContent = `${activeNotifBanner.app}${hide ? '' : nTitle}`;
    pillSub.textContent = (!hide && activeNotifBanner.body) || 'Nova notificação';
    eqBars.classList.add('hidden');
    return;
  }

  if (activeMicroBanner) {
    setMood(activeMicroBanner.mood || 'focus');
    island.classList.toggle('notice', activeMicroBanner.mood !== 'alert');
    setPillIcon(activeMicroBanner.icon);
    pillTitle.textContent = activeMicroBanner.title;
    pillSub.textContent = activeMicroBanner.sub || '';
    eqBars.classList.add('hidden');
    return;
  }

  if (activeGreeting) {
    setMood('happy');
    pillTitle.textContent = activeGreeting.title;
    pillSub.textContent = activeGreeting.sub;
    eqBars.classList.add('hidden');
    return;
  }

  if (voiceListening) {
    setMood('voice');
    pillTitle.textContent = 'Ouvindo você...';
    pillSub.textContent = 'Fale agora (pt-BR)';
    eqBars.classList.add('hidden');
    return;
  }

  if (focusRunning) {
    setMood('focus');
    pillTitle.textContent = formatTime(focusSeconds);
    pillSub.textContent = focusKind;
    eqBars.classList.add('hidden');
    return;
  }

  if (stopwatchStart) {
    setMood('focus');
    pillTitle.textContent = formatTime(Math.floor((Date.now() - stopwatchStart) / 1000));
    pillSub.textContent = 'cronômetro';
    eqBars.classList.add('hidden');
    return;
  }

  if (currentMedia && currentMedia.title && currentMedia.isPlaying) {
    setMood('music');
    eqBars.classList.remove('hidden');
    // A new song introduces itself, then the clock comes back between the cover and the bars
    const song = `${currentMedia.title}|${currentMedia.artist}`;
    if (song !== introducedSong) {
      introducedSong = song;
      introUntil = Date.now() + SONG_INTRO_MS;
      setTimeout(refreshPillSummary, SONG_INTRO_MS + 50);
    }
    if (Date.now() < introUntil) {
      pillTitle.textContent = currentMedia.title;
      pillSub.textContent = currentMedia.artist || currentMedia.source || 'Tocando';
      return;
    }
    island.classList.add('clock', 'playing');
    pillTitle.textContent = '';
    pillSub.textContent = '';
    return;
  }

  setMood('idle');
  eqBars.classList.add('hidden');
  // Idle: just the time, like a clock living in the notch
  island.classList.add('clock');
  pillTitle.textContent = '';
  pillSub.textContent = '';
}

// --- Clock: rolling digits, shared by the resting notch, the open header and the home page ---
function rollDigits(node, text) {
  if (node.dataset.text === text) return;
  const before = node.dataset.text || '';
  node.dataset.text = text;
  if (node.children.length !== text.length) {
    node.replaceChildren(...[...text].map((ch) => {
      const cell = document.createElement('span');
      cell.className = ch === ':' ? 'digit colon' : 'digit';
      cell.textContent = ch;
      return cell;
    }));
    return;
  }
  [...text].forEach((ch, i) => {
    if (ch === before[i]) return;
    const cell = node.children[i];
    cell.textContent = ch;
    cell.classList.remove('roll');
    void cell.offsetWidth; // restarts the animation
    cell.classList.add('roll');
  });
}

const clockNodes = ['rest-clock', 'head-clock', 'home-clock'].map((id) => document.getElementById(id));
const dateText = (options) => new Date().toLocaleDateString('pt-BR', options).replace(/\./g, '');
function tickClock() {
  const now = new Date();
  const time = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  clockNodes.forEach((node) => rollDigits(node, time));
  const short = dateText({ weekday: 'short', day: 'numeric', month: 'short' }).replace(/ de /g, ' ');
  document.getElementById('head-date').textContent = short;
  document.getElementById('home-weekday').textContent = dateText({ weekday: 'short' });
  document.getElementById('home-date').textContent = dateText({ day: 'numeric', month: 'short' }).replace(' de ', ' ');
  // Wake up right after the minute turns, so the clock is never late
  setTimeout(tickClock, 60000 - (Date.now() % 60000) + 20);
}
tickClock();

// After resting for a while the clock fades and the cat peeks out for a moment
const PEEK_EVERY_MS = 24000;
const PEEK_FOR_MS = 5200;
const PEEK_IDLE_S = 60; // while the computer is in use, the cat popping up looks like an alert
async function peekCat() {
  if (await api.getIdleSeconds() < PEEK_IDLE_S) return;
  if (!island.classList.contains('clock') || island.classList.contains('playing') || !island.classList.contains('collapsed') || island.matches(':hover')) return;
  island.classList.add('cat-peek');
  setTimeout(() => island.classList.remove('cat-peek'), PEEK_FOR_MS);
}
setInterval(peekCat, PEEK_EVERY_MS);
pillBar.addEventListener('mouseenter', () => island.classList.remove('cat-peek'));

// --- Home dashboard + tab dots ---
function renderHome() {
  const track = document.getElementById('home-track');
  if (!track) return;
  const playing = currentMedia && currentMedia.title;
  track.textContent = playing ? currentMedia.title : 'Nada tocando';
  document.getElementById('home-artist').textContent = playing
    ? currentMedia.artist || currentMedia.source || ''
    : 'Spotify, YouTube ou Apple Music';
  document.getElementById('record').classList.toggle('spinning', Boolean(playing && currentMedia.isPlaying));

  const waiting = pendingPermissions.length;
  document.getElementById('tab-dot-agents').classList.toggle('hidden', waiting === 0);
  document.getElementById('tab-dot-notifs').classList.toggle('hidden', unreadNotifs === 0);
}

// --- Organic Tiggo blinking & subtle cursor-following eyes ---
function scheduleBlink() {
  const delay = 2600 + Math.random() * 3400;
  setTimeout(() => {
    eyesNormal.classList.add('blinking');
    setTimeout(() => {
      eyesNormal.classList.remove('blinking');
      scheduleBlink();
    }, 130);
  }, delay);
}
scheduleBlink();

window.addEventListener('mousemove', (e) => {
  if (!expanded) return;
  const rect = island.getBoundingClientRect();
  const dx = Math.max(-1.6, Math.min(1.6, ((e.clientX - (rect.left + 26)) / rect.width) * 3));
  const dy = Math.max(-1.2, Math.min(1.2, ((e.clientY - (rect.top + 22)) / rect.height) * 2.4));
  eyesNormal.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px)`;
});

// --- Pill & Navigation events ---
// Opening the island jumps straight to what is waiting: agent request first, then new alerts
function jumpToWaiting() {
  if (pendingPermissions.length > 0) {
    if (activeTab !== 'agents') tabBeforeAgent = activeTab;
    switchTab('agents');
  } else if (unreadNotifs > 0) switchTab('notifs');
}
/** Goes to the app a notice came from; when there is none to open, says why. */
async function openNotice(item) {
  activeNotifBanner = null;
  clearTimeout(notifBannerTimer);
  const res = await api.openNotification(item.id);
  if (res.ok) unreadNotifs = Math.max(0, unreadNotifs - 1);
  await endBanner();
  if (res.ok) return;
  switchTab('notifs');
  if (!expanded) await setExpanded(true);
  showToast(res.error, 5000);
}
function toggleFromPill() {
  // A notice on the notch: the click is for it
  if (!expanded && activeNotifBanner && pendingPermissions.length === 0) {
    openNotice(activeNotifBanner);
    return;
  }
  if (!expanded) jumpToWaiting();
  setExpanded(!expanded);
}
pillBar.addEventListener('click', toggleFromPill);
pillBar.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    toggleFromPill();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && expanded) setExpanded(false);
});

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

// Mouse wheel on header / pill switches modules (and scroll-down expands collapsed pill)
function handleTabWheel(e) {
  if (Math.abs(e.deltaY) < 4) return;
  const now = Date.now();
  if (now - lastWheelSwitch < 160) return;
  lastWheelSwitch = now;
  e.preventDefault();
  if (!expanded) {
    if (e.deltaY > 0) setExpanded(true);
    return;
  }
  stepTab(e.deltaY > 0 ? 1 : -1);
}
document.querySelector('.tabs').addEventListener('wheel', handleTabWheel, { passive: false });
function stepTab(step) {
  switchTab(TAB_ORDER[(TAB_ORDER.indexOf(activeTab) + step + TAB_ORDER.length) % TAB_ORDER.length]);
}
document.getElementById('page-prev').addEventListener('click', () => stepTab(-1));
document.getElementById('page-next').addEventListener('click', () => stepTab(1));
const QUICK_TABS = { 'quick-chat': 'chat', 'quick-focus': 'focus', 'quick-agents': 'agents', 'quick-notifs': 'notifs', 'quick-shelf': 'tools', 'btn-settings': 'settings', 'home-clock-card': 'day' };
Object.entries(QUICK_TABS).forEach(([id, tab]) => document.getElementById(id).addEventListener('click', () => switchTab(tab)));
pillBar.addEventListener('wheel', handleTabWheel, { passive: false });

/** A message ended. The notch shrinks first, so it is never left out showing nothing. */
async function endBanner() {
  if (!activeNotifBanner && !activeMicroBanner) await api.alertOver();
  refreshPillSummary();
}

function showMicroBanner(title, sub = '', mood = 'focus', durationMs = 2400, icon = null) {
  activeMicroBanner = { title, sub, mood, icon };
  clearTimeout(microBannerTimer);
  microBannerTimer = setTimeout(() => {
    activeMicroBanner = null;
    endBanner();
  }, durationMs);
  refreshPillSummary();
}

function renderHardwareDots(status) {
  const battery = document.getElementById('head-battery');
  const pct = status && status.hasBattery ? status.batteryPct : null;
  battery.classList.toggle('hidden', typeof pct !== 'number');
  battery.classList.toggle('charging', Boolean(status && status.charging));
  battery.classList.toggle('low', typeof pct === 'number' && pct <= 20);
  battery.style.setProperty('--pct', `${pct || 0}%`);
  battery.title = `Bateria ${pct}%`;
  const enabled = appState.hardwareIndicators !== false;
  const showCam = enabled && Boolean(status && status.camActive);
  const showMic = enabled && Boolean(status && status.micActive);
  if (camDot) {
    camDot.classList.toggle('hidden', !showCam);
    camDot.title = status && status.camApp ? `Câmera em uso · ${status.camApp}` : 'Câmera em uso';
  }
  if (micDot) {
    micDot.classList.toggle('hidden', !showMic);
    micDot.title = status && status.micApp ? `Microfone em uso · ${status.micApp}` : 'Microfone em uso';
  }
}

document.getElementById('btn-collapse').addEventListener('click', () => setExpanded(false));
document.getElementById('btn-quit').addEventListener('click', () => api.quitApp());
document.getElementById('btn-pin').addEventListener('click', async () => {
  pinned = !pinned;
  const btn = document.getElementById('btn-pin');
  btn.classList.toggle('pinned', pinned);
  btn.title = pinned ? 'Desafixar' : 'Fixar aberta';
  await api.setPinned(pinned);
  showToast(pinned ? 'Ilha fixada (não recolhe ao clicar fora).' : 'Auto-recolher ativado.');
});

// --- TAB 0: NOTIFICATIONS (WhatsApp, Email, Apps) ---
function notifIcon(category) {
  const map = {
    whatsapp: '💬',
    mail: '📧',
    telegram: '✈️',
    discord: '🎮',
    teams: '💼',
    slack: '💬',
    browser: '🌐',
    music: '🎵'
  };
  return map[category] || '🔔';
}

function renderNotifications() {
  const list = document.getElementById('notif-list');
  const empty = document.getElementById('notif-empty');
  list.innerHTML = '';

  if (notifications.length === 0) {
    empty.classList.remove('hidden');
  } else {
    empty.classList.add('hidden');
    notifications.slice(0, 20).forEach((n) => {
      const card = document.createElement('div');
      card.className = `notif-card ${String(n.category || '').replace(/[^a-z]/gi, '')}`;
      card.innerHTML = `
        <div class="notif-head">
          <span class="notif-app">${notifIcon(n.category)} ${esc(n.app)}${n.remote ? ' (LAN)' : ''}</span>
          <button class="link-btn" title="Silenciar notificações deste app">Silenciar</button>
        </div>
        <div class="notif-title"></div>
        <div class="notif-body"></div>
      `;
      card.querySelector('.notif-title').textContent = n.title || '';
      card.querySelector('.notif-body').textContent = n.body || '';
      const openTitle = n.remote ? '' : `Abrir ${n.app}`;
      card.title = openTitle;
      card.classList.toggle('opens', !n.remote);
      if (appState.notifHideContent === true) {
        card.classList.add('masked');
        card.title = 'Clique para ver';
      }
      card.addEventListener('click', () => {
        if (card.classList.contains('masked')) {
          card.classList.remove('masked');
          card.title = openTitle;
        } else if (!n.remote) openNotice(n);
      });
      card.querySelector('button').addEventListener('click', async (e) => {
        e.stopPropagation();
        appState = await api.toggleMuteApp(n.app);
        notifications = notifications.filter((x) => x.app !== n.app);
        renderNotifications();
        showToast(`${n.app} silenciado no Tiggo.`);
      });
      list.appendChild(card);
    });
  }
  refreshPillSummary();
}

document.getElementById('btn-notif-sim').addEventListener('click', () => api.simulateNotification());
document.getElementById('btn-notif-clear').addEventListener('click', async () => {
  await api.clearNotifications();
  notifications = [];
  unreadNotifs = 0;
  activeNotifBanner = null;
  renderNotifications();
});
document.getElementById('chk-notif-mirror').addEventListener('change', async (e) => {
  appState = await api.updateState({ mirrorNotificationsLan: e.target.checked });
});
document.getElementById('chk-clip-preview').addEventListener('change', async (e) => {
  appState = await api.updateState({ clipboardPreview: e.target.checked });
});
document.getElementById('chk-hw-indicators').addEventListener('change', async (e) => {
  appState = await api.updateState({ hardwareIndicators: e.target.checked });
  if (!e.target.checked) {
    renderHardwareDots(null);
  } else {
    renderHardwareDots(await api.getHardwareStatus());
  }
});
document.getElementById('chk-autohide').addEventListener('change', async (e) => {
  appState = await api.setAutoHide(e.target.checked);
  showToast(
    e.target.checked
      ? 'Auto-ocultar ativado! Passe o mouse no topo pra chamar o Tiggo.'
      : 'Tiggo sempre visível no topo.'
  );
});

document.getElementById('chk-autostart').addEventListener('change', async (e) => {
  const res = await api.setAutoStart(e.target.checked);
  showToast(res.ok ? (e.target.checked ? 'Tiggo iniciará com o sistema!' : 'Inicialização automática desativada.') : `Erro: ${res.error}`);
});
document.getElementById('btn-shortcut').addEventListener('click', async () => {
  const res = await api.createDesktopShortcut();
  showToast(res.ok ? 'Atalho "Tiggo" criado na Área de Trabalho!' : `Erro: ${res.error}`);
});

document.querySelectorAll('.coat-dot').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const coat = btn.dataset.coat;
    applyCoat(coat);
    appState = await api.updateState({ tiggoCoat: coat });
    setMood('happy', 1200);
  });
});

document.getElementById('chk-notif-sound').addEventListener('change', async (e) => {
  appState = await api.updateState({ notifSound: e.target.checked });
  if (e.target.checked) playNotifChime();
});

document.getElementById('chk-auto-clip').addEventListener('change', async (e) => {
  appState = await api.updateState({ autoSyncClipboard: e.target.checked });
  showToast(e.target.checked ? 'Sync automático de clipboard ativado!' : 'Sync automático de clipboard desativado.');
});

document.getElementById('btn-clip-clear').addEventListener('click', async () => {
  clipboardHistory = await api.clearClipboardHistory();
  renderClipboardHistory();
  showToast('Histórico de clipboard limpo.');
});

// --- TAB 1: AGENTS ---
// Characters that hide or reorder text are written out, so what is read is what runs
const visibleText = (s) =>
  String(s || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, (c) =>
    c === '\r' ? '' : `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);

/** A command that doesn't fit says so; a very long one is only approved after being scrolled to the end. */
function guardLongCommand(card, req) {
  const cmd = card.querySelector('.perm-cmd');
  const more = card.querySelector('.perm-more');
  const allow = card.querySelector('.allow');
  if (cmd.clientHeight === 0) return; // not on screen yet: called again when the tab opens
  const atEnd = () => cmd.scrollTop + cmd.clientHeight >= cmd.scrollHeight - 4;
  if (atEnd()) {
    more.classList.add('hidden');
    allow.disabled = false;
    return;
  }
  const long = req.command.length > 2000;
  more.textContent = long
    ? `Comando longo (${req.command.length.toLocaleString('pt-BR')} caracteres). Role até o fim para poder permitir.`
    : 'O comando continua. Role para ver tudo.';
  more.classList.remove('hidden');
  if (long && !req.readToEnd) allow.disabled = true;
  cmd.onscroll = () => {
    if (!atEnd()) return;
    req.readToEnd = true;
    allow.disabled = false;
    more.classList.add('hidden');
  };
}

function renderPermissions() {
  const list = document.getElementById('permission-list');
  const empty = document.getElementById('agents-empty');
  list.innerHTML = '';

  if (pendingPermissions.length === 0) {
    empty.classList.remove('hidden');
  } else {
    empty.classList.add('hidden');
    pendingPermissions.forEach((req) => {
      const card = document.createElement('div');
      card.className = 'perm-card';
      card.innerHTML = `
        <div class="perm-head">
          <span>${esc(req.agent)} • ${esc(req.project)}</span>
          <span>${req.remote ? 'Via LAN (' + esc(req.originDevice) + ')' : 'Local'}</span>
        </div>
        <div class="perm-cmd" tabindex="0"></div>
        <div class="perm-more hidden"></div>
        <div class="btn-row">
          <button class="btn allow" data-id="${esc(req.id)}" data-act="allow">Permitir</button>
          <button class="btn deny" data-id="${esc(req.id)}" data-act="deny">Negar</button>
        </div>
      `;
      card.querySelector('.perm-cmd').textContent = visibleText(req.command);
      if (req.command.length > 2000 && !req.readToEnd) card.querySelector('.allow').disabled = true;
      card.querySelectorAll('button').forEach((b) => {
        b.addEventListener('click', async () => {
          await api.resolvePermission(b.dataset.id, b.dataset.act);
          setMood('happy', 1400);
          // Answered everything: back to the small pill
          if (pendingPermissions.every((p) => p.id === b.dataset.id)) setExpanded(false);
        });
      });
      list.appendChild(card);
      new ResizeObserver(() => guardLongCommand(card, req)).observe(card.querySelector('.perm-cmd'));
    });
  }
  refreshPillSummary();
}

document.getElementById('btn-sim-agent').addEventListener('click', () => api.simulatePermission());
document.getElementById('btn-copy-hook').addEventListener('click', async () => {
  const agent = document.getElementById('sel-hook-agent').value;
  const { snippet, file } = await api.getHookSnippet(agent);
  await api.copyText(snippet);
  showToast(`Hook copiado! Cole em ${file} (junte com o que já existir).`, 5000);
  setMood('happy', 1500);
});

// --- TAB 2: MEDIA ---
async function pollMedia() {
  try {
    const info = await api.getNowPlaying();
    currentMedia = info;
    const trackEl = document.getElementById('media-track');
    const artistEl = document.getElementById('media-artist');
    if (info && info.title) {
      trackEl.textContent = info.title;
      artistEl.textContent = info.artist || info.source || 'Mídia ativa';
    } else {
      trackEl.textContent = 'Nada tocando agora';
      artistEl.textContent = 'Spotify, YouTube ou Apple Music';
    }
    renderPlayButtons(Boolean(info && info.title && info.isPlaying));
    onMediaInfo(info);
    refreshPillSummary();
  } catch {}
}

// Flip the icon right away; the next media poll confirms the real state
function mediaControl(action) {
  if (action === 'playpause') renderPlayButtons(!shownPlaying);
  api.mediaControl(action);
}
document.querySelectorAll('[data-media]').forEach((b) =>
  b.addEventListener('click', () => mediaControl(b.dataset.media))
);

document.getElementById('btn-media-prev').addEventListener('click', () => api.mediaControl('prev'));
document.getElementById('btn-media-play').addEventListener('click', () => mediaControl('playpause'));
document.getElementById('btn-media-next').addEventListener('click', () => api.mediaControl('next'));

// --- TAB 3: FOCUS & WATER ---
function renderFocusAndWater() {
  document.getElementById('focus-timer').textContent = formatTime(focusSeconds);
  document.getElementById('focus-label').textContent = focusKind === 'pausa' ? 'Pausa' : 'Foco';
  // One block = 5 minutes; the block being used up fades out
  document.querySelectorAll('#focus-bar button').forEach((block, i) => {
    block.style.setProperty('--on', String(Math.max(0, Math.min(1, focusSeconds / 300 - i))));
  });
  document.getElementById('sel-break').value = String(appState.breakMinutes || 5);
  document.getElementById('quick-focus-text').textContent = focusRunning ? formatTime(focusSeconds) : '';
  document.getElementById('quick-focus').classList.toggle('on', focusRunning);
  document.getElementById('quick-water-text').textContent = `${appState.waterToday || 0}/${appState.waterGoal || 8}`;
  const dots = document.getElementById('water-dots');
  if (dots) {
    const goal = appState.waterGoal || 8;
    const done = appState.waterToday || 0;
    dots.innerHTML = '';
    for (let i = 0; i < goal; i++) {
      const d = document.createElement('i');
      if (i < done) d.className = 'on';
      dots.appendChild(d);
    }
  }
  document.getElementById('btn-focus-reset').classList.toggle('hidden', !focusRunning && focusSeconds === focusTotal);
  document.getElementById('btn-focus-toggle').textContent = focusRunning ? 'Pausar' : 'Iniciar';
  document.getElementById('water-today').textContent = String(appState.waterToday || 0);
  document.getElementById('water-goal').textContent = String(appState.waterGoal || 8);
  document.getElementById('chk-water-reminder').checked = appState.waterEnabled !== false;
  document.getElementById('inp-water-min').value = String(appState.waterIntervalMin || 45);
}

// Counts against the clock, so a sleeping computer doesn't stretch the timer
function startFocus(kind = focusKind, minutes = null) {
  clearInterval(focusInterval);
  if (minutes || kind !== focusKind) {
    focusKind = kind;
    focusTotal = (minutes || (kind === 'pausa' ? appState.breakMinutes || 5 : appState.focusMinutes || 25)) * 60;
    focusSeconds = focusTotal;
  }
  focusEndsAt = Date.now() + focusSeconds * 1000;
  focusRunning = true;
  focusInterval = setInterval(() => {
    focusSeconds = Math.max(0, Math.round((focusEndsAt - Date.now()) / 1000));
    if (focusSeconds === 0) finishFocus();
    renderFocusAndWater();
    refreshPillSummary();
  }, 1000);
  renderFocusAndWater();
  refreshPillSummary();
}

function resetFocus() {
  clearInterval(focusInterval);
  focusRunning = false;
  focusKind = 'foco';
  focusTotal = focusSeconds = (appState.focusMinutes || 25) * 60;
  renderFocusAndWater();
  refreshPillSummary();
}

function finishFocus() {
  const ended = focusKind;
  resetFocus();
  playNotifChime();
  if (ended === 'foco') {
    showSign({
      text: 'Hora da pausa!',
      mood: 'happy',
      actions: [{ label: `Pausa de ${appState.breakMinutes || 5} min`, primary: true, run: () => startFocus('pausa') }, { label: 'Agora não' }]
    });
  } else {
    showSign({ text: 'Pausa encerrada. Bora voltar?', mood: 'happy', actions: [{ label: 'Voltar ao foco', primary: true, run: () => startFocus('foco') }, { label: 'Agora não' }] });
  }
}

document.getElementById('btn-focus-toggle').addEventListener('click', () => {
  if (!focusRunning) {
    startFocus();
    return;
  }
  clearInterval(focusInterval);
  focusRunning = false;
  renderFocusAndWater();
  refreshPillSummary();
});
document.getElementById('btn-focus-reset').addEventListener('click', resetFocus);

const focusBar = document.getElementById('focus-bar');
for (let i = 1; i <= 12; i++) {
  const block = document.createElement('button');
  block.title = `${i * 5} minutos`;
  block.setAttribute('aria-label', block.title);
  block.addEventListener('click', async () => {
    if (focusRunning) return showToast('Pause ou zere para mudar o tempo.');
    appState = await api.updateState({ focusMinutes: i * 5 });
    resetFocus();
  });
  focusBar.appendChild(block);
}
document.getElementById('sel-break').addEventListener('change', async (e) => {
  appState = await api.updateState({ breakMinutes: Number(e.target.value) });
});

async function drinkWater() {
  appState = await api.incrementWater(1);
  renderFocusAndWater();
  setMood('water', 1600);
}

async function drinkFromButton() {
  appState = await api.incrementWater(1);
  renderFocusAndWater();
  setMood('water', 1600);
  showToast(`Boa! ${appState.waterToday}/${appState.waterGoal} copos hoje.`);
}
document.getElementById('btn-water-add').addEventListener('click', drinkFromButton);
document.getElementById('quick-water').addEventListener('click', drinkFromButton);

document.getElementById('btn-water-sub').addEventListener('click', async () => {
  appState = await api.incrementWater(-1);
  renderFocusAndWater();
});

function setupWaterReminder() {
  clearInterval(waterInterval);
  if (appState.waterEnabled === false) return;
  const mins = Math.max(5, Number(appState.waterIntervalMin || 45));
  waterInterval = setInterval(() => {
    if (isQuiet()) return;
    showSign({
      key: 'water',
      text: `Hora de beber água (${appState.waterToday || 0} de ${appState.waterGoal || 8})`,
      mood: 'water',
      ttl: 40000,
      actions: [{ label: 'Bebi', primary: true, run: drinkWater }, { label: 'Depois' }]
    });
  }, mins * 60 * 1000);
}

document.getElementById('chk-water-reminder').addEventListener('change', async (e) => {
  appState = await api.updateState({ waterEnabled: e.target.checked });
  setupWaterReminder();
});
document.getElementById('inp-water-min').addEventListener('change', async (e) => {
  const val = Math.max(5, Math.min(180, Number(e.target.value) || 45));
  appState = await api.updateState({ waterIntervalMin: val });
  setupWaterReminder();
});

// --- TAB 4: VOICE DICTATION ---
function toggleVoice() {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const btn = document.getElementById('btn-voice-rec');
  const statusEl = document.getElementById('voice-status');
  const outEl = document.getElementById('voice-output');

  if (!SpeechRec) {
    statusEl.textContent = 'Reconhecimento de voz não suportado neste ambiente.';
    return;
  }

  if (voiceListening && recognition) {
    recognition.stop();
    return;
  }

  recognition = new SpeechRec();
  recognition.lang = appState.voiceLang || 'pt-BR';
  recognition.continuous = true;
  recognition.interimResults = true;

  let finalText = outEl.value ? outEl.value + ' ' : '';

  recognition.onstart = () => {
    voiceListening = true;
    document.getElementById('voice-btn-label').textContent = 'Parar';
    statusEl.textContent = 'Ouvindo... fale normalmente.';
    refreshPillSummary();
  };

  recognition.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const chunk = event.results[i][0].transcript;
      if (event.results[i].isFinal) finalText += chunk + ' ';
      else interim += chunk;
    }
    outEl.value = (finalText + interim).trim();
  };

  recognition.onerror = (ev) => {
    statusEl.textContent = `Erro de microfone/voz: ${ev.error}`;
  };

  recognition.onend = () => {
    voiceListening = false;
    document.getElementById('voice-btn-label').textContent = 'Ditar';
    statusEl.textContent = 'Ditado pausado.';
    refreshPillSummary();
  };

  recognition.start();
}

document.getElementById('btn-voice-rec').addEventListener('click', toggleVoice);
document.getElementById('btn-voice-clear').addEventListener('click', () => {
  document.getElementById('voice-output').value = '';
});
document.getElementById('btn-voice-commit').addEventListener('click', async () => {
  const text = document.getElementById('voice-output').value.trim();
  if (!text) return;
  const autoPaste = document.getElementById('chk-voice-autopaste').checked;
  await api.copyAndPasteText(text, autoPaste);
  showToast(autoPaste ? 'Texto colado no app ativo!' : 'Texto copiado!');
  setMood('happy', 1200);
});

// --- TAB 5: FILE CONVERTER + LAN AIRDROP ---
function convertImageInCanvas(file, targetExt) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = targetExt === 'ico' ? Math.min(256, img.width) : img.width;
        canvas.height = targetExt === 'ico' ? Math.min(256, img.height) : img.height;
        const ctx = canvas.getContext('2d');
        if (targetExt === 'jpg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const mime =
          targetExt === 'jpg'
            ? 'image/jpeg'
            : targetExt === 'webp'
            ? 'image/webp'
            : 'image/png';
        resolve(canvas.toDataURL(mime, 0.92));
      };
      img.onerror = () => reject(new Error('Não foi possível decodificar a imagem.'));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error('Erro lendo arquivo.'));
    reader.readAsDataURL(file);
  });
}

function handleDroppedFile(file) {
  if (!file) return;
  const filePath = api.getFilePath(file);
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  selectedFile = { file, filePath, name: file.name, ext, size: file.size };

  const actionsEl = document.getElementById('file-actions');
  const nameEl = document.getElementById('selected-file-name');
  const metaEl = document.getElementById('selected-file-meta');
  const convRow = document.getElementById('convert-buttons');
  const lanRow = document.getElementById('lan-send-row');

  actionsEl.classList.remove('hidden');
  nameEl.textContent = file.name;
  metaEl.textContent = `${(file.size / 1024).toFixed(1)} KB`;
  convRow.innerHTML = '';
  lanRow.innerHTML = '';

  const isImg = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'svg'].includes(ext);
  const isData = ['csv', 'json', 'txt', 'md'].includes(ext);

  if (isImg) {
    ['png', 'jpg', 'webp', 'ico'].forEach((fmt) => {
      const b = document.createElement('button');
      b.className = 'btn primary sm';
      b.textContent = `→ .${fmt.toUpperCase()}`;
      b.addEventListener('click', async () => {
        try {
          const dataUrl = await convertImageInCanvas(file, fmt);
          const res = await api.saveImageConverted(filePath, fmt, dataUrl);
          showToast(`Convertido para .${fmt.toUpperCase()}!`);
          setMood('happy', 1500);
          renderFileHistory(res.outPath);
        } catch (err) {
          showToast(`Erro: ${err.message}`);
        }
      });
      convRow.appendChild(b);
    });
  } else if (isData) {
    const targets = ext === 'csv' ? ['json', 'md', 'txt'] : ext === 'json' ? ['csv', 'md', 'txt'] : ['txt', 'md'];
    targets.forEach((fmt) => {
      const b = document.createElement('button');
      b.className = 'btn primary sm';
      b.textContent = `→ .${fmt.toUpperCase()}`;
      b.addEventListener('click', async () => {
        try {
          const res = await api.convertDataFile(filePath, fmt);
          showToast(`Salvo em ${res.outPath.split(/[\\/]/).pop()}`);
          setMood('happy', 1500);
          renderFileHistory(res.outPath);
        } catch (err) {
          showToast(`Erro: ${err.message}`);
        }
      });
      convRow.appendChild(b);
    });
  } else {
    convRow.innerHTML = '<span class="muted">Sem conversão local para este tipo — mas você pode enviar via LAN Drop!</span>';
  }

  // LAN AirDrop buttons to connected Mac / Windows peers
  if (peerSnapshot.connected && peerSnapshot.connected.length > 0) {
    lanRow.classList.remove('hidden');
    peerSnapshot.connected.forEach((p) => {
      const b = document.createElement('button');
      b.className = 'btn ghost sm';
      b.textContent = `📡 Enviar para ${p.deviceName}`;
      b.addEventListener('click', async () => {
        try {
          await api.sendFileToPeer(p.id, filePath);
          showToast(`Enviado para ${p.deviceName}!`);
          setMood('happy', 1600);
        } catch (err) {
          showToast(`Falha no envio: ${err.message}`);
        }
      });
      lanRow.appendChild(b);
    });
  } else {
    lanRow.classList.add('hidden');
  }
  fitIslandHeight();
}

async function renderFileHistory(latestPath = null) {
  appState = await api.getState();
  const list = document.getElementById('file-history');
  const items = appState.conversions || [];
  list.innerHTML = '';
  items.slice(0, 4).forEach((item) => {
    const row = document.createElement('div');
    row.className = 'history-item';
    row.innerHTML = `<span>${esc(item.input)} → <strong>${esc(item.output)}</strong></span>`;
    const btn = document.createElement('button');
    btn.className = 'link-btn';
    btn.textContent = 'Abrir pasta';
    btn.addEventListener('click', () => api.revealFile(item.outPath));
    row.appendChild(btn);
    list.appendChild(row);
  });
  if (latestPath) {
    // Highlighted via toast
  }
}

// Global drag & drop onto island (auto-expands even when collapsed!)
let dragCounter = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  if (draggingFromShelf) return;
  dragCounter++;
  island.classList.add('drag-active');
  document.getElementById('dropzone').classList.add('over');
  if (!expanded) {
    setExpanded(true);
    switchTab('files');
  }
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', () => {
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) {
    island.classList.remove('drag-active');
    document.getElementById('dropzone').classList.remove('over');
  }
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragCounter = 0;
  island.classList.remove('drag-active');
  document.getElementById('dropzone').classList.remove('over');
  if (draggingFromShelf) return; // dropped back on Tiggo: nothing to do
  switchTab('files');
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) addFilesToShelf(files);
  if (files.length === 1) handleDroppedFile(files[0]);
});

// --- TAB 6: LAN SYNC (WINDOWS <-> MAC) ---
function renderLanPeers() {
  const self = peerSnapshot.self || {};
  document.getElementById('lan-self-name').textContent = `${self.deviceName || 'Dispositivo'} (${self.platform || ''})`;
  const ips = (self.ips || []).join(', ') || 'Sem rede local';
  document.getElementById('lan-self-ip').textContent = `IP: ${ips}`;

  const on = Boolean(peerSnapshot.enabled);
  document.getElementById('chk-lan').checked = on;
  document.getElementById('lan-area').classList.toggle('hidden', !on);
  document.getElementById('lan-note').textContent = on
    ? peerSnapshot.error || 'Ligado. O que passa entre os computadores vai criptografado.'
    : 'Desligado. Ligue nos dois para dividir avisos, pedidos dos agentes e arquivos.';
  const { pairing } = peerSnapshot;
  const codeEl = document.getElementById('pair-code');
  codeEl.classList.toggle('hidden', !pairing);
  codeEl.textContent = pairing ? pairing.code : '';
  document.getElementById('pair-note').textContent = pairing
    ? 'Digite no outro computador. Vale uma vez, por 10 minutos.'
    : 'Para conectar, mostre um código aqui e digite no outro computador.';
  document.getElementById('btn-pair-code').textContent = pairing ? 'Gerar outro' : 'Mostrar código';

  const connectedCount = peerSnapshot.connected?.length || 0;
  lanDot.classList.toggle('online', connectedCount > 0);

  const list = document.getElementById('lan-peers-list');
  list.replaceChildren();
  const addCard = (title, meta, buttons) => {
    const card = document.createElement('div');
    card.className = 'peer-card';
    card.innerHTML = '<div><div class="peer-title"></div><div class="peer-meta"></div></div><div class="btn-row"></div>';
    card.querySelector('.peer-title').textContent = title;
    card.querySelector('.peer-meta').textContent = meta;
    buttons.forEach(([label, kind, run]) => {
      const b = document.createElement('button');
      b.className = `btn ${kind} sm`;
      b.textContent = label;
      b.addEventListener('click', run);
      card.querySelector('.btn-row').appendChild(b);
    });
    list.appendChild(card);
  };
  const forget = (id) => ['Esquecer', 'ghost', () => api.forgetPeer(id)];

  (peerSnapshot.connected || []).forEach((p) =>
    addCard(p.deviceName, `${p.platform} • ${p.address} • conectado`, [['Desconectar', 'ghost', () => api.disconnectPeer(p.id)], forget(p.id)]));
  const near = peerSnapshot.discovered || [];
  near.forEach((d) =>
    addCard(d.deviceName, `${d.platform} • ${d.address}${d.paired ? ' • já pareado' : ''}`, [
      ['Conectar', 'primary', () => connectPeer(d.address, d.paired)],
      ...(d.paired ? [forget(d.deviceId)] : [])
    ]));
  (peerSnapshot.paired || []).filter((p) => !near.some((d) => d.deviceId === p.id)).forEach((p) =>
    addCard(p.name, 'já pareado, fora da rede agora', [
      ...(p.address ? [['Conectar', 'primary', () => connectPeer(p.address, true)]] : []),
      forget(p.id)
    ]));

  if (!list.children.length) {
    list.innerHTML = '<div class="muted">Ligue esta opção no outro computador, na mesma rede, para ele aparecer aqui. Ou digite o IP acima.</div>';
  }
  refreshPillSummary();
}

async function connectPeer(address, paired = false) {
  const input = document.getElementById('inp-peer-code');
  const code = input.value.trim();
  if (!code && !paired) {
    input.focus();
    showToast('Clique em "Mostrar código" no outro computador e digite aqui.', 5000);
    return;
  }
  const res = await api.connectPeer(address, code);
  if (res.ok) {
    input.value = '';
    setMood('happy', 1500);
  }
  showToast(res.ok ? `Conectado a ${res.name}!` : res.error, res.ok ? 3200 : 7000);
}

document.getElementById('chk-lan').addEventListener('change', async (e) => {
  peerSnapshot = await api.setLanEnabled(e.target.checked);
  renderLanPeers();
});
document.getElementById('btn-pair-code').addEventListener('click', () => api.createPairCode());
document.getElementById('btn-peer-connect').addEventListener('click', () => {
  const addr = document.getElementById('inp-peer-addr').value.trim();
  if (addr) connectPeer(addr);
});

document.getElementById('btn-lan-clip').addEventListener('click', async () => {
  const res = await api.sendClipboardToPeers();
  showToast(res.count > 0 ? `Clipboard enviado para ${res.count} dispositivo(s)!` : 'Nenhum dispositivo conectado.');
});

document.getElementById('btn-lan-wave').addEventListener('click', async () => {
  const res = await api.sendWaveToPeers();
  if (res.count > 0) {
    setMood('happy', 1400);
    showToast('Oi enviado pro outro Tiggo! 👋');
  } else {
    showToast('Conecte seu Mac/PC primeiro.');
  }
});

// --- Updates (same model as Nuvra Dock) ---
function renderUpdate(st) {
  if (!st) return;
  const el = document.getElementById('update-text');
  let text = `Versão ${st.current}`;
  if (st.state === 'checking') text += ' · procurando...';
  else if (st.state === 'downloading') text += ` · baixando ${st.latest}...`;
  else if (st.state === 'installing') text += ` · instalando ${st.latest}...`;
  else if (st.error) text += ` · ${st.error}`;
  else if (st.available && !st.canInstall) text += ` · ${st.latest} disponível no GitHub`;
  else if (st.available) text += ` · ${st.latest} disponível`;
  else if (st.lastCheck) text += ' · em dia';
  el.textContent = text;
  el.title = st.url || '';
}
document.getElementById('chk-auto-update').addEventListener('change', async (e) => {
  appState = await api.updateState({ autoUpdate: e.target.checked });
});
document.getElementById('btn-update-check').addEventListener('click', async () => {
  renderUpdate(await api.checkForUpdate());
});
api.onEvent('update:status', renderUpdate);
api.onEvent('update:installing', ({ version }) => {
  activeGreeting = { title: '⬆️ Atualizando o Tiggo', sub: `versão ${version}, já volto` };
  clearTimeout(greetingTimer);
  refreshPillSummary();
});

// --- Subscribe to Main Process events ---
api.onEvent('agent:permission', (req) => {
  pendingPermissions = [req, ...pendingPermissions.filter((p) => p.id !== req.id)];
  if (activeTab !== 'agents') tabBeforeAgent = activeTab;
  switchTab('agents');
  // Window size comes from main (island:mode); don't fake "expanded" here
  renderPermissions();
});

api.onEvent('agent:permission-resolved', ({ id }) => {
  pendingPermissions = pendingPermissions.filter((p) => p.id !== id);
  if (pendingPermissions.length === 0 && tabBeforeAgent && activeTab === 'agents') {
    switchTab(tabBeforeAgent);
    tabBeforeAgent = null;
  }
  renderPermissions();
  fitIslandHeight(); // home cards just lost the request text: measure again
});

api.onEvent('lan:peers-updated', (snapshot) => {
  peerSnapshot = snapshot;
  renderLanPeers();
});

api.onEvent('lan:file-received', (info) => {
  switchTab('files');
  setMood('happy', 2500);
  if (expanded) showToast(`Arquivo recebido de ${info.from}: ${info.fileName} (em Downloads/TiggoDrop)`, 6000);
  else showMicroBanner(`Arquivo de ${info.from}`, info.fileName, 'happy', 4700);
});

api.onEvent('lan:remote-clipboard', (msg) => {
  setMood('happy', 1400);
  showToast(`Clipboard recebido de ${msg.from}!`);
});

api.onEvent('lan:remote-wave', (msg) => {
  setMood('happy', 2200);
  // The toast lives in the open island; closed, the notch itself has to say why it showed up
  if (expanded) showToast(`👋 ${msg.from} (${msg.platform}) mandou um oi!`);
  else showMicroBanner(`${msg.from} mandou um oi!`, '', 'happy', 4200);
});

api.onEvent('shortcut:voice', () => {
  switchTab('voice');
  toggleVoice();
});

api.onEvent('clipboard:updated', (history) => {
  clipboardHistory = Array.isArray(history) ? history : [];
  renderClipboardHistory();
});

api.onEvent('clipboard:preview', ({ text }) => {
  if (!text || appState.clipboardPreview === false) return;
  showMicroBanner('Copiado', text.slice(0, 56), 'happy', 2400, 'copy');
});

api.onEvent('hardware:status', (status) => {
  renderHardwareDots(status);
});

api.onEvent('system:micro-alert', ({ title, sub, kind }) => {
  if (!title || appState.hardwareIndicators === false) return;
  const mood = kind === 'battery' ? 'alert' : kind === 'power' ? 'music' : 'focus';
  showMicroBanner(title, sub || '', mood, kind === 'battery' ? 4200 : 2300);
});

function applyNotifAccess(info) {
  const needs = info && info.state === 'permission';
  const sub = document.getElementById('notif-empty-sub');
  const btn = document.getElementById('btn-notif-access');
  if (!sub || !btn) return;
  btn.classList.toggle('hidden', !needs);
  sub.textContent = needs
    ? 'No Mac, o Tiggo precisa de Acesso Total ao Disco para ler os avisos. Abra os Ajustes, ative o Tiggo e reabra o app.'
    : info && info.state === 'unreadable'
      ? 'O Tiggo não conseguiu ler os avisos do Windows neste computador.'
      : 'WhatsApp, e-mail, Discord, Telegram e outros avisos do sistema aparecem aqui e na ilha.';
}
document.getElementById('btn-notif-access').addEventListener('click', () => api.openNotifAccessSettings());
api.getNotifAccess().then(applyNotifAccess).catch(() => {});
api.onEvent('notif:access', applyNotifAccess);

api.onEvent('notif:seed', (items) => {
  notifications = Array.isArray(items) ? items : [];
  renderNotifications();
});

api.onEvent('notif:new', (item) => {
  notifications = [item, ...notifications.filter((x) => x.id !== item.id)].slice(0, 30);
  if (!expanded || activeTab !== 'notifs') {
    unreadNotifs += 1;
  }
  if (item.quiet) {
    renderNotifications();
    return;
  }
  activeNotifBanner = item;
  playNotifChime();
  clearTimeout(notifBannerTimer);
  notifBannerTimer = setTimeout(() => {
    activeNotifBanner = null;
    endBanner();
  }, NOTIF_MS[appState.notifDuration] || NOTIF_MS.normal);
  renderNotifications();
});

api.onEvent('game:state', (st) => {
  gaming = st.gaming;
  if (gaming) return;
  pollMedia();
  if (st.held > 0) showMicroBanner(st.held === 1 ? '1 aviso durante o jogo' : `${st.held} avisos durante o jogo`, '', 'happy', 6000, 'bell');
});

api.onEvent('island:mode', ({ mode, reason }) => {
  expanded = mode === 'expanded';
  island.classList.toggle('peek', mode === 'peek');
  island.classList.toggle('collapsed', mode === 'compact');
  island.classList.toggle('sign-mode', mode === 'sign');
  island.classList.toggle('hello-mode', mode === 'hello');
  if (mode === 'hello') writeHello();
  if (expanded && reason === 'hover-open') jumpToWaiting();
  onIslandMode(mode);
  if (mode === 'compact' && reason === 'hover' && !activeNotifBanner && pendingPermissions.length === 0 && appState.openMode === 'click') {
    triggerRandomGreeting();
  }
  if (expanded && activeTab === 'notifs') {
    unreadNotifs = 0;
    refreshPillSummary();
  }
});

api.onEvent('shortcut:toggle', ({ expanded: next, focusCommand }) => {
  if (focusCommand) focusCommandBox();
  expanded = Boolean(next);
  island.classList.toggle('collapsed', !expanded);
  if (expanded && activeTab === 'notifs') {
    unreadNotifs = 0;
    refreshPillSummary();
  }
});

// --- Bootstrap ---
async function init() {
  appState = await api.getState();
  focusTotal = focusSeconds = (appState.focusMinutes || 25) * 60;
  applyCoat(appState.tiggoCoat || 'white');
  applyMotion();
  document.getElementById('chk-autohide').checked = appState.autoHide !== false;
  document.getElementById('chk-autostart').checked = appState.launchAtLogin !== false;
  document.getElementById('chk-notif-mirror').checked = appState.mirrorNotificationsLan !== false;
  document.getElementById('chk-notif-sound').checked = appState.notifSound !== false;
  document.getElementById('chk-auto-clip').checked = Boolean(appState.autoSyncClipboard);
  document.getElementById('chk-clip-preview').checked = appState.clipboardPreview !== false;
  document.getElementById('chk-hw-indicators').checked = appState.hardwareIndicators !== false;
  notifications = await api.getNotifications();
  clipboardHistory = await api.getClipboardHistory();
  peerSnapshot = await api.getPeers();
  if (appState.hardwareIndicators !== false) {
    renderHardwareDots(await api.getHardwareStatus());
  }
  renderNotifications();
  renderClipboardHistory();
  renderPermissions();
  renderFocusAndWater();
  renderFileHistory();
  renderLanPeers();
  setupWaterReminder();
  await initDaily();
  applyHomeCards();
  document.getElementById('chk-auto-update').checked = appState.autoUpdate !== false;
  renderUpdate(await api.getUpdateStatus());
  pollMedia();
  setInterval(() => { if (!gaming) pollMedia(); }, 5000);
}
// init() is called at the end of daily.js, once both files are loaded
