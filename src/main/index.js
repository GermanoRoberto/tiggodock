const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  app,
  BrowserWindow,
  ipcMain,
  screen,
  Tray,
  Menu,
  nativeImage,
  globalShortcut,
  clipboard,
  shell,
  dialog,
  powerMonitor,
  safeStorage,
  systemPreferences
} = require('electron');

const { LocalStore, looksLikeSecret } = require('./store');
const { LanBridge } = require('./lan-bridge');
const {
  getNowPlaying,
  sendMediaKey,
  pasteToActiveApp,
  stripWindowsCaption,
  createDesktopShortcut,
  getHardwareStatus,
  unpackedPath,
  stopPowerShellHost
} = require('./os-adapter');
const { readMacNotifications } = require('./mac-notifications');
const { readWindowsNotifications } = require('./win-notifications');
const { convertDataFile, saveBase64ConvertedFile } = require('./converter');
const { Updater } = require('./updater');
const { parseCommand, calc, matchApp, describeDuration, strip } = require('./commands');
const { searchCity, getWeather } = require('./weather');
const { Agenda, normalizeUrl, calendarName, download } = require('./agenda');
const { Reminders } = require('./reminders');
const { Shelf } = require('./shelf');
const { Ai } = require('./ai');
const { MacHardware } = require('./mac-hardware');
const systemControl = require('./system-control');

// The window never changes size: it is a transparent canvas at the top of the screen
// and the island morphs inside it with CSS. Clicks outside the island pass through
// (setIgnoreMouseEvents), so no Win32 window region or resize is needed anymore.
const WINDOW_SIZE = { width: 600, height: 460 };
// Island sizes in CSS px; must match styles.css (.island, .collapsed, .peek)
const ISLAND_SIZE = {
  peek: { width: 92, height: 9 },
  compact: { width: 232, height: 36 },
  compactRest: { width: 188, height: 36 },
  compactWide: { width: 420, height: 36 },
  sign: { width: 360, height: 152 },
  signAsk: { width: 360, height: 190 },
  hello: { width: 320, height: 74 },
  expanded: { width: 540, height: 400 }
};
const HIT_MARGIN = 4;
let signAsks = false; // the sign on screen has a field to fill in, so it is taller
let pillSize = 'normal'; // 'rest' (only the clock) | 'normal' | 'wide'
let topBusy = false; // a maximized or full-screen window sits under the notch
let topStateTimer = null;
let gameRunning = false; // a full-screen game is in front
let gaming = false; // ...and Tiggo is hidden because of it
let heldAlerts = 0;
let leftSince = 0;
let hoverArmed = true; // after closing, the mouse has to leave before it can open again
let openedByHover = false;
let staysThin = false; // it shrank: only the person or something to say brings it back, never a window that moved
let lastWake = 0;
let wokeForAlert = false; // it left the thin bar only to say something
let wasOver = false;
let lastPoint = { x: -1, y: -1 };

let mainWindow = null;
let tray = null;
let store = null;
let lanBridge = null;
let isExpanded = false;
let islandMode = 'compact'; // 'peek' | 'compact' | 'hello' | 'sign' | 'expanded'
let isPinned = false;
let notifTimer = null;
let clipboardTimer = null;
let hardwareTimer = null;
let hoverTimer = null;
let hideDelayTimer = null;
let alertHoldUntil = 0;
let noticeUntil = 0; // a notification is on the notch until then
let lastClipboardText = '';
let lastHardwareStatus = null;
let hardwarePolling = false;
let lowBatteryAlerted = false;
let lastNotifId = 0;
let notifSeeded = false;
let recentNotifications = [];
let notifPolling = false;
let mouseInteractive = null;
const pendingAgentIds = new Set(); // local + LAN requests still waiting for a decision
let updater = null;
let reminders = null;
let shelf = null;
let agenda = null;
let ai = null;
let macHardware = null;
let agendaTimer = null;
const alertedEvents = new Set();
let expandedForAgent = false; // island was opened by an agent request: close it again once answered
const HOOK_TOKEN_FILE = path.join(os.homedir(), '.tiggo', 'hook-token');

