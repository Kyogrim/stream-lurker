const { app, BrowserWindow, ipcMain, session, dialog, net, Notification, Tray, Menu, nativeImage, shell, protocol, screen, autoUpdater: nativeUpdater } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { autoUpdater } = require('electron-updater');
const { extractZipBuffer } = require('./main/safe-unzip');
const { migrateProfileCookies } = require('./main/cookie-migration');
const {
  DASHBOARD_SCHEME, DASHBOARD_URL, DASHBOARD_SCHEME_PRIVILEGES,
  createDashboardHandler, migrateFileOriginStorage,
} = require('./main/dashboard-protocol');
const {
  isPlatformUrl, isLoginPopupUrl, isUserGestureInput, isAllowedTopLevelUrl, isAllowedFrameUrl, mayOpenExternally,
  sanitizeWebviewAttach, isBlockedStreamLoad, isPermissionAllowed, isTrustedDashboardSender,
  createExternalOpenGate, createLogThrottle, createDownloadAllowlist,
} = require('./main/web-security');
const { sanitizeConfig, droppedStreamerLines, scanIntervalMs, streamerPlatform, streamerName } = require('./main/config-sanitize');
const { SCAN_REQUEST_TIMEOUT_MS, fetchTextWithDeadline, parseJsonBody } = require('./main/scan-fetch');
const {
  checkTwitchGql, checkTwitchHelix, mergeFallbackResults, createMissingLoginCheck, logMissingLogins,
  twitchCredentialKey, createTwitchTokenCache,
} = require('./main/twitch-scan');
const { createKickSlugs, checkKickChannel } = require('./main/kick-scan');
const { youtubePageRequest, parseYoutubeLivePage } = require('./main/youtube-live');
const { pagePlaysVideo } = require('./main/youtube-player');
const { createStreamLiveness } = require('./main/stream-liveness');
const { createPlaybackCredit } = require('./main/playback-credit');
const { loadRules: loadPopoutRules, noteUser, watchPopout } = require('./main/popout-watch');
const { applyScanResults, streamerMode, scanTargets, listedResults, dashboardResults } = require('./main/scan-planner');
const { createSingleFlight } = require('./main/scan-runner');
const { createFatalReporter, createLoadGuard, formatConsoleMessage } = require('./main/app-log');
const {
  loadConfigFromDisk, readConfigFileResult, saveConfigFile, writeFileDurably, replaceFileDurably,
  keepUnreadConfig, writePreimportCopy, saveWithRetry, createSaveAlarm, saveErrorReason,
} = require('./main/config-store');
const { syncLoginItem } = require('./main/login-item');
const { createAlertKeeper, createPendingOpens } = require('./main/live-alerts');
const { spoofedChromeVersion, normalizeUserAgent, applyClientHints, cellUserAgent } = require('./main/ua-spoof');
const { createDashboardHealth } = require('./main/dashboard-health');
const { sessionLengthMs, creditMinute, capLongestSessions } = require('./main/session-stats');
const { existingDir, extensionPickerDir } = require('./main/dialog-dirs');
const { runPageScript, runScriptWithin, createProbeGate, settleWithin } = require('./main/hidden-page');
const {
  parseCookieBlob, planCookieWrites, applyCookiePlan, removalUrl,
  isYouTubeCookieDomain, isCookieDomainOf, youtubeJarCookies, assignPastedYouTubeDomains, hasGoogleSessionCookies,
} = require('./main/cookie-import');
const {
  placeholderName, isPlaceholderName, sameAccountName, kickTokenIn, hasKickSessionToken, youtubeAuthFingerprint,
  isNewYouTubeSignIn, youtubeRenameDecision, createAccountEpochs, createSyncTickets, createManualImports,
} = require('./main/account-state');
const {
  createExpiryJudge, resyncOutcome, kickSessionState, readSettled, lookAtTwitchSession, mayAnnounceAtLaunch,
} = require('./main/session-health');
const { resolveTwitchUser: resolveTwitchUserVia, twitchUserFailureMessage, describeTwitchUserResult } = require('./main/twitch-user');
const { createLoginFlow } = require('./main/login-flow');
const { KICK_USER_SCRIPT, kickNameFrom, kickNameToStore } = require('./main/kick-user');
const {
  rendererConfigPatch, importedConfig, repairWatchTime, exportableConfig, channelNameProblem,
  normalizePairingCode, newPairingCode, isSignedOutIn, signedOutReasonIn, withSignedOut,
  createDashboardCopyGate, platformsTurnedOn,
} = require('./main/config-boundary');
const {
  createReceiverHandler, createReceiverServer, createPairingGuard, listenOnFirstPort, autoSyncRefusalFor,
} = require('./main/cookie-receiver');
const {
  extensionPathKey, planExtensionSync, isInsideDir, checkReleaseAsset,
  findManifestRoot, readStagedManifest, promoteStaged, createInstallLocks,
} = require('./main/extension-sync');
const { clipDownloadUrl, clipPageUrl, clipFileName } = require('./main/clip-download');
const { createScheduleSync, shouldStoreSchedule } = require('./main/schedule-sync');
const { HANG_GRACE_MS, watchForHang } = require('./main/hang-watch');
const { LIVE_STATUS_FILE, createLiveStatusWriter } = require('./main/live-status');
const { dashboardRequest, presentNewWindow } = require('./main/dashboard-window');
const { createQuitSave } = require('./main/quit-save');
const { describeUpdateError, updateErrorLogLine } = require('./main/update-error');
const { fitWindow } = require('./main/window-size');

// One process per profile. Two Electron processes sharing a profile race the
// cookie store (a real one was wiped this way) and overwrite each other's
// config.json. A second launch just brings the running window forward (see the
// 'second-instance' handler); it must exit before touching anything.
if (!app.requestSingleInstanceLock()) {
  process.exit(0);
}

// Any stray main-process error is logged and the app keeps running. Without a
// listener Electron shows a modal error box that stops every scan, save and
// tray click until someone dismisses it (see app-log.js). Registered before
// anything else can throw.
const reportFatal = createFatalReporter({
  log: (text) => addLog(text),
  filePath: () => path.join(app.getPath('userData'), 'logs', 'main-errors.log'),
});
// Told by the last line of this file that it loaded. A throw before then is
// this script failing to load: no whenReady handler, window or tray will ever
// exist, and the single-instance lock held above would make every relaunch
// exit silently (see app-log.js). So it says so, with a modal box since
// nothing else is running for it to stop, and exits, releasing the lock.
const mainScript = createLoadGuard({
  report: reportFatal,
  onLoadFailure: (err) => {
    try {
      dialog.showErrorBox('Stream Lurker could not start',
        `${err && err.stack ? err.stack : err}\n\nDetails are in ${path.join(app.getPath('userData'), 'logs', 'main-errors.log')}.`);
    } catch (e) { /* still exit */ }
    app.exit(1);
  },
});
process.on('uncaughtException', (err, origin) => mainScript.uncaught(err, origin));
process.on('unhandledRejection', (reason) => reportFatal('unhandledRejection', reason));

// For fire-and-forget work (timers, background checks): a throw or rejection
// is logged under its name instead of surfacing as an unhandled error.
function runSafely(label, fn) {
  return (...args) => {
    try {
      return Promise.resolve(fn(...args)).catch((err) => reportFatal(label, err));
    } catch (err) {
      reportFatal(label, err);
      return Promise.resolve();
    }
  };
}

// Must run before any session exists and before 'ready': Electron 42+ deletes a
// cookie database it considers too old to migrate, taking every platform login
// with it. See cookie-migration.js. Logged once addLog is usable.
const cookieMigrationResults = migrateProfileCookies(app.getPath('userData'));

// The dashboard is served from app://bundle (see dashboard-protocol.js). A
// scheme's privileges can only be registered before 'ready'.
protocol.registerSchemesAsPrivileged([{ scheme: DASHBOARD_SCHEME, privileges: DASHBOARD_SCHEME_PRIVILEGES }]);

// Disable backgrounding, occlusion, and timer throttling for hidden windows to ensure Kasada challenges run correctly
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows', 'true');
app.commandLine.appendSwitch('disable-renderer-backgrounding', 'true');
app.commandLine.appendSwitch('disable-background-timer-throttling', 'true');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// Constants
const TWITCH_PUBLIC_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

// Global variables
let mainWindow = null;
let tray = null;
const activeWindows = new Map(); // Key: platform:username -> true
const sessionStarts = new Map(); // Key: platform:username -> session start timestamp (ms), for duration tracking
// Key: platform:username -> minutes the ticker credited to the open session,
// which is what a session's length is measured in (see session-stats.js).
const sessionMinutes = new Map();
const popoutWindows = new Map(); // Key: platform:username -> always-on-top BrowserWindow (pop-out / PiP)
const popoutWatches = new WeakMap(); // Such a BrowserWindow -> its watch (main/popout-watch.js)
// Renderer crash recovery, and whether minutes currently count (see
// dashboard-health.js).
const dashboardHealth = createDashboardHealth();
let dashboardReloadTimer = null;
// Go-live toasts stay referenced until clicked, or their click would be lost
// (see live-alerts.js).
const liveAlerts = createAlertKeeper();
// Streams whose toast was clicked while the dashboard was dead; opened when it
// has loaded again (see live-alerts.js).
const pendingAlertOpens = createPendingOpens();
// Extension folders that were not reachable at the last load (an unmounted
// drive). They stay in config.extensions; only the user removes an entry.
const unavailableExtensions = new Set();
// Where the Open dialogs start next time (see dialog-dirs.js). In memory only:
// a config field would travel in every exported backup for no benefit.
let lastExtensionPickDir = null;
let lastConfigDir = null;
// Folders the user picked in select-extension-folder and main vetted. The
// dashboard adds an extension by saving its list with the new path in it;
// save-config accepts a new path only from here (see config-boundary.js).
const approvedExtensionPaths = new Set();
// Set when config.json exists but could not be read: the app runs on defaults
// in memory and saveConfig writes nothing, so the user's file is never
// overwritten (see config-store.js).
let configWriteLocked = false;
// Whether loadConfig has run at all. Until it has, `config` is the in-code
// defaults with writes unlocked, and any save would replace the user's file.
let configLoadAttempted = false;
let configLockReason = '';
// Set while .bak stands in for a config.json that could not be read: that file
// is healthy and one save newer, so the first save keeps it (keepUnreadConfig).
let configUnread = false;
let configSkipLogged = false;
let configBackupWarned = false;
let configFlushWarned = false;
let lastSaveError = '';
let lastSaveReason = ''; // the same, in words for the dashboard
let lastSavedJson = null; // what the last successful save wrote
let configPromptOpen = false;
// Refuses saves from a dashboard that still holds the defaults after a Retry.
const dashboardCopy = createDashboardCopyGate();
let config = {
  streamers: [],
  checkInterval: 3, // in minutes
  autoOpen: true,
  twitchClientId: '',
  twitchClientSecret: '',
  extensions: [], // List of absolute paths to unpacked extensions
  maxTwitchTabs: 2,
  maxKickTabs: 2,
  maxYoutubeTabs: 2,
  maxRumbleTabs: 2,
  twitchEnabled: true,
  kickEnabled: true,
  youtubeEnabled: true,
  rumbleEnabled: false, // Coming soon — Rumble support is not yet available; locked off in the UI.
  disabledAutoQuality: {},
  calendarEvents: [],
  syncedCalendarEvents: [],
  seventvLastUpdated: null
};
// Pristine copy, so a retried load does not merge over what the app did while
// it was running on defaults.
const CONFIG_DEFAULTS_JSON = JSON.stringify(config);

// Map of already opened stream session identifiers to prevent opening duplicate tabs/windows
// We store "platform:username:<broadcast id | liveSince | dateString>" (see scan-planner.js)
const openedSessions = new Map(); // key -> last seen timestamp, for time-based eviction
const notifiedSessions = new Map(); // key -> last seen timestamp; alert dedupe, separate from opening
// Per open stream: when a scan last confirmed it live. Gates auto-close and
// watch-time credit (see stream-liveness.js).
const streamLiveness = createStreamLiveness();
// Per YouTube channel: the broadcasts its open cell has been on, so it follows
// the channel to the next one (see scan-planner.js).
const cellSessions = new Map();
// Kick channels whose URL name is not the name they are monitored under.
const kickSlugs = createKickSlugs();
// Twitch logins without a channel: the Helix path's memory of them, and which
// ones the activity log already named (see twitch-scan.js).
const markMissingLogins = createMissingLoginCheck();
const loggedMissingLogins = new Set();
// Per open stream: what its player was last seen doing, in the grid and in its
// pop-out. A minute needs both answers (see playback-credit.js).
const playbackCredit = createPlaybackCredit();
// The last scan's statuses, for a dashboard that (re)loads between scans.
let lastScanResults = [];
// Who is live, written for other programs on this PC after every scan
// (see live-status.js).
const liveStatusWriter = createLiveStatusWriter({
  filePath: path.join(app.getPath('userData'), LIVE_STATUS_FILE),
  log: (text) => addLog(text),
});

let pollIntervalId = null;
let countdownTimerId = null;
let nextScanTime = 0;
const logs = [];

// Spoofed Chrome identity for the embedded browser: Electron's UA without the
// Electron and app tokens, at floor(engine, 137), so it only ever raises the
// version and follows every Electron upgrade on its own. The UA string, the
// Sec-CH-UA headers and the preload's navigator.userAgentData must agree, or
// bot detection flags the mismatch as "browser not supported" (see
// ua-spoof.js). Every persist:default window, login included, uses
// normalizedUserAgent, except YouTube cells and pop-outs (cellUserAgent).
const SPOOF_CHROME = spoofedChromeVersion(process.versions.chrome);

let normalizedUserAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${SPOOF_CHROME.full} Safari/537.36`;

// Twitch OAuth app token, keyed to the credentials that minted it
const twitchTokens = createTwitchTokenCache();

// True while `config` holds something that is not on disk: minutes and sessions
// waiting for the one-minute flush, or a save that failed. Only a save that
// lands clears it.
let watchTimeDirty = false;

// Helper to add a log entry and send it to the UI
function addLog(text) {
  const timestamp = new Date().toLocaleTimeString();
  const logEntry = `[${timestamp}] ${text}`;
  logs.push(logEntry);
  if (logs.length > 200) logs.shift(); // Keep last 200 logs

  console.log(logEntry);

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('log-message', logEntry);
  }
}

// Get config path in appData
function getConfigPath() {
  const userDataPath = app.getPath('userData');
  return path.join(userDataPath, 'config.json');
}

// Read and parse a JSON object file (an imported backup). null if it is
// missing, unreadable, or not a JSON object.
function readConfigFile(filePath) {
  const r = readConfigFileResult(filePath);
  return r.status === 'ok' ? r.data : null;
}

// Load configuration, preferring config.json and falling back to the .bak copy
// written by saveConfig, then the daily copies (config.json.daily.bak, then
// config.json.daily.prev.bak). A damaged file is always preserved as
// config.json.corrupt-<timestamp>.json, the timestamp being ISO 8601 with ':'
// and '.' turned into '-' (config.json.corrupt-2026-09-27T14-03-11-123Z.json;
// a damaged .bak becomes config.json.bak.corrupt-<timestamp>.json). Defaults
// are written only when nothing is on disk; a file that exists but cannot be
// read (locked by a backup or sync tool, an unreachable drive) turns saving
// off instead, so it is never overwritten (see config-store.js).
function loadConfig() {
  configLoadAttempted = true;
  try {
    const configPath = getConfigPath();
    const result = loadConfigFromDisk(configPath, { log: addLog });
    const loaded = result.status === 'loaded' || result.status === 'recovered' ? result.data : null;
    const recovered = result.status === 'recovered';
    configWriteLocked = false;
    configLockReason = '';
    configUnread = false;

    if (loaded) {
      config = { ...config, ...loaded };

      // Initialize defaults for new settings. A watch-time container that is
      // not a plain object is replaced: `[]` passed the old falsy checks, and
      // every minute set on it was then dropped by JSON.stringify.
      const repairedWatch = repairWatchTime(config);
      if (repairedWatch.length) addLog(`[Config] Repaired unusable watch-time data: ${repairedWatch.join(', ')}.`);
      if (!config.calendarEvents) config.calendarEvents = [];
      if (!config.syncedCalendarEvents) config.syncedCalendarEvents = [];
      if (!config.seventvLastUpdated) config.seventvLastUpdated = null;
      if (!config.defaultQuality) config.defaultQuality = '160p';
      if (!config.disabledAutoQuality) config.disabledAutoQuality = {};
      if (!config.accounts) config.accounts = {};
      // Anyone with an existing config has already found their way around, so
      // don't greet upgraders with the first-run guide.
      if (config.onboardingComplete == null) config.onboardingComplete = true;
      // Up to 0.14 the app stored 'Kick User' for anyone who had ever opened a
      // Kick stream. The first start of a later version sets
      // dashboardStorageMigrated, seconds before validateSavedSessions looks at
      // the account, so this is kept for a start that ends in between.
      if (!config.accounts.kick) delete config.kickFrom014;
      else if (!loaded.dashboardStorageMigrated) config.kickFrom014 = true;

      // Rumble is a "coming soon" feature — force it off regardless of any
      // stale saved value so the scanner never polls it.
      config.rumbleEnabled = false;

      // Before anything reads the list or the interval: one bad entry used to
      // make every scan throw, and a null interval a 1 ms scan loop.
      sanitizeIncomingConfig(config, 'config.json');

      // Longest sessions used to be wall-clock time, sleep included; one
      // session can never exceed that streamer's total, and the overall
      // record never exceeds the largest per-streamer one (see
      // session-stats.js).
      const repaired = capLongestSessions(config.watchTime);
      if (repaired.length) addLog(`[Config] Corrected ${repaired.length} longest-session record(s) that were longer than the watch time behind them.`);

      if (recovered) {
        const from = result.source === 'daily' ? 'the daily copy (config.json.daily.bak)'
          : result.source === 'daily.prev' ? 'the previous daily copy (config.json.daily.prev.bak)'
            : 'config.json.bak';
        addLog(`[Config] Recovered configuration from ${from}; watch history and streamers are as of that copy.`);
        // Damaged or missing: rewrite a healthy config.json from the recovered
        // data now. Only locked: leave it until there is something to save.
        if (result.from === 'ioerror') configUnread = true;
        else saveConfig();
      } else {
        addLog('Configuration loaded successfully.');
      }
    } else if (result.status === 'defaults') {
      addLog('No existing configuration found. Creating defaults...');
      applyFreshConfigDefaults();
      config.onboardingComplete = false; // fresh install → run the setup guide
      saveConfig(config);
    } else {
      lockConfigWrites(`${result.reason}${result.error ? ` (${result.error})` : ''}`);
    }
  } catch (err) {
    // State unknown (possibly half-merged): never write it over the file.
    lockConfigWrites(`loading it failed: ${err.message}`);
  }
}

function applyFreshConfigDefaults() {
  config.watchTime = { streamers: {}, platforms: { twitch: 0, kick: 0, youtube: 0, rumble: 0 }, sessions: 0, streamerSessions: {}, daily: {}, longestSessionMs: 0, streamerLongestMs: {}, streamerLastSeen: {} };
  config.calendarEvents = [];
  config.syncedCalendarEvents = [];
  config.seventvLastUpdated = null;
  config.defaultQuality = '160p';
  config.disabledAutoQuality = {};
  config.accounts = {};
}

// config.json exists but could not be used: run on defaults in memory, write
// nothing. The user is asked to retry (promptConfigUnreadable) once the
// window exists.
function lockConfigWrites(reason) {
  configWriteLocked = true;
  configLockReason = reason;
  configSkipLogged = false;
  config = JSON.parse(CONFIG_DEFAULTS_JSON);
  applyFreshConfigDefaults();
  // Their setup is still in the file; the first-run guide would mislead.
  config.onboardingComplete = true;
  addLog(`[Config] Could not read your settings: ${reason}. Running on defaults and saving nothing, so config.json is left untouched.`);
}

// Asynchronous on purpose: a blocking dialog would stop every timer and IPC
// call while it waits.
function promptConfigUnreadable() {
  if (!configWriteLocked || configPromptOpen) return;
  configPromptOpen = true;
  const options = {
    type: 'error',
    title: 'Stream Lurker',
    message: 'Stream Lurker could not read its settings file.',
    detail: `${configLockReason.charAt(0).toUpperCase()}${configLockReason.slice(1)}.\n\n${getConfigPath()}\n\n`
      + 'Your streamers and watch history are still in that file. Until it can be read, Stream Lurker runs without them and saves nothing, so the file is not overwritten.\n\n'
      + 'This usually means a backup, sync or antivirus program is holding the file, or the drive it is on is not available yet.',
    buttons: ['Retry', 'Keep running without saving', 'Quit'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
  (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options))
    .then(({ response }) => {
      configPromptOpen = false;
      if (response === 0) retryConfigLoad();
      else if (response === 2) { app.isQuitting = true; app.quit(); }
      else addLog('[Config] Running without your saved settings. Nothing will be saved until Stream Lurker is restarted and can read the file.');
    })
    .catch((err) => {
      configPromptOpen = false;
      reportFatal('config prompt', err);
    });
}

// Every minute save has failed for a while. The one log line about it is long
// out of sight, and what changed since the last good save goes with the
// process. Asynchronous, like the prompt above.
function warnSavesFailing() {
  const options = {
    type: 'warning',
    title: 'Stream Lurker',
    message: 'Stream Lurker cannot save your settings and watch history.',
    detail: `Reason: ${lastSaveReason}.\n\n${getConfigPath()}\n\n`
      + 'It tries again every minute. Until a save works, everything that changed since the last one is lost if Stream Lurker closes.',
    buttons: ['OK'],
    noLink: true,
  };
  const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
  (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options))
    .catch((err) => reportFatal('save warning', err));
}

function retryConfigLoad() {
  config = JSON.parse(CONFIG_DEFAULTS_JSON);
  loadConfig();
  if (configWriteLocked) {
    promptConfigUnreadable();
    return;
  }
  // The page on screen still holds the empty defaults until it has reloaded.
  dashboardCopy.expire();
  addLog('[Config] Settings file read. Reloading the dashboard with your saved settings.');
  applyStartupSettings();
  resetPoller();
  // Extensions first: a cell created before its extension loaded never gets
  // the content scripts.
  loadExtensions()
    .catch((err) => reportFatal('loadExtensions', err))
    .then(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
      // Every scan so far read the empty default list, so the reloaded cards
      // would say 'Checking...' and no live 'auto' streamer would open until
      // the next interval, up to an hour away. Fresh, not performScan: one
      // already running is reading that empty list. What it opens reaches
      // the reloaded page through get-active-containers.
      requestScan();
    });
}

// Save configuration
// config.json holds everything the user can't get back — monitored streamers,
// watch history, streaks, credentials, calendar. saveConfigFile flushes the
// new file, the previous good copy (.bak) and a daily copy to disk and swaps
// each in by rename, so a crash or power cut at any point leaves a whole
// config behind.
// Returns true once the config is on disk. After a failed write (locked by
// another program, disk full) watchTimeDirty is set, so the minute flush and
// the exit path try again.
function saveConfig(newConfig) {
  if (newConfig) config = newConfig;
  // Before .tmp, .bak or config.json is touched: defaults in memory must never
  // replace a config that exists but could not be read, or one not read yet.
  if (!configLoadAttempted) return false;
  if (configWriteLocked) {
    if (!configSkipLogged) {
      configSkipLogged = true;
      addLog('[Config] Not saving: your settings file could not be read at startup, so changes made now are kept in memory only.');
    }
    return false;
  }
  const configPath = getConfigPath();
  try {
    const dir = path.dirname(configPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    if (configUnread) {
      const kept = keepUnreadConfig(configPath);
      configUnread = false;
      if (kept) addLog(`[Config] Kept the settings file that could not be read at startup as ${path.basename(kept)}. It may be one save newer than the copy Stream Lurker started from.`);
    }

    // .bak gets the JSON this run last saved, so it does not depend on
    // reading config.json back (briefly locked by antivirus, say).
    const json = JSON.stringify(config, null, 2);
    const { backupError, flushSkipped } = saveConfigFile(configPath, json, { previous: lastSavedJson });
    lastSavedJson = json;
    watchTimeDirty = false;
    if (lastSaveError) addLog('[Config] Your settings are on disk again: the save that failed earlier went through.');
    lastSaveError = '';
    // Saved, but a fallback copy is stale. Once per run: it repeats every save.
    if (backupError && !configBackupWarned) {
      configBackupWarned = true;
      addLog(`[Config] Saved, but a backup copy (config.json.bak or config.json.daily.bak) could not be updated (${backupError.code || backupError.message}). It is older than your settings.`);
    }
    if (flushSkipped && !configFlushWarned) {
      configFlushWarned = true;
      addLog('[Config] Saved, but the settings file could not be forced to disk (the drive cannot flush, or another program had it open), so a crash or power cut right after a save could lose that save.');
    }
    return true;
  } catch (err) {
    watchTimeDirty = true;
    lastSaveReason = saveErrorReason(err);
    // Once per distinct failure, not on every save of the minute timer. Told
    // apart by the reason: while a locked config.json waits to be set aside
    // (keepUnreadConfig), every message names a new time-stamped file.
    if (lastSaveReason !== lastSaveError) {
      lastSaveError = lastSaveReason;
      addLog(`Error saving config: ${err.message}`);
    }
    return false;
  }
}

// Why the last saveConfig returned false, for the dashboard's replies.
function saveProblem() {
  return configWriteLocked ? 'your settings file could not be read at startup' : lastSaveReason;
}

// add, delete and import answer success even when the write failed: the change
// is in memory and main keeps trying to write it. Told it had failed, the
// dashboard would keep its old list, and its next save would put that list
// back over main's.
function saveErrorField(saved) {
  return saved ? {} : { saveError: saveProblem() };
}

// Normalizes a config arriving from disk, an import or the dashboard (see
// config-sanitize.js), in place. The streamer list is irreplaceable, so any
// entry it cannot use is written to config.json.dropped-streamers-<time>.json
// before the next save can lose it, together with any the caller already
// refused (`alreadyDropped`, from an import).
function sanitizeIncomingConfig(cfg, source, alreadyDropped = []) {
  const { clamped, dropped: normalizerDropped } = sanitizeConfig(cfg);
  const dropped = [...alreadyDropped, ...normalizerDropped];
  for (const c of clamped) {
    addLog(`[Config] ${c.key} from ${source} was ${JSON.stringify(c.from)}; using ${c.to}.`);
  }
  if (!dropped.length) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const salvagePath = `${getConfigPath()}.dropped-streamers-${stamp}.json`;
  let salvageFile = null;
  try {
    writeFileDurably(salvagePath, JSON.stringify({ source, dropped }, null, 2));
    salvageFile = path.basename(salvagePath);
    addLog(`[Config] Set aside ${dropped.length} unusable monitored-streamer entr${dropped.length === 1 ? 'y' : 'ies'} from ${source}; preserved in ${salvageFile}.`);
  } catch (e) {
    addLog(`[Config] Could not preserve unusable streamer entries from ${source}: ${e.message}`);
  }
  // Capped: an imported backup (F11) may hold any number of junk entries,
  // and one addLog each flooded the activity log and stalled main.
  for (const line of droppedStreamerLines(dropped, salvageFile)) addLog(line);
}

// Load a SINGLE extension into the live persist:default session so a freshly
// installed addon takes effect without an app restart. Returns the loaded
// extension info or throws. Open stream containers must be reloaded to pick it up.
async function loadSingleExtension(extPath) {
  const ses = session.fromPartition('persist:default');
  if (!fs.existsSync(extPath)) throw new Error(`Extension path does not exist: ${extPath}`);
  // Already loaded from this folder (a late retry, a reconcile): keep the
  // running copy. An update unloads the old copy first (unloadExtensionsUnder),
  // so this never keeps an outdated version.
  const key = extensionPathKey(extPath);
  const already = getLoadedExtensions(ses).find(e => e.path && extensionPathKey(e.path) === key);
  if (already) return already;

  if (ses.extensions) {
    return await ses.extensions.loadExtension(extPath, { allowFileAccess: true });
  }
  return await ses.loadExtension(extPath, { allowFileAccess: true });
}

// Extension API moved onto session.extensions; older Electron had it on the
// session itself.
function getLoadedExtensions(ses) {
  try {
    if (ses.extensions) return ses.extensions.getAllExtensions();
    if (typeof ses.getAllExtensions === 'function') return ses.getAllExtensions();
  } catch (e) { /* session going away */ }
  return [];
}

function removeLoadedExtension(ses, id) {
  if (ses.extensions) ses.extensions.removeExtension(id);
  else ses.removeExtension(id);
}

// Unloads every extension loaded from `dir` or below it, before its files are
// replaced or deleted: Chromium keeps serving a loaded extension's files (and
// on Windows its service worker holds them open, so the folder cannot be
// renamed). Returns the paths it unloaded.
function unloadExtensionsUnder(dir) {
  const ses = session.fromPartition('persist:default');
  const unloaded = [];
  for (const ext of getLoadedExtensions(ses)) {
    if (!ext || !ext.path || !isInsideDir(ext.path, dir)) continue;
    try {
      removeLoadedExtension(ses, ext.id);
      unloaded.push(ext.path);
    } catch (err) {
      addLog(`Could not unload extension ${ext.name || ext.id}: ${err.message}`);
    }
  }
  return unloaded;
}

// Load Chrome extensions into the persistent stream session.
// Stream cell webviews use partition="persist:default", so that's the only
// session that needs them. Loading into defaultSession as well races the
// same extension ID against itself and the service worker registration fails
// with "File currently in use" — which kills 7TV's background functionality.
// Makes the loaded set match config.extensions: unloads what is no longer
// configured, leaves what is already running, loads the rest. Resolves
// { loaded, unloaded } counts, so a caller can reload the stream cells when
// something changed (content scripts only come and go on a page load).
async function loadExtensions() {
  const targets = [
    session.fromPartition('persist:default')
  ];
  const changed = { loaded: 0, unloaded: 0 };

  for (const ses of targets) {
    const sesName = ses === session.defaultSession ? 'default' : 'persist:default';

    // A snapshot, and only real paths: a non-list here used to throw before
    // the window and tray existed (the normalizer should have caught it).
    const paths = Array.isArray(config.extensions) ? config.extensions.filter(p => typeof p === 'string' && p) : [];
    const loadedExts = getLoadedExtensions(ses);
    const plan = planExtensionSync(loadedExts, paths);
    if (loadedExts.length) addLog(`Currently loaded extensions in session (${sesName}): ${loadedExts.length}`);

    for (const id of plan.unload) {
      const ext = loadedExts.find(e => e.id === id);
      try {
        removeLoadedExtension(ses, id);
        changed.unloaded++;
        addLog(`Unloaded extension ${ext && ext.name ? ext.name : id}: it is no longer in the list.`);
      } catch (err) {
        addLog(`Could not unload extension ${id}: ${err.message}`);
      }
    }

    unavailableExtensions.clear();
    // Once each: a folder listed twice (or in two spellings) loads once.
    const toLoad = new Set(plan.load);
    for (const extPath of paths) {
      if (!toLoad.delete(extPath)) continue;
      try {
        if (fs.existsSync(extPath)) {
          const extName = path.basename(extPath);
          addLog(`Loading extension into ${sesName} from: ${extPath}...`);
          
          let ext;
          if (ses.extensions) {
            ext = await ses.extensions.loadExtension(extPath, { allowFileAccess: true });
          } else {
            ext = await ses.loadExtension(extPath, { allowFileAccess: true });
          }
          
          const name = ext.manifest ? ext.manifest.name : (ext.name || extName);
          const version = ext.version || '1.0';
          changed.loaded++;
          addLog(`Successfully loaded extension in ${sesName}: ${name} (${version})`);
        } else {
          // Never removed here: a network drive, USB stick or locked volume
          // that is not mounted yet at sign-in reads exactly like a deleted
          // folder. Only the user's Remove button drops an entry.
          unavailableExtensions.add(extPath);
          addLog(`Extension folder not reachable, skipping it this launch: ${extPath}`);
        }
      } catch (err) {
        addLog(`Failed to load extension at ${extPath} in ${sesName}: ${err.message}`);
      }
    }
  }
  return changed;
}

// One late pass for folders that were not reachable at startup: mapped drives
// reconnect lazily after sign-in. Loads only those that have appeared since
// (loadSingleExtension skips one already loaded), then reloads the open cells
// so the late extension's content scripts inject.
async function retryUnavailableExtensions() {
  if (!unavailableExtensions.size) return;
  let loadedAny = false;
  for (const extPath of [...unavailableExtensions]) {
    if (!fs.existsSync(extPath)) continue;
    try {
      await loadSingleExtension(extPath);
      unavailableExtensions.delete(extPath);
      loadedAny = true;
      addLog(`Extension folder is reachable now; loaded it: ${extPath}`);
    } catch (err) {
      addLog(`Failed to load extension at ${extPath} on retry: ${err.message}`);
    }
  }
  if (loadedAny && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('reload-stream-containers');
  }
}



// ── Web content security ───────────────────────────────────────────────────
// Every page the app hosts is created through web-contents-created, so the
// policy is installed there once rather than per window. The rules themselves
// are in main/web-security.js.

// Which kind of surface a webContents is (see isAllowedTopLevelUrl). Webview
// guests are always 'stream'; windows are tagged right after they are created.
const contentsRoles = new WeakMap();
function setContentsRole(contents, role) {
  if (contents) contentsRoles.set(contents, role);
}
function contentsRole(contents) {
  try {
    if (contents.getType() === 'webview') return 'stream';
  } catch (e) { /* destroyed */ }
  return contentsRoles.get(contents) || 'other';
}

const externalOpenGate = createExternalOpenGate();
// At most 20 security lines a minute, however many distinct origins a page
// cycles through; the rest are summed into one line when the minute ends.
const securityLogThrottle = createLogThrottle({
  maxPerMinute: 20,
  onSuppressed: (n) => addLog(`[Security] ${n} more blocked event${n === 1 ? ' was' : 's were'} not logged (more than 20 in one minute).`),
});
const clipDownloads = createDownloadAllowlist();

function logSecurityOnce(key, text) {
  if (securityLogThrottle.shouldLog(key)) addLog(`[Security] ${text}`);
}

// For log lines: the origin, or just the scheme for a non-web URL
// (ms-settings:, file:), whose origin would print as "null".
function originOf(url) {
  try {
    const u = new URL(url);
    return u.origin !== 'null' ? u.origin : u.protocol;
  } catch (e) {
    return String(url || '').slice(0, 80);
  }
}

function frameUrlOf(event) {
  try { return event.senderFrame ? event.senderFrame.url : ''; } catch (e) { return ''; }
}

// The window the user would have clicked in: a webview's host window, or the
// contents' own window.
function isOpenerFocused(contents) {
  try {
    const owner = contents.getType() === 'webview' ? contents.hostWebContents : contents;
    const win = owner && BrowserWindow.fromWebContents(owner);
    return !!win && !win.isDestroyed() && win.isVisible() && win.isFocused();
  } catch (e) {
    return false;
  }
}

// Send a link a page tried to open to the user's real browser, but only right
// after they clicked it (createExternalOpenGate), never from a hidden window,
// and only http(s): any other scheme would reach ShellExecute.
function openExternallyIfClicked(contents, url, what) {
  const role = contentsRole(contents);
  const verdict = mayOpenExternally(role)
    ? externalOpenGate.decide(contents, url, { focused: isOpenerFocused(contents) })
    : { open: false, reason: 'hidden window' };
  if (verdict.open) {
    setImmediate(() => shell.openExternal(verdict.href).catch(() => {}));
    addLog(`[Security] Opened ${what} from a ${role} page in your browser: ${verdict.href.slice(0, 160)}`);
  } else {
    logSecurityOnce(`${what}|${role}|${originOf(url)}|${verdict.reason}`, `Blocked ${what} from a ${role} page to ${originOf(url)} (${verdict.reason}).`);
  }
}

function handleWindowOpen(contents, { url }) {
  // Kick's "Continue with Google / Apple" may need a real popup. Allow the
  // sign-in hosts and the platforms' own redirect routes (isLoginPopupUrl),
  // from a login window only; the child is sandboxed, keeps the 'login'
  // allowlist and closes with its opener.
  if (contentsRole(contents) === 'login' && isLoginPopupUrl(url)) {
    addLog(`[Auth] Allowed sign-in popup to ${originOf(url)}.`);
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        parent: BrowserWindow.fromWebContents(contents) || undefined,
        width: 500,
        height: 700,
        autoHideMenuBar: true,
        backgroundColor: '#09090b',
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      },
    };
  }
  openExternallyIfClicked(contents, url, 'a popup');
  return { action: 'deny' };
}

// Keeps each surface on the sites it exists for, so an off-platform page never
// sits inside the app's chrome looking like part of it. A blocked link the user
// clicked goes to their browser instead.
function guardTopLevelNavigation(contents, url, how) {
  const role = contentsRole(contents);
  if (isAllowedTopLevelUrl(role, url)) return true;
  if (how === 'link') openExternallyIfClicked(contents, url, 'a link');
  else logSecurityOnce(`redirect|${role}|${originOf(url)}`, `Blocked a ${role} page from redirecting to ${originOf(url)}.`);
  return false;
}

// A server may ask for a client certificate, and with no listener Electron
// answers with the first one in the Windows store, signed with its key: any ad
// frame could read the name on a work or government ID card without a click.
// Nothing here signs in that way, so every request continues without one. The
// contents are left alone: Electron 45 passes null for the app's own requests.
app.on('select-client-certificate', (event, _contents, url, _list, callback) => {
  event.preventDefault();
  callback();
  logSecurityOnce(`cert|${url}`, `Refused to identify you to ${String(url).slice(0, 80)} with a certificate from this computer.`);
});

app.on('web-contents-created', (event, contents) => {
  // Three routes to the same fact (the user clicked, or pressed Enter or
  // Space, here), so gesture detection does not hinge on any one of them
  // reaching a webview guest. Which input counts is isUserGestureInput.
  const noteGesture = (e, input) => {
    if (isUserGestureInput(input)) externalOpenGate.noteGesture(contents, input);
  };
  contents.on('input-event', noteGesture);
  contents.on('before-mouse-event', noteGesture);
  contents.on('before-input-event', noteGesture);

  // Web Bluetooth has no permission prompt to deny: requestDevice asks this
  // event for a device, and a listener that does not preventDefault gets the
  // first one found. Answered here with nothing, on every surface, so no page
  // (a stream cell after one click included) can reach a nearby device
  // whatever Electron's no-listener default is.
  contents.on('select-bluetooth-device', (e, devices, callback) => {
    e.preventDefault();
    try { callback(''); } catch (err) { /* request already gone */ }
    logSecurityOnce(`bt|${contentsRole(contents)}`, `Blocked a Bluetooth device request from a ${contentsRole(contents)} page.`);
  });

  // A page may answer beforeunload with "stay", and with nothing to show the
  // user Electron takes that as final: one click on an ad frame that did it
  // left a pop-out that could not be closed, a Quit that never finished and a
  // Reload button that did nothing. preventDefault here means "leave anyway".
  contents.on('will-prevent-unload', (e) => {
    if (contentsRole(contents) !== 'dashboard') e.preventDefault();
  });

  // Webviews keep allowpopups: without it a target=_blank link dies inside
  // Chromium before this handler runs and cannot be sent to the browser.
  contents.setWindowOpenHandler((details) => handleWindowOpen(contents, details));

  contents.on('did-create-window', (child) => {
    setContentsRole(child.webContents, contentsRole(contents));
    child.setMenuBarVisibility(false);
  });

  // Fires on the EMBEDDER. Only the dashboard embeds pages, only stream pages
  // on the stream partition, and never with a preload, Node or web security
  // off, whatever the <webview> markup asked for.
  contents.on('will-attach-webview', (e, webPreferences, params) => {
    const verdict = sanitizeWebviewAttach(webPreferences, params);
    if (contentsRole(contents) !== 'dashboard') {
      verdict.allow = false;
      verdict.reason = 'only the dashboard may embed pages';
    }
    if (!verdict.allow) {
      e.preventDefault();
      addLog(`[Security] Refused to attach a <webview>: ${verdict.reason}.`);
    }
    // Set here, not after attach: the first request already carries it, and it
    // survives reload() and loadURL(). Whatever the markup asked for is dropped.
    params.useragent = cellUserAgent(params.src, normalizedUserAgent, app.getVersion());
    // No DevTools on the signed-in platform pages in a shipped build.
    if (app.isPackaged) webPreferences.devTools = false;
  });

  contents.on('will-navigate', (e, legacyUrl) => {
    if (!guardTopLevelNavigation(contents, e.url || legacyUrl, 'link')) e.preventDefault();
  });

  // Server redirects skip will-navigate. Only stream surfaces are held to the
  // list here: login and probe windows legitimately bounce through Google's
  // cookie-setting hosts.
  contents.on('will-redirect', (e, legacyUrl, isInPlace, legacyIsMainFrame) => {
    const isMainFrame = e.isMainFrame !== undefined ? e.isMainFrame : legacyIsMainFrame;
    if (!isMainFrame || contentsRole(contents) !== 'stream') return;
    if (!guardTopLevelNavigation(contents, e.url || legacyUrl, 'redirect')) e.preventDefault();
  });

  // A load the embedder starts after attach (setting webview.src, or
  // webview.loadURL) is browser-initiated: it fires neither will-navigate nor
  // will-frame-navigate, so the attach-time src check alone would let a
  // compromised dashboard put any https page in a cell on the logged-in
  // session. Stopped here instead. Deferred a tick: cancelling a navigation
  // from inside its own start notification is not something Chromium
  // promises to survive, and a tick is far shorter than any network request.
  contents.on('did-start-navigation', (e, legacyUrl, legacyInPlace, legacyIsMainFrame) => {
    const url = e.url || legacyUrl;
    if (!isBlockedStreamLoad(contentsRole(contents), {
      url,
      isMainFrame: e.isMainFrame !== undefined ? e.isMainFrame : legacyIsMainFrame,
      isSameDocument: e.isSameDocument !== undefined ? e.isSameDocument : legacyInPlace,
    })) return;
    setImmediate(() => {
      try { if (!contents.isDestroyed()) contents.stop(); } catch (err) { /* already gone */ }
    });
    logSecurityOnce(`start|stream|${originOf(url)}`, `Stopped a stream page from loading ${originOf(url)}: stream cells only hold platform pages.`);
  });

  // Backstop for that deferred stop, which cannot recall a load Chromium has
  // already handed to the renderer to commit. An off-platform document that
  // commits in a stream surface anyway is torn down here, synchronously, so
  // the embedder has no time to read it; the crash hands a cell to the
  // dashboard's own recovery (C6). file: never gets this far: the stream
  // partition refuses it outright (refuseFileLoadsOnStreamPartition).
  // did-navigate is main-frame, cross-document and never an error page.
  contents.on('did-navigate', (e, url) => {
    if (!isBlockedStreamLoad(contentsRole(contents), { url, isMainFrame: true, isSameDocument: false })) return;
    try { if (!contents.isDestroyed()) contents.forcefullyCrashRenderer(); } catch (err) { /* already gone */ }
    logSecurityOnce(`commit|stream|${originOf(url)}`, `Closed a stream page that loaded ${originOf(url)} anyway: stream cells only hold platform pages.`);
  });

  // Any frame of a third-party page: web schemes only, so an iframe cannot be
  // pointed at file:, app: or a registered protocol handler.
  contents.on('will-frame-navigate', (e) => {
    const role = contentsRole(contents);
    if (isAllowedFrameUrl(role, e.url)) return;
    e.preventDefault();
    const scheme = String(e.url || '').split(':')[0].slice(0, 40);
    logSecurityOnce(`frame|${role}|${scheme}`, `Blocked a frame in a ${role} page from opening ${scheme}: (only web addresses are allowed).`);
  });

  // Every cell and every pop-out, from the start of every page.
  contents.on('dom-ready', () => {
    if (contentsRole(contents) !== 'stream' || !isPlatformUrl(contents.getURL())) return;
    loadPopoutRules().then((rules) => noteUser(contents, rules)).catch((err) => console.error(err));
  });

  // The old default menu's Ctrl+/- zoomed whatever had focus and saved that
  // level per host in the session, where every later page on that host picked
  // it up: stream cells (reflowing every cell of that platform), the dashboard
  // (which cascaded onto every attached cell), clip and login windows, OAuth
  // popups and pop-outs. The menu and its Ctrl+0 are gone, so nothing could
  // undo a saved level. This clears it on every surface (level 0 removes the
  // host's saved entry).
  contents.on('did-finish-load', () => {
    try { contents.setZoomLevel(0); } catch (e) { /* already gone */ }
  });

  // Mute every stream webview the instant its webContents exists. The renderer
  // also mutes on dom-ready, but on a heavy page (Twitch/YouTube) that can fire
  // seconds after audio starts, so a newly auto-opened stream would blast sound
  // until then. Muting here happens before the page loads and can't be overridden
  // by page JS. Grid cells always start muted; the cell's unmute button still
  // works normally. Only webviews are affected — pop-out/clip/login windows are
  // BrowserWindows and keep their own audio.
  if (contents.getType() !== 'webview') return;
  try { contents.setAudioMuted(true); } catch (e) { /* already gone */ }

  // A hung cell would otherwise stay frozen for the rest of the run; crashing
  // it hands it to the dashboard's crash recovery (see hang-watch.js).
  watchForHang(contents, {
    onKill: (url) => addLog(`[Streams] A stream page stopped responding for over ${Math.round(HANG_GRACE_MS / 1000)} s; restarting it: ${originOf(url)}`),
  });
});

// Every ipcMain.handle channel is the dashboard's privileged API (config,
// cookies, logins, downloads). Wrapping registration once means each handler,
// including any added later in this file, refuses calls from anything but the
// dashboard's own top frame on app://bundle.
const registerIpcHandler = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => registerIpcHandler(channel, (event, ...args) => {
  const dashboard = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  if (!isTrustedDashboardSender(event, dashboard)) {
    logSecurityOnce(`ipc|${channel}`, `Refused IPC "${channel}" from ${originOf(frameUrlOf(event)) || 'a closed frame'}.`);
    throw new Error(`"${channel}" is only available to the Stream Lurker dashboard`);
  }
  return listener(event, ...args);
});

// Deny-by-default permissions and downloads for a session. Must run before any
// page loads on it: with no handler Electron grants every permission, including
// camera, microphone, screen capture and launching external protocol handlers.
const lockedSessions = new WeakSet();
function lockDownSession(ses) {
  if (!ses || lockedSessions.has(ses)) return;
  lockedSessions.add(ses);

  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const from = (details && details.requestingUrl) || '';
    const allowed = isPermissionAllowed(permission, from);
    if (!allowed) {
      try {
        const target = permission === 'openExternal' && details && details.externalURL
          ? ` (a ${String(details.externalURL).split(':')[0].slice(0, 40)}: link)`
          : '';
        logSecurityOnce(`perm|${permission}|${originOf(from)}`, `Denied "${permission}"${target} to ${originOf(from) || 'an unknown page'}.`);
      } catch (e) { /* logging must never leave the page's request hanging */ }
    }
    callback(allowed);
  });
  // Checks default to granted too (permissions.query, clipboard reads,
  // notifications), and must agree with the request handler.
  ses.setPermissionCheckHandler((contents, permission, requestingOrigin) => isPermissionAllowed(permission, requestingOrigin));
  // WebHID / WebUSB / Web Serial.
  ses.setDevicePermissionHandler(() => false);

  ses.on('will-download', handleWillDownload);
}

// Downloads go through only when the dashboard asked for them (download-clip).
// Anything a page starts, in a stream cell, pop-out, probe or clip window, is
// cancelled rather than popping a native Save dialog over the app.
function handleWillDownload(event, item, contents) {
  const fromDashboard = !!mainWindow && !mainWindow.isDestroyed() && contents === mainWindow.webContents;
  const filename = fromDashboard ? clipDownloads.take(item.getURLChain()) : null;
  if (filename) {
    item.setSaveDialogOptions({ defaultPath: filename });
    return;
  }
  event.preventDefault();
  logSecurityOnce(`download|${originOf(item.getURL())}`, `Blocked a download the app did not ask for: ${String(item.getFilename()).slice(0, 80)} from ${item.getURL().slice(0, 120)}`);
}

// Covers any session created later (a new partition, an extension's) too.
app.on('session-created', lockDownSession);

// Nothing on the stream partition has a reason to load file: (extensions are
// served as chrome-extension:, and the dashboard and its one-time storage
// import use the default session, which keeps file:). So every file: request
// there is answered 403. The did-start-navigation stop cannot promise this: a
// file: load needs no network round trip and can commit before the deferred
// stop() runs, and a dashboard that loadURLs a cell onto
// file:///C:/Users/<name>/... could then read the file back out of the guest.
// Idempotent, for the startup-failure path.
function refuseFileLoadsOnStreamPartition() {
  const ses = session.fromPartition('persist:default');
  // For file: (a built-in scheme) this asks whether it is intercepted.
  if (ses.protocol.isProtocolHandled('file')) return;
  ses.protocol.handle('file', () => new Response('', { status: 403 }));
}

// The window and tray icon. nativeImage decodes .ico only on Windows, so a
// packaged Linux build given icon.ico got a blank tray slot and window icon;
// both files ship in app.asar (build.files).
function appIconPath() {
  return path.join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png');
}

// Create Main Dashboard Window
function createMainWindow() {
  mainWindow = new BrowserWindow({
    ...fitWindow(screen.getPrimaryDisplay().workArea),
    frame: true,
    titleBarStyle: 'default',
    backgroundColor: '#09090b',
    icon: appIconPath(),
    // Keep the player's fullscreen button contained: with the window not
    // fullscreenable, an HTML5 fullscreen request still expands the <webview>
    // to fill the app window, but Electron won't also throw the window into
    // OS fullscreen. (Maximize is unaffected; see webview:fullscreen in
    // style.css, which cancels the grid's scaling transform while expanded.)
    fullscreenable: false,
    // Held back until ready-to-show so the dashboard never paints half-built —
    // and so a startup/tray launch can skip showing it altogether.
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The dashboard renders network data (titles, clip cards), so a renderer
      // bug there must stay inside Chromium's sandbox. preload.js only needs
      // require('electron'), which a sandboxed preload provides.
      sandbox: true,
      webviewTag: true,
      // Nothing opens DevTools in a shipped build (no menu, no accelerator);
      // this makes it impossible rather than merely unreachable.
      devTools: !app.isPackaged
    }
  });
  setContentsRole(mainWindow.webContents, 'dashboard');

  // Also the only sink for uncaught dashboard errors ("Uncaught ..." at level
  // 'error'), since no debugger is attached (it pinned every logged object in
  // the renderer heap for the whole uptime).
  mainWindow.webContents.on('console-message', (event) => {
    addLog(formatConsoleMessage('MainWindow', event));
  });

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    addLog(`[System - MainWindow] Renderer process gone! Reason: ${details.reason}, Exit Code: ${details.exitCode}`);

    // A dead renderer leaves a blank, unresponsive window forever (reported
    // after multi-day uptime). Reload it so the dashboard comes back on its
    // own; the renderer re-creates any stream containers still tracked here.
    // Back off if it keeps dying so we never spin in a crash-reload loop.
    // Until it has loaded again no minute is credited and nothing is opened
    // (see dashboard-health.js).
    const plan = dashboardHealth.gone(details.reason, Date.now(), { quitting: !!app.isQuitting });
    if (plan.action === 'none') return;

    if (plan.action === 'give-up') {
      // Nothing will be watched for a long while: end every session now at
      // its real length, and forget what was opened, so the scanner reopens
      // live streams once the dashboard is back.
      addLog(`[System - MainWindow] Dashboard crashed repeatedly. Watch time is stopped; trying again in ${Math.round(plan.delayMs / 60000)} minutes.`);
      finalizeAllSessions();
      closeAllStreamContainers();
      openedSessions.clear();
    } else {
      addLog(`[System - MainWindow] Reloading dashboard to recover (attempt ${plan.attempt}/${plan.max})...`);
    }
    if (dashboardReloadTimer) clearTimeout(dashboardReloadTimer);
    dashboardReloadTimer = setTimeout(() => {
      dashboardReloadTimer = null;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
    }, plan.delayMs);
  });

  // (A zoom level the old default menu saved is cleared for every surface in
  // web-contents-created.)
  mainWindow.webContents.on('did-finish-load', () => {
    dashboardHealth.loaded();
    // Go-live toasts clicked while it was down. spawnStreamContainer records
    // each in activeWindows before it sends, so the renderer's
    // get-active-containers restore has it whichever arrives first.
    const clicked = pendingAlertOpens.take(Date.now());
    for (const s of clicked.expired) addLog(`[Alerts] Not opening ${s.platform}:${s.username}: the dashboard took too long to come back after that alert was clicked.`);
    for (const s of clicked.open) spawnStreamContainer(s.platform, s.username);
  });

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    addLog(`[System - MainWindow] Load failed! Error Code: ${errorCode}, Description: ${errorDescription}, URL: ${validatedURL}`);
  });

  // Windows shutdown, restart and sign-out never emit before-quit, and are
  // this tray app's normal way to exit. Must stay synchronous: Windows may end
  // the process as soon as the handler returns.
  mainWindow.on('session-end', () => {
    addLog('[System] Windows is ending the session. Saving watch time.');
    quitSave.neverAsk();
    persistOnExit();
  });

  // Remove default menu bar
  mainWindow.setMenuBarVisibility(false);

  // Load dashboard
  loadDashboard().catch((err) => addLog(`[System - MainWindow] Dashboard load error: ${err.message}`));

  mainWindow.once('ready-to-show', () => {
    // In the tray, its icon (and the Show Dashboard item) is the way back in.
    if (presentNewWindow(mainWindow, { startHidden: shouldStartHidden() }) === 'hidden') {
      addLog('[System] Started minimised — running in the system tray.');
    }
  });

  // Open DevTools only in development
  if (!app.isPackaged) {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on('close', (event) => {
    // Minimize to tray instead of quitting when tray exists
    if (tray && !app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
      addLog('[System] Minimized to system tray. Right-click tray icon for options.');
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    // Close all open stream containers when the main dashboard is closed
    closeAllStreamContainers();
  });
}

// Loads app://bundle/index.html. The first launch on app:// carries the old
// file:// localStorage (saved clips) across first, while mainWindow already
// exists: the import window is the only other one, and destroying the last
// window would quit the app. A failed import leaves the flag unset so the next
// launch retries; it merges rather than overwrites, so nothing saved meanwhile
// is lost.
async function loadDashboard() {
  // Not while running on defaults: the real flag is in the unreadable file.
  if (!config.dashboardStorageMigrated && !configWriteLocked) {
    // Every file:// page shares one localStorage, so a blank page on the real
    // filesystem reads the old store (see dashboard-protocol.js for why the
    // file protocol keeps its privileges).
    const reader = path.join(app.getPath('userData'), 'legacy-storage-reader.html');
    let r;
    try {
      fs.writeFileSync(reader, '<!doctype html><meta charset="utf-8"><title></title>');
      r = await migrateFileOriginStorage({
        BrowserWindow,
        sourceFile: reader,
        flushStorage: () => session.defaultSession.flushStorageData(),
      });
    } catch (e) {
      r = { status: 'failed', keys: [], error: e.message };
    } finally {
      try { fs.unlinkSync(reader); } catch (e) { /* never written */ }
    }
    if (r.status === 'failed') {
      addLog(`[Upgrade] Could not carry dashboard data (saved clips) over to the new app origin: ${r.error}. Will retry next launch.`);
    } else {
      if (r.status === 'imported' && r.keys.length) {
        addLog(`[Upgrade] Carried dashboard data over to the new app origin: ${r.keys.join(', ')}.`);
      }
      config.dashboardStorageMigrated = true;
      saveConfig();
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.loadURL(DASHBOARD_URL).catch((err) => {
      addLog(`[System - MainWindow] Dashboard failed to load from ${DASHBOARD_URL}: ${err.message}`);
    });
  }
}

// Close all active stream containers
function closeAllStreamContainers() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('close-all-stream-tabs');
  }
  activeWindows.clear();
  for (const key of [...popoutWindows.keys()]) {
    const i = key.indexOf(':');
    closePopout(key.slice(0, i), key.slice(i + 1));
  }
  refreshTrayMenu();
}

// Closing a stream closes every surface it has. A pop-out left behind kept
// playing always-on-top, outside the tab limits and uncredited.
function closePopout(platform, username) {
  const key = `${String(platform).toLowerCase()}:${String(username).toLowerCase()}`;
  const win = popoutWindows.get(key);
  // Deleted first; the window's own 'closed' handler stays as the backstop and
  // still tells the dashboard.
  popoutWindows.delete(key);
  if (win && !win.isDestroyed()) win.close();
}

// Spawns a dedicated browser container window for a live streamer
function spawnStreamContainer(platform, username) {
  const key = `${platform.toLowerCase()}:${username.toLowerCase()}`;

  if (activeWindows.has(key)) {
    addLog(`Tab for ${platform}:${username} is already active.`);
    return;
  }

  // A dead dashboard drops open-stream-tab: nothing would play, yet a session
  // would be counted and its minutes credited.
  if (!dashboardHealth.canOpenStreams) {
    addLog(`Not opening ${platform}:${username}: the dashboard is recovering from a crash.`);
    return;
  }

  addLog(`Spawning stream tab for ${platform}:${username}...`);
  activeWindows.set(key, true);

  // Count this as a new lurk session for leaderboard stats (global + per-streamer)
  // and record the start time so we can measure this session's duration on close.
  if (!config.watchTime) {
    config.watchTime = { streamers: {}, platforms: { twitch: 0, kick: 0, youtube: 0, rumble: 0 }, sessions: 0, streamerSessions: {} };
  }
  if (!config.watchTime.streamerSessions) config.watchTime.streamerSessions = {};
  if (!config.watchTime.streamerLastSeen) config.watchTime.streamerLastSeen = {};
  config.watchTime.sessions = (config.watchTime.sessions || 0) + 1;
  config.watchTime.streamerSessions[key] = (config.watchTime.streamerSessions[key] || 0) + 1;
  config.watchTime.streamerLastSeen[key] = Date.now();
  sessionStarts.set(key, Date.now());
  sessionMinutes.set(key, 0);
  streamLiveness.start(key, Date.now());
  playbackCredit.forget(key);
  watchTimeDirty = true;
  refreshTrayMenu();

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('open-stream-tab', { platform, username });
    mainWindow.webContents.send('watch-time-update', config.watchTime);
  }
}

// Send current open streams list to dashboard
function sendStreamStatusToUI() {
  refreshTrayMenu();
  if (mainWindow && !mainWindow.isDestroyed()) {
    const openStreams = Array.from(activeWindows.keys());
    mainWindow.webContents.send('active-containers-update', openStreams);
  }
}

// Per-streamer alert/open behaviour, read from the list as it is now: a scan
// takes seconds, and a channel removed meanwhile is 'ignore' (see
// scan-planner.js).
function getStreamerMode(platform, username) {
  return streamerMode(config.streamers, platform, username);
}

// Desktop alert for a streamer going live. Clicking it brings the dashboard
// forward and starts watching, which is what makes notify-only mode useful.
function notifyGoLive(stream) {
  if (config.notificationsEnabled === false) return;
  if (!Notification.isSupported()) return;

  try {
    const notif = new Notification({
      title: `${stream.username} is LIVE!`,
      body: `${stream.title || 'Live now'} on ${stream.platform.toUpperCase()}`,
      silent: false,
    });
    notif.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        // Toasts keep coming while the dashboard is dead; this one would
        // otherwise bring forward a blank window and open nothing.
        reloadDeadDashboardOnShow();
      }
      // A dead dashboard refuses to open anything, and this toast is gone
      // after the click: the stream opens once the reload has loaded.
      if (!dashboardHealth.canOpenStreams) {
        pendingAlertOpens.add(stream.platform, stream.username, Date.now());
        addLog(`[Alerts] Will open ${stream.platform}:${stream.username} once the dashboard has reloaded.`);
        return;
      }
      spawnStreamContainer(stream.platform, stream.username);
    });
    notif.on('failed', (e, error) => addLog(`[Alerts] Notification failed: ${error}`));
    // Referenced until clicked, or the click is lost once it is collected.
    liveAlerts.keep(`${String(stream.platform).toLowerCase()}:${String(stream.username).toLowerCase()}`, notif, Date.now());
    notif.show();
  } catch (err) {
    addLog(`[Alerts] Could not show notification: ${err.message}`);
  }
}

// Mirror config.launchOnStartup into the OS login items. Started this way the
// app passes --hidden so it comes up in the tray instead of stealing focus at
// sign-in; startMinimized does the same for normal launches. See
// login-item.js for why the args must be passed when reading the setting.
function applyStartupSettings() {
  try {
    if (process.platform === 'linux') return; // setLoginItemSettings is a no-op there
    // A development run (npm start) is node_modules' electron.exe: writing a
    // login item from it registers bare Electron to start at every sign-in
    // (a real "electron.app.Electron --hidden" entry was found this way).
    if (!app.isPackaged) return;
    // Running on defaults because config.json could not be read: the user's
    // real choice is unknown, so the OS entry is left as it is.
    if (configWriteLocked) return;
    const outcome = syncLoginItem(app, !!config.launchOnStartup);
    if (outcome !== 'unchanged') addLog(`[System] Launch on startup ${outcome}.`);
  } catch (err) {
    addLog(`[System] Could not update startup setting: ${err.message}`);
  }
}

// True when this launch should stay in the tray rather than showing the window.
function shouldStartHidden() {
  return process.argv.includes('--hidden') || !!config.startMinimized;
}

// Persist pending cookie writes to disk now, instead of waiting for Chromium's
// lazy flush (which an unclean shutdown would lose along with any rotated
// platform session tokens).
function flushCookies() {
  const failed = (e) => addLog(`[Auth] Cookie flush failed: ${e && e.message}`);
  try {
    // Best effort and never awaited (the exit path must not wait); the
    // promises are caught so a failure is not an unhandled rejection.
    Promise.resolve(session.fromPartition('persist:default').cookies.flushStore()).catch(failed);
    Promise.resolve(session.defaultSession.cookies.flushStore()).catch(failed);
  } catch (e) {
    failed(e);
  }
}

// Local calendar date key (YYYY-MM-DD) for the daily watch-time buckets that
// power the activity heatmap and streaks.
function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Record a finished lurk session's duration into the longest-session
// aggregates (global + per-streamer). Sub-second blips are ignored. A cell
// that scans had stopped confirming live (an outage, a stream that ended
// before auto-close caught up) ends at its last confirmed-live scan plus one
// interval, not whenever the cell finally closed; and a session is never
// longer than the minutes the ticker credited it, so sleep does not count
// (see session-stats.js).
function finalizeSession(key, startMs) {
  recordSession(key, startMs);
  sessionMinutes.delete(key);
}

// The recording half: the session's length so far, without ending it. Does
// nothing when the records already hold it, so it can run again and again.
function recordSession(key, startMs) {
  const endMs = streamLiveness.sessionEnd(key, Date.now(), scanIntervalMs(config));
  const ms = sessionLengthMs({ startMs, endMs, creditedMinutes: sessionMinutes.get(key) });
  if (!config.watchTime || ms < 1000) return;
  if (!config.watchTime.streamerLongestMs) config.watchTime.streamerLongestMs = {};
  const { longestSessionMs = 0, streamerLongestMs } = config.watchTime;
  if (longestSessionMs >= ms && streamerLongestMs[key] >= ms) return;
  config.watchTime.longestSessionMs = Math.max(longestSessionMs || 0, ms);
  streamerLongestMs[key] = Math.max(streamerLongestMs[key] || 0, ms);
  watchTimeDirty = true;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('watch-time-update', config.watchTime);
  }
}

// Every open session's length so far, into the records. Iterates
// sessionStarts, not activeWindows: the dashboard's 'closed' handler empties
// activeWindows before before-quit runs.
function recordOpenSessions() {
  for (const [key, start] of sessionStarts) {
    try {
      recordSession(key, start);
    } catch (err) {
      reportFatal('recordSession', err);
    }
  }
}

// Ends every open session at its real length.
function finalizeAllSessions() {
  recordOpenSessions();
  sessionStarts.clear();
  sessionMinutes.clear();
}

// Writes what is not on disk yet, the open sessions included. They are not
// ended: a quit can still be called off, and the streams play on. True when
// nothing is left to lose. Running on defaults (configWriteLocked) counts as
// that: nothing is ever written then, and the user was told so.
function saveUnsaved() {
  recordOpenSessions();
  return !watchTimeDirty || configWriteLocked || saveWithRetry(saveConfig);
}

// Every way the app ends: quit, update install (electron-updater calls
// app.quit, so before-quit), and Windows shutdown/sign-out (session-end,
// where before-quit never fires). Synchronous, save first: the process may be
// killed right after. Idempotent: a save that lands resets the dirty flag, so
// a second call only flushes cookies again (or tries a failed save once more).
// Returns saveUnsaved's answer.
function persistOnExit() {
  app.isQuitting = true;
  const saved = saveUnsaved();
  flushCookies();
  return saved;
}

// The last save before the app closes did not land (see quit-save.js).
// Asynchronous, like the prompts above. True for Try again, which Esc, the
// close button and `signal` mean too: they must never cost anything.
async function askAboutUnsaved({ signal, installing }) {
  // No quit is running until this is answered: X hides the dashboard, and one
  // that crashes comes back.
  app.isQuitting = false;
  const options = {
    type: 'warning',
    title: 'Stream Lurker',
    message: 'Stream Lurker could not save your settings and watch history.',
    detail: `Reason: ${lastSaveReason}.\n\n${getConfigPath()}\n\n`
      + `If you ${installing ? 'install the update' : 'quit'} now, everything that changed since the last save is lost.`,
    buttons: [installing ? 'Install anyway' : 'Quit anyway', 'Try again'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    signal,
  };
  const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
  const { response } = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  return response === 1;
}

const quitSave = createQuitSave({
  persist: persistOnExit,
  save: saveUnsaved,
  ask: askAboutUnsaved,
  quit: () => app.quit(),
  onError: (err) => reportFatal('quit question', err),
});

// Build the watch URL for a stream (fallback for pop-out windows when the
// renderer can't supply the webview's current URL).
function streamWatchUrl(platform, username) {
  const u = username.toLowerCase();
  switch (platform.toLowerCase()) {
    case 'twitch': return `https://www.twitch.tv/${u}`;
    case 'kick': return `https://kick.com/${kickSlugs.slugFor(u)}`;
    case 'youtube': return `https://www.youtube.com/${u.startsWith('@') ? u : '@' + u}/live`;
    case 'rumble': return `https://rumble.com/c/${u}`;
    default: return '';
  }
}

