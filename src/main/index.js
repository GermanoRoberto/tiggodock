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
  powerMonitor
} = require('electron');

const { LocalStore } = require('./store');
const { LanBridge } = require('./lan-bridge');
const {
  getNowPlaying,
  sendMediaKey,
  pasteToActiveApp,
  stripWindowsCaption,
  readWindowsNotifications,
  createDesktopShortcut,
  getHardwareStatus,
  unpackedPath,
  stopPowerShellHost
} = require('./os-adapter');
const { readMacNotifications } = require('./mac-notifications');
const { convertDataFile, saveBase64ConvertedFile } = require('./converter');
const { Updater } = require('./updater');

// The window never changes size: it is a transparent canvas at the top of the screen
// and the island morphs inside it with CSS. Clicks outside the island pass through
// (setIgnoreMouseEvents), so no Win32 window region or resize is needed anymore.
const WINDOW_SIZE = { width: 520, height: 470 };
// Island sizes in CSS px; must match styles.css (.island, .collapsed, .peek)
const ISLAND_SIZE = {
  peek: { width: 120, height: 6 },
  compact: { width: 232, height: 36 },
  compactWide: { width: 420, height: 36 },
  expanded: { width: 480, height: 430 }
};
const HIT_MARGIN = 4;
let pillWide = false;

let mainWindow = null;
let tray = null;
let store = null;
let lanBridge = null;
let isExpanded = false;
let islandMode = 'compact'; // 'peek' | 'compact' | 'expanded'
let isPinned = false;
let notifTimer = null;
let clipboardTimer = null;
let hardwareTimer = null;
let hoverTimer = null;
let hideDelayTimer = null;
let alertHoldUntil = 0;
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
  const key = mode === 'compact' && pillWide ? 'compactWide' : mode;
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

function setIslandMode(mode, reason = 'manual') {
  const next = ['peek', 'compact', 'expanded'].includes(mode) ? mode : 'compact';
  islandMode = next;
  isExpanded = next === 'expanded';
  if (!isExpanded) expandedForAgent = false;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  if (reason === 'display') mainWindow.setBounds(getWindowBounds());
  if (next === 'expanded') {
    setMouseInteractive(true);
    mainWindow.show();
    mainWindow.focus();
  } else {
    if (!mainWindow.isVisible()) mainWindow.showInactive();
    setMouseInteractive(cursorOverIsland());
  }
  mainWindow.webContents.send('island:mode', { mode: next, reason });
}

function setWindowExpanded(expanded) {
  if (expanded) {
    clearTimeout(hideDelayTimer);
    setIslandMode('expanded', 'expand');
  } else {
    setIslandMode('compact', 'collapse');
  }
}