// The Claude hook script reads this token to prove it runs on this machine as this user.
function writeHookToken(token) {
  try {
    fs.mkdirSync(path.dirname(HOOK_TOKEN_FILE), { recursive: true });
    fs.writeFileSync(HOOK_TOKEN_FILE, token, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error('Could not write hook token:', err.message);
  }
}

function getWindowBounds() {
  const { bounds } = screen.getPrimaryDisplay();
  return {
    x: Math.round(bounds.x + (bounds.width - WINDOW_SIZE.width) / 2),
    y: bounds.y,
    width: WINDOW_SIZE.width,
    height: WINDOW_SIZE.height
  };
}

/** Island rectangle on screen for the current mode (top-centre of the primary display). */
function getIslandRect(mode = islandMode) {
  // Use where the window really is: macOS may push it below the menu bar
  const bounds =
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : getWindowBounds();
  let key = mode;
  if (mode === 'compact') key = { rest: 'compactRest', wide: 'compactWide' }[pillSize] || mode;
  if (mode === 'sign' && signAsks) key = 'signAsk';
  const size = ISLAND_SIZE[key] || ISLAND_SIZE.compact;
  return {
    x: bounds.x + (bounds.width - size.width) / 2,
    y: bounds.y,
    width: size.width,
    height: size.height
  };
}

function setMouseInteractive(interactive) {
  if (!mainWindow || mainWindow.isDestroyed() || mouseInteractive === interactive) return;
  mouseInteractive = interactive;
  if (interactive) mainWindow.setIgnoreMouseEvents(false);
  else mainWindow.setIgnoreMouseEvents(true, { forward: true });
}

function cursorOverIsland() {
  const pt = screen.getCursorScreenPoint();
  const r = getIslandRect();
  return (
    pt.x >= r.x - HIT_MARGIN &&
    pt.x <= r.x + r.width + HIT_MARGIN &&
    pt.y >= r.y &&
    pt.y <= r.y + r.height + HIT_MARGIN
  );
}

/** Over a full window the notch shrinks to a thin pill, out of the way of tabs, and stays thin until it is called. */
function shouldShrink() {
  return (topBusy || staysThin) && store.getAll().autoHide !== false;
}

/** Where to go once there is nothing left to show: straight to the thin bar, without an unexplained clock in between. */
function restMode() {
  return shouldShrink() && pendingAgentIds.size === 0 && !cursorOverIsland() ? 'peek' : 'compact';
}

let unreadTopStates = 0;
let topStateKnown = !['win32', 'darwin'].includes(process.platform);
function setTopState(state) {
  if (!state) {
    // Never stay hidden just because the check stopped answering
    if (++unreadTopStates < 3 || !gameRunning) return;
    state = 'free';
  }
  unreadTopStates = 0;
  topStateKnown = true;
  gameRunning = state === 'game';
  topBusy = state !== 'free';
  updateGaming();
}

async function watchTopWindow() {
  setTopState(await systemControl.getTopState().catch(() => null));
  // While a game runs, the only question is whether it ended: ask less often
  topStateTimer = setTimeout(watchTopWindow, gameRunning ? 3000 : 900);
}

/** During a full-screen game Tiggo leaves the screen, gives its shortcuts back and keeps the alerts for later. */
function updateGaming() {
  const next = gameRunning && store.getAll().hideInGames !== false;
  if (next === gaming || !mainWindow || mainWindow.isDestroyed()) return;
  if (next) {
    if (['expanded', 'sign', 'hello'].includes(islandMode)) setIslandMode('compact', 'game');
    gaming = true;
    heldAlerts = 0;
    clearTimeout(hideDelayTimer);
    hideDelayTimer = null;
    globalShortcut.unregisterAll();
    sendToIsland('game:state', { gaming: true });
    mainWindow.hide();
    return;
  }
  gaming = false;
  registerShortcuts();
  mainWindow.setBounds(getWindowBounds()); // the game may have changed the resolution
  sendToIsland('game:state', { gaming: false, held: heldAlerts });
  if (pendingAgentIds.size > 0 && store.getAll().autoExpandOnAgent) {
    setIslandMode('expanded', 'auto');
    expandedForAgent = true;
  } else {
    const waiting = heldAlerts > 0 || pendingAgentIds.size > 0;
    setIslandMode(waiting ? 'compact' : restMode(), 'game');
    if (waiting) {
      wakeForAlert(6000, 'game');
      wokeForAlert = true;
    }
  }
}

/**
 * Whether the notch takes the mouse. While it rests, clicks go to whatever is behind it (browser tabs, menus),
 * unless the person chose to open it with a click.
 */
function wantsMouse(over) {
  if (!over) return false;
  if (islandMode === 'expanded' || islandMode === 'sign') return true;
  // An alert or a request on screen can always be clicked
  if (Date.now() < alertHoldUntil || pendingAgentIds.size > 0) return true;
  return store.getAll().openMode === 'click';
}

/** The person called Tiggo from the tray: they are not in the game any more, even if the check has not seen it yet. */
function leaveGame() {
  gameRunning = false;
  updateGaming();
}

function setIslandMode(mode, reason = 'manual') {
  if (gaming) {
    if (reason === 'display') mainWindow.setBounds(getWindowBounds());
    return;
  }
  const next = ['peek', 'compact', 'hello', 'sign', 'expanded'].includes(mode) ? mode : 'compact';
  const wasExpanded = isExpanded;
  islandMode = next;
  isExpanded = next === 'expanded';
  wokeForAlert = false;
  if (next === 'peek') staysThin = true;
  // Called on a free desktop: the clock can stay
  else if (!topBusy && ['hover', 'hover-open', 'expand'].includes(reason)) staysThin = false;
  if (!isExpanded) {
    expandedForAgent = false;
    openedByHover = false;
    if (wasExpanded) hoverArmed = false;
  }
  leftSince = 0;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  if (reason === 'display') mainWindow.setBounds(getWindowBounds());
  if (next === 'expanded') {
    setMouseInteractive(true);
    if (reason === 'hover-open' || reason === 'auto') {
      // Must not steal the keyboard from whatever is being typed or played
      openedByHover = reason === 'hover-open';
      mainWindow.showInactive();
    } else {
      openedByHover = false;
      mainWindow.show();
      mainWindow.focus();
    }
  } else {
    if (!mainWindow.isVisible()) mainWindow.showInactive();
    setMouseInteractive(wantsMouse(cursorOverIsland()));
  }
  mainWindow.webContents.send('island:mode', { mode: next, reason });
}

function setWindowExpanded(expanded, reason = 'expand') {
  if (expanded) {
    clearTimeout(hideDelayTimer);
    setIslandMode('expanded', reason);
  } else {
    setIslandMode('compact', 'collapse');
  }
}

function wakeForAlert(durationMs = 6800, reason = 'alert') {
  lastWake = Date.now();
  alertHoldUntil = Math.max(alertHoldUntil, lastWake + durationMs);
  clearTimeout(hideDelayTimer);
  if (islandMode === 'peek') {
    setIslandMode('compact', reason);
    wokeForAlert = true;
  }
}

/** The message left the notch: back to the thin bar right away, unless it was already out or the mouse is on it. */
function alertOver() {
  if (Date.now() - lastWake < 500) return; // the next message is already on its way to the screen
  alertHoldUntil = 0;
  if (wokeForAlert && islandMode === 'compact' && restMode() === 'peek') setIslandMode('peek', 'alert-over');
}

function createTrayIcon() {
  // 16x16 crisp white circle Tiggo icon embedded as data URL (zero external asset fragility)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
    <rect x="2" y="5" width="28" height="22" rx="11" fill="#111318" stroke="#ffffff" stroke-width="2"/>
    <circle cx="11.5" cy="16" r="2.4" fill="#ffffff"/>
    <circle cx="20.5" cy="16" r="2.4" fill="#ffffff"/>
  </svg>`;
  return nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
  );
}

function createWindow() {
  const initialMode = 'compact';
  islandMode = initialMode;
  const bounds = getWindowBounds();
  mainWindow = new BrowserWindow({
    ...bounds,
    title: '',
    type: process.platform === 'win32' ? 'toolbar' : undefined,
    frame: false,
    transparent: true,
    thickFrame: false,
    roundedCorners: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // macOS: lets a frameless window sit over the menu bar instead of below it
    enableLargerThanScreen: true,
    // macOS: the first click on the island counts even when another app is in front
    // (without it that click only activated Tiggo, so a notice on the notch never opened its app)
    acceptFirstMouse: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    autoHideMenuBar: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  // Never navigate away from the island or open new windows (defence in depth vs. injected content)
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());

  mainWindow.setMenu(null);
  mainWindow.setMenuBarVisibility(false);
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'darwin') {
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }

  mainWindow.once('ready-to-show', () => {
    if (process.platform === 'win32') {
      stripWindowsCaption(mainWindow.getNativeWindowHandle())
        .catch(() => {});
    }
    mouseInteractive = null;
    setMouseInteractive(wantsMouse(cursorOverIsland()));
    mainWindow.webContents.send('island:mode', { mode: islandMode, reason: 'init' });
  });

  // Using the open notch (click or key) keeps it open until the person clicks elsewhere
  mainWindow.webContents.on('input-event', (_e, input) => {
    if (!openedByHover || !['mouseDown', 'keyDown', 'rawKeyDown'].includes(input.type)) return;
    openedByHover = false;
    mainWindow.focus();
  });

  mainWindow.on('blur', () => {
    if (store && store.getAll().autoCollapseOnBlur && isExpanded && !isPinned) {
      const target = shouldShrink() ? 'peek' : 'compact';
      setIslandMode(target, 'blur');
      return;
    }
  });

  mainWindow.webContents.once('did-finish-load', () => setTimeout(() => reminders && reminders.start(), 1500));
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function applyLaunchAtLogin(enabled) {
  const openAtLogin = Boolean(enabled);
  try {
    if (process.platform === 'win32') {
      const settings = app.isPackaged
        ? { openAtLogin }
        : // Windows does not quote args in the Run entry: a user folder with a space would split at the space
          { openAtLogin, path: process.execPath, args: [`"${app.getAppPath()}"`] };
      app.setLoginItemSettings(settings);
    } else if (process.platform === 'darwin') {
      app.setLoginItemSettings({ openAtLogin });
    }
    store.update({ launchAtLogin: openAtLogin });
    rebuildTrayMenu();
    return { ok: true, launchAtLogin: openAtLogin };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  const st = store.getAll();
  const menu = Menu.buildFromTemplate([
    {
      label: 'Mostrar / Expandir Tiggo',
      click: () => {
        if (mainWindow) {
          leaveGame();
          mainWindow.show();
          setWindowExpanded(true);
          mainWindow.webContents.send('shortcut:toggle', { expanded: true });
        }
      }
    },
    {
      label: process.platform === 'darwin' ? 'Iniciar com o macOS' : 'Iniciar com o Windows',
      type: 'checkbox',
      checked: Boolean(st.launchAtLogin),
      click: (item) => {
        applyLaunchAtLogin(item.checked);
      }
    },
    {
      label: 'Auto-ocultar no topo',
      type: 'checkbox',
      checked: st.autoHide !== false,
      click: (item) => {
        store.update({ autoHide: item.checked });
        if (!item.checked && islandMode === 'peek') {
          setIslandMode('compact', 'setting');
        }
        rebuildTrayMenu();
      }
    },
    {
      label: 'Criar atalho na Área de Trabalho',
      visible: process.platform === 'win32',
      click: async () => {
        await createDesktopShortcut(app.getAppPath(), process.execPath, app.isPackaged);
      }
    },
    { type: 'separator' },
    {
      label: 'Simular Notificação WhatsApp',
      click: () => {
        pushNotification({
          id: Date.now(),
          app: 'WhatsApp',
          category: 'whatsapp',
          title: 'WhatsApp • Teste',
          body: 'Fala! O Tiggo já está capturando suas notificações.',
          arrivalTime: Date.now()
        }, true);
      }
    },
    {
      label: 'Simular Pedido do Claude Code',
      click: () => {
        if (lanBridge) {
          lanBridge.createPermissionRequest({
            agent: 'Claude Code',
            project: 'tiggo',
            command: 'npm test',
            detail: 'Executar suíte de testes local'
          });
        }
      }
    },
    { type: 'separator' },
    {
      label: 'Sair do Tiggo',
      click: () => {
        app.isQuiting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Tiggo (inspired by Coucou)');
  rebuildTrayMenu();
  tray.on('click', () => {
    if (!mainWindow) return;
    leaveGame();
    if (mainWindow.isVisible()) {
      setWindowExpanded(!isExpanded);
      mainWindow.webContents.send('shortcut:toggle', { expanded: isExpanded });
    } else {
      mainWindow.show();
    }
  });
}

/** Quiet mode: alerts are kept in the list, but nothing pops up or plays a sound. */
function isQuiet(st = store.getAll()) {
  return st.quietUntil === -1 || Number(st.quietUntil) > Date.now();
}
const NOTIF_MS = { short: 3000, normal: 6500, long: 12000 };
const notifMs = (st) => NOTIF_MS[st.notifDuration] || NOTIF_MS.normal;

function pushNotification(item, isLive = true) {
  const st = store.getAll();
  const muted = Array.isArray(st.mutedApps) ? st.mutedApps : [];
  if (muted.includes(item.app)) return;

  recentNotifications = [item, ...recentNotifications.filter((x) => x.id !== item.id)].slice(0, 30);

  if (isLive && mainWindow && !mainWindow.isDestroyed()) {
    const quiet = isQuiet(st) || gaming;
    if (gaming && !isQuiet(st)) heldAlerts += 1;
    if (!quiet) {
      noticeUntil = Date.now() + notifMs(st);
      wakeForAlert(notifMs(st) + 300, 'notif');
    }
    mainWindow.webContents.send('notif:new', { ...item, quiet });
  }
  if (isLive && !item.remote && st.mirrorNotificationsLan && lanBridge) {
    lanBridge.sendNotificationToPeers(item);
  }
}

let notifAccess = 'ok'; // macOS: 'permission' until Tiggo gets Full Disk Access. Windows: 'unreadable' when the history can't be read

function readSystemNotifications(sinceId, limit) {
  if (process.platform === 'darwin') return readMacNotifications(sinceId, limit);
  return readWindowsNotifications(sinceId, limit);
}

function setNotifAccess(state) {
  if (state === notifAccess) return;
  notifAccess = state;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('notif:access', { state });
}

async function pollWindowsNotifications() {
  if (!['win32', 'darwin'].includes(process.platform) || notifPolling) return;
  const st = store.getAll();
  if (st.notificationsEnabled === false) return;

  // Guard: never run two readers at once if one is slow
  notifPolling = true;
  let res;
  try {
    res = await readSystemNotifications(notifSeeded ? lastNotifId : 0, 15);
  } finally {
    notifPolling = false;
  }
  if (res.error !== 'busy') setNotifAccess(['permission', 'unreadable'].includes(res.error) ? res.error : 'ok');
  if (!res.ok || !Array.isArray(res.items)) return;

  if (!notifSeeded) {
    notifSeeded = true;
    res.items.forEach((item) => {
      if (item.id > lastNotifId) lastNotifId = item.id;
      pushNotification(item, false);
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('notif:seed', recentNotifications);
    }
    return;
  }

  for (const item of res.items) {
    if (item.id > lastNotifId) {
      lastNotifId = item.id;
      pushNotification(item, true);
    }
  }
}

function startNotificationWatcher() {
  if (!['win32', 'darwin'].includes(process.platform)) return;
  pollWindowsNotifications();
  let lastPoll = 0;
  notifTimer = setInterval(() => {
    if (gaming && Date.now() - lastPoll < 15000) return;
    lastPoll = Date.now();
    pollWindowsNotifications();
  }, 3000);
}

function registerIpc() {
  ipcMain.handle('island:set-expanded', (_e, expanded) => {
    setWindowExpanded(expanded);
    return { ok: true, expanded: isExpanded };
  });

  ipcMain.handle('island:set-height', (_e, height) => {
    const h = Math.round(Number(height));
    if (h >= 100 && h <= WINDOW_SIZE.height) ISLAND_SIZE.expanded.height = h;
    return { ok: true };
  });
  ipcMain.handle('island:wake', () => {
    wakeForAlert(8000, 'reminder');
    return { ok: true };
  });
  ipcMain.handle('island:alert-over', () => {
    alertOver();
    return { ok: true };
  });
  ipcMain.handle('system:idle-seconds', () => powerMonitor.getSystemIdleTime());
  ipcMain.handle('island:set-pill-size', (_e, size) => {
    pillSize = ['rest', 'normal', 'wide'].includes(size) ? size : 'normal';
    return { ok: true };
  });

  ipcMain.handle('island:set-pinned', (_e, pinned) => {
    isPinned = Boolean(pinned);
    return { ok: true, pinned: isPinned };
  });

  ipcMain.handle('island:set-autohide', (_e, enabled) => {
    const val = Boolean(enabled);
    const updated = store.update({ autoHide: val });
    rebuildTrayMenu();
    if (!val && islandMode === 'peek') {
      setIslandMode('compact', 'setting');
    }
    return updated;
  });

  ipcMain.handle('system:set-autostart', (_e, enabled) => applyLaunchAtLogin(enabled));
  ipcMain.handle('system:create-shortcut', () =>
    createDesktopShortcut(app.getAppPath(), process.execPath, app.isPackaged)
  );
  ipcMain.handle('system:hardware-status', async () => {
    if (lastHardwareStatus) return lastHardwareStatus;
    return (await getHardwareStatus()) || null;
  });

  ipcMain.handle('notif:list', () => recentNotifications);
  ipcMain.handle('notif:clear', () => {
    recentNotifications = [];
    return { ok: true };
  });
  // The window only names the notice: what gets opened comes from the list kept here
  ipcMain.handle('notif:open', async (_e, id) => {
    const item = recentNotifications.find((n) => n.id === id);
    if (!item) return { ok: false, error: 'Esse aviso não está mais na lista.' };
    if (item.remote) return { ok: false, error: `Esse aviso é do outro computador${item.fromDevice ? ` (${item.fromDevice})` : ''}.` };
    const ok = await systemControl.openNoticeApp(item).catch(() => false);
    if (!ok) return { ok: false, error: `Não achei o ${item.app} neste computador.` };
    if (isExpanded && !isPinned) setIslandMode('compact', 'notice-open');
    return { ok: true };
  });
  ipcMain.handle('notif:simulate', () => {
    pushNotification({
      id: Date.now(),
      app: 'WhatsApp',
      category: 'whatsapp',
      title: 'WhatsApp • Mensagem',
      body: 'Notificação de teste chegando direto no Tiggo!',
      arrivalTime: Date.now()
    }, true);
    return { ok: true };
  });
  ipcMain.handle('notif:toggle-mute', (_e, appName) => {
    const st = store.getAll();
    const muted = new Set(Array.isArray(st.mutedApps) ? st.mutedApps : []);
    if (muted.has(appName)) muted.delete(appName);
    else muted.add(appName);
    return store.update({ mutedApps: Array.from(muted) });
  });

  ipcMain.handle('notif:access', () => ({ state: notifAccess, platform: process.platform }));
  ipcMain.handle('notif:open-access-settings', () => {
    if (process.platform === 'darwin') {
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles');
    }
    return { ok: true };
  });

  ipcMain.handle('island:hide', () => {
    if (mainWindow) mainWindow.hide();
    return { ok: true };
  });

  ipcMain.handle('app:quit', () => {
    app.isQuiting = true;
    app.quit();
    return { ok: true };
  });

  ipcMain.handle('store:get', () => store.getAll());
  ipcMain.handle('update:status', () => (updater ? updater.status() : null));
  // "Procurar agora": check, and install right away if there is a new version
  ipcMain.handle('update:check', async () => {
    if (!updater) return null;
    const st = await updater.check();
    if (st.available && st.canInstall) updater.install();
    return updater.status();
  });
  ipcMain.handle('store:update', (_e, partial) => store.updateFromRenderer(partial));
  ipcMain.handle('water:increment', (_e, delta) => store.incrementWater(delta));

  // Media
  ipcMain.handle('media:now-playing', () => getNowPlaying());
  ipcMain.handle('media:control', (_e, action) => sendMediaKey(action));

  // Agents
  ipcMain.handle('agent:resolve', (_e, { id, decision }) => lanBridge.resolvePermission(id, decision));
  ipcMain.handle('agent:simulate', () => {
    const { id } = lanBridge.createPermissionRequest({
      agent: 'Claude Code',
      project: 'meu-projeto',
      command: 'git push origin main',
      detail: 'Solicitação de exemplo enviada para testar aprovação em 1 clique'
    });
    return { ok: true, id };
  });
  ipcMain.handle('agent:hook-snippet', (_e, agent = 'claude') => {
    // In the installed app the scripts live in app.asar.unpacked (see asarUnpack)
    const script = unpackedPath(path.join(app.getAppPath(), 'scripts', 'agent-hook.js'));
    // macOS/Linux: run the hook with Tiggo's own runtime, so Node does not need to be installed
    const cmd = (name) =>
      process.platform === 'win32'
        ? `node "${script}" --agent ${name}`
        : `ELECTRON_RUN_AS_NODE=1 "${process.execPath}" "${script}" --agent ${name}`;
    const snippets = {
      claude: {
        file: '~/.claude/settings.json',
        // Claude Code kills hooks after 60 s by default; Tiggo waits up to 120 s
        // On Windows Claude Code runs shell commands through its PowerShell tool
        json: { hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: cmd('claude'), timeout: 130 }] }] } }
      },
      codex: {
        file: '~/.codex/hooks.json',
        json: { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: cmd('codex'), timeout: 130 }] }] } }
      },
      gemini: {
        file: '~/.gemini/settings.json',
        // Gemini CLI timeout is in milliseconds
        json: { hooks: { BeforeTool: [{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: cmd('gemini'), timeout: 130000 }] }] } }
      },
      antigravity: {
        file: '~/.gemini/config/hooks.json',
        json: { tiggo: { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: cmd('antigravity'), timeout: 130 }] }] } }
      }
    };
    const pick = snippets[agent] || snippets.claude;
    return { hookScript: script, file: pick.file, snippet: JSON.stringify(pick.json, null, 2) };
  });

  // Voice & Clipboard
  ipcMain.handle('clipboard:write', (_e, text) => {
    const str = String(text || '');
    lastClipboardText = str;
    clipboard.writeText(str);
    return { ok: true };
  });
  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.handle('clipboard:history', () => store.getAll().clipboardHistory || []);
  ipcMain.handle('clipboard:clear-history', () => {
    store.clearClipboardHistory();
    return [];
  });
  ipcMain.handle('voice:commit', async (_e, { text, autoPaste }) => {
    clipboard.writeText(String(text || ''));
    if (autoPaste) {
      setWindowExpanded(false);
      if (mainWindow) mainWindow.blur();
      await pasteToActiveApp();
    }
    return { ok: true };
  });

  // File Converter
  ipcMain.handle('converter:data', (_e, { inputPath, targetFormat }) => {
    const result = convertDataFile(inputPath, targetFormat);
    store.addConversion({
      input: path.basename(inputPath),
      output: path.basename(result.outPath),
      outPath: result.outPath,
      format: targetFormat
    });
    return { ok: true, ...result };
  });

  ipcMain.handle('converter:image', (_e, { inputPath, targetFormat, base64Data }) => {
    const result = saveBase64ConvertedFile(inputPath, targetFormat, base64Data);
    store.addConversion({
      input: path.basename(inputPath),
      output: path.basename(result.outPath),
      outPath: result.outPath,
      format: targetFormat
    });
    return { ok: true, ...result };
  });

  ipcMain.handle('file:reveal', (_e, filePath) => {
    if (filePath) shell.showItemInFolder(filePath);
    return { ok: true };
  });

  // LAN Sync (Windows <-> Mac)
  ipcMain.handle('lan:peers', () => lanBridge.getPeerSnapshot());
  ipcMain.handle('lan:set-enabled', (_e, enabled) => lanBridge.setLanEnabled(enabled));
  ipcMain.handle('lan:pair-code', () => lanBridge.createPairCode());
  ipcMain.handle('lan:connect', (_e, { address, code }) => lanBridge.connectToPeer(address, code));
  ipcMain.handle('lan:disconnect', (_e, id) => lanBridge.disconnectPeer(id));
  ipcMain.handle('lan:forget', (_e, id) => lanBridge.forgetPeer(String(id || '')));
  ipcMain.handle('lan:send-clipboard', (_e, text) => {
    const payload = text || clipboard.readText();
    return lanBridge.sendClipboardToPeers(payload);
  });
  ipcMain.handle('lan:wave', () => lanBridge.sendWaveToPeers());
  ipcMain.handle('lan:send-file', (_e, { id, filePath }) =>
    // sendFileToPeer only accepts peers that are connected and paired
    lanBridge.sendFileToPeer(String(id || ''), String(filePath || ''))
  );
}

// ---------------------------------------------------------------------------
// Commands, reminders, weather, agenda, shelf, screenshots and AI
// ---------------------------------------------------------------------------
function sendToIsland(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
}

function setupDaily() {
  reminders = new Reminders(store, (item) => {
    sendToIsland('reminder:due', item);
    sendToIsland('reminders:updated', reminders.list());
  });
  shelf = new Shelf(store);
  agenda = new Agenda(() => store.getAll().agendas || []);
  ai = new Ai({ dir: app.getPath('userData'), safeStorage, store });
  // Tell 10 minutes before an appointment
  agendaTimer = setInterval(async () => {
    const st = store.getAll();
    if (st.agendaAlert === false || !(st.agendas || []).length) return;
    const { events } = await agenda.upcoming();
    const now = Date.now();
    for (const ev of events) {
      const key = `${ev.start}|${ev.title}`;
      if (ev.allDay || alertedEvents.has(key) || ev.start <= now || ev.start - now > 10 * 60000) continue;
      alertedEvents.add(key);
      sendToIsland('agenda:soon', { ...ev, minutes: Math.max(1, Math.round((ev.start - now) / 60000)) });
    }
  }, 30000);
}

const FOLDERS = {
  downloads: 'downloads', documentos: 'documents', imagens: 'pictures', fotos: 'pictures', musicas: 'music',
  videos: 'videos', 'area de trabalho': 'desktop', desktop: 'desktop'
};

async function captureScreen() {
  if (!['win32', 'darwin'].includes(process.platform)) return { ok: false, error: 'Print disponível no Windows e no Mac.' };
  if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') === 'denied') {
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    return { ok: false, error: 'Libere o Tiggo em Gravação de Tela e tente de novo.' };
  }
  setIslandMode('compact', 'screenshot');
  try {
    const file = await systemControl.takeScreenshot({
      dir: path.join(app.getPath('pictures'), 'Tiggo'),
      clipboard,
      openExternal: (url) => shell.openExternal(url)
    });
    if (!file) return { ok: false, cancelled: true };
    if (process.platform === 'darwin') clipboard.writeImage(nativeImage.createFromPath(file));
    shelf.add(file);
    wakeForAlert(5000, 'screenshot');
    sendToIsland('shelf:updated', { items: shelf.list(), shot: path.basename(file) });
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, error: `Não consegui tirar o print: ${err.message}` };
  }
}

const clock = (ms) => new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
function whenText(at) {
  const day = new Date(at).toDateString();
  if (day === new Date().toDateString()) return `às ${clock(at)}`;
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const date = new Date(at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  return day === tomorrow.toDateString() ? `amanhã às ${clock(at)}` : `em ${date} às ${clock(at)}`;
}

/** Runs what the person typed. The window handles the kinds that live there (focus, water, tabs). */
async function runCommand(text) {
  const cmd = parseCommand(text);
  switch (cmd.type) {
    case 'volume': {
      const current = cmd.delta ? await systemControl.getVolume() : null;
      if (cmd.delta && !current) return { type: 'error', message: 'Não consegui mudar o volume.' };
      const vol = await systemControl.setVolume(cmd.delta ? current.level + cmd.delta : cmd.level);
      return vol ? { type: 'done', message: `Volume em ${vol.level}%`, volume: vol } : { type: 'error', message: 'Não consegui mudar o volume.' };
    }
    case 'mute': {
      const vol = await systemControl.setMuted(cmd.on);
      return vol ? { type: 'done', message: vol.muted ? 'Som desligado' : 'Som ligado', volume: vol } : { type: 'error', message: 'Não consegui mudar o som.' };
    }
    case 'media':
      await sendMediaKey(cmd.action);
      return { type: 'done', message: { playpause: 'Tocar / pausar', next: 'Próxima música', prev: 'Música anterior' }[cmd.action] };
    case 'reminder': {
      const item = reminders.add(cmd);
      sendToIsland('reminders:updated', reminders.list());
      return { type: 'done', message: item.timer ? `Timer até as ${clock(item.at)}` : `Lembrete ${item.repeatMs ? `a cada ${describeDuration(item.repeatMs)}` : whenText(item.at)}` };
    }
    case 'quiet':
      store.update({ quietUntil: cmd.until });
      return { type: 'quiet', until: cmd.until, message: cmd.until === 0 ? 'Silêncio desligado' : cmd.until === -1 ? 'Silêncio ligado' : `Silêncio até ${whenText(cmd.until).replace(/^às /, 'as ')}` };
    case 'screenshot':
      captureScreen().then((r) => r.error && sendToIsland('toast', r.error));
      return { type: 'done', message: '' };
    case 'open-url':
      await shell.openExternal(cmd.url);
      return { type: 'done', message: `Abrindo ${cmd.url.replace(/^https?:\/\//, '')}`, close: true };
    case 'open-app': {
      const folder = FOLDERS[strip(cmd.name).replace(/^pasta (?:de )?/, '')];
      if (folder) {
        await shell.openPath(app.getPath(folder));
        return { type: 'done', message: `Abrindo ${cmd.name}`, close: true };
      }
      const hit = matchApp(cmd.name, await systemControl.listApps());
      if (!hit) return { type: 'error', message: `Não achei "${cmd.name}" neste computador.` };
      systemControl.launchApp(hit);
      return { type: 'done', message: `Abrindo ${hit.name}`, close: true };
    }
    case 'unknown': {
      if (!ai.status().ready) return { type: 'error', message: 'Não conheço esse comando. Digite "ajuda", ou ligue a IA em Ajustes para perguntar qualquer coisa (Groq e Gemini têm plano grátis).' };
      return { type: 'chat', text: cmd.text }; // the chat page asks it
    }
    default:
      return cmd; // calc, help, empty, error, focus, water, stopwatch, weather, agenda
  }
}

const HELLO_MS = 4600;
let helloDone = false;
/** The cat says hello once per start: not after an update, not over a game, never opening the panel.
 *  Until it knows the person's name (or they skip it), it asks that instead, also after an update. */
async function sayHello() {
  if (helloDone) return;
  helloDone = true;
  const { sayHello: enabled, lastVersion, askName, helloName } = store.getAll();
  const ask = askName !== 'done' && !String(helloName || '').trim();
  const updated = Boolean(lastVersion) && lastVersion !== app.getVersion();
  store.update({ lastVersion: app.getVersion() });
  if (!ask && (updated || enabled === false)) return;
  // Until the first look at the window in front, there is no telling whether it is a game
  for (let i = 0; i < 40 && !topStateKnown; i++) await new Promise((r) => setTimeout(r, 200));
  if (!topStateKnown || gameRunning || !['compact', 'peek'].includes(islandMode) || pendingAgentIds.size > 0) return;
  if (ask) {
    sendToIsland('name:ask', { first: askName === 'first' });
    return;
  }
  setIslandMode('hello', 'hello');
  setTimeout(() => {
    if (islandMode === 'hello') setIslandMode(restMode(), 'hello');
  }, HELLO_MS);
}

function registerDailyIpc() {
  ipcMain.handle('island:hello', () => sayHello());
  ipcMain.handle('command:run', (_e, text) => runCommand(String(text || '')));
  ipcMain.handle('command:preview', (_e, text) => calc(String(text || '')));
  ipcMain.handle('command:dictate', () => systemControl.openSystemDictation());

  ipcMain.handle('island:sign', (_e, show, asks) => {
    if (show) signAsks = Boolean(asks);
    if (show && islandMode !== 'expanded') setIslandMode('sign', 'sign');
    else if (!show && islandMode === 'sign') setIslandMode(restMode(), 'sign');
    return { shown: islandMode === 'sign' };
  });

  ipcMain.handle('reminders:list', () => reminders.list());
  ipcMain.handle('reminders:add', (_e, item) => {
    reminders.add({ text: item?.text, at: Number(item?.at), timer: false });
    sendToIsland('reminders:updated', reminders.list());
  });
  ipcMain.handle('reminders:remove', (_e, id) => {
    reminders.remove(String(id));
    return reminders.list();
  });

  ipcMain.handle('volume:get', () => systemControl.getVolume());
  ipcMain.handle('volume:set', (_e, level) => systemControl.setVolume(level));
  ipcMain.handle('volume:mute', (_e, on) => systemControl.setMuted(on));
  ipcMain.handle('media:art', () => systemControl.getAlbumArt());
  ipcMain.handle('media:seek', (_e, seconds) => systemControl.seekMedia(seconds));

  ipcMain.handle('weather:search', async (_e, name) => {
    try { return { ok: true, items: await searchCity(name) }; } catch { return { ok: false, error: 'Sem internet para procurar a cidade.' }; }
  });
  ipcMain.handle('weather:set-city', (_e, city) => {
    const lat = Number(city?.lat);
    const lon = Number(city?.lon);
    const ok = city && Number.isFinite(lat) && Number.isFinite(lon);
    return store.update({ weatherCity: ok ? { name: String(city.name || '').slice(0, 60), lat, lon } : null });
  });
  ipcMain.handle('weather:get', () => getWeather(store.getAll().weatherCity));

  ipcMain.handle('agenda:get', (_e, force) => agenda.upcoming(Boolean(force)));
  ipcMain.handle('agenda:add', async (_e, rawUrl) => {
    const url = normalizeUrl(rawUrl);
    if (!url) return { ok: false, error: 'Cole um link que comece com https:// ou webcal://.' };
    const list = store.getAll().agendas || [];
    if (list.some((a) => a.url === url)) return { ok: false, error: 'Essa agenda já está na lista.' };
    if (list.length >= 5) return { ok: false, error: 'O limite é de 5 agendas.' };
    try {
      const name = calendarName(await download(url)) || new URL(url).hostname;
      return { ok: true, state: store.update({ agendas: [...list, { name, url }] }) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('agenda:remove', (_e, url) => store.update({ agendas: (store.getAll().agendas || []).filter((a) => a.url !== url) }));

  ipcMain.handle('shelf:list', () => shelf.list());
  ipcMain.handle('shelf:add', (_e, paths) => shelf.add(paths));
  ipcMain.handle('shelf:remove', (_e, id) => shelf.remove(String(id)));
  ipcMain.handle('shelf:clear', () => shelf.clear());
  ipcMain.handle('shelf:open', async (_e, id) => {
    const item = shelf.get(String(id));
    if (item && !item.missing) await shell.openPath(item.path);
  });
  ipcMain.handle('shelf:reveal', (_e, id) => {
    const item = shelf.get(String(id));
    if (item && !item.missing) shell.showItemInFolder(item.path);
  });
  // Drag a file out of the island into any app
  ipcMain.on('shelf:drag', (e, id) => {
    const item = shelf.get(String(id));
    if (!item || item.missing) return;
    const icon = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'assets', 'icon.png')).resize({ width: 32 });
    e.sender.startDrag({ file: item.path, icon });
  });
  ipcMain.handle('screenshot:take', () => captureScreen());

  ipcMain.handle('ai:status', () => ai.status());
  ipcMain.handle('ai:set-key', async (_e, key) => {
    const res = await ai.setKey(key);
    if (res.ok) store.forgetClipboardText(key);
    sendToIsland('clipboard:updated', store.getAll().clipboardHistory);
    return res;
  });
  ipcMain.handle('ai:models', () => ai.models());
  ipcMain.handle('ai:set-model', (_e, model) => ai.setModel(model));
  ipcMain.handle('ai:ask', (_e, text) => ai.ask(String(text || '')));
  ipcMain.handle('ai:reset', () => ai.reset());
  ipcMain.handle('ai:key-page', () => shell.openExternal(ai.keyPage()));
}

function wireLanEvents() {
  const send = (ch, data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(ch, data);
    }
  };

  lanBridge.on('agent-permission', (reqObj) => {
    pendingAgentIds.add(reqObj.id);
    if (store.getAll().autoExpandOnAgent) {
      if (islandMode !== 'expanded') expandedForAgent = true;
      setWindowExpanded(true, gameRunning ? 'auto' : 'agent');
    } else {
      // Always leave the peek bar so the request is visible
      wakeForAlert(8000, 'agent');
    }
    send('agent:permission', reqObj);
  });

  lanBridge.on('agent-permission-resolved', (data) => {
    pendingAgentIds.delete(data.id);
    send('agent:permission-resolved', data);
    // Answered: shrink back to the pill instead of staying on the agents screen
    if (expandedForAgent && pendingAgentIds.size === 0) setIslandMode(restMode(), 'collapse');
  });
  lanBridge.on('peers-updated', (snapshot) => send('lan:peers-updated', snapshot));
  lanBridge.on('file-received', (info) => {
    if (gaming) heldAlerts += 1;
    // Opening the file screen would take the keyboard from the game
    if (gameRunning) wakeForAlert(5000, 'file');
    else setWindowExpanded(true, 'file');
    send('lan:file-received', info);
  });
  lanBridge.on('remote-clipboard', (msg) => {
    if (msg.text) {
      lastClipboardText = msg.text;
      clipboard.writeText(msg.text);
      const updated = store.addClipboardEntry(msg.text, msg.from || 'LAN');
      send('clipboard:updated', updated.clipboardHistory);
    }
    send('lan:remote-clipboard', msg);
  });
  lanBridge.on('remote-wave', (msg) => {
    if (gaming) heldAlerts += 1;
    wakeForAlert(4500, 'wave');
    send('lan:remote-wave', msg);
  });
  lanBridge.on('remote-notification', (msg) => {
    if (msg && msg.notif) {
      pushNotification({ ...msg.notif, remote: true }, true);
    }
  });
}

// Only one Tiggo at a time: a second launch just shows the island that is already running
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    leaveGame();
    setWindowExpanded(true);
  });
}