// Fetch Twitch OAuth Token (Client Credentials). Resolves to { token, cached }:
// checkTwitchHelix retries a 401 only on a token that came from the cache.
async function getTwitchToken() {
  if (!config.twitchClientId || !config.twitchClientSecret) {
    throw new Error('Twitch credentials not fully configured.');
  }

  // Return the cached token while valid and minted from these credentials, so
  // a Client ID/secret saved or imported since takes effect on the next scan.
  const credentialKey = twitchCredentialKey(config.twitchClientId, config.twitchClientSecret);
  const cached = twitchTokens.get(credentialKey);
  if (cached) return { token: cached, cached: true };

  addLog(twitchTokens.heldForOther(credentialKey)
    ? '[Twitch] Credentials changed. Requesting a new OAuth token...'
    : '[Twitch] Requesting new OAuth token (cached token expired or missing)...');
  // URLSearchParams, so a secret containing & or + reaches Twitch intact.
  const params = new URLSearchParams({
    client_id: config.twitchClientId,
    client_secret: config.twitchClientSecret,
    grant_type: 'client_credentials',
  });
  const response = await fetchTextWithDeadline(net.fetch, `https://id.twitch.tv/oauth2/token?${params}`, { method: 'POST' });
  if (!response.ok) {
    throw new Error(`Auth failed with status ${response.status}`);
  }
  const data = parseJsonBody(response.text, 'Twitch auth');
  if (!data || !data.access_token) throw new Error('Twitch auth returned no access token');

  twitchTokens.set(credentialKey, data.access_token, data.expires_in);
  addLog(`[Twitch] OAuth token cached. Expires in ~${Math.round((data.expires_in || 3600) / 3600)} hours.`);

  return { token: data.access_token, cached: false };
}

// Check Twitch Streamers (Helix, in chunks of 100 logins; see twitch-scan.js)
async function checkTwitchStreamers(streamersToCheck) {
  return checkTwitchHelix(streamersToCheck, {
    request: (url, init) => fetchTextWithDeadline(net.fetch, url, init),
    log: addLog,
    clientId: config.twitchClientId,
    getToken: getTwitchToken,
    invalidateToken: () => twitchTokens.clear(),
  });
}

// Check Twitch Streamers using public GraphQL API (Keyless Fallback), in
// batches under Twitch's operation limit; see twitch-scan.js.
async function checkTwitchStreamersGQL(streamersToCheck) {
  return checkTwitchGql(streamersToCheck, {
    request: (url, init) => fetchTextWithDeadline(net.fetch, url, init),
    log: addLog,
    clientId: TWITCH_PUBLIC_CLIENT_ID,
    userAgent: normalizedUserAgent,
  });
}

// Check a single Kick streamer (see kick-scan.js)
async function checkKickStreamer(username) {
  return checkKickChannel(username, {
    request: (url, init) => fetchTextWithDeadline(net.fetch, url, init),
    log: addLog,
    userAgent: normalizedUserAgent,
    slugs: kickSlugs,
  });
}

// Check a single YouTube streamer (Keyless Canonical Redirect Fallback)
async function checkYoutubeStreamer(username) {
  try {
    const name = String(username);
    const cleanUsername = name.startsWith('@') ? name : `@${name}`;
    const url = `https://www.youtube.com/${cleanUsername}/live`;
    // Twice the usual deadline: the page is over 1 MB, fetched three at a time
    // while the open cells are streaming video over the same link.
    const response = await fetchTextWithDeadline(net.fetch, url, youtubePageRequest(normalizedUserAgent), 2 * SCAN_REQUEST_TIMEOUT_MS);

    if (!response.ok) {
      return {
        platform: 'youtube', username: username, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', error: `Status ${response.status}`
      };
    }

    // Live detection, title, viewers, and a session id (the video id) that
    // stays the same for the whole broadcast: see youtube-live.js.
    const page = parseYoutubeLivePage(response.text);
    // A page that is not about the channel (Google's consent page) is a failed
    // check, logged and shown as one, never "offline".
    if (page.error) throw new Error(page.error);
    if (page.isLive) {
      return {
        platform: 'youtube',
        username: username,
        isLive: true,
        title: page.title,
        viewerCount: page.viewerCount,
        category: 'YouTube Live',
        liveSince: page.liveSince,
        sessionId: page.sessionId
      };
    }

    return {
      platform: 'youtube', username: username, isLive: false, title: '', viewerCount: 0, category: '', liveSince: ''
    };
  } catch (err) {
    addLog(`YouTube check failed for ${username}: ${err.message}`);
    return {
      platform: 'youtube', username: username, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', error: err.message
    };
  }
}

// Check a single Rumble streamer (Keyless videostream__status--live Check)
async function checkRumbleStreamer(username) {
  let url = `https://rumble.com/c/${username}`;
  let response;
  try {
    response = await fetchTextWithDeadline(net.fetch, url, {
      headers: {
        'User-Agent': normalizedUserAgent
      }
    });

    if (response.status === 404) {
      addLog(`[Rumble] /c/${username} returned 404. Falling back to /user/${username}...`);
      url = `https://rumble.com/user/${username}`;
      response = await fetchTextWithDeadline(net.fetch, url, {
        headers: {
          'User-Agent': normalizedUserAgent
        }
      });
    }

    if (!response.ok) {
      return {
        platform: 'rumble', username: username, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', error: `Status ${response.status}`
      };
    }

    const html = response.text;
    // Clean HTML by removing style and script blocks to avoid CSS rule false positives
    const htmlClean = html
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
      
    const isLive = htmlClean.includes('videostream__status--live') || htmlClean.includes('class="main-menu-item-channel-live-dot"');
    
    if (isLive) {
      let title = 'Rumble Live Stream';
      const titleMatch = html.match(/<h3 class="thumbnail__title" title="([^"]+)">/);
      if (titleMatch) {
        title = titleMatch[1];
      }

      let viewerCount = 0;
      const viewsMatch = html.match(/data-views="([^"]+)"/);
      if (viewsMatch) {
        viewerCount = parseInt(viewsMatch[1], 10) || 0;
      }

      return {
        platform: 'rumble',
        username: username,
        isLive: true,
        title: title,
        viewerCount: viewerCount,
        category: 'Rumble Live',
        // The page has no start time. '' keys the session by day; the scan
        // time would make every scan a new go-live.
        liveSince: '',
        resolvedUrl: url
      };
    }

    return {
      platform: 'rumble', username: username, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', resolvedUrl: url
    };
  } catch (err) {
    addLog(`Rumble check failed for ${username}: ${err.message}`);
    return {
      platform: 'rumble', username: username, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', error: err.message
    };
  }
}


// Generic parallel batch checker for single-streamer APIs (Kick, YouTube, Rumble)
async function checkStreamersParallel(usernames, checkerFn, concurrency = 3, delayMs = 300) {
  const results = [];
  for (let i = 0; i < usernames.length; i += concurrency) {
    const batch = usernames.slice(i, i + concurrency);
    const batchResults = await Promise.all(batch.map(u => checkerFn(u)));
    results.push(...batchResults);
    if (i + concurrency < usernames.length) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
  return results;
}

// Usernames monitored on one platform. Reads entries defensively: one the
// config normalizer has not seen must not make every scan throw.
function monitoredUsernames(platform) {
  return config.streamers.filter(s => streamerPlatform(s) === platform).map(streamerName).filter(Boolean);
}

// The pop-out half of a refresh (see scan-planner.js): a page of its own, on
// the same broadcast as the cell was, unless it has moved on by itself or the
// user paused it or is on another page in it. Then it stays as it is.
async function refreshPopout(platform, username, videoId) {
  const key = `${platform.toLowerCase()}:${username.toLowerCase()}`;
  const popout = popoutWindows.get(key);
  if (!popout || popout.isDestroyed()) return;
  try {
    if (await pagePlaysVideo(popout.webContents, videoId)) return;
    if (await popoutWatches.get(popout)?.isUsers()) {
      addLog(`[Pop-out] ${username} (${platform.toUpperCase()}) was paused or taken to another page. Leaving that window as it is.`);
      return;
    }
    // Closed, or closed and opened again, while its page was being asked.
    if (popoutWindows.get(key) !== popout || popout.isDestroyed()) return;
    await popout.loadURL(streamWatchUrl(platform, username));
  } catch (err) {
    addLog(`[Pop-out] Loading the new broadcast of ${username} failed: ${err.message}`);
  }
}

// Main Polling Scan Logic. Runs through scanRunner only, one scan at a time.
async function doScan() {
  addLog('Starting stream status scan...');

  // The monitored channels, plus any open one that left the list.
  const [twitchStreamers, kickStreamers, youtubeStreamers, rumbleStreamers] = ['twitch', 'kick', 'youtube', 'rumble']
    .map(p => scanTargets(monitoredUsernames(p), activeWindows, p));

  let results = [];

  // 1. Scan Twitch
  if (twitchStreamers.length > 0) {
    if (config.twitchEnabled !== false) {
      if (!config.twitchClientId || !config.twitchClientSecret) {
        addLog('[Twitch] No API credentials found. Using public key-free scan...');
        const twitchResults = await checkTwitchStreamersGQL(twitchStreamers);
        results = results.concat(twitchResults);
      } else {
        let twitchResults = await markMissingLogins(await checkTwitchStreamers(twitchStreamers), checkTwitchStreamersGQL);
        // Only the logins Helix could not answer go to GQL, so one failed
        // chunk does not resend (or blind) the whole list.
        const failedLogins = twitchResults.filter(r => r.error).map(r => r.username);
        if (failedLogins.length) {
           addLog(`[Twitch] Helix API failed for ${failedLogins.length} of ${twitchStreamers.length} channels. Falling back to key-free GQL scan for those...`);
           twitchResults = mergeFallbackResults(twitchResults, await checkTwitchStreamersGQL(failedLogins));
        }
        results = results.concat(twitchResults);
      }
    } else {
      addLog('[Twitch] Platform disabled in settings. Skipping scan.');
      results = results.concat(twitchStreamers.map(u => ({
        platform: 'twitch', username: u, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', skipped: true
      })));
    }
  }

  // 2. Scan Kick (parallel batches of 3)
  if (kickStreamers.length > 0) {
    if (config.kickEnabled !== false) {
      const kickResults = await checkStreamersParallel(kickStreamers, checkKickStreamer, 3, 300);
      results = results.concat(kickResults);
    } else {
      addLog('[Kick] Platform disabled in settings. Skipping scan.');
      results = results.concat(kickStreamers.map(u => ({
        platform: 'kick', username: u, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', skipped: true
      })));
    }
  }

  // 3. Scan YouTube (parallel batches of 3)
  if (youtubeStreamers.length > 0) {
    if (config.youtubeEnabled !== false) {
      const ytResults = await checkStreamersParallel(youtubeStreamers, checkYoutubeStreamer, 3, 300);
      results = results.concat(ytResults);
    } else {
      addLog('[YouTube] Platform disabled in settings. Skipping scan.');
      results = results.concat(youtubeStreamers.map(u => ({
        platform: 'youtube', username: u, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', skipped: true
      })));
    }
  }

  // 4. Scan Rumble (parallel batches of 3)
  if (rumbleStreamers.length > 0) {
    if (config.rumbleEnabled !== false) {
      const rumbleResults = await checkStreamersParallel(rumbleStreamers, checkRumbleStreamer, 3, 300);
      results = results.concat(rumbleResults);
    } else {
      addLog('[Rumble] Platform disabled in settings. Skipping scan.');
      results = results.concat(rumbleStreamers.map(u => ({
        platform: 'rumble', username: u, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', skipped: true
      })));
    }
  }

  // Read after the scan: a channel removed while it ran must not come back as a
  // card.
  const listed = listedResults(results, config.streamers);
  addLog(`Scan complete. Found ${listed.filter(r => r.isLive).length} live streamers.`);
  logMissingLogins(listed, loggedMissingLogins, addLog);

  // Kept for get-statuses: a dashboard that reloads between scans would
  // otherwise show every card as 'Checking...' until the next one.
  const shown = dashboardResults(results, config.streamers, activeWindows);
  lastScanResults = shown;
  // Never throws: a locked or full disk must not stop the scan. Not while
  // the settings file is unreadable: this session scans an empty list, which
  // says nothing about who is live, so the old file is left to go stale.
  if (!configWriteLocked) {
    liveStatusWriter.publish({
      results, streamers: config.streamers, scannedAt: Date.now(), intervalMs: scanIntervalMs(config),
      isOff: (platform) => config[`${platform}Enabled`] === false,
    });
  }

  // Send status update to UI
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('status-update', shown);
  }

  // Auto-close, go-live alerts, auto-open and tab-limit preemption: see
  // scan-planner.js for the rules. While the dashboard is dead nothing can
  // open, and a stream the planner recorded as opened would then stay closed
  // for the rest of its broadcast once the dashboard is back, so auto-open
  // sits this scan out.
  applyScanResults(results, {
    now: Date.now(),
    intervalMs: scanIntervalMs(config),
    config: dashboardHealth.canOpenStreams ? config : { ...config, autoOpen: false },
    activeWindows,
    openedSessions,
    notifiedSessions,
    liveness: streamLiveness,
    cellSessions,
    modeOf: getStreamerMode,
    notify: notifyGoLive,
    spawn: spawnStreamContainer,
    closeTab: (platform, username) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('close-stream-tab', { platform, username });
      }
      // Auto-close and preemption: a pop-out left open would keep playing an
      // offline page, or break the tab limit the preemption just enforced.
      closePopout(platform, username);
      sendStreamStatusToUI();
    },
    refresh: (platform, username, videoId) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('refresh-stream-tab', { platform, username, videoId });
      }
      refreshPopout(platform, username, videoId);
    },
    log: addLog,
  });
}

// Scans never overlap: an older scan finishing after a newer one used to
// close a cell the newer one had just opened. A throw is logged instead of
// surfacing as an unhandled rejection on every interval.
const scanRunner = createSingleFlight(doScan, (err) => {
  addLog(`[Scan] Scan failed: ${err && err.message}`);
  // Watch-time staleness is measured against scans that finished; this one
  // finished confirming nothing (see stream-liveness.js).
  streamLiveness.scanFailed(Date.now());
});

// Scheduled scans (interval, startup): join a scan already in progress.
function performScan() {
  return scanRunner.run();
}

// Scans the user asked for: always a scan that starts after the request.
function requestScan() {
  return scanRunner.runFresh();
}

// Reset Poller schedule
function resetPoller() {
  if (pollIntervalId) clearInterval(pollIntervalId);

  const msInterval = scanIntervalMs(config);
  addLog(`Resetting scan interval to run every ${msInterval / 60000} minutes.`);

  // The tick stamps the countdown itself, so the countdown follows this timer's
  // real phase. Scans started by hand run off-schedule and leave it alone.
  pollIntervalId = setInterval(() => {
    updateNextScanTime();
    if (scanRunner.running) {
      addLog('[Scan] The previous scan is still running. Skipping this interval.');
      return;
    }
    performScan();
  }, msInterval);
  updateNextScanTime();
}

// Timer countdown helper
function updateNextScanTime() {
  nextScanTime = Date.now() + scanIntervalMs(config);
  sendCountdownToUI();
}

function sendCountdownToUI() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const secondsRemaining = Math.max(0, Math.round((nextScanTime - Date.now()) / 1000));
    mainWindow.webContents.send('countdown-update', secondsRemaining);
  }
}

// The user asked to see the dashboard. One that crashed and is waiting out
// its slow retry (see dashboard-health.js) would come forward as a blank
// window with no Ctrl+R to fix it, so it is reloaded now instead.
function reloadDeadDashboardOnShow() {
  if (!mainWindow || mainWindow.isDestroyed() || !dashboardHealth.reloadOnShow) return;
  if (dashboardReloadTimer) {
    clearTimeout(dashboardReloadTimer);
    dashboardReloadTimer = null;
  }
  addLog('[System - MainWindow] Dashboard opened while it was down after a crash; reloading it now.');
  mainWindow.reload();
}

// App lifecycle
app.on('second-instance', (_event, argv) => {
  // Autostart passes --hidden; a login-time relaunch must not pop the window.
  if (argv.includes('--hidden')) return;
  showDashboard();
});

// Without an application menu of our own, every window (including any a page
// manages to open) gets Electron's default one: reload, zoom and DevTools on
// accelerators. macOS keeps the app and Edit menus so Cmd+Q and copy/paste
// still work there.
function installApplicationMenu() {
  Menu.setApplicationMenu(process.platform === 'darwin'
    ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }])
    : null);
}

