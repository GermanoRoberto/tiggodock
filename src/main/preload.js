const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('tiggoAPI', {
  // Window & Island state
  setExpanded: (expanded) => ipcRenderer.invoke('island:set-expanded', expanded),
  setPinned: (pinned) => ipcRenderer.invoke('island:set-pinned', pinned),
  setAutoHide: (enabled) => ipcRenderer.invoke('island:set-autohide', enabled),
  setIslandHeight: (height) => ipcRenderer.invoke('island:set-height', height),
  wakeIsland: () => ipcRenderer.invoke('island:wake'),
  alertOver: () => ipcRenderer.invoke('island:alert-over'),
  getIdleSeconds: () => ipcRenderer.invoke('system:idle-seconds'),
  sayHello: () => ipcRenderer.invoke('island:hello'),
  setPillSize: (size) => ipcRenderer.invoke('island:set-pill-size', String(size)),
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
  setLanEnabled: (enabled) => ipcRenderer.invoke('lan:set-enabled', Boolean(enabled)),
  createPairCode: () => ipcRenderer.invoke('lan:pair-code'),
  connectPeer: (address, code) => ipcRenderer.invoke('lan:connect', { address, code }),
  disconnectPeer: (id) => ipcRenderer.invoke('lan:disconnect', id),
  forgetPeer: (id) => ipcRenderer.invoke('lan:forget', id),
  sendClipboardToPeers: (text) => ipcRenderer.invoke('lan:send-clipboard', text),
  sendWaveToPeers: () => ipcRenderer.invoke('lan:wave'),
  sendFileToPeer: (id, filePath) => ipcRenderer.invoke('lan:send-file', { id, filePath }),

  // Notifications (Windows Toast Watcher + LAN Mirror)
  getNotifications: () => ipcRenderer.invoke('notif:list'),
  clearNotifications: () => ipcRenderer.invoke('notif:clear'),
  openNotification: (id) => ipcRenderer.invoke('notif:open', id),
  simulateNotification: () => ipcRenderer.invoke('notif:simulate'),
  toggleMuteApp: (appName) => ipcRenderer.invoke('notif:toggle-mute', appName),

  // Commands, reminders and the cat's sign
  runCommand: (text) => ipcRenderer.invoke('command:run', text),
  previewCommand: (text) => ipcRenderer.invoke('command:preview', text),
  dictate: () => ipcRenderer.invoke('command:dictate'),
  showSign: (show, asks) => ipcRenderer.invoke('island:sign', Boolean(show), Boolean(asks)),
  getReminders: () => ipcRenderer.invoke('reminders:list'),
  addReminder: (item) => ipcRenderer.invoke('reminders:add', item),
  removeReminder: (id) => ipcRenderer.invoke('reminders:remove', id),

  // Volume, album art, seek
  getVolume: () => ipcRenderer.invoke('volume:get'),
  setVolume: (level) => ipcRenderer.invoke('volume:set', level),
  setMuted: (on) => ipcRenderer.invoke('volume:mute', on),
  getAlbumArt: () => ipcRenderer.invoke('media:art'),
  seekMedia: (seconds) => ipcRenderer.invoke('media:seek', seconds),

  // Weather & agenda
  searchCity: (name) => ipcRenderer.invoke('weather:search', name),
  setCity: (city) => ipcRenderer.invoke('weather:set-city', city),
  getWeather: () => ipcRenderer.invoke('weather:get'),
  getAgenda: (force) => ipcRenderer.invoke('agenda:get', force),
  addAgenda: (url) => ipcRenderer.invoke('agenda:add', url),
  removeAgenda: (url) => ipcRenderer.invoke('agenda:remove', url),

  // File shelf & screenshots
  getShelf: () => ipcRenderer.invoke('shelf:list'),
  addToShelf: (paths) => ipcRenderer.invoke('shelf:add', paths),
  removeFromShelf: (id) => ipcRenderer.invoke('shelf:remove', id),
  clearShelf: () => ipcRenderer.invoke('shelf:clear'),
  openShelfItem: (id) => ipcRenderer.invoke('shelf:open', id),
  revealShelfItem: (id) => ipcRenderer.invoke('shelf:reveal', id),
  dragShelfItem: (id) => ipcRenderer.send('shelf:drag', id),
  takeScreenshot: () => ipcRenderer.invoke('screenshot:take'),

  // AI with the person's own key (the key itself never comes back to the window)
  getAiStatus: () => ipcRenderer.invoke('ai:status'),
  setAiKey: (key) => ipcRenderer.invoke('ai:set-key', key),
  getAiModels: () => ipcRenderer.invoke('ai:models'),
  setAiModel: (model) => ipcRenderer.invoke('ai:set-model', model),
  askAi: (text) => ipcRenderer.invoke('ai:ask', text),
  resetAi: () => ipcRenderer.invoke('ai:reset'),
  openAiKeyPage: () => ipcRenderer.invoke('ai:key-page'),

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
      'game:state',
      'notif:seed',
      'notif:access',
      'island:mode',
      'shortcut:voice',
      'shortcut:toggle',
      'update:status',
      'update:installing',
      'reminder:due',
      'reminders:updated',
      'agenda:soon',
      'name:ask',
      'shelf:updated',
      'toast'
    ];
    if (!allowed.includes(channel)) return () => {};
    const listener = (_event, data) => handler(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  }
});