app.whenReady().then(async () => {
  if (!gotInstanceLock) return;
  const vault = safeStorage.isEncryptionAvailable()
    ? { seal: (t) => safeStorage.encryptString(t).toString('base64'), open: (b) => safeStorage.decryptString(Buffer.from(b, 'base64')) }
    : null;
  store = new LocalStore(app.getPath('userData'), vault);
  lanBridge = new LanBridge(store);
  writeHookToken(lanBridge.getHookToken());

  try {
    await lanBridge.start();
  } catch (err) {
    console.error('LAN Bridge start error:', err.message);
    if (err.code === 'EADDRINUSE') {
      dialog.showErrorBox('Tiggo', 'A porta 3847 já está em uso (outro Tiggo aberto?). Os pedidos dos agentes ficam desligados até fechar o outro.');
    }
  }

  setupDaily();
  registerIpc();
  registerDailyIpc();
  wireLanEvents();
  createWindow();
  createTray();
  applyLaunchAtLogin(store.getAll().launchAtLogin !== false);
  startNotificationWatcher();
  startClipboardWatcher();
  startHardwareWatcher();
  startHoverSensor();
  startUpdater();

  registerShortcuts();
  screen.on('display-metrics-changed', () => setIslandMode(islandMode, 'display'));
});

// Global shortcuts (cross-platform: Ctrl+Shift+Space on Win, Cmd+Shift+Space on Mac)
function registerShortcuts() {
  globalShortcut.register('CommandOrControl+Shift+Space', () => {
    if (!mainWindow) return;
    mainWindow.show();
    setWindowExpanded(true);
    mainWindow.webContents.send('shortcut:voice');
  });

  globalShortcut.register('CommandOrControl+Shift+I', () => {
    if (!mainWindow) return;
    mainWindow.show();
    setWindowExpanded(!isExpanded);
    mainWindow.webContents.send('shortcut:toggle', { expanded: isExpanded, focusCommand: isExpanded });
  });
}