app.whenReady().then(async () => {
  // These three come first, in this order, and the startup-failure path below
  // repeats whichever did not happen: the window it opens loads app://, the
  // runtime it starts saves config.json, and neither may run without them.
  // The dashboard's origin depends on nothing.
  protocol.handle(DASHBOARD_SCHEME, createDashboardHandler(__dirname));
  // Before anything else can throw: the runtime on in-code defaults with
  // writes unlocked would save those defaults over the user's config.json
  // (and roll the real file into .bak). loadConfig never throws; on a failed
  // read it locks writes.
  loadConfig();
  // Before any window exists.
  installApplicationMenu();

  addLog('Initializing Stream Lurker standalone desktop application...');
  for (const r of cookieMigrationResults) {
    const where = path.relative(app.getPath('userData'), r.file);
    if (r.status === 'migrated') {
      addLog(`[Upgrade] Carried cookie store ${where} from schema v${r.from} to v${r.to}: ${r.rowsAfter}/${r.rowsBefore} cookies kept. Backup: ${path.basename(r.backup)}`);
    } else if (r.status === 'failed' || (r.status === 'skipped' && r.error)) {
      addLog(`[Upgrade] Cookie store ${where} was not migrated (${r.status}: ${r.error}). If logins are missing, reconnect them in Platform Logins.`);
    }
  }
  applyStartupSettings();

  const rawUA = session.defaultSession.getUserAgent();
  // Strip Electron + the app token, and never report a Chrome older than the
  // floor (see ua-spoof.js). navigator.userAgent in pages derives
  // navigator.userAgentData from this, so the spoofed version flows through.
  normalizedUserAgent = normalizeUserAgent(rawUA, SPOOF_CHROME.full);
  addLog(`[System] Electron User-Agent: ${rawUA}`);
  addLog(`[System] Spoofed User-Agent for embedded browser: ${normalizedUserAgent}`);
  // Before any window exists. Cross-site frames and workers read this one, not
  // the session's, and otherwise report the raw string logged above.
  app.userAgentFallback = normalizedUserAgent;
  session.defaultSession.setUserAgent(normalizedUserAgent);
  session.fromPartition('persist:default').setUserAgent(normalizedUserAgent);

  // Before any page exists: no window, webview, probe or extension may load on
  // a session that still auto-grants permissions. session-created usually got
  // here first; lockDownSession ignores a second call.
  lockDownSession(session.defaultSession);
  lockDownSession(session.fromPartition('persist:default'));
  // Before any extension or cell can load on the stream partition.
  refuseFileLoadsOnStreamPartition();

  // Spoof Sec-CH-UA client hints to match the spoofed User-Agent fingerprint.
  const clientHints = { major: SPOOF_CHROME.major, full: SPOOF_CHROME.full, platform: process.platform };

  // No onBeforeRequest listener: every request of every stream went through
  // one on the main-process thread only to be answered {} (it served the
  // removed hidden Drops window). While any session.webRequest listener
  // exists on this partition, Chromium never routes requests through an
  // extension's chrome.webRequest, which is why the catalog's uBlock Origin
  // cannot block anything here (see EXTENSION_CATALOG).

  // Spoof Sec-CH-UA client hints on ALL requests (not just Twitch) so Kick,
  // YouTube/Google and Rumble don't see the real Electron brand or a different
  // Chrome version. These must match navigator.userAgentData from the stealth
  // preload. Requests from YouTube cells name the app and are left alone.
  session.fromPartition('persist:default').webRequest.onBeforeSendHeaders(
    { urls: ['*://*/*'] },
    (details, callback) => {
      callback({ requestHeaders: applyClientHints(details.requestHeaders || {}, clientHints) });
    }
  );


  session.fromPartition('persist:default').webRequest.onHeadersReceived(
    { urls: ['*://gql.twitch.tv/*'] },
    (details, callback) => {
      const responseHeaders = details.responseHeaders || {};
      const setHeader = (name, val) => {
        const lowerName = name.toLowerCase();
        for (const key of Object.keys(responseHeaders)) {
          if (key.toLowerCase() === lowerName) {
            delete responseHeaders[key];
          }
        }
        responseHeaders[name] = [val];
      };

      // Rewrite Set-Cookie headers to broaden domain to .twitch.tv
      let rawCookies = responseHeaders['Set-Cookie'] || responseHeaders['set-cookie'];
      if (rawCookies) {
        const updatedCookies = (Array.isArray(rawCookies) ? rawCookies : [rawCookies]).map(cookie => {
          let val = cookie.replace(/domain=\.?gql\.twitch\.tv/gi, 'Domain=.twitch.tv');
          if (!/domain=/i.test(val)) {
            val += '; Domain=.twitch.tv';
          }
          return val;
        });
        delete responseHeaders['Set-Cookie'];
        delete responseHeaders['set-cookie'];
        responseHeaders['set-cookie'] = updatedCookies;
      }

      setHeader('Access-Control-Allow-Origin', 'https://www.twitch.tv');
      setHeader('Access-Control-Allow-Credentials', 'true');
      callback({ responseHeaders });
    }
  );

  // 7TV is no longer bundled/auto-installed — users opt in via the
  // Recommended Extensions catalog in the Adblock & Extensions tab. A failure
  // here must never keep the window and tray from existing.
  try {
    await loadExtensions();
  } catch (err) {
    reportFatal('loadExtensions', err);
  }
  startRuntime();
}).catch((err) => {
  // Whatever broke startup, never leave an invisible process with no window
  // or tray holding the profile. Not a blocking dialog: it would freeze the
  // app it is reporting on.
  reportFatal('startup', err);
  // What threw may have come before any of the three steps the runtime needs
  // (see the top of the ready handler).
  try {
    if (!protocol.isProtocolHandled(DASHBOARD_SCHEME)) protocol.handle(DASHBOARD_SCHEME, createDashboardHandler(__dirname));
  } catch (e) { reportFatal('startup: dashboard protocol', e); }
  // The window it opens embeds stream cells.
  try { refuseFileLoadsOnStreamPartition(); } catch (e) { reportFatal('startup: stream partition file:', e); }
  if (!configLoadAttempted) loadConfig();
  try { installApplicationMenu(); } catch (e) { reportFatal('startup: menu', e); }
  startRuntime();
  dialog.showMessageBox({
    type: 'warning',
    title: 'Stream Lurker',
    message: 'Stream Lurker hit an error while starting.',
    detail: `${err && err.message ? err.message : err}\n\nIt is running, but something may not work until it is restarted. Details are in the activity log.`,
  }).catch(() => {});
});

// Everything the running app needs, each step isolated so one failure cannot
// leave a process with no window or tray. Runs once; the startup-failure path
// above calls it too.
let runtimeStarted = false;
function startRuntime() {
  if (runtimeStarted) return;
  runtimeStarted = true;
  const step = (label, fn) => {
    try { fn(); } catch (err) { reportFatal(`startup: ${label}`, err); }
  };

  step('dashboard window', () => { createMainWindow(); });

  step('tray', () => { createTray(); });

  // config.json exists but could not be read: ask, without blocking.
  step('config prompt', () => { if (configWriteLocked) promptConfigUnreadable(); });

  // Start the localhost receiver for the 1-click login browser extension.
  step('cookie receiver', () => { startCookieReceiver(); });

  // Start background poller
  step('poller', () => { resetPoller(); });

  // Start watch time tracker
  step('watch time', () => { startWatchTimeTracking(); });

  // Run immediate first scan after a short delay to let frontend mount
  setTimeout(performScan, 3000);

  // Setup countdown update clock
  if (countdownTimerId) clearInterval(countdownTimerId);
  countdownTimerId = setInterval(sendCountdownToUI, 1000);

  // Validate saved sessions after UI is ready
  setTimeout(runSafely('validateSavedSessions', validateSavedSessions), 6000);

  // Confirm with YouTube and Twitch themselves that the session still works:
  // cookie presence alone can't tell. (Kick's page removes the cookie of a
  // dead one, so there it can.) Once after startup settles, then periodically.
  setTimeout(runSafely('checkYouTubeSessionHealth', checkYouTubeSessionHealth), 45000);
  setInterval(runSafely('checkYouTubeSessionHealth', checkYouTubeSessionHealth), 45 * 60 * 1000);
  setTimeout(runSafely('checkTwitchSessionHealth', checkTwitchSessionHealth), 45000);
  setInterval(runSafely('checkTwitchSessionHealth', checkTwitchSessionHealth), 45 * 60 * 1000);
  setTimeout(runSafely('checkKickSessionHealth', checkKickSessionHealth), 45000);
  setInterval(runSafely('checkKickSessionHealth', checkKickSessionHealth), 45 * 60 * 1000);
  setTimeout(runSafely('refreshPlaceholderAccountNames', refreshPlaceholderAccountNames), 20000);

  // Extension folders on a drive that was not mounted yet at sign-in.
  setTimeout(runSafely('retryUnavailableExtensions', retryUnavailableExtensions), 2 * 60 * 1000);

  // Save pending watch time every minute. Only a clean quit or a Windows
  // shutdown (session-end) saves on the way out; a crash, a Task Manager kill
  // or power loss costs at most this interval. The write is small and atomic.
  // It also retries a save that failed, whoever made it.
  const saveAlarm = createSaveAlarm();
  setInterval(() => {
    // Nothing is ever written then, and the user was asked about it at startup.
    if (configWriteLocked) return;
    // With nothing waiting, the last save landed. A quit that waits for an
    // answer about this very failure needs no second box.
    if (saveAlarm(!watchTimeDirty || saveConfig()) && !quitSave.asking) warnSavesFailing();
  }, 60000);

  // Periodically flush the cookie store to disk. Google rotates its session
  // cookies (__Secure-*PSIDTS) every few minutes; if the app is killed or
  // crashes before Chromium's own lazy flush, those writes are lost and the
  // next launch starts from stale tokens — which shows up as YouTube randomly
  // being logged out.
  setInterval(flushCookies, 300000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
}

// Final save of open sessions and pending watch time (see persistOnExit), and
// the question when it does not land (see quit-save.js).
app.on('before-quit', (event) => quitSave.beforeQuit(event));

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Every way the user asks for the dashboard: the tray icon, its menu and a
// second launch. Normally there is a window to bring forward. When there is
// none (see dashboard-window.js) a new one is opened, on this request only.
function showDashboard() {
  const request = dashboardRequest(app, {
    hasWindow: !!mainWindow && !mainWindow.isDestroyed(),
    started: runtimeStarted,
    quitting: !!app.isQuitting,
  });
  if (request === 'nothing') return;
  // Whatever quit was asked for has been called off. Left set, the next click
  // on X would end the app instead of hiding it.
  app.isQuitting = false;
  if (request === 'create') {
    recreateDashboard();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  reloadDeadDashboardOnShow();
}

function recreateDashboard() {
  addLog('[System - MainWindow] The dashboard window was gone; opening a new one.');
  // The cells went with the window: let the scan open what is live again. What
  // it opens reaches the new page through get-active-containers.
  openedSessions.clear();
  createMainWindow();
  // Even when the app was started hidden: this time the user asked for it.
  const win = mainWindow;
  win.once('ready-to-show', () => {
    win.show();
    win.focus();
  });
  requestScan();
}

// System Tray
function createTray() {
  try {
    // icon.ico (Windows) and icon.png (elsewhere) ship with the app (see
    // build.files); the .ico carries a real 16x16 frame, which is what the
    // Windows tray wants. This used to be createEmpty(), which is why the tray
    // slot rendered blank while still showing the tooltip. Fall back to the
    // PNG, then to an empty image, so a missing asset can never stop the tray
    // (and its Quit item) from existing.
    let icon = nativeImage.createFromPath(appIconPath());
    if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    if (icon.isEmpty()) {
      addLog('[Tray] Could not load icon.ico/icon.png — tray icon will be blank.');
      icon = nativeImage.createEmpty();
    } else if (process.platform !== 'linux') {
      // Windows picks the nearest frame, but an explicit 16x16 avoids a blurry
      // downscale from the 256x256 frame on some DPI settings. Not on Linux:
      // an AppIndicator wants 22-24 px and would upscale a 16 px image.
      const small = icon.resize({ width: 16, height: 16 });
      if (!small.isEmpty()) icon = small;
    }
    tray = new Tray(icon);

    tray.setToolTip('Stream Lurker');
    // Built when opened, so the Active Streams count is current. A menu set
    // once with setContextMenu is a snapshot (it read 0 forever), and on
    // Windows a stored menu would be shown instead of this one. Linux
    // AppIndicator emits no 'right-click' and needs the stored menu, which
    // refreshTrayMenu keeps current there.
    if (process.platform === 'linux') {
      tray.setContextMenu(buildTrayMenu());
    } else {
      tray.on('right-click', () => tray.popUpContextMenu(buildTrayMenu()));
    }

    tray.on('click', () => showDashboard());

    addLog('[System] System tray icon created. App will minimize to tray on close.');
  } catch (err) {
    addLog(`[System] System tray creation failed: ${err.message}. App will exit on close.`);
  }
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: 'Show Dashboard',
      click: () => showDashboard()
    },
    {
      label: 'Force Scan Now',
      click: () => {
        requestScan();
      }
    },
    { type: 'separator' },
    {
      label: `Active Streams: ${activeWindows.size}`,
      enabled: false
    },
    { type: 'separator' },
    {
      label: 'Quit Stream Lurker',
      click: () => {
        app.isQuitting = true;
        app.quit();
      }
    }
  ]);
}

// Linux only (see createTray): elsewhere the menu is built when opened.
// Called wherever the open-stream count changes; never on a timer, which
// makes an open menu flicker.
function refreshTrayMenu() {
  if (process.platform !== 'linux' || !tray || tray.isDestroyed()) return;
  try { tray.setContextMenu(buildTrayMenu()); } catch (e) { /* tray going away */ }
}

// Helper to fetch Twitch Username from GQL using OAuth token. Through the
// shared, time-bounded resolver: validateSavedSessions awaits this before it
// checks Kick and YouTube, so a stalled request here used to stall those too.
// Returns the resolver's whole result: the caller has to tell a rejected token
// from Twitch not answering.
async function fetchTwitchUsername(token) {
  const result = await resolveTwitchUser(token);
  if (!result.login) addLog(`[Auth] Could not look up the Twitch username: ${describeTwitchUserResult(result)}.`);
  return result;
}

