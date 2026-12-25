// Security policy for every web page the app hosts: where a stream cell,
// pop-out, login or hidden window may navigate, what a <webview> may attach
// with, which web permissions a page gets, which downloads go through, which
// IPC senders are trusted, and when a page may send the user to their real
// browser. Pure functions only, so every rule runs under plain Node in
// test/main-web-security.test.js; main.js wires them to Electron.

const { isDashboardUrl, isDashboardOrigin } = require('./dashboard-protocol');

// The partition every stream cell, pop-out, login and probe window shares.
const STREAM_PARTITION = 'persist:default';

// Anchored on a dot or the start, so twitch.tv.evil.net and eviltwitch.tv fail.
const PLATFORM_HOST = /(^|\.)(twitch\.tv|kick\.com|youtube\.com|youtube-nocookie\.com|rumble\.com)$/i;
// Google hosts a YouTube page can hop through on its own: the EU consent
// interstitial and a re-auth prompt. Not attacker-controlled, and blocking them
// strands a cell or the probe on 'unknown'.
const GOOGLE_AUTH_HOST = /^(accounts|consent)\.google\.com$/i;
// The Google hosts a login window's own pages live on: sign-in, the account
// pages it links to, the EU consent prompt and the post-sign-in "protect your
// account" interstitial (gds). Named one by one: other google.com hosts
// (sites.google.com, docs.google.com) serve pages anyone can write, and this
// is the one window where a lookalike sign-in page matters most.
const LOGIN_GOOGLE_HOSTS = new Set(['accounts.google.com', 'www.google.com', 'myaccount.google.com', 'consent.google.com', 'gds.google.com']);
// Google's per-country cookie hop (accounts.google.co.uk/accounts/SetSID).
// Only that one path: a two-letter TLD is not proof Google owns the domain.
const GOOGLE_COUNTRY_ACCOUNTS_HOST = /^accounts\.google\.(?:[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const GOOGLE_SETSID_PATH = '/accounts/setsid';
// Sign in with Apple (appleid.apple.com, idmsa.apple.com).
const APPLE_HOST = /(^|\.)apple\.com$/i;

function isLoginHelperUrl(value) {
  const u = parseUrl(value);
  if (!u || u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (LOGIN_GOOGLE_HOSTS.has(host) || APPLE_HOST.test(host)) return true;
  return GOOGLE_COUNTRY_ACCOUNTS_HOST.test(host) && u.pathname.toLowerCase() === GOOGLE_SETSID_PATH;
}
// The only window.open targets a login window may open in-app: Kick's
// "Continue with Google / Apple" popups.
const OAUTH_POPUP_HOST = /^(accounts\.google\.com|appleid\.apple\.com)$/i;

// Schemes a third-party frame may navigate to. chrome-extension: is for frames
// the loaded 7TV/BTTV extensions inject; about/blob/data cover ad and player
// iframes. Everything else (file:, app:, ms-settings:, mailto:, ...) is refused.
const FRAME_SCHEMES = new Set(['http:', 'https:', 'about:', 'blob:', 'data:', 'chrome-extension:']);

function parseUrl(value) {
  try { return new URL(String(value)); } catch (e) { return null; }
}

function isWebUrl(value) {
  const u = parseUrl(value);
  return !!u && (u.protocol === 'https:' || u.protocol === 'http:');
}

function isHttpsHost(value, hostPattern) {
  const u = parseUrl(value);
  return !!u && u.protocol === 'https:' && hostPattern.test(u.hostname);
}

function isPlatformUrl(value) {
  return isHttpsHost(value, PLATFORM_HOST);
}

function isOAuthPopupUrl(value) {
  return isHttpsHost(value, OAUTH_POPUP_HOST);
}

// What a login window may open as an in-app popup. The sign-in hosts, and the
// platforms themselves: a "Continue with Google" button can open its popup on
// the platform's own redirect route (kick.com/...) before it 302s to Google,
// and a denied popup would finish the sign-in in the user's browser, where the
// app never sees it. Adds no reach: the login window may already navigate to
// any platform page, and the popup inherits its 'login' allowlist.
function isLoginPopupUrl(value) {
  return isOAuthPopupUrl(value) || isPlatformUrl(value);
}

// Where a top-level page of each kind of surface may go. Roles:
//   dashboard - the app's own UI: only ever itself (a reload).
//   stream    - <webview> cells and pop-outs: the platforms plus Google consent/auth.
//   hidden    - probe windows and the Twitch GQL page: same set, nobody watching.
//   login     - login modal and its OAuth popups: platforms, Google, Apple.
//   clip      - the clip player: the platforms.
//   anything else (DevTools, extension pages): not restricted here.
function isAllowedTopLevelUrl(role, url) {
  switch (role) {
    case 'dashboard': return isDashboardUrl(url);
    case 'stream':
    case 'hidden': return isPlatformUrl(url) || isHttpsHost(url, GOOGLE_AUTH_HOST);
    case 'login': return isPlatformUrl(url) || isLoginHelperUrl(url);
    case 'clip': return isPlatformUrl(url);
    default: return true;
  }
}

// Surfaces that load third-party pages and get the frame scheme filter. The
// dashboard is excluded (it is app://) and so are unknown contents.
const THIRD_PARTY_ROLES = new Set(['stream', 'hidden', 'login', 'clip']);

function isAllowedFrameUrl(role, url) {
  if (!THIRD_PARTY_ROLES.has(role)) return true;
  const u = parseUrl(url);
  return !!u && FRAME_SCHEMES.has(u.protocol);
}

// Hidden windows never hand anything to the user's browser: nobody is there to
// have clicked it.
function mayOpenExternally(role) {
  return role !== 'hidden';
}

// Applied to every <webview> before it attaches. The preferences are forced
// whatever the markup asked for, so injected markup cannot get a preload, Node,
// or web security turned off. Returns whether the attach may go ahead.
function sanitizeWebviewAttach(webPreferences, params) {
  const prefs = webPreferences || {};
  delete prefs.preload;
  delete prefs.preloadURL;
  delete prefs.enableBlinkFeatures;
  prefs.nodeIntegration = false;
  prefs.nodeIntegrationInSubFrames = false;
  prefs.nodeIntegrationInWorker = false;
  prefs.contextIsolation = true;
  prefs.sandbox = true;
  prefs.webSecurity = true;
  prefs.allowRunningInsecureContent = false;
  prefs.webviewTag = false;
  prefs.experimentalFeatures = false;

  const p = params || {};
  if (p.partition !== STREAM_PARTITION) {
    return { allow: false, reason: `partition "${p.partition || '(none)'}" is not ${STREAM_PARTITION}` };
  }
  // The same list the cell's navigation guards use. A <webview> that is moved
  // in the DOM (the cell reorder buttons) is re-attached from its last
  // committed URL, which may be Google's consent or sign-in page; refusing
  // what the cell was allowed to navigate to would kill it on reorder.
  if (!isAllowedTopLevelUrl('stream', p.src)) {
    return { allow: false, reason: `src ${String(p.src || '(empty)').slice(0, 120)} is not a page a stream cell may show` };
  }
  // The guest is created from webPreferences.partition, not params.partition,
  // and Electron spreads the markup's `webpreferences` attribute over the
  // value it copied from params: webpreferences="partition=" would otherwise
  // attach on the default session, or on any other partition.
  prefs.partition = STREAM_PARTITION;
  return { allow: true, reason: '' };
}

// A main-frame load starting in a stream surface that must be stopped:
// the attach-time src check covers only the first page, and a load the
// embedder starts later (webview.src, webview.loadURL) is browser-initiated,
// so will-navigate never sees it. In-page (same-document) changes and
// subframes are left to their own hooks.
function isBlockedStreamLoad(role, { url, isMainFrame, isSameDocument } = {}) {
  if (role !== 'stream' || !isMainFrame || isSameDocument) return false;
  return !isAllowedTopLevelUrl('stream', url);
}

// Web permissions. Deny by default: the app never needs a camera, microphone,
// screen capture, notifications, clipboard reads, devices or external protocol
// launches from a web page. HTML fullscreen is what the player's fullscreen
// button uses (the grid relies on it, see webview:fullscreen in style.css), and
// it is harmless from any origin. Copy buttons on the platforms, in the loaded
// extensions and in the dashboard itself need a sanitized clipboard write.
const ALWAYS_ALLOWED_PERMISSIONS = new Set(['fullscreen']);
const TRUSTED_ORIGIN_PERMISSIONS = new Set(['clipboard-sanitized-write']);

// `from` is the requesting frame's URL (request handler) or origin (check
// handler), never the top-level page: an ad iframe inside twitch.tv must not
// inherit twitch.tv's grants.
function isPermissionAllowed(permission, from) {
  if (ALWAYS_ALLOWED_PERMISSIONS.has(permission)) return true;
  if (TRUSTED_ORIGIN_PERMISSIONS.has(permission)) {
    const u = parseUrl(from);
    if (!u) return false;
    if (u.protocol === 'chrome-extension:') return true;
    if (isDashboardOrigin(u.href)) return true;
    return isPlatformUrl(u.href);
  }
  return false;
}

// Only the dashboard's own top frame, on app://bundle, may call the privileged
// IPC API. A null senderFrame means the frame navigated or died mid-call.
function isTrustedDashboardSender(event, dashboardContents) {
  if (!event || !dashboardContents || event.sender !== dashboardContents) return false;
  const frame = event.senderFrame;
  if (!frame) return false;
  try {
    return frame.parent === null && isDashboardOrigin(frame.url);
  } catch (e) {
    return false;
  }
}

// A popup handler gets no user-gesture flag, so a page can call window.open on
// a timer. Only let a page reach the user's browser right after a real click or
// key press in it, while its window is focused, once per gesture, and never the
// same URL twice in a row. An unattended page can then open nothing at all.
function createExternalOpenGate({ gestureWindowMs = 5000, minIntervalMs = 2000, dedupeMs = 10000, now = Date.now } = {}) {
  const state = new WeakMap(); // webContents -> { gestureAt, byTouch, pressSpent, touchSpent, lastOpenAt, lastUrl }
  const get = (key) => {
    let s = state.get(key);
    // null is "never": 0 is a real time for a clock that starts there.
    if (!s) { s = { gestureAt: null, byTouch: false, pressSpent: false, touchSpent: false, lastOpenAt: null, lastUrl: '' }; state.set(key, s); }
    return s;
  };
  return {
    // A click arrives as a press and a release. Once the press has opened a
    // tab its release is the same click, not a second one: counted again, an
    // ad polling window.open got two tabs out of every click on the stream.
    // A tap arrives as a touchEnd and then a gestureTap, up to a double-tap
    // delay (or a busy page) later. If the touchEnd has opened a tab by then,
    // the gestureTap is that same tap; if not, it is what a tapped link opens on.
    noteGesture(key, input) {
      if (!key || typeof key !== 'object') return;
      const s = get(key);
      const type = input ? input.type : '';
      if (type === 'gestureTap' && s.touchSpent) return;
      s.touchSpent = false;
      s.byTouch = type === 'touchEnd';
      if (RELEASE_INPUTS.has(type)) {
        if (s.pressSpent) return;
      } else {
        s.pressSpent = false;
      }
      s.gestureAt = now();
    },
    decide(key, url, { focused } = {}) {
      const u = parseUrl(url);
      if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) return { open: false, reason: 'not an http(s) link' };
      if (!key || typeof key !== 'object') return { open: false, reason: 'no opener' };
      if (!focused) return { open: false, reason: 'its window was not focused' };
      const s = get(key);
      const t = now();
      if (s.gestureAt === null || t - s.gestureAt > gestureWindowMs) return { open: false, reason: 'no click or key press just before it' };
      if (s.lastOpenAt !== null && t - s.lastOpenAt < minIntervalMs) return { open: false, reason: 'rate limited' };
      if (s.lastOpenAt !== null && s.lastUrl === u.href && t - s.lastOpenAt < dedupeMs) return { open: false, reason: 'same link again' };
      s.lastOpenAt = t;
      s.lastUrl = u.href;
      s.gestureAt = null; // one gesture, one tab
      s.pressSpent = true;
      s.touchSpent = s.byTouch;
      return { open: true, reason: '', href: u.href };
    },
  };
}

// Input that counts as the user asking for something (createExternalOpenGate).
// Pointer presses and taps, and Enter or Space, the keys that activate a
// focused link or button. Not any key: the app itself sends Alt+T to every
// Twitch cell (src/multi-lurk.js, webview.sendInputEvent), which reaches
// these listeners like a real key press, and would otherwise let any script in
// that page, ad frames included, open one link in the user's browser in the
// following seconds with nobody at the keyboard. Accepts both shapes Electron
// uses: { key, code, alt, meta } (before-input-event, input-event) and
// { keyCode, modifiers } (sendInputEvent).
const POINTER_GESTURE_INPUTS = new Set(['mouseDown', 'mouseUp', 'gestureTap', 'touchEnd']);
const RELEASE_INPUTS = new Set(['mouseUp', 'touchEnd']);
const KEY_DOWN_INPUTS = new Set(['keyDown', 'rawKeyDown']);
const ACTIVATION_KEY = /^(?:enter|numpadenter|return| |space|spacebar)$/i;

function isUserGestureInput(input) {
  if (!input || typeof input !== 'object') return false;
  if (POINTER_GESTURE_INPUTS.has(input.type)) return true;
  if (!KEY_DOWN_INPUTS.has(input.type)) return false;
  const mods = Array.isArray(input.modifiers) ? input.modifiers.map(m => String(m).toLowerCase()) : [];
  if (input.alt === true || input.meta === true) return false;
  if (mods.some(m => m === 'alt' || m === 'meta' || m === 'command' || m === 'cmd')) return false;
  return [input.key, input.code, input.keyCode].some(k => typeof k === 'string' && ACTIVATION_KEY.test(k));
}

// Pages retry denied permissions and popups constantly. Log each distinct thing
// once per interval, and keep the key set bounded so weeks of uptime cannot
// grow it without limit. maxPerMinute also caps distinct things: a page that
// aims window.open or downloads at random subdomains makes every key new, and
// each line would push a real one out of the 200-line activity buffer and cost
// an IPC send. What the cap refuses is counted and handed to onSuppressed(n)
// once, when that minute ends.
const THROTTLE_MINUTE_MS = 60 * 1000;
const defaultTimers = { setTimeout, clearTimeout };

function createLogThrottle({
  intervalMs = 60 * 60 * 1000, maxKeys = 500, maxPerMinute = Infinity, onSuppressed = null, now = Date.now, timers = defaultTimers,
} = {}) {
  const seen = new Map();
  let minuteStart = -Infinity;
  let loggedThisMinute = 0;
  let suppressed = 0;
  let flushTimer = null;
  const flush = () => {
    flushTimer = null;
    const n = suppressed;
    suppressed = 0;
    if (n && onSuppressed) onSuppressed(n);
  };
  return {
    shouldLog(key) {
      const t = now();
      const last = seen.get(key);
      if (last !== undefined && t - last < intervalMs) return false;
      if (seen.size >= maxKeys) seen.clear();
      // Recorded even when the cap refuses it, so one thing is counted once.
      seen.set(key, t);
      if (t - minuteStart >= THROTTLE_MINUTE_MS) {
        minuteStart = t;
        loggedThisMinute = 0;
      }
      if (loggedThisMinute >= maxPerMinute) {
        suppressed++;
        if (!flushTimer) flushTimer = timers.setTimeout(flush, Math.max(0, minuteStart + THROTTLE_MINUTE_MS - t));
        return false;
      }
      loggedThisMinute++;
      return true;
    },
  };
}

// Origin and path identify a clip; signed CDN links carry a query that
// Chromium's canonicalizer and WHATWG URL can spell differently.
function downloadIdentity(value) {
  const u = parseUrl(value);
  return u ? `${u.origin}${u.pathname}` : null;
}

// Downloads the dashboard asked for (download-clip), so the session's
// will-download can let exactly those through and cancel everything else.
function createDownloadAllowlist({ ttlMs = 60 * 1000, maxEntries = 20, now = Date.now } = {}) {
  const pending = [];
  const prune = () => {
    const t = now();
    for (let i = pending.length - 1; i >= 0; i--) {
      if (t - pending[i].at > ttlMs) pending.splice(i, 1);
    }
    while (pending.length > maxEntries) pending.shift();
  };
  return {
    expect(url, filename) {
      const id = downloadIdentity(url);
      if (!id) return false;
      pending.push({ id, filename, at: now() });
      prune();
      return true;
    },
    // `urlChain` is item.getURLChain(): the requested URL first, then redirects.
    take(urlChain) {
      prune();
      const ids = (Array.isArray(urlChain) ? urlChain : [urlChain]).map(downloadIdentity).filter(Boolean);
      const i = pending.findIndex(p => ids.includes(p.id));
      if (i === -1) return null;
      const [hit] = pending.splice(i, 1);
      return hit.filename;
    },
  };
}

module.exports = {
  STREAM_PARTITION,
  isWebUrl,
  isPlatformUrl,
  isOAuthPopupUrl,
  isLoginPopupUrl,
  isUserGestureInput,
  isAllowedTopLevelUrl,
  isAllowedFrameUrl,
  mayOpenExternally,
  sanitizeWebviewAttach,
  isBlockedStreamLoad,
  isPermissionAllowed,
  isTrustedDashboardSender,
  createExternalOpenGate,
  createLogThrottle,
  createDownloadAllowlist,
};