// Same model as Nuvra Dock: a new release installs itself, then Tiggo opens again
function startUpdater() {
  updater = new Updater({
    version: app.getVersion(),
    dir: path.join(app.getPath('userData'), 'updates'),
    exePath: process.execPath,
    packaged: app.isPackaged,
    isEnabled: () => store.getAll().autoUpdate !== false,
    // never in the middle of something: island open or an agent waiting for an answer
    isBusy: () => gameRunning || islandMode === 'expanded' || islandMode === 'sign' || pendingAgentIds.size > 0,
    onStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:status', status);
    },
    beforeInstall: async (version) => {
      wakeForAlert(5000, 'update');
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:installing', { version });
      await new Promise((r) => setTimeout(r, 3500));
    },
    quit: () => {
      app.isQuiting = true;
      app.quit();
    }
  });
  updater.start();
}

const REST_WAKE_MS = 240; // hidden -> clock
const REST_OPEN_MS = 420; // clock -> open
const NOTICE_OPEN_MS = 1300; // over a notice there is time to click it before the notch opens
const HOVER_CLOSE_MS = 900;
const REST_TOLERANCE = 4; // px a hand moves while "still"
let restPoint = { x: -1, y: -1 };
let restSince = 0;

/** How long the mouse has been still. Crossing the top of the screen never counts as stopping. */
function restingFor(pt) {
  if (Math.hypot(pt.x - restPoint.x, pt.y - restPoint.y) > REST_TOLERANCE) {
    restPoint = pt;
    restSince = Date.now();
  }
  return Date.now() - restSince;
}