// Session Validation on Startup
// ── YouTube session liveness ───────────────────────────────────────────────
// Whether Google still accepts the session can only be answered from inside a
// real page. A plain net.fetch with the cookie jar reports signed-out for
// sessions that work fine in a browser, so it must never drive this decision.
// Returns 'live' | 'signed-out' | 'unknown'; anything short of two corroborating
// signals on a fully-loaded page is 'unknown', and 'unknown' changes nothing.
// Load a page in a hidden window on the shared session and evaluate a script in
// it. Anything that depends on being a real browser — login state, account
// names, Cloudflare-protected APIs — has to be answered from in here rather
// than from a bare request.
// Resolves within HIDDEN_PAGE_DEADLINE_MS whatever the page does (a stalled
// load, a crash, a reload mid-script) and always destroys the window; before,
// any of those leaked a hidden renderer for the life of the process and hung
// the caller (see hidden-page.js).
async function runInHiddenPage(url, script, settleMs = 5000) {
  let win = null;
  try {
    win = new BrowserWindow({
      width: 1280,
      height: 720,
      show: false,
      webPreferences: {
        partition: 'persist:default',
        // No preload here, so the sandbox costs nothing, and this window loads
        // YouTube and Kick unattended for as long as the app runs.
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    setContentsRole(win.webContents, 'hidden');
    win.webContents.setUserAgent(normalizedUserAgent);
    win.webContents.setAudioMuted(true);
    return await runPageScript(win, { url, script, settleMs, loadOptions: { userAgent: normalizedUserAgent } });
  } catch (e) {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch (err) { /* ignore */ }
    return null;
  }
}

// Reads sign-in state and the account name in one page load.
const YOUTUBE_PROBE_SCRIPT = `
  (async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const clean = (s) => {
      if (!s) return null;
      const n = s.replace(/avatar\\s+image\\s+of/i, '')
                 .replace(/(profile\\s+)?(photo|picture)\\s+of/i, '')
                 .trim();
      if (!n) return null;
      return /avatar|profile|photo|default/i.test(n) ? null : n;
    };
    try {
      const cfgReady = !!(window.ytcfg && window.ytcfg.get);
      const loggedIn = cfgReady ? window.ytcfg.get('LOGGED_IN') : null;
      const hasAvatar = !!document.querySelector('button#avatar-btn, #avatar-btn, [aria-label*="Account"]');
      const hasSignIn = !!document.querySelector('a[href*="ServiceLogin"], a[href*="accounts.google.com/ServiceLogin"]');

      // nameSource says how far down this list the name came from; only the
      // first two may rename a stored account (youtubeRenameDecision).
      let name = null;
      let nameSource = null;
      const fromMenu = () => {
        const handle = document.querySelector('ytd-active-account-header-renderer #channel-handle, #channel-handle');
        if (handle && handle.textContent.trim()) { name = handle.textContent.trim(); nameSource = 'channel-handle'; return; }
        const display = document.querySelector('ytd-active-account-header-renderer #account-name, #account-name');
        if (display && display.textContent.trim()) { name = display.textContent.trim(); nameSource = 'account-name'; }
      };
      if (loggedIn === true || hasAvatar) {
        if (cfgReady) name = window.ytcfg.get('CHANNEL_HANDLE') || window.ytcfg.get('USER_NAME') || null;
        if (!name && window.ytcfg && window.ytcfg.data_) {
          name = window.ytcfg.data_.CHANNEL_HANDLE || window.ytcfg.data_.USER_NAME || null;
        }
        if (name) nameSource = 'ytcfg';
        if (!name) fromMenu();
        if (!name) {
          // Opening the account menu is what actually renders the handle.
          const btn = document.querySelector('button#avatar-btn, #avatar-btn');
          if (btn) {
            btn.click();
            await sleep(900);
            fromMenu();
            if (!name) {
              // Not the button's aria-label: that is a generic, localized
              // label ("Account menu"), not a name.
              const img = btn.querySelector('img');
              name = clean(img && img.alt);
              if (name) nameSource = 'label';
            }
          }
        }
      }
      return { cfgReady, loggedIn, hasAvatar, hasSignIn, name: name || null, nameSource: name ? nameSource : null };
    } catch (e) { return null; }
  })()
`;

// Returns { state: 'live' | 'signed-out' | 'unknown', name, nameSource }.
// Background callers go through youtubeProbe.run() (joins a probe in flight),
// importers through youtubeProbe.fresh() (a page loaded after their cookies
// were written).
async function probeYouTubeLogin() {
  const probe = await runInHiddenPage('https://www.youtube.com/', YOUTUBE_PROBE_SCRIPT, 6000);
  if (!probe || !probe.cfgReady) return { state: 'unknown', name: null, nameSource: null }; // page never really loaded
  const name = probe.name || null;
  const nameSource = name ? probe.nameSource || null : null;
  if (probe.loggedIn === true || probe.hasAvatar) return { state: 'live', name, nameSource };
  // Only call it dead when the player config says so AND the page is actually
  // offering a sign-in link.
  if (probe.loggedIn === false && probe.hasSignIn) return { state: 'signed-out', name: null, nameSource: null };
  return { state: 'unknown', name, nameSource };
}

const youtubeProbe = createProbeGate(probeYouTubeLogin);

// Kick's own API, called from inside a kick.com page so it carries the session
// cookies and isn't turned away by Cloudflare (see kick-user.js). Background
// callers go through kickNameProbe.run(), importers through .fresh().
// Resolves { name, source } or null; only source 'api' may rename a known
// account (kickNameToStore).
async function resolveKickUser() {
  const res = await runInHiddenPage('https://kick.com/', KICK_USER_SCRIPT, 6000);

  if (!res) {
    addLog('[Auth] Kick name lookup failed: the page did not load.');
    return null;
  }
  const name = kickNameFrom(res);
  if (!name) {
    addLog(`[Auth] Kick name lookup found nothing (${(res.tried || []).join(' | ') || 'no attempts'}${res.title ? '; page=' + res.title : ''}).`);
    return null;
  }
  return { name, source: res.source };
}

const kickNameProbe = createProbeGate(resolveKickUser);

// Per-platform account write counters (see account-state.js): a background
// check drops its result when a sign-in or sign-out happened while it ran.
const accountEpochs = createAccountEpochs();

async function readKickSessionCookies(ses = session.fromPartition('persist:default')) {
  return ses.cookies.get({ url: 'https://kick.com', name: 'session_token' });
}

// The token Twitch's pages sign in with, '' when the jar holds none.
async function readTwitchToken(ses = session.fromPartition('persist:default')) {
  const cookies = await ses.cookies.get({ name: 'auth-token' });
  const cookie = cookies.find(c => isCookieDomainOf(c.domain, 'twitch.tv') && c.value);
  return cookie ? cookie.value : '';
}

// The cookies a Google session lives on, from both hosts it spans.
async function readYouTubeAuthCookies(ses = session.fromPartition('persist:default')) {
  return [
    ...await ses.cookies.get({ url: 'https://www.youtube.com' }),
    ...await ses.cookies.get({ url: 'https://accounts.google.com' }),
  ];
}

// What tells one session in the jar from another: the token Twitch and Kick sign
// in with, the fingerprint of Google's cookies. '' or null for none. Kick sets
// its other cookies anew on every request; session_token is itself the bearer
// (kick-user.js). Should Kick ever change that too, a session looks new, and the
// sign-in window turns re-sync off for one that was there before.
async function readSessionId(platform) {
  if (platform === 'youtube') return youtubeAuthFingerprint(await readYouTubeAuthCookies());
  if (platform === 'twitch') return readTwitchToken();
  if (platform === 'kick') return kickTokenIn(await readKickSessionCookies());
  return '';
}

// The Kick token the last import wrote. The Kick sign-in window must not take a
// re-sync that lands while it is open for a sign-in made in it.
let importedKickToken = '';

// Anyone connected before name resolution existed still has "Kick User" stored.
// Resolve it once on startup so the Platform Logins card shows who they are.
// (YouTube's name is picked up by checkYouTubeSessionHealth, which loads the
// page anyway — no reason to load it twice.)
async function refreshPlaceholderAccountNames() {
  if (!config.accounts) return;
  if (config.accounts.kick && isPlaceholderName(config.accounts.kick) && config.kickEnabled !== false) {
    // Before the first await: a Sign Out during the cookie read would
    // otherwise be snapshotted as the starting state (no account), and any
    // name the probe then found would bring the signed-out account back.
    const snap = accountEpochs.snapshot('kick', config.accounts);
    // No session_token means no account to name, only a hidden kick.com load
    // on every launch (validateSavedSessions clears such a placeholder).
    let signedIn = false;
    try { signedIn = hasKickSessionToken(await readKickSessionCookies()); } catch (e) { /* treat as unknown */ }
    if (!signedIn || !accountEpochs.isCurrent(snap, config.accounts)) return;
    const found = await kickNameProbe.run();
    // Signed out, or connected again by an import, while the page loaded.
    if (!accountEpochs.isCurrent(snap, config.accounts)) return;
    const name = kickNameToStore(snap.name, found);
    if (name) {
      config.accounts.kick = name;
      saveConfig();
      addLog(`[Auth] Resolved Kick account name: ${name}`);
      notifyLoginSuccess('kick', name);
    }
  }
}

// Signed-out verdicts per platform. One is a warning; it takes two to end the
// account (see session-health.js). A sign-in or a sign-out by hand clears them
// (setSignedOut); a background re-sync does not, or an extension that re-syncs
// a dead session every 30 minutes would keep it "connected" forever.
const sessionJudges = { twitch: createExpiryJudge(), youtube: createExpiryJudge(), kick: createExpiryJudge() };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Ends an account whose session the platform no longer accepts. The
// notification is for the app's normal state, sitting in the tray. The cookies
// stay: a verdict can be wrong, and deleting a live session cannot be undone.
// A re-sync the platform does accept connects the account again by itself.
// Returns whether the user was notified.
function expireAccount(platform, { notify = true } = {}) {
  delete config.accounts[platform];
  accountEpochs.bump(platform);
  saveConfig();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('session-expired', { platform });
  }
  if (!notify || config[`${platform}Enabled`] === false) return false;
  if (config.notificationsEnabled === false || !Notification.isSupported()) return false;
  try {
    new Notification({
      title: `${PLATFORM_LABEL[platform]} session expired`,
      body: `Stream Lurker is signed out of ${PLATFORM_LABEL[platform]}. Reconnect from Platform Logins.`,
      silent: true,
    }).show();
    return true;
  } catch (e) { return false; /* non-fatal */ }
}

// The cookies' fingerprint is kept, so a re-sync that brings the same dead
// session back while YouTube cannot be asked does not connect it, and announce
// the expiry all over again (importGoogleSession). Does nothing if YouTube was
// signed in or out since `snap`.
async function expireYouTubeAccount(snap) {
  let expiredFingerprint = null;
  try { expiredFingerprint = youtubeAuthFingerprint(await readYouTubeAuthCookies()); } catch (e) { /* no marker */ }
  if (!accountEpochs.isCurrent(snap, config.accounts)) return;
  if (expiredFingerprint) config.youtubeExpiredFingerprint = expiredFingerprint;
  addLog('[Auth] YouTube session has expired. Reconnect from Platform Logins (1-click extension, or paste cookies).');
  expireAccount('youtube');
}

// { stored, name }: a different account name the last live probe reported
// for the stored name `stored`, which the next one must repeat before the
// stored name changes (see youtubeRenameDecision). Void once `stored` changes.
let youtubePendingName = null;

// One check at a time: two overlapping checks would share one probe.
function checkYouTubeSessionHealth() {
  return youtubeHealthCheck.run();
}

async function runYouTubeSessionHealthCheck() {
  if (!config.accounts || config.youtubeEnabled === false) return;
  // A paste or a Connect click is trying other cookies, and may yet put the
  // saved ones back: what a page says now is not about this account.
  if (manualImports.onTrial('youtube')) return;
  if (!config.accounts.youtube) return checkFoundYouTubeSession();

  const snap = accountEpochs.snapshot('youtube', config.accounts);
  const { state, name, nameSource } = await youtubeProbe.run();
  // Signed out, reconnected or renamed while the page loaded: this probe
  // describes a session that is no longer the saved one, in either direction
  // (a stale 'live' would re-add a signed-out account, a stale 'signed-out'
  // would count against fresh cookies).
  if (!accountEpochs.isCurrent(snap, config.accounts)) {
    addLog('[Auth] The YouTube account changed while it was being checked; ignoring that check.');
    return;
  }

  if (state === 'live') {
    if (sessionJudges.youtube.signedIn()) addLog('[Auth] YouTube session is healthy again.');
    // The page is the only place the real account name is available, so take it
    // while we're here if all we have is the "YouTube User" placeholder, or if
    // it names another account: a background re-sync from the extension can
    // swap the session, and never loads a page itself. The name is a page
    // heuristic, so a real one changes only on a trustworthy, repeated answer
    // (see youtubeRenameDecision); it used to flip between a handle, a display
    // name and "Account menu" from one check to the next.
    const pending = youtubePendingName && youtubePendingName.stored === snap.name ? youtubePendingName.name : null;
    const decision = youtubeRenameDecision({ stored: snap.name, name, source: nameSource, pending });
    youtubePendingName = decision.pending ? { stored: snap.name, name: decision.pending } : null;
    if (decision.rename) {
      config.accounts.youtube = name;
      saveConfig();
      addLog(isPlaceholderName(snap.name)
        ? `[Auth] Resolved YouTube account name: ${name}`
        : `[Auth] YouTube reports the signed-in account as ${name} (was ${snap.name}).`);
      notifyLoginSuccess('youtube', name);
    }
    return;
  }
  if (state === 'unknown') return; // never act on an inconclusive probe
  youtubePendingName = null;

  if (!sessionJudges.youtube.signedOut()) {
    addLog('[Auth] YouTube looks signed out. Re-checking before flagging it — if this persists, reconnect from Platform Logins.');
    return;
  }
  await expireYouTubeAccount(snap);
}

const youtubeHealthCheck = createSingleFlight(runYouTubeSessionHealthCheck, (err) => reportFatal('checkYouTubeSessionHealth', err));

// One Twitch check at a time, in the order they were asked for.
let twitchChecks = Promise.resolve();
// A lineup going live opens several cells at once, all stuck the same way.
const TWITCH_CELL_CHECK_MS = 10 * 60 * 1000;
let twitchCellCheckAt = -Infinity;
// The account snapshot of a launch that found a Twitch token without an
// account and could not ask Twitch about it (validateSavedSessions); the next
// check that gets an answer connects it, or leaves it.
let twitchUnchecked = null;

// Asks Twitch whether the stored session still works. Without a reason (the
// timer) it takes two signed-out answers to end the account. A reason says
// that something already saw Twitch refuse the session, a stream cell stuck on
// Twitch's login page: this check is then the second sign and ends it at once,
// at most one per TWITCH_CELL_CHECK_MS. Resolves 'live', 'suspect', 'expired',
// 'unknown' or 'skipped' (nothing to check, or checked just now); never rejects.
function checkTwitchSessionHealth({ reason = '' } = {}) {
  if (reason) {
    if (!config.accounts || !config.accounts.twitch) return Promise.resolve('skipped');
    if (Math.abs(Date.now() - twitchCellCheckAt) < TWITCH_CELL_CHECK_MS) return Promise.resolve('skipped');
    twitchCellCheckAt = Date.now();
  }
  twitchChecks = twitchChecks.then(() => runTwitchSessionHealthCheck(reason)).catch((err) => {
    reportFatal('checkTwitchSessionHealth', err);
    return 'unknown';
  });
  return twitchChecks;
}

async function runTwitchSessionHealthCheck(reason) {
  if (!config.accounts || config.twitchEnabled === false) return 'skipped';
  const unchecked = twitchUnchecked && accountEpochs.isCurrent(twitchUnchecked, config.accounts);
  if (!config.accounts.twitch && !unchecked) return 'skipped';

  const snap = accountEpochs.snapshot('twitch', config.accounts);
  const look = await lookAtTwitchSession({ readToken: () => readTwitchToken(), askTwitch: resolveTwitchUser, pause });
  // Signed out or in, or re-synced, while Twitch was asked: the answer is
  // about a session that is no longer the saved one.
  if (look.state === 'unknown' || !accountEpochs.isCurrent(snap, config.accounts)) return 'unknown';
  twitchUnchecked = null;

  if (look.state === 'live') {
    if (sessionJudges.twitch.signedIn()) addLog('[Auth] Twitch session is healthy again.');
    if (!snap.name || !sameAccountName(snap.name, look.login)) {
      config.accounts.twitch = look.login;
      saveConfig();
      addLog(isPlaceholderName(snap.name)
        ? `[Auth] Resolved Twitch account name: ${look.login}`
        : `[Auth] Twitch reports the signed-in account as ${look.login} (was ${snap.name}).`);
      notifyLoginSuccess('twitch', look.login);
    }
    return 'live';
  }
  if (!snap.name) return 'skipped';
  if (!sessionJudges.twitch.signedOut({ key: look.key, certain: !!reason })) {
    addLog(`[Auth] Twitch looks signed out (${look.why}). Re-checking before flagging it.`);
    return 'suspect';
  }
  addLog(`[Auth] Twitch session has expired (${look.why}). Reconnect from Platform Logins (1-click extension, or paste your auth-token).`);
  expireAccount('twitch');
  return 'expired';
}

// The account snapshot of a launch that found a Kick session_token without an
// account (validateSavedSessions), as twitchUnchecked is for Twitch. A re-sync
// whose page did not load leaves a dead one there, so Kick is asked first.
let kickUnchecked = null;

async function checkFoundKickSession() {
  const snap = kickUnchecked;
  if (!snap || !accountEpochs.isCurrent(snap, config.accounts)) return;
  const found = await kickNameProbe.run();
  const state = await readKickState(found);
  if (state === 'unknown' || !accountEpochs.isCurrent(snap, config.accounts)) return;
  kickUnchecked = null;
  if (state !== 'live') return;
  config.accounts.kick = kickNameToStore(undefined, found) || placeholderName('kick');
  accountEpochs.bump('kick');
  saveConfig();
  addLog(`[Auth] Kick accepted the session found in the app; connected as ${config.accounts.kick}.`);
  notifyLoginSuccess('kick', config.accounts.kick);
}

// Kick's page deletes the session_token of a session Kick ended, so its
// absence is the verdict, and no page has to be loaded for it.
async function checkKickSessionHealth() {
  if (!config.accounts || config.kickEnabled === false) return;
  if (manualImports.onTrial('kick')) return; // as for YouTube
  if (!config.accounts.kick) return checkFoundKickSession();
  const snap = accountEpochs.snapshot('kick', config.accounts);
  const held = await readSettled(async () => hasKickSessionToken(await readKickSessionCookies()), pause);
  if (!accountEpochs.isCurrent(snap, config.accounts)) return;
  if (held) {
    sessionJudges.kick.signedIn();
  } else if (sessionJudges.kick.signedOut()) {
    addLog('[Auth] Kick session has expired. Reconnect from Platform Logins.');
    expireAccount('kick');
  } else {
    addLog('[Auth] Kick looks signed out (the app no longer holds its sign-in cookie). Re-checking before flagging it.');
  }
}

// The account snapshot of a launch that found Google sign-in cookies without an
// account (validateSavedSessions), as kickUnchecked is for Kick. YouTube is
// asked before anything is connected: cookies that are in fact alive connect on
// their own, dead ones stay quiet instead of being re-added and announced as
// expired again. No comparison with the expiry marker can tell the two apart,
// because YouTube's page deletes half of a session it refuses, and a re-sync
// writes it again.
let youtubeUnchecked = null;

async function checkFoundYouTubeSession() {
  const snap = youtubeUnchecked;
  if (!snap || !accountEpochs.isCurrent(snap, config.accounts)) return;
  const { state, name } = await youtubeProbe.run();
  if (state === 'unknown' || !accountEpochs.isCurrent(snap, config.accounts)) return;
  youtubeUnchecked = null;
  if (state !== 'live') {
    addLog('[Auth] YouTube reports the sign-in found in the app as signed out, so no account was connected. Reconnect from Platform Logins.');
    // Remembered like an expiry: the crash that left these cookies here may
    // have taken the marker with it.
    let fingerprint = null;
    try { fingerprint = youtubeAuthFingerprint(await readYouTubeAuthCookies()); } catch (e) { /* no marker */ }
    if (!fingerprint || !accountEpochs.isCurrent(snap, config.accounts)) return;
    config.youtubeExpiredFingerprint = fingerprint;
    saveConfig();
    return;
  }
  delete config.youtubeExpiredFingerprint;
  config.accounts.youtube = name || placeholderName('youtube');
  accountEpochs.bump('youtube');
  sessionJudges.youtube.reset();
  saveConfig();
  addLog(`[Auth] YouTube accepted the session found in the app; connected as ${config.accounts.youtube}.`);
  notifyLoginSuccess('youtube', config.accounts.youtube);
}

async function validateSavedSessions() {
  const platformsToCheck = ['twitch', 'kick', 'youtube', 'rumble'];
  addLog('[Auth] Validating saved platform sessions...');
  const ses = session.fromPartition('persist:default');

  for (const platform of platformsToCheck) {
    let isValid = false;
    // If the cookie lookup itself throws we can't conclude anything — leave the
    // saved account alone rather than reporting a bogus logout.
    let checkErrored = false;
    // A sign-in no account is stored for, which the platform has not confirmed.
    let unconfirmed = false;
    // Taken before the first await: a Sign Out or a login while this platform
    // is being checked (Twitch's name lookup can take 15 s) must not be undone
    // by the writes below (F73).
    let snap = accountEpochs.snapshot(platform, config.accounts);
    // One look ends a stored account here, so a cookie that a re-sync is
    // replacing at this moment gets time to turn up. read: '' or null for none.
    const look = (read) => (config.accounts[platform] ? readSettled(read, pause) : read());

    try {
      if (platform === 'twitch') {
        await look(() => readTwitchToken(ses));
        const cookies = await ses.cookies.get({ name: 'auth-token' });
        isValid = cookies.some(c => c.domain && c.domain.includes('twitch.tv'));
        if (isValid) {
          if (!config.accounts[platform] || config.accounts[platform] === 'Twitch User') {
            const tokenCookie = cookies.find(c => c.domain && c.domain.includes('twitch.tv'));
            if (tokenCookie) {
              const found = await fetchTwitchUsername(tokenCookie.value);
              const username = found.login;
              // The dashboard's copy of the config is from page load, and
              // save-config no longer overwrites accounts with it: tell it.
              if (!accountEpochs.isCurrent(snap, config.accounts)) {
                // Signed out or in while the lookup ran: the tail skips too.
              } else if (username) {
                config.accounts[platform] = username;
                saveConfig();
                // Our own write changed the stored name: judge the rest of
                // this check against it, not the placeholder it replaced.
                snap = accountEpochs.snapshot(platform, config.accounts);
                addLog(`[Auth] Recovered Twitch username: ${username}`);
                notifyLoginSuccess(platform, username);
              } else if (found.status === 401) {
                // A dead token, which is what an expiry leaves in the jar:
                // connecting it as 'Twitch User' would undo that expiry.
                isValid = false;
              } else if (!config.accounts[platform]) {
                // Nor connect it unasked when the network is not up yet, as
                // at Windows sign-in.
                unconfirmed = true;
              }
            }
          }
        }
      } else if (platform === 'kick') {
        // session_token only. kick_session is a visitor cookie every Kick
        // stream cell gets (see hasKickSessionToken).
        isValid = await look(async () => hasKickSessionToken(await readKickSessionCookies(ses)));
        // A re-sync Kick did not confirm leaves its cookie here without an
        // account; connecting it unasked would undo that.
        unconfirmed = isValid && !config.accounts.kick;
      } else if (platform === 'youtube') {
        // Google no longer guarantees the legacy SID/SSID pair is present — modern
        // sessions can live entirely on the __Secure-*PSID family. Checking only
        // SID/SSID meant such a session looked like a logout and wiped the saved
        // account. Any stable sign-in identifier counts, on google.com too since
        // the session spans both hosts. Not the rotating LOGIN_INFO and
        // __Secure-*PSIDTS/*PSIDCC alone: they are no session.
        isValid = await look(async () => youtubeAuthFingerprint(await readYouTubeAuthCookies(ses))) !== null;
        // An expiry leaves its cookies here, and so does a re-sync that YouTube
        // refused, or a Connect the app was closed in the middle of.
        unconfirmed = isValid && !config.accounts.youtube;
      } else if (platform === 'rumble') {
        const cookies = await ses.cookies.get({ url: 'https://rumble.com' });
        isValid = cookies.some(c => c.name.includes('session') || c.name === 'u_s');
      }
    } catch (e) {
      checkErrored = true;
      addLog(`[Auth] Error validating ${platform.toUpperCase()} session: ${e.message} (keeping saved account).`);
    }

    if (checkErrored) continue;
    if (!accountEpochs.isCurrent(snap, config.accounts) || manualImports.onTrial(platform)) {
      addLog(`[Auth] ${platform.toUpperCase()} was signed in or out while its session was being checked; leaving it as it is.`);
      continue;
    }
    if (unconfirmed) {
      const label = PLATFORM_LABEL[platform];
      addLog(`[Auth] Found a ${label} sign-in no account is saved for. It connects once ${label} confirms it.`);
      if (platform === 'twitch') twitchUnchecked = snap;
      else if (platform === 'kick') kickUnchecked = snap;
      else youtubeUnchecked = snap;
      continue;
    }

    if (!isValid) {
      if (config.accounts && config.accounts[platform]) {
        // Older builds took Kick's visitor cookie for a login. Such an entry
        // was never an account, so it is not one that expired.
        const neverSignedIn = platform === 'kick' && config.kickFrom014 === true && isPlaceholderName(config.accounts.kick);
        if (neverSignedIn) {
          addLog('[Auth] Kick was listed as connected, but the app holds no Kick sign-in (only the visitor cookie every Kick page sets). Clearing it; connect Kick from Platform Logins to use an account.');
        } else {
          addLog(`[Auth] Session expired for ${platform.toUpperCase()}. Marking as disconnected.`);
        }
        // Nothing is left to ask a second time, so one look ends it.
        if (expireAccount(platform, { notify: !neverSignedIn && mayAnnounceAtLaunch(config.launchExpiryToldAt, platform) })) {
          config.launchExpiryToldAt = { ...config.launchExpiryToldAt, [platform]: Date.now() };
          saveConfig();
        }
      }
    } else {
      if (!config.accounts[platform]) {
        config.accounts[platform] = placeholderName(platform);
        saveConfig();
        notifyLoginSuccess(platform, config.accounts[platform]);
      }
      addLog(`[Auth] Session valid for ${platform.toUpperCase()} (${config.accounts[platform]}).`);
    }
    if (platform === 'kick' && config.kickFrom014) {
      delete config.kickFrom014;
      saveConfig();
    }
  }
}

// The extension folders the dashboard's copy of the config holds: what it last
// fetched, or what it last saved. A folder main added since (a catalog
// install) is not in that copy, so a save sent from it must not drop the
// folder (see rendererExtensions in config-boundary.js).
let dashboardExtensionsSeen = new Set();
function noteDashboardExtensions(list) {
  dashboardExtensionsSeen = new Set(Array.isArray(list) ? list.filter(p => typeof p === 'string' && p) : []);
}

// IPC Handler Registrations
ipcMain.handle('get-config', () => {
  dashboardCopy.refresh();
  noteDashboardExtensions(config.extensions);
  return config;
});

// The in-app sign-in windows on screen: platform -> BrowserWindow.
const loginWindows = new Map();

ipcMain.handle('open-login-modal', async (event, { platform }) => {
  return new Promise((resolve, reject) => {
    const p = platform.toLowerCase();
    let loginUrl = '';
    let title = '';

    if (p === 'twitch') {
      loginUrl = 'https://www.twitch.tv/login';
      title = 'Connect Twitch Account';
    } else if (p === 'kick') {
      loginUrl = 'https://kick.com/login';
      title = 'Connect Kick Account';
    } else if (p === 'youtube') {
      loginUrl = 'https://accounts.google.com/ServiceLogin?service=youtube';
      title = 'Connect YouTube Account';
    } else if (p === 'rumble') {
      loginUrl = 'https://rumble.com/login';
      title = 'Connect Rumble Account';
    } else {
      return resolve({ success: false, error: 'Unknown platform' });
    }

    addLog(`[Auth] Opening login modal for ${platform.toUpperCase()}...`);

    // The session already in the jar when the window opened, which is not a
    // sign-in made here: Re-authenticate on an account that still works finds
    // it on the first poll. A dead Google one (the expiry marker's) used to be
    // "detected" too, which saved a placeholder and cleared the marker. Read
    // before the page loads; undefined if the read fails. While a Connect click
    // has its cookies on trial the jar holds those, so it is read once that is
    // over (detectLogin): the session put back would look like a new one.
    let sessionAtOpen = manualImports.onTrial(p) ? null : readSessionId(p).catch(() => undefined);
    let signedInHere = true;

    // Create the login modal window. Sandboxed: the sandbox changes no web API a
    // CAPTCHA can see, and twitch-preload.js requires nothing from Electron or
    // Node (it only injects a <script> into the page), so it cannot notice.
    const loginWin = new BrowserWindow({
      width: 650,
      height: 800,
      parent: mainWindow,
      modal: true,
      title: title,
      backgroundColor: '#09090b',
      show: false,
      webPreferences: {
        partition: 'persist:default',
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        preload: path.join(__dirname, 'src', 'twitch-preload.js')
      }
    });
    setContentsRole(loginWin.webContents, 'login');
    loginWindows.set(p, loginWin);

    loginWin.setMenuBarVisibility(false);
    // Use the spoofed clean Chrome UA for every platform. It stays consistent with
    // the globally-spoofed Sec-CH-UA headers and the preload's navigator.userAgentData,
    // so no Electron brand or stale version leaks to trip "browser not supported".
    const uaToUse = normalizedUserAgent;
    loginWin.webContents.setUserAgent(uaToUse);
    // Rejects on a redirect that replaces the load, or a closed window; the
    // polling below carries on either way.
    loginWin.loadURL(loginUrl, { userAgent: uaToUse }).catch(() => {});

    loginWin.once('ready-to-show', () => {
      loginWin.show();
    });

    const ses = session.fromPartition('persist:default');
    const label = platform.toUpperCase();
    // Every script in this window is bounded: executeJavaScript waits, with no
    // timeout, for the page to stop loading and for a reply that a closed,
    // crashed or navigating page never sends (see hidden-page.js).
    const run = (script, ms = 5000) => runScriptWithin(loginWin.webContents, script, ms);
    let lastKickNote = '';
    // A stale token left in the jar fails the API proof on every poll; asking
    // Kick twice every 1.5 s for five minutes invites a rate-limit challenge
    // in the very window the user is signing in with. A new sign-in changes
    // the token and is checked at once.
    let lastKickProof = { token: null, at: 0 };

    // One poll: truthy (with the name when the proof carries one) once signed in.
    async function detectLogin() {
      if (loginWin.isDestroyed()) return null;
      // The cookies in the jar are those of a Connect click or a paste, which
      // may yet be refused and taken out again.
      if (manualImports.onTrial(p)) return null;
      if (!sessionAtOpen) sessionAtOpen = readSessionId(p).catch(() => undefined);
      const url = loginWin.webContents.getURL();
      if (!url || url === 'about:blank') return null;

      if (p === 'kick') {
        // Kick needs proof, not a missing "Log in" button: a Cloudflare or
        // Kasada challenge, an error page and a page still hydrating have none
        // either. The session cookie first (cheap), then Kick's own API must
        // name the account with that session as the bearer; a stale cookie
        // gets an empty answer.
        const cookies = await ses.cookies.get({ url: 'https://kick.com', name: 'session_token' });
        if (!hasKickSessionToken(cookies)) return null;
        const token = kickTokenIn(cookies);
        if (token === lastKickProof.token && Date.now() - lastKickProof.at < 6000) return null;
        lastKickProof = { token, at: Date.now() };
        const res = await run(KICK_USER_SCRIPT, 15000);
        const name = kickNameFrom(res, { requireApi: true });
        if (manualImports.onTrial(p)) return null; // one started while Kick was asked
        if (name) return { name };
        const note = ((res && res.tried) || []).join(' | ') || 'no answer';
        if (note !== lastKickNote) {
          lastKickNote = note;
          addLog(`[Auth - Kick] Sign-in cookie present, but Kick has not confirmed the account yet (${note}).`);
        }
        return null;
      }

      // Cookie-based detection first (more reliable than DOM selectors).
      try {
        if (p === 'twitch') {
          const cookies = await ses.cookies.get({ name: 'auth-token' });
          if (cookies.some(c => c.domain && c.domain.includes('twitch.tv'))) return {};
        } else if (p === 'youtube') {
          const googleCookies = await ses.cookies.get({ url: 'https://youtube.com' });
          if (googleCookies.some(c => c.name === 'SID' || c.name === 'SSID')
            && isNewYouTubeSignIn(youtubeAuthFingerprint(await readYouTubeAuthCookies(ses)), {
              atOpen: await sessionAtOpen,
              expired: config.youtubeExpiredFingerprint,
            })) return {};
        } else if (p === 'rumble') {
          const cookies = await ses.cookies.get({ url: 'https://rumble.com' });
          if (cookies.some(c => c.name.includes('session') || c.name === 'u_s')) return {};
        }
      } catch (e) {
        // Cookie check failed, fall through to DOM detection
      }

      // DOM-based detection (fallback)
      let script = '';
      if (p === 'twitch') {
        script = `
          (() => {
            try {
              const twUser = localStorage.getItem('twilight-user');
              if (twUser) {
                const parsed = JSON.parse(twUser);
                if (parsed && parsed.login) return true;
              }
              const userBtn = document.querySelector('[data-a-target="user-menu-toggle"]');
              if (userBtn) return true;
            } catch(e) {}
            return false;
          })()
        `;
      } else if (p === 'youtube') {
        if (url.includes('youtube.com')) {
          script = `
            (() => {
              try {
                if (window.ytcfg && window.ytcfg.get && window.ytcfg.get('LOGGED_IN')) return true;
                return !!document.querySelector('button#avatar-btn, [aria-label*="Account"], #avatar-btn');
              } catch(e) {}
              return false;
            })()
          `;
        }
      } else if (p === 'rumble') {
        script = `
          (() => {
            try {
              return !!document.querySelector('.header-user-name, .user-name, [class*="user-menu"]');
            } catch(e) {}
            return false;
          })()
        `;
      }
      if (!script) return null;
      return (await run(script)) === true ? {} : null;
    }

    async function extractName(hit) {
      if (hit && hit.name) return hit.name;
      if (p === 'twitch') {
        return run(`
          (() => {
            try {
              let username = null;
              const session = localStorage.getItem('twilight-user');
              if (session) {
                const parsed = JSON.parse(session);
                if (parsed && parsed.login) username = parsed.login;
              }
              if (!username) {
                const userBtn = document.querySelector('[data-a-target="user-menu-toggle"]');
                if (userBtn) {
                  const avatar = userBtn.querySelector('img');
                  if (avatar && avatar.alt && avatar.alt !== 'User Avatar') {
                    username = avatar.alt;
                  }
                }
              }
              return username;
            } catch(e) {
              return null;
            }
          })()
        `);
      }
      if (p === 'youtube') {
        const currentUrl = loginWin.webContents.getURL();
        if (!currentUrl.includes('youtube.com')) {
          let timer = null;
          try {
            const load = loginWin.loadURL('https://www.youtube.com');
            load.catch(() => { /* reported below if it lost the race */ });
            await Promise.race([load, new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('timed out after 15s')), 15000);
            })]);
          } catch (err) {
            addLog(`[Auth] Navigation to YouTube failed: ${err.message}`);
          } finally {
            clearTimeout(timer);
          }
          await new Promise(r => setTimeout(r, 3000));
        }
        // The script retries for up to about 18 s while the account menu renders.
        return run(`
          (async () => {
            const sleep = ms => new Promise(r => setTimeout(r, ms));

            const cleanName = (name) => {
              if (!name) return null;
              let n = name.replace(/avatar\\s+image\\s+of/i, '')
                          .replace(/photo\\s+of/i, '')
                          .replace(/profile\\s+photo\\s+of/i, '')
                          .replace(/profile\\s+picture\\s+of/i, '')
                          .trim();
              if (n && !n.toLowerCase().includes('avatar') && !n.toLowerCase().includes('profile') && !n.toLowerCase().includes('photo') && !n.toLowerCase().includes('default')) {
                return n;
              }
              return null;
            };

            for (let attempt = 0; attempt < 20; attempt++) {
              try {
                // Strategy 1: Check ytcfg configuration properties
                if (window.ytcfg && window.ytcfg.get) {
                  const handle = window.ytcfg.get('CHANNEL_HANDLE');
                  const name = window.ytcfg.get('USER_NAME');
                  if (handle) return handle;
                  if (name) return name;
                }
                if (window.ytcfg && window.ytcfg.data_) {
                  const d = window.ytcfg.data_;
                  if (d.CHANNEL_HANDLE) return d.CHANNEL_HANDLE;
                  if (d.USER_NAME) return d.USER_NAME;
                }

                // Strategy 2: Check for active menu dropdown headers if already open
                const activeHandle = document.querySelector('ytd-active-account-header-renderer #channel-handle, #channel-handle');
                if (activeHandle && activeHandle.textContent.trim()) {
                  return activeHandle.textContent.trim();
                }
                const activeName = document.querySelector('ytd-active-account-header-renderer #account-name, #account-name');
                if (activeName && activeName.textContent.trim()) {
                  return activeName.textContent.trim();
                }

                // Strategy 3: Try to find avatar button to trigger the dropdown menu
                const avatarBtn = document.querySelector('button#avatar-btn, #avatar-btn, yt-img-shadow#avatar, ytd-topbar-menu-button-renderer');
                if (avatarBtn) {
                  avatarBtn.click();
                  await sleep(400); // Wait for the dropdown to render

                  const handleEl = document.querySelector('ytd-active-account-header-renderer #channel-handle, #channel-handle');
                  if (handleEl && handleEl.textContent.trim()) {
                    return handleEl.textContent.trim();
                  }
                  const nameEl = document.querySelector('ytd-active-account-header-renderer #account-name, #account-name');
                  if (nameEl && nameEl.textContent.trim()) {
                    return nameEl.textContent.trim();
                  }

                  // Strategy 4: Fallback to alt tag or aria-label attributes directly on button/image
                  const img = avatarBtn.querySelector('img');
                  if (img && img.alt) {
                    const name = cleanName(img.alt);
                    if (name) return name;
                  }
                  const label = avatarBtn.getAttribute('aria-label');
                  if (label) {
                    const name = cleanName(label);
                    if (name) return name;
                  }
                }
              } catch (e) {}
              await sleep(500);
            }
            return null;
          })()
        `, 25000);
      }
      if (p === 'rumble') {
        return run(`
          (() => {
            try {
              const nameEl = document.querySelector('.header-user-name, .user-name');
              return nameEl ? nameEl.textContent.trim() : null;
            } catch(e) {
              return null;
            }
          })()
        `);
      }
      return null;
    }

    // Detection already proved the session, so this also runs when the name
    // never arrives (see login-flow.js). An existing real name beats the
    // placeholder.
    const fallbackName = () => {
      const existing = config.accounts && config.accounts[p];
      return existing && !isPlaceholderName(existing) ? existing : placeholderName(p);
    };

    function commitLogin(username) {
      addLog(`[Auth] Account connected: ${username} on ${label}`);
      if (!config.accounts) config.accounts = {};
      config.accounts[p] = username;
      accountEpochs.bump(p);
      if (p === 'youtube') delete config.youtubeExpiredFingerprint;
      saveConfig();
      // The extension's re-sync would replace a session made here with the
      // browser's, whichever account that is (F53). One that was here before is
      // as a rule the browser's own: turning its re-sync off would let it go
      // stale. Where re-sync is off already, it stays off.
      if (signedInHere || isSignedOutIn(config.signedOutPlatforms, p)) {
        setSignedOut(p, true, 'app-login');
      } else {
        if (sessionJudges[p]) sessionJudges[p].reset();
        addLog(`[Auth] ${label} was already signed in here, so nothing changed for the browser extension's re-sync.`);
      }
      notifyLoginSuccess(p, username);
    }

    async function detectSession() {
      const hit = await detectLogin();
      if (hit) {
        const found = await readSessionId(p).catch(() => '');
        signedInHere = !found || (found !== await sessionAtOpen && !(p === 'kick' && found === importedKickToken));
      }
      return hit;
    }

    // One poll at a time, one claim, one save, and the IPC call always
    // resolves: on success, on close, on timeout, or when the name lookup
    // fails after a sign-in was detected (see login-flow.js).
    const flow = createLoginFlow({
      detect: detectSession,
      extractName: async (hit) => {
        addLog(`[Auth] Successful login detected on ${label}! Extracting username...`);
        const value = await extractName(hit);
        return typeof value === 'string' && value.trim() ? value.trim() : null;
      },
      commit: commitLogin,
      fallbackName,
      closeWindow: () => { if (!loginWin.isDestroyed()) loginWin.close(); },
      onSettled: resolve,
      log: (text) => addLog(`[Auth] Login modal for ${label}: ${text}`),
      deadlineMs: LOGIN_TIMEOUT_MS,
    });
    loginWin.on('closed', () => {
      if (loginWindows.get(p) === loginWin) loginWindows.delete(p);
      flow.windowClosed();
    });
    flow.start();
  });
});

ipcMain.handle('logout-platform', async (event, { platform }) => {
  const p = platform.toLowerCase();
  addLog(`[Auth] Signing out of ${platform.toUpperCase()} and purging session cookies...`);

  // Remove from accounts config. The epoch bump makes a health check or name
  // lookup already in flight drop its result instead of re-adding the account.
  accountEpochs.bump(p);
  if (config.accounts && config.accounts[p]) {
    delete config.accounts[p];
    saveConfig();
  }
  if (p === 'youtube' && config.youtubeExpiredFingerprint) {
    delete config.youtubeExpiredFingerprint; // the cookies it describes are purged below
    saveConfig();
  }
  // Or the extension's next background re-sync would sign it straight back in.
  // Also ends a re-sync already running (see createSyncTickets).
  setSignedOut(p, true);

  try {
    await purgePlatformCookies(p);
    addLog(`[Auth] Successfully signed out of ${platform.toUpperCase()} and purged cookie jar.`);
    return { success: true };
  } catch (err) {
    addLog(`[Auth] Error purging cookies for ${platform.toUpperCase()}: ${err.message}`);
    return { success: false, error: err.message };
  }
});

// Every cookie of a site, those of its subdomains included. Not the `domain`
// filter of cookies.get: it returns what a request to that very host would
// carry (Electron 44.13.3), so cookies of www.youtube.com or accounts.google.com
// alone survived a Sign Out, and a refused Connect left its own there.
async function readSiteCookies(site, ses = session.fromPartition('persist:default')) {
  return (await ses.cookies.get({})).filter(c => isCookieDomainOf(c.domain, site));
}

// Deletes every cookie a platform's sign-in lives on. Used by Sign Out, and
// again when an extension re-sync that was already writing when the user
// signed out finishes after the first purge.
// stop(): asked before every cookie, true once these are somebody else's.
async function purgePlatformCookies(p, { quiet = false, stop = () => false } = {}) {
  const ses = session.fromPartition('persist:default');

  // Find all cookies for the platform's domain and delete them programmatically
  let domainFilter = '';
  if (p === 'twitch') domainFilter = 'twitch.tv';
  else if (p === 'kick') domainFilter = 'kick.com';
  else if (p === 'youtube') domainFilter = 'google.com';
  else if (p === 'rumble') domainFilter = 'rumble.com';
  if (!domainFilter) return;

  // Clear cookies from all Google-related domains for thorough logout
  const domains = p === 'youtube' ? [domainFilter, 'youtube.com'] : [domainFilter];
  for (const d of domains) {
    const cookies = await readSiteCookies(d, ses);
    if (!quiet) addLog(`[Auth] Found ${cookies.length} session cookies for ${d}. Deleting...`);
    for (const cookie of cookies) {
      if (stop()) return;
      const scheme = cookie.secure ? 'https' : 'http';
      const domain = cookie.domain.startsWith('.') ? cookie.domain.substring(1) : cookie.domain;
      const url = `${scheme}://${domain}${cookie.path}`;
      try {
        await ses.cookies.remove(url, cookie.name);
      } catch (cookieErr) {
        // Ignore
      }
    }
  }
}


ipcMain.handle('get-twitch-follows', async () => {
  addLog('[Twitch Sync] Retrieving auth token from cookie jar...');
  try {
    const allCookies = await session.fromPartition('persist:default').cookies.get({
      name: 'auth-token'
    });
    
    const twitchCookie = allCookies.find(c => c.domain && c.domain.includes('twitch.tv'));
    
    if (!twitchCookie) {
      addLog('[Twitch Sync] No Twitch auth-token cookie found. User might not be logged in.');
      return { success: false, error: 'Not logged in to Twitch' };
    }
    
    const token = twitchCookie.value;
    addLog('[Twitch Sync] Securely fetched auth-token cookie. Fetching live follows via GQL...');
    // A Sign Out while the request runs must win over the name it returns (F73).
    const snap = accountEpochs.snapshot('twitch', config.accounts);

    // Bounded like every scan request: a stalled answer used to hold this
    // handler, and the race window above, open indefinitely.
    const response = await fetchTextWithDeadline(net.fetch, 'https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: {
        'Client-ID': TWITCH_PUBLIC_CLIENT_ID,
        'Authorization': `OAuth ${token}`,
        'Cookie': `auth-token=${token}`,
        'Content-Type': 'application/json',
        'User-Agent': normalizedUserAgent
      },
      body: JSON.stringify([{
        operationName: 'FollowedLiveUsers',
        query: `query FollowedLiveUsers {
          currentUser {
            login
            followedLiveUsers(first: 100) {
              edges {
                node {
                  login
                }
              }
            }
          }
        }`
      }])
    });

    if (!response.ok) {
      throw new Error(`GQL request failed: status ${response.status}`);
    }

    const data = parseJsonBody(response.text, 'Twitch GQL');
    const currentUser = data[0]?.data?.currentUser;
    if (!currentUser) {
      addLog('[Twitch Sync] GQL returned empty currentUser. Token might be invalid or expired.');
      return { success: false, error: 'Failed to fetch Twitch user details' };
    }

    const username = currentUser.login || 'Twitch User';
    const follows = currentUser.followedLiveUsers?.edges?.map(e => e.node.login).filter(Boolean) || [];
    
    // Signed out, or into another account, while the request ran: nothing it
    // returned belongs to the account connected now. Answering success would
    // let the dashboard show the old account as connected and list its follows.
    if (!accountEpochs.isCurrent(snap, config.accounts)) {
      addLog('[Twitch Sync] Twitch was signed in or out while follows were syncing; discarding the result.');
      return { success: false, stale: true, error: 'Twitch was signed in or out while the sync was running.' };
    }

    addLog(`[Twitch Sync] Successfully synced GQL for ${username}. Found ${follows.length} live follows.`);
    
    // Only while an account is connected (checked current just above): with
    // none, writing the name would connect an account with no session.
    if (config.accounts && snap.name && config.accounts.twitch !== username) {
      config.accounts.twitch = username;
      saveConfig();
    }
    
    return { success: true, username, follows };
  } catch (err) {
    addLog(`[Twitch Sync] Secure GQL sync failed: ${err.message}`);
    return { success: false, error: err.message };
  }
});