function wakeForAlert(durationMs = 6800, reason = 'alert') {
  alertHoldUntil = Math.max(alertHoldUntil, Date.now() + durationMs);
  clearTimeout(hideDelayTimer);
  if (islandMode === 'peek') {
    setIslandMode('compact', reason);
  }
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
  const initialMode = store && store.getAll().autoHide ? 'peek' : 'compact';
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
    setMouseInteractive(cursorOverIsland());
    mainWindow.webContents.send('island:mode', { mode: islandMode, reason: 'init' });
  });

  mainWindow.on('blur', () => {
    if (store && store.getAll().autoCollapseOnBlur && isExpanded && !isPinned) {
      const target = store.getAll().autoHide ? 'peek' : 'compact';
      setIslandMode(target, 'blur');
      return;
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function applyLaunchAtLogin(enabled) {
  const openAtLogin = Boolean(enabled);
  try {
    if (process.platform === 'win32') {
      const settings = app.isPackaged
        ? { openAtLogin }
        : // Windows does not quote args in the Run entry: "TI Camilo" would split at the space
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
    if (mainWindow.isVisible()) {
      setWindowExpanded(!isExpanded);
      mainWindow.webContents.send('shortcut:toggle', { expanded: isExpanded });
    } else {
      mainWindow.show();
    }
  });
}

function pushNotification(item, isLive = true) {
  const st = store.getAll();
  const muted = Array.isArray(st.mutedApps) ? st.mutedApps : [];
  if (muted.includes(item.app)) return;

  recentNotifications = [item, ...recentNotifications.filter((x) => x.id !== item.id)].slice(0, 30);

  if (isLive && mainWindow && !mainWindow.isDestroyed()) {
    wakeForAlert(6800, 'notif');
    mainWindow.webContents.send('notif:new', item);
  }
  if (isLive && !item.remote && st.mirrorNotificationsLan && lanBridge) {
    lanBridge.sendNotificationToPeers(item);
  }
}

let notifAccess = 'ok'; // macOS: 'permission' until Tiggo gets Full Disk Access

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

  // Guard: never run two Python readers at once if one is slow
  notifPolling = true;
  let res;
  try {
    res = await readSystemNotifications(notifSeeded ? lastNotifId : 0, 15);
  } finally {
    notifPolling = false;
  }
  if (process.platform === 'darwin') setNotifAccess(res.error === 'permission' ? 'permission' : 'ok');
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
  notifTimer = setInterval(pollWindowsNotifications, 3000);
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
  ipcMain.handle('island:set-wide', (_e, wide) => {
    pillWide = Boolean(wide);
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
  ipcMain.handle('lan:connect', (_e, { address, pin }) => lanBridge.connectToPeer(address, pin));
  ipcMain.handle('lan:disconnect', (_e, address) => lanBridge.disconnectPeer(address));
  ipcMain.handle('lan:send-clipboard', (_e, text) => {
    const payload = text || clipboard.readText();
    return lanBridge.sendClipboardToPeers(payload);
  });
  ipcMain.handle('lan:wave', () => lanBridge.sendWaveToPeers());
  ipcMain.handle('lan:send-file', (_e, { address, filePath }) =>
    // sendFileToPeer only accepts peers that are connected and paired
    lanBridge.sendFileToPeer(String(address || ''), String(filePath || ''))
  );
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
      setWindowExpanded(true);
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
    if (expandedForAgent && pendingAgentIds.size === 0) setWindowExpanded(false);
  });
  lanBridge.on('peers-updated', (snapshot) => send('lan:peers-updated', snapshot));
  lanBridge.on('file-received', (info) => {
    setWindowExpanded(true);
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
    if (mainWindow) setWindowExpanded(true);
  });
}

app.whenReady().then(async () => {
  if (!gotInstanceLock) return;
  store = new LocalStore(app.getPath('userData'));
  lanBridge = new LanBridge(store);
  writeHookToken(lanBridge.getHookToken());

  try {
    await lanBridge.start();
  } catch (err) {
    console.error('LAN Bridge start error:', err.message);
    if (err.code === 'EADDRINUSE') {
      dialog.showErrorBox('Tiggo', 'A porta 3847 já está em uso (outro Tiggo aberto?). A sincronização LAN e o hook ficam desligados até fechar o outro.');
    }
  }

  registerIpc();
  wireLanEvents();
  createWindow();
  createTray();
  applyLaunchAtLogin(store.getAll().launchAtLogin !== false);
  startNotificationWatcher();
  startClipboardWatcher();
  startHardwareWatcher();
  startHoverSensor();
  startUpdater();

  // Global shortcuts (cross-platform: Ctrl+Shift+Space on Win, Cmd+Shift+Space on Mac)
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
    mainWindow.webContents.send('shortcut:toggle', { expanded: isExpanded });
  });

  screen.on('display-metrics-changed', () => setIslandMode(islandMode, 'display'));
});

// Same model as Nuvra Dock: a new release installs itself, then Tiggo opens again
function startUpdater() {
  updater = new Updater({
    version: app.getVersion(),
    dir: path.join(app.getPath('userData'), 'updates'),
    exePath: process.execPath,
    packaged: app.isPackaged,
    isEnabled: () => store.getAll().autoUpdate !== false,
    // never in the middle of something: island open or an agent waiting for an answer
    isBusy: () => islandMode === 'expanded' || pendingAgentIds.size > 0,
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

function startHoverSensor() {
  hoverTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !store) return;
    // Transparent window: only the island itself takes clicks, the rest passes through
    const overIsland = cursorOverIsland();
    // Expanded too: a short panel must not leave a dead (click-blocking) area below it
    setMouseInteractive(overIsland);

    const st = store.getAll();
    if (st.autoHide === false) return;
    if (islandMode === 'expanded') return;

    const pt = screen.getCursorScreenPoint();
    const { bounds } = screen.getPrimaryDisplay();
    const centerX = bounds.x + bounds.width / 2;
    const withinTopZone = pt.y <= bounds.y + 10 && Math.abs(pt.x - centerX) <= 155;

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
            store.getAll().autoHide !== false &&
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
      if (isSensitiveClipboard()) return;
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
  wakeForAlert(holdMs, kind);
  mainWindow.webContents.send('system:micro-alert', { title, sub, kind });
}

async function pollHardwareStatus() {
  if (process.platform !== 'win32' || hardwarePolling || !store) return;
  if (store.getAll().hardwareIndicators === false) return;
  hardwarePolling = true;
  let next;
  try {
    next = await getHardwareStatus();
  } finally {
    hardwarePolling = false;
  }
  if (!next) return;

  const prev = lastHardwareStatus;
  lastHardwareStatus = next;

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
  if (process.platform !== 'win32') return;
  pollHardwareStatus();
  hardwareTimer = setInterval(pollHardwareStatus, 1800);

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
  if (hoverTimer) clearInterval(hoverTimer);
  if (hideDelayTimer) clearTimeout(hideDelayTimer);
  if (lanBridge) lanBridge.stop();
  stopPowerShellHost();
  if (store) store.flush();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