/** Opens the notch when the mouse stops on it and closes it after the mouse leaves. A click inside keeps it open. */
function followHover(over, rested, st, pt) {
  const moved = pt.x !== lastPoint.x || pt.y !== lastPoint.y;
  if (!over && islandMode !== 'expanded') hoverArmed = true;
  // The notch grew under a mouse that was already parked there: nobody asked to open it
  else if (over && !wasOver && !moved) hoverArmed = false;
  wasOver = over;
  lastPoint = pt;
  if (islandMode === 'compact') {
    if (over && hoverArmed && rested >= (Date.now() < noticeUntil ? NOTICE_OPEN_MS : REST_OPEN_MS) && (st.openMode || 'hover') === 'hover') setIslandMode('expanded', 'hover-open');
    return;
  }
  if (islandMode !== 'expanded' || !openedByHover || isPinned || over || pendingAgentIds.size > 0) {
    leftSince = 0;
    return;
  }
  if (!leftSince) leftSince = Date.now();
  else if (Date.now() - leftSince >= HOVER_CLOSE_MS) setIslandMode('compact', 'hover-close');
}

function startHoverSensor() {
  if (process.platform !== 'darwin') watchTopWindow(); // the Mac answer comes with its hardware status
  hoverTimer = setInterval(() => {
    if (gaming || !mainWindow || mainWindow.isDestroyed() || !store) return;
    // Transparent window: only the island itself takes clicks, the rest passes through
    const overIsland = cursorOverIsland();
    // Expanded too: a short panel must not leave a dead (click-blocking) area below it
    setMouseInteractive(wantsMouse(overIsland));

    const st = store.getAll();
    const pt = screen.getCursorScreenPoint();
    const rested = restingFor(pt);
    followHover(overIsland, rested, st, pt);
    if (!shouldShrink()) return;
    if (islandMode === 'expanded') return;

    // Only the thin bar itself wakes it, and only when the mouse stops there: a tab just below stays reachable
    const withinTopZone = overIsland && rested >= REST_WAKE_MS;

    if (islandMode === 'peek' && withinTopZone) {
      clearTimeout(hideDelayTimer);
      hideDelayTimer = null;
      setIslandMode('compact', 'hover');
      return;
    }

    if (islandMode === 'compact') {
      const hasPendingAgent = pendingAgentIds.size > 0;
      const holdingAlert = Date.now() < alertHoldUntil;
      if (overIsland || hasPendingAgent || holdingAlert) {
        clearTimeout(hideDelayTimer);
        hideDelayTimer = null;
      } else if (!hideDelayTimer) {
        hideDelayTimer = setTimeout(() => {
          hideDelayTimer = null;
          if (
            islandMode === 'compact' &&
            shouldShrink() &&
            Date.now() >= alertHoldUntil &&
            pendingAgentIds.size === 0
          ) {
            setIslandMode('peek', 'autohide');
          }
        }, 1600);
      }
    }
  }, 120);
}