// Extension syncs started by settings saves, one after another: two quick
// saves reconciling at once would both plan the same load.
let extensionSyncQueue = Promise.resolve();

// The dashboard sends its whole copy of the config, taken at page load. Only
// the settings it owns are taken from it, validated, and merged over main's
// live config (see config-boundary.js): accounts, watch time, the pairing
// code and main's markers always stay main's, so a stale copy can no longer
// revert them, and a compromised page can no longer set them.
// Resolves { saved: true }, or { saved: false, error } when the settings are in
// effect but not on disk (error says why; main keeps trying to write them).
ipcMain.handle('save-config', (event, newConfig) => {
  if (dashboardCopy.stale) {
    addLog('[Config] Ignored a settings save from before the settings file was read.');
    return { saved: false, error: 'the dashboard is reloading with your saved settings' };
  }
  const oldInterval = config.checkInterval;
  // Taken before the merge: comparing after compared the new list with
  // itself, so a same-length change never reloaded.
  const oldExtensions = JSON.stringify(Array.isArray(config.extensions) ? config.extensions : []);

  const { patch, refused, approvedUsed, keptExtensions } = rendererConfigPatch(newConfig, config, {
    approvedExtensions: approvedExtensionPaths,
    dashboardExtensions: dashboardExtensionsSeen,
  });
  for (const r of refused) addLog(`[Config] Ignored ${r.key} from the dashboard: ${r.reason}.`);
  for (const p of keptExtensions) addLog(`[Config] Kept extension ${p}: it was added after the dashboard last loaded its settings.`);
  // One use each: a folder the user picked is added once.
  for (const p of approvedUsed) approvedExtensionPaths.delete(p);
  // The dashboard now holds the list it just sent (it does not refetch).
  if (patch.extensions) noteDashboardExtensions(newConfig.extensions);
  const next = { ...config, ...patch };
  // Before it replaces config or reaches disk (see sanitizeIncomingConfig).
  sanitizeIncomingConfig(next, 'settings');
  const turnedOn = platformsTurnedOn(config, next);
  const saved = saveConfig(next);
  if (saved) addLog('Settings saved.');
  applyStartupSettings();

  // If interval changed, reset the poller
  if (config.checkInterval !== oldInterval) {
    resetPoller();
  }

  // Its cards show the made-up offline results of the last scan until a real one.
  if (turnedOn.length) requestScan();

  // If extensions changed, bring the loaded set in line. A removed extension
  // is unloaded now, but what it injected stays in open pages until they
  // reload, as a newly added one only injects on a load.
  if (JSON.stringify(Array.isArray(config.extensions) ? config.extensions : []) !== oldExtensions) {
    extensionSyncQueue = extensionSyncQueue.then(() => loadExtensions().then((changed) => {
      addLog('Extensions reloaded successfully.');
      if ((changed.loaded || changed.unloaded) && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('reload-stream-containers');
      }
    }).catch((err) => reportFatal('loadExtensions', err)));
  }

  return saved ? { saved: true } : { saved: false, error: saveProblem() };
});

ipcMain.handle('add-streamer', (event, { platform, username }) => {
  const cleanUsername = String(username ?? '').trim();
  if (!cleanUsername) return { success: false, error: 'Username cannot be empty' };
  // Trimmed here as in channelNameProblem, or ' twitch ' would pass the
  // check, miss the duplicate below and be stored padded.
  platform = String(platform ?? '').trim();
  // The name goes into scan URLs and the dashboard's cells; a quote, slash or
  // pasted link used to be stored as is (see config-boundary.js).
  const nameProblem = channelNameProblem(platform, cleanUsername);
  if (nameProblem) return { success: false, error: nameProblem };

  const exists = config.streamers.some(
    s => streamerPlatform(s) === platform.toLowerCase() && streamerName(s).toLowerCase() === cleanUsername.toLowerCase()
  );

  if (exists) {
    return { success: false, error: 'Streamer already added' };
  }

  config.streamers.push({ platform: platform.toLowerCase(), username: cleanUsername, mode: 'auto' });
  const saved = saveConfig();
  addLog(`Added streamer: ${cleanUsername} on ${platform.toUpperCase()}`);
  
  // Trigger scan for the new streamer. Several adds in a row share one
  // follow-up scan rather than starting one each.
  setTimeout(requestScan, 500);

  return { success: true, streamers: config.streamers, ...saveErrorField(saved) };
});

ipcMain.handle('delete-streamer', (event, { platform, username }) => {
  const p = String(platform ?? '').toLowerCase();
  const u = String(username ?? '').toLowerCase();
  config.streamers = config.streamers.filter(
    s => !(streamerPlatform(s) === p && streamerName(s).toLowerCase() === u)
  );
  const saved = saveConfig();
  addLog(`Removed streamer: ${username} from ${p.toUpperCase()}`);
  return { success: true, streamers: config.streamers, ...saveErrorField(saved) };
});

// Which config.extensions entries were not reachable at the last load, so the
// Extensions tab can show them as unavailable instead of "Active". Runtime
// state only; config.extensions stays a plain list of path strings.
ipcMain.handle('get-extension-status', () => ({
  unavailable: [...unavailableExtensions],
}));

ipcMain.handle('select-extension-folder', async () => {
  if (!mainWindow) return null;

  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Unpacked Chrome Extension Folder',
    // Without one, Electron 43+ always starts in Downloads (see dialog-dirs.js).
    defaultPath: extensionPickerDir({
      remembered: lastExtensionPickDir,
      extensions: config.extensions,
      managedRoot: path.join(app.getPath('userData'), 'managed-extensions'),
      fallback: app.getPath('documents'),
    }),
    properties: ['openDirectory']
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  const selectedPath = result.filePaths[0];
  lastExtensionPickDir = path.dirname(selectedPath);

  // Verify manifest.json exists in this folder
  const manifestPath = path.join(selectedPath, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    addLog(`Error: Selected folder does not contain a manifest.json. Is this a valid unpacked extension?`);
    return { error: 'Missing manifest.json in selected directory' };
  }

  // Check if extension is already added
  if (Array.isArray(config.extensions) && config.extensions.includes(selectedPath)) {
    return { error: 'Extension already added' };
  }

  try {
    const manifestContent = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestContent);
    addLog(`Extension directory selected: ${manifest.name || 'Unknown'} at ${selectedPath}`);
    // The dashboard's next save may now add exactly this folder.
    approvedExtensionPaths.add(selectedPath);
    return { path: selectedPath, name: manifest.name || 'Chrome Extension', version: manifest.version || '1.0' };
  } catch (err) {
    return { error: `Failed to read manifest.json: ${err.message}` };
  }
});

// ── Extension Catalog ──────────────────────────────────────────────────────
// Curated list of one-click installable extensions. Each entry points at a
// GitHub repo whose Releases publish a Chromium unpacked .zip. The install flow:
//   1. Hit GitHub API for the latest release JSON
//   2. Find the asset matching `assetPattern` and download it
//   3. Extract to userData/managed-extensions/<id>/
//   4. Locate the directory containing manifest.json and register that path in config.extensions
const EXTENSION_CATALOG = [
  {
    id: 'ublock-origin',
    name: 'uBlock Origin',
    // Honest about what it can do here: the app's own webRequest listeners on
    // the stream session (client-hint spoofing) take precedence over any
    // extension's chrome.webRequest, so uBO's network filters never run, and
    // Twitch/Kick ads are stitched into the video stream server-side anyway.
    description: 'Content blocker, with limits inside Stream Lurker: the embedded browser does not let extensions block network requests, so ads and trackers still load and at most its element-hiding filters apply. Twitch and Kick stream ads are part of the video and are not removed.',
    repo: 'gorhill/uBlock',
    assetPattern: /^uBlock0_.+\.chromium\.zip$/i
  },
  {
    id: '7tv',
    name: '7TV',
    description: 'Adds 7TV global and channel emotes to Twitch and Kick chat inside stream containers.',
    repo: 'SevenTV/Extension',
    // Use the NIGHTLY build's mv3 asset. This is exactly what the old bundled
    // installer pulled, and it works in the embedded webview — the STABLE
    // (`latest`) release's build strips the Twitch chat input and doesn't mount
    // its replacement. The nightly build behaves correctly here.
    releaseTag: 'nightly-release',
    assetPattern: /^7tv-webextension-mv3\.zip$/i
  }
];

