const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('tiggoAPI', {
  // Window & Island state
  setExpanded: (expanded) => ipcRenderer.invoke('island:set-expanded', expanded),
  setPinned: (pinned) => ipcRenderer.invoke('island:set-pinned', pinned),
  setAutoHide: (enabled) => ipcRenderer.invoke('island:set-autohide', enabled),
  setIslandHeight: (height) => ipcRenderer.invoke('island:set-height', height),
  wakeIsland: () => ipcRenderer.invoke('island:wake'),
  setPillWide: (wide) => ipcRenderer.invoke('island:set-wide', Boolean(wide)),
  setAutoStart: (enabled) => ipcRenderer.invoke('system:set-autostart', enabled),
  createDesktopShortcut: () => ipcRenderer.invoke('system:create-shortcut'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  hideIsland: () => ipcRenderer.invoke('island:hide'),
  getNotifAccess: () => ipcRenderer.invoke('notif:access'),
  openNotifAccessSettings: () => ipcRenderer.invoke('notif:open-access-settings'),
  getState: () => ipcRenderer.invoke('store:get'),
  updateState: (partial) => ipcRenderer.invoke('store:update', partial),
  getUpdateStatus: () => ipcRenderer.invoke('update:status'),
  checkForUpdate: () => ipcRenderer.invoke('update:check'),
  incrementWater: (delta) => ipcRenderer.invoke('water:increment', delta),

  // Media
  getNowPlaying: () => ipcRenderer.invoke('media:now-playing'),
  mediaControl: (action) => ipcRenderer.invoke('media:control', action),

  // Agents & Claude Hook
  resolvePermission: (id, decision) => ipcRenderer.invoke('agent:resolve', { id, decision }),
  simulatePermission: () => ipcRenderer.invoke('agent:simulate'),
  getHookSnippet: (agent) => ipcRenderer.invoke('agent:hook-snippet', agent),

  // Voice & Clipboard
  copyAndPasteText: (text, autoPaste) => ipcRenderer.invoke('voice:commit', { text, autoPaste }),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  getClipboardHistory: () => ipcRenderer.invoke('clipboard:history'),
  clearClipboardHistory: () => ipcRenderer.invoke('clipboard:clear-history'),

  // File Converter & LAN Drop
  getFilePath: (file) => webUtils.getPathForFile(file),
  convertDataFile: (inputPath, targetFormat) =>
    ipcRenderer.invoke('converter:data', { inputPath, targetFormat }),
  saveImageConverted: (inputPath, targetFormat, base64Data) =>
    ipcRenderer.invoke('converter:image', { inputPath, targetFormat, base64Data }),
  revealFile: (filePath) => ipcRenderer.invoke('file:reveal', filePath),

  // LAN Sync (Windows <-> Mac)
  getPeers: () => ipcRenderer.invoke('lan:peers'),
  connectPeer: (address, pin) => ipcRenderer.invoke('lan:connect', { address, pin }),
  disconnectPeer: (address) => ipcRenderer.invoke('lan:disconnect', address),
  sendClipboardToPeers: (text) => ipcRenderer.invoke('lan:send-clipboard', text),
  sendWaveToPeers: () => ipcRenderer.invoke('lan:wave'),
  sendFileToPeer: (address, filePath) => ipcRenderer.invoke('lan:send-file', { address, filePath }),

  // Notifications (Windows Toast Watcher + LAN Mirror)
  getNotifications: () => ipcRenderer.invoke('notif:list'),
  clearNotifications: () => ipcRenderer.invoke('notif:clear'),
  simulateNotification: () => ipcRenderer.invoke('notif:simulate'),
  toggleMuteApp: (appName) => ipcRenderer.invoke('notif:toggle-mute', appName),

  // Hardware privacy & system status
  getHardwareStatus: () => ipcRenderer.invoke('system:hardware-status'),

  // Main -> Renderer events
  onEvent: (channel, handler) => {
    const allowed = [
      'agent:permission',
      'agent:permission-resolved',
      'lan:peers-updated',
      'lan:file-received',
      'lan:remote-clipboard',
      'lan:remote-wave',
      'clipboard:updated',
      'clipboard:preview',
      'hardware:status',
      'system:micro-alert',
      'notif:new',
      'notif:seed',
      'notif:access',
      'island:mode',
      'shortcut:voice',
      'shortcut:toggle',
      'update:status',
      'update:installing'
    ];
    if (!allowed.includes(channel)) return () => {};
    const listener = (_event, data) => handler(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  }
});