const SENSITIVE_CLIP_FORMATS = /ExcludeClipboardContentFromMonitorProcessing|org\.nspasteboard\.(Concealed|Transient)Type/i;
function isSensitiveClipboard() {
  try {
    return clipboard.availableFormats().some((f) => SENSITIVE_CLIP_FORMATS.test(f));
  } catch {
    return false;
  }
}

function startClipboardWatcher() {
  try {
    const initRaw = clipboard.readText();
    lastClipboardText = typeof initRaw === 'string' ? initRaw : '';
  } catch {
    lastClipboardText = '';
  }
  clipboardTimer = setInterval(() => {
    try {
      const raw = clipboard.readText();
      const current = typeof raw === 'string' ? raw : '';
      if (!current || current === lastClipboardText) return;
      lastClipboardText = current;
      // Password managers mark secrets as "do not record"; never store or sync them
      if (isSensitiveClipboard() || looksLikeSecret(current)) return;
      const updated = store.addClipboardEntry(current, 'Local');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('clipboard:updated', updated.clipboardHistory);
        if (updated.clipboardPreview !== false) {
          const preview = String(current).replace(/\s+/g, ' ').trim().slice(0, 120);
          if (preview) {
            wakeForAlert(2600, 'clip');
            mainWindow.webContents.send('clipboard:preview', { text: preview });
          }
        }
      }
      if (updated.autoSyncClipboard && lanBridge) {
        lanBridge.sendClipboardToPeers(current);
      }
    } catch {
      // Ignore transient clipboard read errors (e.g. non-text/locked clipboard)
    }
  }, 1500);
}