// 7TV ships configured for Twitch only. Patch its manifest so it also injects
// on kick.com (host permission + content-script match), restoring the Kick
// emote support the old bundled installer used to add.
function patchSevenTVManifestForKick(manifestRoot) {
  try {
    const manifestPath = path.join(manifestRoot, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return;
    const manifest = readStagedManifest(manifestRoot);

    if (!manifest.host_permissions) manifest.host_permissions = [];
    if (!manifest.host_permissions.includes('*://*.kick.com/*')) {
      manifest.host_permissions.push('*://*.kick.com/*');
    }

    if (Array.isArray(manifest.content_scripts)) {
      manifest.content_scripts.forEach(script => {
        if (script.matches && Array.isArray(script.matches)) {
          const hasTwitch = script.matches.some(m => m.includes('twitch.tv'));
          const hasKick = script.matches.some(m => m.includes('kick.com'));
          if (hasTwitch && !hasKick) script.matches.push('*://*.kick.com/*');
        }
      });
    }

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    addLog('[Catalog] Patched 7TV manifest with Kick.com permissions and content scripts.');
  } catch (e) {
    addLog(`[Catalog] Warning: failed to patch 7TV manifest for Kick: ${e.message}`);
  }
}

function getManagedExtensionsRoot() {
  const dir = path.join(app.getPath('userData'), 'managed-extensions');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getCatalogEntryInstallPath(id) {
  return path.join(getManagedExtensionsRoot(), id);
}

function rmrf(p) {
  if (!fs.existsSync(p)) return;
  fs.rmSync(p, { recursive: true, force: true });
}

// GET with a hard deadline and a size cap. The previous helpers had neither, so a
// stalled GitHub response left an install hanging forever with the UI waiting.
function netGet(url, accept, { timeoutMs = 30000, maxBytes = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const req = net.request({
      method: 'GET',
      url,
      headers: { 'User-Agent': 'stream-lurker', 'Accept': accept },
      redirect: 'follow'
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const fail = (err) => {
      try { req.abort(); } catch (e) { /* already closed */ }
      finish(reject, err);
    };
    const timer = setTimeout(() => fail(new Error(`Timed out after ${timeoutMs / 1000}s fetching ${url}`)), timeoutMs);
    const chunks = [];
    let size = 0;
    req.on('response', (res) => {
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { fail(new Error(`Response from ${url} is larger than ${maxBytes} bytes`)); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        if (res.statusCode >= 200 && res.statusCode < 300) finish(resolve, body);
        else finish(reject, new Error(`HTTP ${res.statusCode} from ${url}: ${body.toString('utf8', 0, 200)}`));
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.end();
  });
}

async function fetchJson(url) {
  const body = await netGet(url, 'application/vnd.github+json');
  return JSON.parse(body.toString('utf8'));
}

// Catalog assets are a few MB; holding one in memory avoids a temp file that
// leaked on every failed install.
function downloadBuffer(url) {
  return netGet(url, 'application/octet-stream', { timeoutMs: 120000, maxBytes: 100 * 1024 * 1024 });
}

// One install or uninstall per catalog id at a time (see extension-sync.js).
const catalogInstallLocks = createInstallLocks();

function getInstalledManifestForCatalogEntry(entry) {
  const root = getCatalogEntryInstallPath(entry.id);
  if (!fs.existsSync(root)) return null;
  const manifestRoot = findManifestRoot(root);
  if (!manifestRoot) return null;
  try {
    // Read as the install checked it (a BOM is fine), so an installed copy
    // is never listed as missing.
    const m = readStagedManifest(manifestRoot);
    return { path: manifestRoot, version: m.version, name: m.name };
  } catch {
    return null;
  }
}

ipcMain.handle('list-catalog-extensions', async () => {
  return EXTENSION_CATALOG.map(entry => {
    const installed = getInstalledManifestForCatalogEntry(entry);
    return {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      repo: entry.repo,
      repoUrl: `https://github.com/${entry.repo}`,
      installed: installed ? { version: installed.version, path: installed.path } : null
    };
  });
});

ipcMain.handle('install-catalog-extension', async (event, { id }) => {
  const entry = EXTENSION_CATALOG.find(e => e.id === id);
  if (!entry) return { ok: false, error: `Unknown catalog id: ${id}` };
  const result = await catalogInstallLocks.run(entry.id, () => installCatalogEntry(entry));
  return result.refused ? { ok: false, error: `${entry.name} is already being installed.` } : result;
});

async function installCatalogEntry(entry) {
  addLog(`[Catalog] Installing ${entry.name}…`);
  const installRoot = getCatalogEntryInstallPath(entry.id);
  // What every failure before the swap leaves behind, said in its error.
  const keptNote = fs.existsSync(installRoot) ? 'The previously installed version is still installed.' : 'Nothing was installed.';
  let swapped = false;
  try {
    // Some extensions (7TV) ship the build we need on a specific tag (nightly-release)
    // rather than the stable `latest` release.
    const releaseUrl = entry.releaseTag
      ? `https://api.github.com/repos/${entry.repo}/releases/tags/${entry.releaseTag}`
      : `https://api.github.com/repos/${entry.repo}/releases/latest`;
    const release = await fetchJson(releaseUrl);
    const assets = release.assets || [];
    const asset = assets.find(a => entry.assetPattern.test(a.name) && /\.zip$/i.test(a.name));
    if (!asset) {
      const available = assets.map(a => a.name).join(', ');
      return { ok: false, error: `No matching .zip asset in ${entry.releaseTag || 'latest'} release of ${entry.repo}. Available: ${available || 'none'}` };
    }

    addLog(`[Catalog] Downloading ${asset.name} (${(asset.size / 1024 / 1024).toFixed(1)} MB)…`);
    const zip = await downloadBuffer(asset.browser_download_url);
    // Checked against what the release API says about the asset before any of
    // it is unpacked: a truncated or altered download is refused, and the
    // installed version stays as it is.
    const integrity = checkReleaseAsset(zip, asset);
    if (!integrity.ok) throw new Error(`the download of ${asset.name} failed its integrity check (${integrity.reason})`);
    addLog(integrity.verified
      ? `[Catalog] Verified ${asset.name} against the release's sha256 digest.`
      : `[Catalog] ${asset.name} matches the release's size; not hash-verified (${integrity.reason}).`);

    // Build the new copy beside the live one and swap only when it is complete
    // and its manifest checks out, so a failed download, a bad archive, an
    // unusable manifest or a locked file leaves the working version installed
    // and config.extensions still pointing at it.
    const staging = `${installRoot}.staging`;
    rmrf(staging);
    let unloaded = [];
    let manifest;
    let manifestRoot;
    try {
      addLog(`[Catalog] Extracting ${asset.name}…`);
      const { refusedCount } = extractZipBuffer(zip, staging);
      if (refusedCount) addLog(`[Catalog] Skipped ${refusedCount} unsafe path(s) in ${asset.name}.`);
      ({ manifest, manifestRoot } = promoteStaged(staging, installRoot, {
        // Per-extension post-install patches.
        patch: entry.id === '7tv' ? patchSevenTVManifestForKick : null,
        // The running copy goes first: a loaded copy kept the old version
        // running after an update, and on Windows its service worker holds
        // the folder's files, which makes the rename fail.
        beforeSwap: () => { unloaded = unloadExtensionsUnder(installRoot); },
      }));
      swapped = true;
    } catch (e) {
      try { rmrf(staging); } catch (err) { /* removed by the next install */ }
      // The previous version is still on disk: put it back in the session.
      for (const p of unloaded) {
        await loadSingleExtension(p).catch((err) => addLog(`[Catalog] Could not reload the previous ${entry.name}: ${err.message}`));
      }
      throw e;
    }

    // Replace any prior registration of any subpath of installRoot, then add the new manifestRoot
    config.extensions = (Array.isArray(config.extensions) ? config.extensions : []).filter(p => !isInsideDir(p, installRoot));
    config.extensions.push(manifestRoot);
    saveConfig();

    // Load it into the live session immediately so it works without an app restart.
    try {
      await loadSingleExtension(manifestRoot);
      addLog(`[Catalog] Loaded ${entry.name} v${manifest.version} into the live session.`);
      // Reload any open stream containers so the content scripts inject.
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('reload-stream-containers');
      }
    } catch (loadErr) {
      addLog(`[Catalog] Installed ${entry.name} but live-load failed (${loadErr.message}). It will load on next app start.`);
    }

    addLog(`[Catalog] Installed ${entry.name} v${manifest.version}.`);
    return { ok: true, path: manifestRoot, version: manifest.version, name: manifest.name };
  } catch (err) {
    // A failed swap whose restore also failed says where the old copy is
    // (swapDirectory); everything else happened before anything changed.
    const message = swapped || err.oldCopyAt ? err.message : `${err.message}. ${keptNote}`;
    addLog(`[Catalog] Install failed for ${entry.name}: ${message}`);
    return { ok: false, error: message };
  }
}

ipcMain.handle('uninstall-catalog-extension', async (event, { id }) => {
  const entry = EXTENSION_CATALOG.find(e => e.id === id);
  if (!entry) return { ok: false, error: `Unknown catalog id: ${id}` };
  // An uninstall must not delete the folder an install is writing.
  if (catalogInstallLocks.has(entry.id)) return { ok: false, error: `${entry.name} is being installed; try again when it finishes.` };
  const installRoot = getCatalogEntryInstallPath(entry.id);
  config.extensions = (Array.isArray(config.extensions) ? config.extensions : []).filter(p => !isInsideDir(p, installRoot));
  saveConfig();
  // Unloaded before its files go: it used to keep injecting into every
  // stream until restart, served from a folder that no longer existed.
  const unloaded = unloadExtensionsUnder(installRoot);
  // Content scripts it already injected stay until their page reloads.
  if (unloaded.length && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('reload-stream-containers');
  }
  try {
    rmrf(installRoot);
  } catch (err) {
    // Removed from the list and unloaded either way; only files are left.
    addLog(`[Catalog] Removed ${entry.name}, but some of its files could not be deleted (${err.message}): ${installRoot}`);
    return { ok: true, warning: `Removed, but some files could not be deleted: ${err.message}` };
  }
  addLog(`[Catalog] Uninstalled ${entry.name}.`);
  return { ok: true };
});

// Resolves once a scan that started after the request has finished, so the
// Scan Now button's cooldown covers the real scan.
ipcMain.handle('force-scan', async () => {
  addLog('User requested immediate scan.');
  await requestScan();
  return true;
});

ipcMain.handle('open-stream-container', (event, { platform, username }) => {
  spawnStreamContainer(platform, username);
  return true;
});

// Pop a single stream out into its own always-on-top window (PiP-style). Reuses
// the shared persist:default session so the user's login carries over. `url` is
// the webview's current URL when available, so YouTube live-video state etc. is
// preserved; otherwise we fall back to the channel page. `theirs`: that page is
// one the user had gone to in the cell, not the channel's.
ipcMain.handle('popout-stream', (event, { platform, username, url, theirs }) => {
  const key = `${platform.toLowerCase()}:${username.toLowerCase()}`;

  const existing = popoutWindows.get(key);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    return true;
  }

  const win = new BrowserWindow({
    width: 640,
    height: 360,
    title: `${username} · ${platform.toUpperCase()}`,
    alwaysOnTop: true,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    webPreferences: {
      partition: 'persist:default',
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  setContentsRole(win.webContents, 'stream');
  win.setMenuBarVisibility(false);
  // Keep the "name · PLATFORM" label: this window has no address bar, so the
  // title is the only thing telling the user what they are looking at.
  win.on('page-title-updated', (e) => e.preventDefault());
  win.webContents.setUserAgent(cellUserAgent(streamWatchUrl(platform, username), normalizedUserAgent, app.getVersion()));
  // `url` comes from the renderer (the cell's current page). Only a platform
  // page may be loaded into an always-on-top window on the logged-in session.
  const channelUrl = streamWatchUrl(platform, username);
  const page = isPlatformUrl(url) ? url : channelUrl;
  win.loadURL(page);
  popoutWindows.set(key, win);
  addLog(`[Pop-out] Opened floating window for ${username} on ${platform.toUpperCase()}.`);
  keepPopoutPlaying(win, key, { platform, username, openedOn: theirs === true ? channelUrl : page, theirs: theirs === true });

  win.on('closed', () => {
    popoutWindows.delete(key);
    playbackCredit.forget(key, 'popout');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('stream-popout-closed', { platform, username });
    }
  });
  return true;
});

// Brings the player in a pop-out back when it dies, and counts it for the
// stream's watch time (see popout-watch.js).
function keepPopoutPlaying(win, key, { platform, username, openedOn, theirs }) {
  loadPopoutRules().then((rules) => {
    if (win.isDestroyed()) return;
    popoutWatches.set(win, watchPopout(win, {
      platform,
      username,
      openedOn,
      theirs,
      channelUrl: () => streamWatchUrl(platform, username),
      rules,
      isOnline: () => net.isOnline(),
      report: (state) => playbackCredit.report([{ key, state }], Date.now(), (k) => activeWindows.has(k), 'popout'),
      log: addLog,
    }));
  }).catch(err => addLog(`[Pop-out] ${username} is not being watched for a dead player: ${err.message}`));
}

ipcMain.handle('close-stream-container', (event, { platform, username }) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('close-stream-tab', { platform, username });
  }
  // The user closed the stream, not just its cell.
  closePopout(platform, username);
  return true;
});

ipcMain.handle('update-active-tabs', (event, tabsList) => {
  // The renderer's grid is the source of truth for what's open. Diff the
  // incoming list against tracked session starts: any key that disappeared had
  // its container closed, so finalize that session's duration.
  const incoming = new Set(tabsList);
  for (const [key, start] of sessionStarts) {
    if (!incoming.has(key)) {
      finalizeSession(key, start);
      sessionStarts.delete(key);
      streamLiveness.forget(key);
      playbackCredit.forget(key);
    }
  }
  // Track start times for any open key we aren't already timing (e.g. restored).
  for (const t of tabsList) {
    if (!sessionStarts.has(t)) {
      sessionStarts.set(t, Date.now());
      sessionMinutes.set(t, 0);
    }
    // A cell main did not open (restored, opened in the dashboard) starts out
    // confirmed, like a spawned one.
    if (!activeWindows.has(t)) streamLiveness.start(t, Date.now());
  }

  activeWindows.clear();
  tabsList.forEach(t => activeWindows.set(t, true));
  sendStreamStatusToUI();
  return true;
});

// What each open cell's player is doing, sent by the dashboard every 13 s (see
// src/playback-watch.js). playback-credit.js drops anything that is not an
// open cell or not a state it knows.
ipcMain.handle('report-playback', (event, reports) => {
  const taken = playbackCredit.report(reports, Date.now(), (key) => activeWindows.has(key));
  // Twitch sends a cell there when it refuses the session the app holds. The
  // check limits itself, so every such report may ask for it.
  if (taken.some(r => r.state === 'login')) checkTwitchSessionHealth({ reason: 'login-page' });
  return true;
});

// ── Config backup / transfer ───────────────────────────────────────────────
// Lets the user move a setup between machines and keep a copy of their watch
// history somewhere other than the app's own data directory.
ipcMain.handle('export-config', async () => {
  // Running on defaults: the "backup" would be empty, and could replace that
  // day's real one in Documents.
  if (configWriteLocked) {
    return { success: false, error: 'Your settings file could not be read at startup, so Stream Lurker is running without it and there is nothing to export until it can be read. Choose Retry, or restart Stream Lurker.' };
  }
  try {
    // The local date: the UTC one named an evening's and the next morning's
    // backup alike west of Greenwich.
    const stamp = todayKey();
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Stream Lurker Settings',
      defaultPath: path.join(app.getPath('documents'), `stream-lurker-backup-${stamp}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { success: false, canceled: true };
    // So Import starts where the last backup was written.
    lastConfigDir = path.dirname(filePath);

    // Without the pairing code (the one secret a local process needs to write
    // cookies into the app) and this machine's cookie-jar markers. Import
    // never takes them from a file either.
    // Flushed, and never truncated in place: re-exporting over the same file
    // must not turn the previous backup into zeros if the PC goes down.
    replaceFileDurably(filePath, JSON.stringify(exportableConfig(config), null, 2));
    addLog(`[Config] Exported settings to ${filePath}`);
    return { success: true, filePath };
  } catch (err) {
    addLog(`[Config] Export failed: ${err.message}`);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('import-config', async () => {
  // Nothing would be saved, and the import would look like it worked.
  if (configWriteLocked) {
    return { success: false, error: 'Your current settings file could not be read at startup, so Stream Lurker is not saving anything. Restart Stream Lurker (or choose Retry) before importing.' };
  }
  try {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Import Stream Lurker Settings',
      // Without one, Electron 43+ always starts in Downloads. Documents is
      // where Export writes by default.
      defaultPath: existingDir(lastConfigDir) || app.getPath('documents'),
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePaths || !filePaths.length) return { success: false, canceled: true };
    lastConfigDir = path.dirname(filePaths[0]);

    const incoming = readConfigFile(filePaths[0]);
    if (!incoming) return { success: false, error: 'That file is not valid JSON.' };
    // Only the portable user data and settings, validated (see
    // config-boundary.js). A backup, possibly someone else's, never brings
    // extension folders (loaded with file access into the session holding
    // every login), a pairing code or account names with it.
    const imported = importedConfig(incoming, config);
    // Sanity-check it actually looks like a Stream Lurker backup before letting
    // it replace a working setup.
    if (!imported) {
      return { success: false, error: 'That does not look like a Stream Lurker backup (missing streamers / watchTime).' };
    }

    // Snapshot what's there now so a regretted import is recoverable. Without
    // one the import stops: the copy goes where the import would be saved, so
    // that could not have worked either.
    try {
      writePreimportCopy(getConfigPath(), config);
    } catch (e) {
      addLog(`[Config] Import stopped: a copy of the current setup could not be written (${e.message}).`);
      return { success: false, error: `Nothing was imported: a copy of your current setup could not be saved first (${e.code || e.message}).` };
    }

    const source = path.basename(filePaths[0]);
    config = imported.config;
    config.rumbleEnabled = false; // still not supported, whatever the backup says
    // Before saveConfig, so a bad value never reaches config.json or .bak.
    // Entries the import refused are set aside with the ones the normalizer drops.
    sanitizeIncomingConfig(config, source, imported.dropped);
    capLongestSessions(config.watchTime);
    const saved = saveConfig();

    for (const r of imported.refused) addLog(`[Config] Kept this computer's ${r.key}: the value in ${source} is ${r.reason}.`);
    if (imported.ignored.length) {
      addLog(`[Config] Not imported (this computer's own, or unknown): ${imported.ignored.slice(0, 12).join(', ')}${imported.ignored.length > 12 ? ', …' : ''}.`);
    }
    const count = config.streamers.length;
    addLog(`[Config] Imported settings from ${filePaths[0]} (${count} streamer${count === 1 ? '' : 's'}).`);
    applyStartupSettings();
    resetPoller();
    requestScan(); // the last results are for the list this replaced
    return { success: true, config, streamers: count, skipped: imported.dropped.length, ...saveErrorField(saved) };
  } catch (err) {
    addLog(`[Config] Import failed: ${err.message}`);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('get-recent-logs', () => {
  return logs;
});

ipcMain.handle('get-active-containers', () => {
  return Array.from(activeWindows.keys());
});

// Which of them have a pop-out window. The windows outlive a dashboard that
// crashed, and the page that replaces it knows nothing of them.
ipcMain.handle('get-popped-out-streams', () => {
  return Array.from(popoutWindows.keys());
});

// The last scan's statuses, pulled by the dashboard at init. A push on load
// would race the renderer registering its status-update listener.
ipcMain.handle('get-statuses', () => {
  return lastScanResults;
});

// ── Auto-Updater ───────────────────────────────────────────────────────────
// User-triggered: the renderer's "Check for Updates" button calls these handlers.
// We do NOT auto-download — we only download after the user confirms via UI.
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

function sendUpdateEvent(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

autoUpdater.on('checking-for-update', () => {
  addLog('[Updater] Checking for updates…');
  sendUpdateEvent('update-status', { state: 'checking' });
});
autoUpdater.on('update-available', (info) => {
  addLog(`[Updater] Update available: v${info.version}`);
  sendUpdateEvent('update-status', { state: 'available', version: info.version, releaseNotes: info.releaseNotes, releaseName: info.releaseName });
});
autoUpdater.on('update-not-available', (info) => {
  addLog(`[Updater] No update available (current v${app.getVersion()}).`);
  sendUpdateEvent('update-status', { state: 'not-available', version: info && info.version });
});
autoUpdater.on('error', (err) => {
  addLog(`[Updater] Error: ${updateErrorLogLine(err)}`);
  sendUpdateEvent('update-status', { state: 'error', message: describeUpdateError(err) });
});
autoUpdater.on('download-progress', (progress) => {
  sendUpdateEvent('update-status', {
    state: 'downloading',
    percent: progress.percent,
    bytesPerSecond: progress.bytesPerSecond,
    transferred: progress.transferred,
    total: progress.total
  });
});
autoUpdater.on('update-downloaded', (info) => {
  addLog(`[Updater] Update downloaded: v${info.version}. Ready to install.`);
  sendUpdateEvent('update-status', { state: 'downloaded', version: info.version });
});

ipcMain.handle('check-for-updates', async () => {
  if (!app.isPackaged) {
    const msg = 'Auto-update only works in packaged builds. Running from source.';
    addLog(`[Updater] ${msg}`);
    sendUpdateEvent('update-status', { state: 'dev', message: msg, currentVersion: app.getVersion() });
    return { ok: false, dev: true, currentVersion: app.getVersion() };
  }
  try {
    const result = await autoUpdater.checkForUpdates();
    return { ok: true, currentVersion: app.getVersion(), updateInfo: result && result.updateInfo };
  } catch (err) {
    return { ok: false, error: describeUpdateError(err) };
  }
});

ipcMain.handle('download-update', async () => {
  try {
    await autoUpdater.downloadUpdate();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeUpdateError(err) };
  }
});

// electron-updater says this once the installer is running, right before it
// calls app.quit().
nativeUpdater.on('before-quit-for-update', () => quitSave.neverAsk());

let installWaiting = false;
ipcMain.handle('install-update', async () => {
  // A second click, while the first waits for an answer or the app is closing:
  // electron-updater would forget that the installer runs already, and start
  // another one on exit. Its flag is false again when the installer did not start.
  if (installWaiting || autoUpdater.quitAndInstallCalled) return { ok: true };
  installWaiting = true;
  try {
    await quitSave.beforeInstall();
    // Quit and install. isSilent=false shows the installer UI; isForceRunAfter=true relaunches the app.
    autoUpdater.quitAndInstall(false, true);
  } finally {
    installWaiting = false;
  }
  return { ok: true };
});

ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

// Watch time tracking and timer
let watchTimeTimerId = null;
function startWatchTimeTracking() {
  if (watchTimeTimerId) clearInterval(watchTimeTimerId);
  watchTimeTimerId = setInterval(() => {
    // The cells live inside the dashboard: while it is crashed or reloading
    // nothing plays, whatever activeWindows still lists.
    if (!dashboardHealth.creditsWatchTime || activeWindows.size === 0) return;

    if (!config.watchTime) {
      config.watchTime = { streamers: {}, platforms: { twitch: 0, kick: 0, youtube: 0, rumble: 0 }, sessions: 0 };
    }
    if (config.watchTime.sessions == null) config.watchTime.sessions = 0;
    if (!config.watchTime.streamerSessions) config.watchTime.streamerSessions = {};
    if (!config.watchTime.daily) config.watchTime.daily = {};

    let updated = false;
    const now = Date.now();
    const intervalMs = scanIntervalMs(config);
    for (const key of activeWindows.keys()) {
      const [platform, username] = key.split(':');
      if (!platform || !username) continue;

      // Only while scans still confirm the stream live: an outage or a run of
      // 403s keeps the cell open (errors never auto-close), and crediting it
      // meanwhile wrote phantom hours into the history. See stream-liveness.js.
      const verdict = streamLiveness.credit(key, now, intervalMs);
      if (verdict.transition === 'paused') {
        const since = verdict.lastLiveAt ? new Date(verdict.lastLiveAt).toLocaleTimeString() : 'unknown';
        addLog(`[Watch time] Paused for ${key}: no scan has confirmed it live since ${since}.`);
      } else if (verdict.transition === 'resumed') {
        addLog(`[Watch time] Resumed for ${key}: a scan confirmed it live again.`);
      }
      if (!verdict.credit) continue;

      // Live is not the same as playing: an error screen, a login page or an
      // age prompt earns nothing. Only on evidence, see playback-credit.js.
      const player = playbackCredit.credit(key, now);
      if (player.transition === 'paused') {
        addLog(`[Watch time] Paused for ${key}: the player is not playing (${player.state}).`);
      } else if (player.transition === 'resumed') {
        addLog(`[Watch time] Resumed for ${key}.`);
      }
      if (!player.credit) continue;

      creditMinute(config.watchTime, `${platform}:${username}`, now);
      // The session's length is these same minutes, so it matches the totals
      // by construction and cannot count sleep (see session-stats.js).
      if (sessionMinutes.has(key)) sessionMinutes.set(key, sessionMinutes.get(key) + 1);
      updated = true;
    }

    // One calendar minute of lurking for today (regardless of how many streams
    // are open) — drives the daily activity heatmap and streak counters.
    if (updated) {
      const dk = todayKey();
      config.watchTime.daily[dk] = (config.watchTime.daily[dk] || 0) + 1;
    }

    if (updated) {
      watchTimeDirty = true;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('watch-time-update', config.watchTime);
      }
    }
  }, 60000); // Increment every minute; saved by the one-minute dirty flush
}

// Platform calendars (see schedule-sync.js): every request under the
// scanner's deadline, three at a time, and one log line for all of Kick.
const scheduleSync = createScheduleSync({
  fetch: (url, init) => net.fetch(url, init),
  userAgent: () => normalizedUserAgent,
  clientId: TWITCH_PUBLIC_CLIENT_ID,
  runParallel: checkStreamersParallel,
  log: addLog,
});

// Open a URL in the user's default browser. The renderer can't use Electron's
// shell directly under context isolation, so it routes through here.
ipcMain.handle('open-external', async (event, url) => {
  try {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return { success: true };
    }
    return { success: false, error: 'Invalid URL' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Browser-assisted Twitch login: Twitch's protected_login gate (Kasada) rejects
// embedded browsers (error_code 5025). Instead, the user signs in with their real
// browser and pastes their cookies. A token-ONLY import gets logged out on load
// because the session is bound to the browser's device cookies (unique_id, etc.),
// so we accept the FULL `document.cookie` string and replicate the whole session.
ipcMain.handle('set-twitch-token', (event, rawInput) => importingByHand('twitch', async (hold) => {
  try {
    const raw = String(rawInput || '').trim();

    // Parse the input. Two accepted forms:
    //  (a) a full `document.cookie` string: "auth-token=ab..; unique_id=..; login=.."
    //  (b) just the auth-token value (or "auth-token=VALUE").
    const pairs = [];
    let token = '';
    if (/;/.test(raw) || /\b\w+=/.test(raw)) {
      for (const part of raw.split(/;\s*/)) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const value = part.slice(idx + 1).trim();
        if (!name || !value) continue;
        pairs.push({ name, value });
        if (name.toLowerCase() === 'auth-token') token = value;
      }
    }
    if (!token) {
      const m = raw.match(/auth-?token\s*[=:]\s*([a-z0-9]+)/i);
      token = (m ? m[1] : raw).replace(/^["']|["']$/g, '').trim();
      if (token && !pairs.some(p => p.name.toLowerCase() === 'auth-token')) {
        pairs.push({ name: 'auth-token', value: token });
      }
    }
    if (!/^[a-z0-9]{20,60}$/i.test(token)) {
      return { success: false, error: 'Could not find an auth-token. On twitch.tv open the console (F12) and run copy(document.cookie), then paste that here.' };
    }

    // 1) Verify the token resolves a user BEFORE touching cookies (non-destructive).
    // A network failure is not a rejection: nothing is changed and the user is
    // told to retry, not to sign in again.
    const ticket = importTicket('twitch', { hold });
    const check = await resolveTwitchUser(token);
    addLog(`[Auth] Token validation ${describeTwitchUserResult(check)}.`);
    const username = check.login;
    if (!username) {
      return { success: false, error: twitchUserFailureMessage(check, 'token') };
    }
    if (!ticket.valid()) return ticket.refuse();
    // Kept from the extension's re-sync, which would put the browser's
    // Twitch session back over this one (F53). Before the writes below, so a
    // re-sync already running stops instead of finishing on top of them.
    setSignedOut('twitch', true, 'app-login');
    ticket.claim();

    // Ensure a `login` cookie is present so the web client knows the username.
    if (!pairs.some(p => p.name.toLowerCase() === 'login')) {
      pairs.push({ name: 'login', value: username });
    }

    // 2) Clear old auth cookies, then write the imported session cookies. Importing
    // the whole set (auth-token + unique_id + persistent + ...) keeps the session
    // device-consistent so Twitch's client doesn't log it out. (Chromium won't let a
    // JS-readable cookie overwrite an httpOnly one, so clear first.)
    const ses = session.fromPartition('persist:default');
    const expirationDate = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 365;
    for (const p of pairs) {
      try {
        const existing = await ses.cookies.get({ name: p.name });
        for (const c of existing) {
          if (!isCookieDomainOf(c.domain, 'twitch.tv')) continue;
          const scheme = c.secure ? 'https' : 'http';
          const host = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain;
          await ses.cookies.remove(`${scheme}://${host}${c.path || '/'}`, p.name);
        }
      } catch (e) {}
    }
    let setCount = 0;
    for (const p of pairs) {
      try {
        await ses.cookies.set({ url: 'https://www.twitch.tv', name: p.name, value: p.value, domain: '.twitch.tv', path: '/', secure: true, httpOnly: false, sameSite: 'no_restriction', expirationDate });
        setCount++;
      } catch (e) {
        addLog(`[Auth] Could not set cookie ${p.name}: ${e.message}`);
      }
    }
    const verify = await ses.cookies.get({ name: 'auth-token' });
    if (!ticket.valid()) return ticket.undo();
    addLog(`[Auth] Imported Twitch session for ${username}: set ${setCount}/${pairs.length} cookies (auth-token present: ${verify.length > 0}).`);

    config.accounts = config.accounts || {};
    config.accounts.twitch = username;
    accountEpochs.bump('twitch');
    saveConfig();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('login-success', { platform: 'twitch', username });
    }
    return { success: true, username, cookiesSet: setCount };
  } catch (err) {
    addLog(`[Auth] Twitch token import failed: ${err.message}`);
    return { success: false, error: err.message };
  }
}));

// Browser-assisted YouTube/Google login. Google blocks embedded sign-in
// ("this browser may not be secure"), so the user exports their google.com +
// youtube.com cookies from a real browser and we replicate the full session
// (preserving httpOnly/secure attributes — Google's session cookies are httpOnly).
// Parsed by cookie-import.js, then the same path as the extension's import:
// same filter, same writer, and the answer comes from a real YouTube page
// instead of a bare fetch (which reports signed-out for live sessions).
//
// A paste only turns the extension's re-sync off once it has succeeded, which
// is after its writes and a probe page of up to 45 s. A re-sync running or
// arriving meanwhile would write the browser's Google session over the pasted
// one, and the card would then name the paste's account over the browser's
// cookies. So while a paste runs, automatic YouTube imports are refused
// (importTicket), and one already running loses its ticket before the
// paste copies or writes the jar (ticket.claim). writeCookieList asks
// that ticket before every cookie it removes or sets, so the re-sync stops at
// its next cookie instead of interleaving the rest of its writes with the
// paste's. Nothing is persisted: a paste that fails leaves re-sync as it was.
//
// Connect YouTube and Connect Kick in the extension wait for a page's verdict
// and put the previous session back on a "no", exactly like a paste, so they
// hold re-syncs off the same way (holdingOnClick). For the same reason only one
// of them runs at a time per platform (createManualImports). Twitch too: two of
// them would write their cookies into each other's.
const manualImports = createManualImports({
  onAbandoned: (platform) => {
    syncTickets.bump(platform);
    addLog(`[Auth] Checking a ${PLATFORM_LABEL[platform]} sign-in never finished; another one can be tried now.`);
  },
});

async function importingByHand(platform, run) {
  const hold = manualImports.begin(platform);
  if (!hold) return { success: false, error: `Stream Lurker is still checking the ${PLATFORM_LABEL[platform]} sign-in you sent a moment ago. Wait a minute, then try again.` };
  try {
    return await run(hold);
  } finally {
    hold.end();
  }
}

function holdingOnClick(platform, importer) {
  return (cookies, opts) => (opts.auto
    ? importer(cookies, opts)
    : importingByHand(platform, (hold) => importer(cookies, { ...opts, hold })));
}

ipcMain.handle('set-google-cookies', (event, blob) => importingByHand('youtube', async (hold) => {
  try {
    const parsed = assignPastedYouTubeDomains(parseCookieBlob(blob));
    const result = await importGoogleSession(parsed, { paste: true, hold });
    // Connected by hand in the app: the extension's re-sync would replace
    // these cookies with the browser's (F53).
    if (result && result.success) setSignedOut('youtube', true, 'app-login');
    return result;
  } catch (err) {
    addLog(`[Auth] Google cookie import failed: ${err.message}`);
    return { success: false, error: err.message };
  }
}));

// ───────────────────────────────────────────────────────────────────────────
// 1-click login: companion browser extension posts the user's platform cookies
// to a localhost-only receiver, which replicates the session (same mechanism as
// the manual paste flows above, just automated). Shared import helpers below.
// ───────────────────────────────────────────────────────────────────────────

// Write a list of normalized cookie objects to the session. cookie-import.js
// decides each cookie's exact shape (host-only and __Host- cookies carry no
// Domain, or Chromium rejects them or widens them to every subdomain) and
// which existing same-named cookies go first (Chromium blocks a JS-readable
// cookie from overwriting an httpOnly one). All clearing happens before the
// first write, so one import never deletes a cookie it just wrote.
// stillValid: the import's ticket.valid. It is asked before every
// cookie is removed or set (applyCookiePlan), so an import ended mid-write
// stops there instead of finishing on top of a Sign Out, a paste or a login made
// in the app; the importer's check right after then undoes it. keepSession: see
// cookieSetDetails. Returns how many cookies were set.
async function writeCookieList(cookieList, defaultDomain, { stillValid, keepSession } = {}) {
  const ses = session.fromPartition('persist:default');
  const plan = planCookieWrites(cookieList, { defaultDomain, keepSession });
  const { set } = await applyCookiePlan(plan, ses.cookies, {
    stillValid,
    onSetError: (details, e) => addLog(`[Ext] Could not set cookie ${details.name}: ${e.message}`),
  });
  return set;
}

// Every cookie on the hosts a YouTube import writes to (see youtubeJarCookies).
async function readYouTubeJar(ses = session.fromPartition('persist:default')) {
  return youtubeJarCookies([
    ...await readSiteCookies('youtube.com', ses),
    ...await readSiteCookies('google.com', ses),
  ]);
}

// Every Kick cookie the jar holds.
async function readKickJar(ses = session.fromPartition('persist:default')) {
  return readSiteCookies('kick.com', ses);
}

// Undoes a paste, or a Connect click in the extension, that the platform
// answered with "signed out": its cookies go back to `jarBefore` (what the jar
// held before the import), cookies the probe page set since included, and
// YouTube's expiry marker to what it was. When that cannot be done completely,
// the platform is disconnected instead, so the card never shows it connected
// over a jar that is signed out. Returns the sentence that says which happened.
// stillValid: the import's ticket.valid. A Sign Out while this runs ends it, or
// the session the user just signed out of would be written back; the caller
// then undoes the import (ticket.undo).
async function restoreJar(platform, jarBefore, stillValid, markerBefore) {
  const label = PLATFORM_LABEL[platform];
  const readJar = platform === 'youtube' ? readYouTubeJar : readKickJar;
  const hasAccount = () => !!(config.accounts && config.accounts[platform]);
  if (jarBefore) {
    try {
      const ses = session.fromPartition('persist:default');
      for (const c of await readJar(ses)) {
        if (!stillValid()) return '';
        await ses.cookies.remove(removalUrl(c), c.name);
      }
      const back = jarBefore.length ? await writeCookieList(jarBefore, `.${platform}.com`, { stillValid, keepSession: true }) : 0;
      if (!stillValid()) return '';
      if (back === jarBefore.length) {
        if (platform === 'youtube') {
          if (markerBefore) config.youtubeExpiredFingerprint = markerBefore;
          else delete config.youtubeExpiredFingerprint;
        }
        // A health check that started meanwhile looked at the refused cookies.
        accountEpochs.bump(platform);
        saveConfig();
        return hasAccount() ? `Nothing was changed: your previous ${label} session was put back as it was.` : 'Nothing was changed.';
      }
      addLog(`[Auth] Put back only ${back} of the ${jarBefore.length} ${label} cookies the import had replaced.`);
    } catch (e) {
      addLog(`[Auth] Could not put back the ${label} cookies the import replaced: ${e.message}`);
    }
  }
  // The jar may still hold the refused, dead session: mark it like an expiry
  // (expireYouTubeAccount) and show the platform disconnected.
  if (platform === 'youtube') {
    try {
      const fingerprint = youtubeAuthFingerprint(await readYouTubeAuthCookies());
      if (fingerprint && stillValid()) config.youtubeExpiredFingerprint = fingerprint;
    } catch (e) { /* no marker */ }
  }
  if (!stillValid()) return '';
  if (hasAccount()) {
    // No notification: the user is looking at the answer this returns.
    expireAccount(platform, { notify: false });
  } else {
    accountEpochs.bump(platform);
    saveConfig();
  }
  return `Your previous ${label} session could not be put back, so ${label} now shows as disconnected.`;
}

function notifyLoginSuccess(platform, username) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('login-success', { platform, username });
  }
}

// { login, reason: 'ok' | 'rejected' | 'network' | 'unexpected', status }.
// Bounded at 15 s (see twitch-user.js).
function resolveTwitchUser(token) {
  return resolveTwitchUserVia(token, { fetch: net.fetch, clientId: TWITCH_PUBLIC_CLIENT_ID, userAgent: normalizedUserAgent });
}

// How long an automatic import waits for its account-name probe before it
// answers. The extension gives up on an automatic import after 25 s
// (extension/connector.js AUTO_IMPORT_TIMEOUT_MS, under Chrome's 30 s service
// worker limit), while a probe page may take HIDDEN_PAGE_DEADLINE_MS (45 s)
// on a slow network. Past this the import answers with what it has and
// applies the probe's answer when it arrives, so the extension never records
// "did not answer in time" for a sync the app applied. 15 s leaves the rest
// of the 25 s for the cookie writes before it.
const AUTO_IMPORT_PROBE_BUDGET_MS = 15000;

// Import functions used by the extension receiver. Each takes an array of cookie
// objects (as returned by chrome.cookies.getAll) for that platform.
async function importTwitchSession(cookieList, opts = {}) {
  const ticket = importTicket('twitch', opts);
  const list = (cookieList || [])
    // A real hostname within twitch.tv; a suffix match alone let
    // 'evil.com?.twitch.tv' through (see isCookieDomainOf).
    .filter(c => c && c.name && isCookieDomainOf(c.domain, 'twitch.tv'))
    .map(c => ({ ...c, httpOnly: c.name.toLowerCase() === 'auth-token' ? false : !!c.httpOnly }));
  const token = list.find(c => c.name.toLowerCase() === 'auth-token')?.value || '';
  if (!/^[a-z0-9]{20,60}$/i.test(token)) return { success: false, error: 'No Twitch auth-token found in the cookies. Are you logged in on twitch.tv?' };
  // Validated before any cookie is touched; a network failure leaves the
  // current session and account exactly as they were.
  const check = await resolveTwitchUser(token);
  const username = check.login;
  if (!username) {
    // A failed re-sync is logged by the receiver, at most once in a while.
    if (!opts.auto) addLog(`[Ext] Twitch import not applied: ${describeTwitchUserResult(check)}.`);
    return { success: false, error: twitchUserFailureMessage(check, 'session') };
  }
  if (!ticket.valid()) return ticket.refuse();
  // Not before Twitch accepted the token: a re-sync ended halfway through its
  // writes needs these to follow.
  ticket.claim();
  accountEpochs.bump('twitch');
  if (!list.some(c => c.name.toLowerCase() === 'login')) {
    list.push({ name: 'login', value: username, domain: '.twitch.tv', path: '/', secure: true, httpOnly: false, sameSite: 'no_restriction' });
  }
  const setCount = await writeCookieList(list, '.twitch.tv', { stillValid: ticket.valid });
  if (!ticket.valid()) return ticket.undo();
  sessionJudges.twitch.signedIn(); // Twitch just named this token's account
  config.accounts = config.accounts || {};
  const previous = config.accounts.twitch;
  config.accounts.twitch = username;
  saveConfig();
  // A background re-sync stays quiet unless it put a different account in
  // place: the card must never keep showing the old name for a new session.
  if (!opts.auto || !sameAccountName(previous, username)) notifyLoginSuccess('twitch', username);
  if (opts.auto && previous && !sameAccountName(previous, username)) {
    addLog(`[Ext] The Twitch account changed from ${previous} to ${username} with a background re-sync from the browser extension.`);
  }
  addLog(`[Ext] ${opts.auto ? 'Re-synced' : 'Imported'} Twitch session for ${username} (${setCount} cookies).`);
  return { success: true, username, cookiesSet: setCount };
}

const YOUTUBE_SIGNED_OUT_ERROR = 'YouTube shows this session as signed out in Stream Lurker, so YouTube stays disconnected. Sign in again on youtube.com, then click Connect YouTube.';
const YOUTUBE_UNCONFIRMED_ERROR = 'YouTube did not confirm this session just now, so YouTube stays disconnected. The next automatic sync tries again.';

// Applies YouTube's verdict on the cookies a background re-sync wrote, the way
// the periodic check judges the account (resyncOutcome). expired: YouTube had
// already ended this account. stale(): the import lost its right to finish.
// Returns the error to answer with when that leaves YouTube disconnected,
// '' otherwise; the caller asks stale() again after it.
async function applyYouTubeVerdict(state, setCount, { expired, stale }) {
  const outcome = resyncOutcome({ state, stored: !!config.accounts.youtube, expired, judge: sessionJudges.youtube });
  if (outcome === 'keep') return '';
  if (outcome === 'expire') {
    await expireYouTubeAccount(accountEpochs.snapshot('youtube', config.accounts));
    return config.accounts.youtube ? '' : YOUTUBE_SIGNED_OUT_ERROR; // '': signed in again meanwhile
  }
  // Remembered like a health-check expiry, so a later re-sync that YouTube does
  // not answer does not connect them either (importGoogleSession).
  let fingerprint = null;
  try { fingerprint = youtubeAuthFingerprint(await readYouTubeAuthCookies()); } catch (e) { /* no marker */ }
  if (stale()) return '';
  if (fingerprint) config.youtubeExpiredFingerprint = fingerprint;
  saveConfig();
  addLog(`[Ext] Wrote ${setCount} Google/YouTube cookies, but YouTube ${state === 'signed-out' ? 'shows them signed out' : 'did not confirm them'}; not connecting the account.`);
  return state === 'signed-out' ? YOUTUBE_SIGNED_OUT_ERROR : YOUTUBE_UNCONFIRMED_ERROR;
}

// opts.auto: the extension's background re-sync. opts.paste: the Import &
// Verify modal. Neither that nor a click in the extension (no opts) may report
// success for cookies YouTube rejects.
async function importGoogleSession(cookieList, opts = {}) {
  const ticket = importTicket('youtube', opts);
  // C1: youtube.com (any subdomain), and exactly google.com / accounts.google.com.
  const relevant = (cookieList || []).filter(c => c && c.name && isYouTubeCookieDomain(c.domain));
  if (!relevant.length) {
    return { success: false, error: opts.paste
      ? 'No Google/YouTube cookies found in that paste. Export cookies for youtube.com (and google.com) and paste the whole thing.'
      : 'No Google/YouTube cookies found. Open youtube.com (logged in) first.' };
  }
  if (!hasGoogleSessionCookies(relevant)) {
    // What document.cookie, or a cookies.txt without its #HttpOnly_ lines,
    // yields: SID/APISID/SAPISID but none of the httpOnly session cookies.
    return { success: false, error: opts.paste
      ? 'Those cookies are missing Google\'s httpOnly sign-in cookies (__Secure-1PSID, or SID with HSID and SSID). A copy of document.cookie cannot include them: use a cookie-export extension (Cookie-Editor, or Get cookies.txt LOCALLY) while signed in to youtube.com, and paste its whole export.'
      : 'Missing the Google sign-in session cookies (e.g. __Secure-1PSID/SID).' };
  }
  if (!ticket.valid()) return ticket.refuse();
  // Ends an automatic re-sync already running, before this paste or click
  // copies the jar or writes to it: it stops at its next cookie remove or set
  // (writeCookieList) and returns through ticket.undo() without touching the
  // account (see set-google-cookies). Nothing for a re-sync itself.
  ticket.claim();
  // Cookies YouTube then rejects must not leave the user worse off: the jar
  // about to change is kept here and put back (restoreJar). null when it
  // could not be read.
  let jarBefore = null;
  if (!opts.auto) {
    try { jarBefore = await readYouTubeJar(); } catch (e) { addLog(`[Auth] Could not keep a copy of the current YouTube cookies: ${e.message}`); }
  }
  const markerBefore = config.youtubeExpiredFingerprint;
  accountEpochs.bump('youtube');
  const setCount = await writeCookieList(relevant, '.youtube.com', { stillValid: ticket.valid });
  if (!ticket.valid()) return ticket.undo();
  if (!setCount) {
    // The same-named cookies were cleared before the writes failed.
    const restored = opts.auto ? '' : ` ${await restoreJar('youtube', jarBefore, ticket.valid, markerBefore)}`;
    if (!ticket.valid()) return ticket.undo();
    return { success: false, error: `None of those cookies could be saved (see the activity log).${restored}${opts.paste ? ' Export them again and paste the whole export.' : ''}` };
  }

  // No net.fetch check here on purpose: fetching youtube.com with the cookie jar
  // reports signed-out for sessions that work perfectly in a browser, so it
  // can't verify anything. The probe below asks a real page instead.
  config.accounts = config.accounts || {};

  // The account name only exists inside a loaded YouTube page. Skip the page
  // load on routine re-syncs where we already have a real name, unless the
  // last look at YouTube said signed out: then these are the cookies to ask
  // about. Clearing that verdict because new cookies came in hid every dead
  // session the browser kept re-syncing; counting on without asking would end
  // an account the new cookies just revived. fresh(): a probe that loaded
  // before these cookies were written would describe the old session. A re-sync
  // waits for it only AUTO_IMPORT_PROBE_BUDGET_MS and then answers; a later
  // verdict is applied by applyLateYouTubeProbe.
  let probe = null;
  let lateProbe = null;
  const suspect = sessionJudges.youtube.suspect && !!config.accounts.youtube;
  if (!opts.auto || suspect || isPlaceholderName(config.accounts.youtube)) {
    const pending = youtubeProbe.fresh();
    const answer = opts.auto ? await settleWithin(pending, AUTO_IMPORT_PROBE_BUDGET_MS) : { settled: true, value: await pending };
    if (!ticket.valid()) return ticket.undo();
    if (answer.settled) probe = answer.value;
    else lateProbe = pending;
  }
  // For many users this import is the only way to sign in, so one odd page
  // load does not refuse it: YouTube is asked a second time, about the cookies
  // written again, because a page that refuses a session deletes them.
  if (!opts.auto && probe && probe.state === 'signed-out') {
    await writeCookieList(relevant, '.youtube.com', { stillValid: ticket.valid });
    if (!ticket.valid()) return ticket.undo();
    probe = await youtubeProbe.fresh();
    if (!ticket.valid()) return ticket.undo();
  }
  if (!opts.auto && probe && probe.state === 'signed-out') {
    // The dead cookies came from this import, so the user's previous session
    // (possibly a working one) goes back in their place, and the error says so.
    const restored = await restoreJar('youtube', jarBefore, ticket.valid, markerBefore);
    if (!ticket.valid()) return ticket.undo();
    addLog(`[${opts.paste ? 'Auth' : 'Ext'}] Wrote ${setCount} ${opts.paste ? 'pasted ' : ''}Google/YouTube cookies, but YouTube shows them signed out. ${restored}`);
    return { success: false, error: opts.paste
      ? `YouTube still shows you as signed out with those cookies. ${restored} Sign in on youtube.com in your browser, export the cookies again, and paste the whole export.`
      : `YouTube shows this session as signed out inside Stream Lurker. ${restored} Open youtube.com in this browser, make sure you are signed in, then click Connect YouTube again.` };
  }
  const wasExpired = !!markerBefore;
  if (opts.auto && probe) {
    const error = await applyYouTubeVerdict(probe.state, setCount, { expired: wasExpired, stale: () => !ticket.valid() });
    if (!ticket.valid()) return ticket.undo();
    if (error) return { success: false, error };
  }
  const previous = config.accounts.youtube;
  // A re-sync only names a placeholder: a real name changes on a repeated,
  // trustworthy answer (youtubeRenameDecision in the periodic check).
  if (probe && (!opts.auto || isPlaceholderName(previous))) config.accounts.youtube = probe.name || previous || placeholderName('youtube');
  // No account and no verdict in time: connecting now could bring back an
  // account YouTube reports signed out (the case above). It is connected, or
  // left disconnected, once the verdict arrives (applyLateYouTubeProbe).
  const awaitingVerdict = !!lateProbe && !config.accounts.youtube;
  if (!config.accounts.youtube && !awaitingVerdict) config.accounts.youtube = placeholderName('youtube');
  // Only now does YouTube's old verdict no longer apply. Dropped any earlier, a
  // re-sync cut short by a Connect click or a quit took it along, and the next
  // one YouTube did not answer connected the dead session again.
  if (!awaitingVerdict) delete config.youtubeExpiredFingerprint;

  saveConfig();
  // A routine re-sync loads no page and so cannot tell who the cookies belong
  // to; the periodic health check compares the name (runYouTubeSessionHealthCheck).
  if (!opts.auto || !sameAccountName(previous, config.accounts.youtube)) notifyLoginSuccess('youtube', config.accounts.youtube);
  const how = opts.paste ? 'Imported pasted' : (opts.auto ? 'Re-synced' : 'Imported');
  if (awaitingVerdict) {
    addLog(`[Ext] Re-synced ${setCount}/${relevant.length} Google/YouTube cookies; YouTube is still checking them, and the account connects once it reports them signed in.`);
  } else {
    addLog(`[${opts.paste ? 'Auth' : 'Ext'}] ${how} Google/YouTube session as ${config.accounts.youtube} (${setCount}/${relevant.length} cookies${probe ? `, YouTube reports ${probe.state}` : ''}${lateProbe ? ', YouTube is still checking them' : ''}).`);
  }
  if (lateProbe) applyLateYouTubeProbe(lateProbe, ticket, setCount, wasExpired);
  const result = { success: true, username: config.accounts.youtube, cookiesSet: setCount };
  if (probe) result.verified = probe.state === 'live';
  return result;
}

// The verdict of a YouTube probe that outlived an automatic import's answer
// (AUTO_IMPORT_PROBE_BUDGET_MS), applied as the import would have applied it
// in time (applyYouTubeVerdict): a name for the placeholder it kept, or the
// account it had not connected yet. Dropped if YouTube was signed in or out,
// or re-synced again, meanwhile (the import's ticket and the account epoch).
function applyLateYouTubeProbe(pending, ticket, setCount, wasExpired) {
  const snap = accountEpochs.snapshot('youtube', config.accounts);
  const stale = () => !ticket.valid() || !accountEpochs.isCurrent(snap, config.accounts);
  // A probe that threw reads as inconclusive, as it does in time (settleWithin).
  pending.catch(() => null).then(async (probe) => {
    if (stale()) {
      addLog('[Ext] The YouTube account changed while a re-sync was still checking it; ignoring that check.');
      return;
    }
    const state = probe ? probe.state : 'unknown';
    const name = probe && probe.name ? probe.name : null;
    const error = await applyYouTubeVerdict(state, setCount, { expired: wasExpired, stale });
    if (error) {
      // What Platform Logins shows for the last re-sync: the answer the
      // extension got was sent before this verdict.
      recordAutoSync({ platform: 'youtube', ok: false, error });
      return;
    }
    if (stale()) return;
    if (snap.name) {
      if (!name || !isPlaceholderName(snap.name) || name === snap.name) return;
      config.accounts.youtube = name;
      saveConfig();
      if (!sameAccountName(snap.name, name)) notifyLoginSuccess('youtube', name);
      addLog(`[Ext] Resolved the re-synced YouTube account name: ${name}`);
      return;
    }
    config.accounts = config.accounts || {};
    config.accounts.youtube = name || placeholderName('youtube');
    delete config.youtubeExpiredFingerprint;
    accountEpochs.bump('youtube');
    saveConfig();
    notifyLoginSuccess('youtube', config.accounts.youtube);
    addLog(`[Ext] Re-synced Google/YouTube session connected as ${config.accounts.youtube} (YouTube reports ${state}).`);
  }).catch((err) => addLog(`[Ext] Could not apply the YouTube check of a re-sync: ${err && err.message}`));
}

// How often a background Kick re-sync (every 30 minutes) may spend a hidden
// page load confirming whose session it just wrote. Once per launch, then
// twice a day.
const KICK_NAME_RECHECK_MS = 12 * 60 * 60 * 1000;
let kickNameCheckedAt = 0;

const KICK_REFUSED_ERROR = 'Kick did not accept this browser\'s session, so Kick stays disconnected. Sign in again on kick.com, then click Connect Kick.';
const KICK_UNCONFIRMED_ERROR = 'Kick did not confirm this session just now, so Kick stays disconnected. The next automatic sync tries again.';

// kickSessionState for the page load that gave `found`. A jar that cannot be
// read says nothing about the session.
async function readKickState(found) {
  let tokenLeft = true;
  try { tokenLeft = hasKickSessionToken(await readKickSessionCookies()); } catch (e) { /* unknown */ }
  return kickSessionState(found, tokenLeft);
}

// Applies Kick's verdict on a background re-sync, as applyYouTubeVerdict does
// for YouTube. Without it a dead session in the browser would be connected
// again, and expire and notify again, on every re-sync. expired is always true:
// no marker says that Kick ended this account, and with none stored one page
// that did not load is no reason to connect one. The next re-sync asks again.
function applyKickVerdict(state) {
  const outcome = resyncOutcome({ state, stored: !!config.accounts.kick, expired: true, judge: sessionJudges.kick });
  if (outcome === 'keep') return '';
  if (outcome === 'expire') {
    addLog('[Auth] Kick session has expired. Reconnect from Platform Logins.');
    expireAccount('kick');
  }
  return state === 'signed-out' ? KICK_REFUSED_ERROR : KICK_UNCONFIRMED_ERROR;
}

async function importKickSession(cookieList, opts = {}) {
  const ticket = importTicket('kick', opts);
  // A real hostname within kick.com (see isCookieDomainOf).
  const relevant = (cookieList || []).filter(c => c && isCookieDomainOf(c.domain, 'kick.com'));
  if (!relevant.length) return { success: false, error: 'No kick.com cookies found. Open kick.com (logged in) first.' };
  // Checked before anything is written. Without session_token the browser is
  // signed out of Kick (kick_session is a visitor cookie), and writing its
  // anonymous cookies would replace a session the app may still hold. A
  // background re-sync then changes nothing, including the saved account;
  // the receiver logs that, at most once in a while, instead of every 30 min.
  if (!hasKickSessionToken(relevant)) {
    return { success: false, error: opts.auto
      ? 'Not signed in to kick.com in this browser; Stream Lurker kept its current Kick session.'
      : 'You are not signed in to kick.com in this browser. Sign in there, then click Connect Kick again.' };
  }
  if (!ticket.valid()) return ticket.refuse();
  // Kept, and re-syncs ended, for a Connect click that Kick then refuses, as
  // importGoogleSession does.
  ticket.claim();
  importedKickToken = kickTokenIn(relevant);
  let jarBefore = null;
  if (!opts.auto) {
    try { jarBefore = await readKickJar(); } catch (e) { addLog(`[Auth] Could not keep a copy of the current Kick cookies: ${e.message}`); }
  }
  accountEpochs.bump('kick');
  const setCount = await writeCookieList(relevant, '.kick.com', { stillValid: ticket.valid });
  if (!ticket.valid()) return ticket.undo();
  config.accounts = config.accounts || {};
  const previous = config.accounts.kick;

  // Ask Kick who we are rather than showing "Kick User". Worth a page load on
  // a real connect, when we still don't have a proper name, when the session
  // was gone at the last look, and now and then on a re-sync, which can swap
  // in another account's session unnoticed.
  // (Comparing the cookies cannot tell: Kick sets most of them anew on every
  // request, and one account can have several tokens.)
  // A re-sync waits for the lookup only AUTO_IMPORT_PROBE_BUDGET_MS, then
  // answers under the name it has; a later answer is applied by
  // applyLateKickName.
  const recheck = opts.auto && Date.now() - kickNameCheckedAt >= KICK_NAME_RECHECK_MS;
  const suspect = sessionJudges.kick.suspect && !!config.accounts.kick;
  let lateLookup = null;
  let verified = false;
  if (!opts.auto || suspect || isPlaceholderName(config.accounts.kick) || recheck) {
    const lookup = kickNameProbe.fresh();
    const answer = opts.auto ? await settleWithin(lookup, AUTO_IMPORT_PROBE_BUDGET_MS) : { settled: true, value: await lookup };
    if (answer.settled) kickNameCheckedAt = Date.now();
    const state = answer.settled ? await readKickState(answer.value) : 'unknown';
    if (!ticket.valid()) return ticket.undo();
    if (answer.settled) {
      if (!opts.auto && state === 'signed-out') {
        const restored = await restoreJar('kick', jarBefore, ticket.valid);
        if (!ticket.valid()) return ticket.undo();
        addLog(`[Ext] Wrote ${setCount} Kick cookies, but Kick did not accept the session. ${restored}`);
        return { success: false, error: `Kick did not accept this session. ${restored} Sign in again on kick.com, then click Connect Kick.` };
      }
      const error = opts.auto ? applyKickVerdict(state) : '';
      if (error) return { success: false, error };
      verified = state === 'live';
      const found = answer.value;
      // A name read off the page (not Kick's API) never replaces a real one:
      // with a stale session it is a featured streamer's.
      const resolved = kickNameToStore(config.accounts.kick, found);
      if (resolved) config.accounts.kick = resolved;
      else if (!config.accounts.kick) config.accounts.kick = placeholderName('kick');
    } else {
      lateLookup = lookup;
    }
  }
  // No account and no answer in time: connected, or not, once it arrives
  // (applyLateKickName), as for YouTube.
  const awaitingVerdict = !!lateLookup && !config.accounts.kick;
  if (!config.accounts.kick && !awaitingVerdict) config.accounts.kick = placeholderName('kick');

  saveConfig();
  if (!opts.auto || !sameAccountName(previous, config.accounts.kick)) notifyLoginSuccess('kick', config.accounts.kick);
  if (opts.auto && previous && !isPlaceholderName(previous) && !sameAccountName(previous, config.accounts.kick)) {
    addLog(`[Ext] The Kick account changed from ${previous} to ${config.accounts.kick} with a background re-sync from the browser extension.`);
  }
  if (awaitingVerdict) addLog(`[Ext] Re-synced ${setCount} Kick cookies; Kick is still checking them, and the account connects once it accepts them.`);
  else addLog(`[Ext] ${opts.auto ? 'Re-synced' : 'Imported'} Kick session as ${config.accounts.kick} (${setCount} cookies${lateLookup ? ', account name still being looked up' : ''}).`);
  if (lateLookup) applyLateKickName(lateLookup, ticket);
  const result = { success: true, username: config.accounts.kick, cookiesSet: setCount };
  if (!opts.auto) result.verified = verified;
  return result;
}

// A Kick name lookup that outlived an automatic import's answer
// (AUTO_IMPORT_PROBE_BUDGET_MS), applied by the same rule as one that answered
// in time (kickNameToStore). Dropped if Kick was signed in or out, or
// re-synced again, meanwhile (the import's ticket and the account epoch).
function applyLateKickName(lookup, ticket) {
  const snap = accountEpochs.snapshot('kick', config.accounts);
  lookup.catch(() => null).then(async (found) => {
    kickNameCheckedAt = Date.now();
    const state = await readKickState(found);
    if (!ticket.valid() || !accountEpochs.isCurrent(snap, config.accounts)) {
      addLog('[Ext] The Kick account changed while a re-sync was still looking up its name; ignoring that lookup.');
      return;
    }
    const error = applyKickVerdict(state);
    if (error) {
      recordAutoSync({ platform: 'kick', ok: false, error });
      return;
    }
    const resolved = kickNameToStore(snap.name, found) || snap.name || placeholderName('kick');
    if (resolved === snap.name) return;
    config.accounts.kick = resolved;
    if (!snap.name) accountEpochs.bump('kick');
    saveConfig();
    if (sameAccountName(snap.name, resolved)) return;
    notifyLoginSuccess('kick', resolved);
    addLog(isPlaceholderName(snap.name)
      ? `[Ext] Resolved the re-synced Kick account name: ${resolved}`
      : `[Ext] The Kick account changed from ${snap.name} to ${resolved} with a background re-sync from the browser extension.`);
  }).catch((err) => addLog(`[Ext] Could not apply the Kick name lookup of a re-sync: ${err && err.message}`));
}

// Stable pairing code (persisted) the extension must present to import cookies,
// and the key /ping proves the app holds. Never logged. A stored value that is
// not a code (a number, a short string from a hand edit) could never match
// anything, so it is replaced (see config-boundary.js).
function getPairingCode() {
  const stored = normalizePairingCode(config.extensionPairingCode);
  if (!stored) {
    config.extensionPairingCode = newPairingCode(crypto.randomBytes);
    saveConfig();
  } else if (stored !== config.extensionPairingCode) {
    config.extensionPairingCode = stored;
    saveConfig();
  }
  return config.extensionPairingCode;
}

// C1: a platform whose extension auto re-sync is refused (409 SIGNED_OUT)
// until the user clicks Connect in the extension: one they signed out of in
// the app (reason 'signed-out'), and one they connected inside the app
// ('app-login'), since a re-sync would replace that session with whatever
// account the browser holds (F53). Persisted: a restart must not undo either.
const SIGN_OUT_PLATFORMS = ['twitch', 'kick', 'youtube', 'rumble'];
const PLATFORM_LABEL = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', rumble: 'Rumble' };
function setSignedOut(platform, signedOut, reason = 'signed-out') {
  const p = String(platform || '').toLowerCase();
  if (!SIGN_OUT_PLATFORMS.includes(p)) return;
  // Every sign-in and sign-out by hand comes through here, and what was seen
  // of the session before it says nothing about the one after.
  if (sessionJudges[p]) sessionJudges[p].reset();
  if (config.launchExpiryToldAt && config.launchExpiryToldAt[p]) {
    delete config.launchExpiryToldAt[p];
    saveConfig();
  }
  // Nor does a failed re-sync from before: Platform Logins would go on telling
  // the user to do what they just did.
  const resynced = !!extensionAutoSync[p];
  if (resynced && !extensionAutoSync[p].ok) {
    delete extensionAutoSync[p];
    if (extensionLastAutoSync && extensionLastAutoSync.platform === p) extensionLastAutoSync = null;
  }
  // Also ends any import already running for it.
  if (signedOut) syncTickets.bump(p);
  const current = signedOutReasonIn(config.signedOutPlatforms, p);
  if (signedOut ? current === reason : current === null) return;
  config.signedOutPlatforms = withSignedOut(config.signedOutPlatforms, p, signedOut, Date.now(), reason);
  saveConfig();
  // Only worth saying to someone whose extension re-syncs this platform.
  if (signedOut && reason === 'app-login' && resynced) {
    addLog(`[Ext] The browser extension will no longer re-sync ${PLATFORM_LABEL[p]}, so it cannot replace the session you just connected here. Click Connect ${PLATFORM_LABEL[p]} in the extension to turn it back on.`);
  }
}

// See createSyncTickets (account-state.js).
const syncTickets = createSyncTickets();

// For one import: valid() while it may still write, claim() right before a
// sign-in by hand first does, refuse() before anything was written, undo()
// after. A Sign Out's own purge may have run before this import's writes landed,
// so undo() purges again; a login made in the app meanwhile keeps its cookies,
// and so does another sign-in by hand that took the platform over. opts.hold: a
// sign-in by hand's (importingByHand).
function importTicket(platform, opts) {
  const { auto = false, hold = null } = opts || {};
  const label = PLATFORM_LABEL[platform];
  const ticket = syncTickets.take(platform, {
    auto,
    // A paste or a Connect click in progress holds re-sync off until it has
    // its answer (see set-google-cookies); checked on every valid(), so it
    // also stops a re-sync that was already past its first check.
    isBlocked: (p) => isSignedOutIn(config.signedOutPlatforms, p) || manualImports.onTrial(p),
  });
  // SIGNED_OUT only while re-sync is still off: had the user already clicked
  // Connect in the extension again, it would make the extension drop the
  // platform they just reconnected. SUPERSEDED: a sign-in by hand held this
  // re-sync off or took over from it, which is no failure (recordAutoSync).
  const refuse = () => {
    if (!auto) {
      return { success: false, error: hold && !hold.current
        ? `Checking this ${label} sign-in took too long, so Stream Lurker gave up on it. Try again.`
        : `You signed out of ${label} in Stream Lurker while this sign-in was still being checked, so it was not used. Try again if you want ${label} connected.` };
    }
    const reason = signedOutReasonIn(config.signedOutPlatforms, platform);
    return reason
      ? { success: false, code: 'SIGNED_OUT', error: autoSyncRefusalFor(reason) }
      : { success: false, code: 'SUPERSEDED', error: `A ${label} sign-in made by hand came first, so this re-sync was skipped. The next one runs as usual.` };
  };
  return {
    valid: ticket.valid,
    claim() {
      if (auto) return;
      ticket.claim();
      hold.claim();
    },
    refuse,
    async undo() {
      const taken = () => manualImports.takenFrom(platform, hold);
      if (signedOutReasonIn(config.signedOutPlatforms, platform) === 'signed-out' && !taken()) {
        try {
          await purgePlatformCookies(platform, { quiet: true, stop: taken });
        } catch (err) {
          addLog(`[Ext] Could not remove the ${label} cookies of an import that finished after Sign Out: ${err.message}`);
        }
      }
      addLog(auto
        ? `[Ext] Dropped a ${label} re-sync from the browser extension that was still running when its automatic re-sync was turned off.`
        : `[Auth] Dropped a ${label} sign-in that was still being checked when it was signed out or given up on.`);
      return refuse();
    },
  };
}

// F96: what the extension's automatic re-sync last did, for Platform Logins.
// In memory: it describes this run. The platform comes from the receiver's
// allowlist and the error is the app's own text, never the request's.
const extensionAutoSync = {};
let extensionLastAutoSync = null;
let extensionCodeRejectedAt = 0;
// One line per platform per reason every few hours: the extension retries
// every 30 minutes, for as long as the problem lasts.
const AUTO_SYNC_LOG_INTERVAL_MS = 3 * 60 * 60 * 1000;
const autoSyncLogThrottle = createLogThrottle({ intervalMs: AUTO_SYNC_LOG_INTERVAL_MS, maxKeys: 50 });
function recordAutoSync({ platform, ok, error, status }) {
  const entry = { at: Date.now(), ok: !!ok, error: ok ? '' : String(error || '') };
  if (!ok && autoSyncLogThrottle.shouldLog(`${platform}|${entry.error}`)) {
    addLog(`[Ext] Auto re-sync of ${PLATFORM_LABEL[platform] || platform} rejected: ${entry.error}`);
  }
  // A 409 is the user's own Sign Out, in-app login or Connect click taking
  // effect: nothing to warn them about.
  if (status === 409) return;
  extensionAutoSync[platform] = entry;
  extensionLastAutoSync = { platform, ...entry };
}

// 47100-47104 first, in this order: an extension installed before the
// fallbacks existed only ever looks there. The rest are the extension's own
// fallbacks (extension/connector.js PORTS), thousands apart, because Hyper-V,
// WSL and Docker reserve ports in blocks that can cover all five first ones
// (G2.4). Every port here must be in the extension's list.
const RECEIVER_PORTS = [47100, 47101, 47102, 47103, 47104, 43100, 39100, 35100, 31100];
const LEGACY_RECEIVER_PORTS = RECEIVER_PORTS.slice(0, 5);
// Reservations (Hyper-V, WSL, Docker) change across reboots and service
// restarts, and the app runs for weeks: try again rather than once.
const RECEIVER_RETRY_MS = 10 * 60 * 1000;
let cookieReceiver = null;
let cookieReceiverPort = 0;
let cookieReceiverStarting = false;
let cookieReceiverError = '';
const pairingGuard = createPairingGuard();

// A Connect click in the extension went through. An in-app sign-in window still
// open for that platform (the user tried it first) has nothing left to do, and
// would take the session just connected for one made in it.
function connectedByExtension(platform) {
  setSignedOut(platform, false);
  const loginWin = loginWindows.get(platform);
  if (loginWin && !loginWin.isDestroyed()) loginWin.close();
}

// Every check on a request (Host, Origin, content type, pairing code, lockout,
// SIGNED_OUT) is in cookie-receiver.js.
const handleReceiverRequest = createReceiverHandler({
  getPort: () => cookieReceiverPort,
  getPairingCode,
  guard: pairingGuard,
  importers: { twitch: holdingOnClick('twitch', importTwitchSession), youtube: holdingOnClick('youtube', importGoogleSession), kick: holdingOnClick('kick', importKickSession) },
  isSignedOut: (platform) => autoSyncRefusalFor(signedOutReasonIn(config.signedOutPlatforms, platform)),
  isChecking: (platform) => manualImports.running(platform),
  onManualImport: connectedByExtension,
  onAutoAttempt: recordAutoSync,
  onCodeRejected: () => { extensionCodeRejectedAt = Date.now(); },
  log: addLog,
});

function startCookieReceiver() {
  if (cookieReceiver || cookieReceiverStarting) return;
  cookieReceiverStarting = true;
  listenOnFirstPort({
    ports: RECEIVER_PORTS,
    host: '127.0.0.1',
    createServer: () => createReceiverServer(handleReceiverRequest),
    onRuntimeError: (err) => addLog(`[Ext] Cookie receiver error: ${err && err.message}`),
  }).then(({ server, port, errors }) => {
    cookieReceiverStarting = false;
    const detail = (errors || []).map(e => `${e.port} ${e.code}`).join(', ');
    if (server) {
      cookieReceiver = server;
      cookieReceiverPort = port;
      cookieReceiverError = '';
      addLog(`[Ext] 1-click login receiver on 127.0.0.1:${port}.`);
      if (!LEGACY_RECEIVER_PORTS.includes(port)) {
        addLog(`[Ext] Ports ${LEGACY_RECEIVER_PORTS[0]}-${LEGACY_RECEIVER_PORTS[LEGACY_RECEIVER_PORTS.length - 1]} were not available (${detail}). A browser extension loaded before this update only looks there: reload it on its extensions page so it finds port ${port}.`);
      }
      return;
    }
    cookieReceiverError = `No port could be opened (${detail}).`;
    addLog(`[Ext] Could not open the 1-click login receiver on any of its ${RECEIVER_PORTS.length} ports (${detail}). The browser extension cannot connect; trying again in ${RECEIVER_RETRY_MS / 60000} minutes.`);
    setTimeout(startCookieReceiver, RECEIVER_RETRY_MS);
  }).catch((err) => {
    cookieReceiverStarting = false;
    reportFatal('startCookieReceiver', err);
  });
}

// Resolve the on-disk path of the bundled extension (works packaged or in dev).
function getExtensionPath() {
  const packaged = path.join(process.resourcesPath || '', 'extension');
  if (process.resourcesPath && fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, 'extension');
}

ipcMain.handle('get-extension-info', () => ({
  pairingCode: getPairingCode(),
  port: cookieReceiverPort,
  ports: RECEIVER_PORTS,
  // Set when no port could be bound, so Platform Logins can say why the
  // extension finds nothing.
  receiverError: cookieReceiverError,
  extensionPath: getExtensionPath(),
  // F96, for "Extension last synced X ago" and a warning when it failed:
  // the latest automatic re-sync { at, platform, ok, error } (null before
  // the first this run), the latest per platform { at, ok, error }, and when
  // an import last came with a wrong pairing code (0 if never).
  lastAutoSync: extensionLastAutoSync,
  autoSync: { ...extensionAutoSync },
  codeRejectedAt: extensionCodeRejectedAt,
}));

// A fresh 128-bit code, for a code that was shared or leaked. The paired
// extension stops syncing until the new code is pasted into it (its popup
// then says the code does not match), so this is the user's call only.
ipcMain.handle('rotate-pairing-code', () => {
  config.extensionPairingCode = newPairingCode(crypto.randomBytes);
  saveConfig();
  pairingGuard.reset();
  addLog('[Ext] Generated a new pairing code. Paste it into the browser extension to reconnect it.');
  return { pairingCode: config.extensionPairingCode };
});

// shell.openPath never rejects for a folder it cannot open: it resolves with
// an error message, and '' means it opened.
ipcMain.handle('open-extension-folder', async () => {
  const p = getExtensionPath();
  try {
    if (!fs.existsSync(p)) {
      addLog(`[Ext] The extension folder is missing: ${p}. Reinstalling Stream Lurker restores it.`);
      return { success: false, error: 'The extension folder is missing. Reinstall Stream Lurker to restore it.', path: p };
    }
    const err = await shell.openPath(p);
    if (err) {
      addLog(`[Ext] Could not open the extension folder ${p}: ${err}`);
      return { success: false, error: err, path: p };
    }
    return { success: true, path: p };
  } catch (e) {
    return { success: false, error: e.message, path: p };
  }
});

ipcMain.handle('download-clip', async (event, url, filename) => {
  try {
    // https on Twitch's clip hosts only, as the dashboard builds them (see
    // clip-download.js): not http:, not a LAN address.
    const clipUrl = clipDownloadUrl(url);
    if (mainWindow && clipUrl) {
      // A bare, legal file name, offered in Downloads. Never a path.
      const name = clipFileName(filename);
      addLog(`[Clips] Starting download for: ${name}`);
      // Registered before the download starts, so will-download (see
      // handleWillDownload) recognises it as ours and lets it through.
      clipDownloads.expect(clipUrl, path.join(app.getPath('downloads'), name));
      mainWindow.webContents.downloadURL(clipUrl);
      return { success: true };
    }
    return { success: false, error: 'Invalid URL or no main window' };
  } catch (err) {
    addLog(`[Clips] Download error: ${err.message}`);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('open-clip-window', async (event, url) => {
  try {
    // A twitch.tv page over https, like every clip link the dashboard makes.
    const pageUrl = clipPageUrl(url);
    if (pageUrl) {
      const clipWin = new BrowserWindow({
        width: 1024,
        height: 768,
        title: 'Clip Player',
        backgroundColor: '#000000',
        autoHideMenuBar: true,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true
        }
      });
      setContentsRole(clipWin.webContents, 'clip');
      clipWin.loadURL(pageUrl);
      return { success: true };
    }
    return { success: false, error: 'Invalid URL' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});


// Always settles: every request has a deadline (see schedule-sync.js). Main
// stores the merged list itself: the dashboard used to save it by sending
// back its whole config snapshot from page load, which on a timer would
// revert everything main changed since. Resolves { events, failed, ok, saved }.
ipcMain.handle('sync-platform-schedules', async () => {
  // Read before the first request, and again after the last answer: a backup
  // imported in between replaces both the channels and their calendar.
  const current = () => ({
    twitch: monitoredUsernames('twitch'),
    youtube: monitoredUsernames('youtube'),
    kick: monitoredUsernames('kick'),
    previous: config.syncedCalendarEvents,
  });
  const result = await scheduleSync.syncSchedules({ ...current(), current });
  const saved = shouldStoreSchedule(result);
  if (saved) {
    config.syncedCalendarEvents = result.events;
    saveConfig();
  }
  return { ...result, saved };
});

// Last statement: see the uncaughtException listener at the top.
mainScript.loaded();
