console.log('=== PRELOAD.JS RUNNING ===');
const { contextBridge, ipcRenderer } = require('electron');

// Helper to safely register an IPC listener without stacking duplicates
function safeOn(channel, handler) {
  ipcRenderer.removeAllListeners(channel);
  ipcRenderer.on(channel, handler);
}

contextBridge.exposeInMainWorld('api', {
  // Config management
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (config) => ipcRenderer.invoke('save-config', config),
  getTwitchFollows: () => ipcRenderer.invoke('get-twitch-follows'),
  
  // Account logins via Modal Windows
  openLoginModal: (platform) => ipcRenderer.invoke('open-login-modal', { platform }),
  setTwitchToken: (token) => ipcRenderer.invoke('set-twitch-token', token),
  setGoogleCookies: (blob) => ipcRenderer.invoke('set-google-cookies', blob),
  getExtensionInfo: () => ipcRenderer.invoke('get-extension-info'),
  // Replaces the extension pairing code; resolves { pairingCode }.
  rotatePairingCode: () => ipcRenderer.invoke('rotate-pairing-code'),
  // TV link; each resolves { enabled, listening, port, addresses, code, error }.
  getTvLinkInfo: () => ipcRenderer.invoke('get-tv-link-info'),
  setTvLinkEnabled: (enabled) => ipcRenderer.invoke('set-tv-link-enabled', enabled === true),
  rotateTvLinkCode: () => ipcRenderer.invoke('rotate-tv-link-code'),
  openExtensionFolder: () => ipcRenderer.invoke('open-extension-folder'),
  logoutPlatform: (platform) => ipcRenderer.invoke('logout-platform', { platform }),
  onLoginSuccess: (callback) => safeOn('login-success', (event, data) => callback(data)),
  onSessionExpired: (callback) => safeOn('session-expired', (event, data) => callback(data)),
  
  // Streamer management
  addStreamer: (platform, username) => ipcRenderer.invoke('add-streamer', { platform, username }),
  deleteStreamer: (platform, username) => ipcRenderer.invoke('delete-streamer', { platform, username }),
  
  // Extension management
  selectExtensionFolder: () => ipcRenderer.invoke('select-extension-folder'),
  // { unavailable: [path] }: folders not reachable at the last load (a drive
  // not mounted yet). They stay in the list until the user removes them.
  getExtensionStatus: () => ipcRenderer.invoke('get-extension-status'),
  
  // Actions
  forceScan: () => ipcRenderer.invoke('force-scan'),
  openStreamContainer: (platform, username) => ipcRenderer.invoke('open-stream-container', { platform, username }),
  closeStreamContainer: (platform, username) => ipcRenderer.invoke('close-stream-container', { platform, username }),
  popoutStream: (platform, username, url) => ipcRenderer.invoke('popout-stream', { platform, username, url }),
  updateActiveTabs: (tabsList) => ipcRenderer.invoke('update-active-tabs', tabsList),
  syncPlatformSchedules: () => ipcRenderer.invoke('sync-platform-schedules'),

  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  downloadClip: (url, filename) => ipcRenderer.invoke('download-clip', url, filename),
  openClipWindow: (url) => ipcRenderer.invoke('open-clip-window', url),

  // Config backup / transfer
  exportConfig: () => ipcRenderer.invoke('export-config'),
  importConfig: () => ipcRenderer.invoke('import-config'),

  // Queries
  getRecentLogs: () => ipcRenderer.invoke('get-recent-logs'),
  getActiveContainers: () => ipcRenderer.invoke('get-active-containers'),
  // Last scan's statuses, so a reloaded dashboard need not wait a full interval.
  getStatuses: () => ipcRenderer.invoke('get-statuses'),

  // Event listeners (Main -> Renderer) — using safeOn to prevent listener stacking
  onLogMessage: (callback) => {
    safeOn('log-message', (event, message) => callback(message));
  },
  onWatchTimeUpdate: (callback) => {
    safeOn('watch-time-update', (event, data) => callback(data));
  },
  onStatusUpdate: (callback) => {
    safeOn('status-update', (event, results) => callback(results));
  },
  // TV link state, whenever it changes (started, failed, retried, stopped).
  onTvLinkState: (callback) => {
    safeOn('tv-link-state', (event, info) => callback(info));
  },
  onCountdownUpdate: (callback) => {
    safeOn('countdown-update', (event, seconds) => callback(seconds));
  },
  onActiveContainersUpdate: (callback) => {
    safeOn('active-containers-update', (event, openContainers) => callback(openContainers));
  },
  onOpenStreamTab: (callback) => {
    safeOn('open-stream-tab', (event, data) => callback(data));
  },
  onCloseStreamTab: (callback) => {
    safeOn('close-stream-tab', (event, data) => callback(data));
  },
  onCloseAllStreamTabs: (callback) => {
    safeOn('close-all-stream-tabs', (event) => callback());
  },
  onReloadStreamContainers: (callback) => {
    safeOn('reload-stream-containers', (event) => callback());
  },
  onStreamPopoutClosed: (callback) => {
    safeOn('stream-popout-closed', (event, data) => callback(data));
  },

  // Extension catalog
  listCatalogExtensions: () => ipcRenderer.invoke('list-catalog-extensions'),
  installCatalogExtension: (id) => ipcRenderer.invoke('install-catalog-extension', { id }),
  uninstallCatalogExtension: (id) => ipcRenderer.invoke('uninstall-catalog-extension', { id }),

  // Auto-Updater
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  onUpdateStatus: (callback) => {
    safeOn('update-status', (event, payload) => callback(payload));
  }
});