function sendMicroAlert(title, sub = '', kind = 'sys', holdMs = 2600) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const st = store ? store.getAll() : {};
  if (st.hardwareIndicators === false) return;
  if (gaming) return; // Caps Lock and the like are old news once the game ends
  wakeForAlert(holdMs, kind);
  mainWindow.webContents.send('system:micro-alert', { title, sub, kind });
}

function onHardwareStatus(next) {
  const prev = lastHardwareStatus;
  lastHardwareStatus = next;
  handleHardwareChange(prev, next);
}

async function pollHardwareStatus() {
  if (process.platform !== 'win32' || hardwarePolling || gaming || !store) return;
  if (store.getAll().hardwareIndicators === false) return;
  hardwarePolling = true;
  let next;
  try {
    next = await getHardwareStatus();
  } finally {
    hardwarePolling = false;
  }
  if (next) onHardwareStatus(next);
}

function handleHardwareChange(prev, next) {
  const changed = !prev ||
    prev.camActive !== next.camActive ||
    prev.camApp !== next.camApp ||
    prev.micActive !== next.micActive ||
    prev.micApp !== next.micApp ||
    prev.capsLock !== next.capsLock ||
    prev.numLock !== next.numLock ||
    prev.charging !== next.charging ||
    prev.batteryPct !== next.batteryPct;

  if (changed && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('hardware:status', next);
  }

  if (prev) {
    if (prev.capsLock !== next.capsLock) {
      sendMicroAlert(next.capsLock ? 'Caps Lock ligado' : 'Caps Lock desligado', 'Teclado', 'key', 2200);
    } else if (prev.numLock !== next.numLock) {
      sendMicroAlert(next.numLock ? 'Num Lock ligado' : 'Num Lock desligado', 'Teclado', 'key', 2200);
    }
    if (next.hasBattery && next.batteryPct !== null) {
      if (!next.charging && next.batteryPct <= 20 && !lowBatteryAlerted) {
        lowBatteryAlerted = true;
        sendMicroAlert(`Bateria baixa · ${next.batteryPct}%`, 'Conecte o carregador', 'battery', 4500);
      } else if (next.charging || next.batteryPct > 25) {
        lowBatteryAlerted = false;
      }
    }
  }
}

function startHardwareWatcher() {
  if (process.platform === 'darwin') {
    macHardware = new MacHardware((status) => {
      setTopState(status.topState);
      if (store.getAll().hardwareIndicators !== false) onHardwareStatus(status);
    });
    macHardware.start();
  } else if (process.platform === 'win32') {
    pollHardwareStatus();
    hardwareTimer = setInterval(pollHardwareStatus, 1800);
  } else {
    return;
  }

  powerMonitor.on('on-ac', () => {
    const pct = lastHardwareStatus && lastHardwareStatus.batteryPct !== null
      ? ` · ${lastHardwareStatus.batteryPct}%`
      : '';
    sendMicroAlert(`Carregador conectado${pct}`, 'Energia', 'power', 2800);
    pollHardwareStatus();
  });
  powerMonitor.on('on-battery', () => {
    const pct = lastHardwareStatus && lastHardwareStatus.batteryPct !== null
      ? ` · ${lastHardwareStatus.batteryPct}%`
      : '';
    sendMicroAlert(`Na bateria${pct}`, 'Energia', 'power', 2800);
    pollHardwareStatus();
  });
}

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (notifTimer) clearInterval(notifTimer);
  if (clipboardTimer) clearInterval(clipboardTimer);
  if (hardwareTimer) clearInterval(hardwareTimer);
  clearTimeout(topStateTimer);
  if (hoverTimer) clearInterval(hoverTimer);
  if (hideDelayTimer) clearTimeout(hideDelayTimer);
  if (agendaTimer) clearInterval(agendaTimer);
  if (reminders) reminders.stop();
  if (macHardware) macHardware.stop();
  if (lanBridge) lanBridge.stop();
  stopPowerShellHost();
  if (store) store.flush();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
