// What the app counts as a signed-in account, and the bookkeeping that keeps a
// slow background check from undoing what the user did meanwhile. Pure, tested
// in test/main-account-state.test.js.

const crypto = require('crypto');

const PLACEHOLDER_NAMES = { twitch: 'Twitch User', kick: 'Kick User', youtube: 'YouTube User', rumble: 'Rumble User' };

function placeholderName(platform) {
  const p = String(platform || '').toLowerCase();
  return PLACEHOLDER_NAMES[p] || `${p.charAt(0).toUpperCase()}${p.slice(1)} User`;
}

// A stored name that carries no information, so it's worth replacing.
// Exactly the names the app writes as placeholders. Not a pattern: YouTube
// stores display names, and "Gaming User" is somebody's real account.
// test/main-account-state.test.js checks every platform main.js signs in or
// out has an entry, so no placeholder is ever written that this misses.
const PLACEHOLDER_SET = new Set(Object.values(PLACEHOLDER_NAMES).map(n => n.toLowerCase()));
function isPlaceholderName(name) {
  return !name || PLACEHOLDER_SET.has(String(name).trim().toLowerCase());
}

// Whether two names are the same account: YouTube shows a handle with or
// without its @, and a name differing only in case is the same login. Used to
// notice a different account, so it must not see a change where there is none.
function sameAccountName(a, b) {
  const norm = (s) => String(s == null ? '' : s).trim().replace(/^@/, '').toLowerCase();
  return norm(a) === norm(b);
}

// Kick signs in with session_token (its frontend replays it as a bearer).
// kick_session is Laravel's per-visitor cookie: every logged-out visitor, and
// every Kick stream cell, gets one. Matching on the substring "session" also
// hits that, and the staff-only impersonate_session_token.
function kickTokenIn(cookies) {
  const cookie = (cookies || []).find(c => c && c.name === 'session_token' && typeof c.value === 'string' && c.value.length > 0);
  return cookie ? cookie.value : '';
}

function hasKickSessionToken(cookies) {
  return kickTokenIn(cookies) !== '';
}

// The Google sign-in identifiers that only change on a new sign-in. The
// __Secure-*PSIDTS / *PSIDCC cookies rotate on their own every few minutes,
// so a fingerprint that included them would never match twice.
const YOUTUBE_STABLE_AUTH_COOKIE = /^(SID|HSID|SSID|APISID|SAPISID|__Secure-[13]PSID|__Secure-[13]PAPISID)$/;

// Identifies one set of Google session cookies without storing them: a short
// hash, recorded when YouTube confirms that set is signed out. That it was
// recorded at all is what counts afterwards: YouTube's page deletes half of a
// session it refuses, so the same dead one hashes differently once a re-sync
// has written it again. null when there is nothing to fingerprint.
function youtubeAuthFingerprint(cookies) {
  const parts = new Set();
  for (const c of cookies || []) {
    if (!c || !YOUTUBE_STABLE_AUTH_COOKIE.test(String(c.name || ''))) continue;
    const host = String(c.domain || '').replace(/^\./, '').toLowerCase();
    parts.add(`${host}|${c.name}=${c.value}`);
  }
  if (!parts.size) return null;
  return crypto.createHash('sha256').update([...parts].sort().join('\n')).digest('hex').slice(0, 32);
}

// Whether the Google session in the jar is a sign-in made in the login
// window: the stable identifiers must differ from those present when the
// window opened (a session already in the jar is not a new sign-in) and from
// the set YouTube already reported signed out (the dead session the expiry
// marker describes would otherwise "sign in" on the first poll).
function isNewYouTubeSignIn(fingerprint, { atOpen = null, expired = null } = {}) {
  return !!fingerprint && fingerprint !== atOpen && fingerprint !== expired;
}

// Where the YouTube probe read the account name. Only these two identify the
// account reliably: the page's own config, and the handle the account menu
// renders. The menu's display-name element and the avatar's alt text are
// good enough to replace a placeholder, never to rename a real account.
const YOUTUBE_TRUSTED_NAME_SOURCES = new Set(['ytcfg', 'channel-handle']);

const isHandle = (name) => String(name == null ? '' : name).trim().startsWith('@');

// Whether a background YouTube probe that found the session live may replace
// the stored account name. A placeholder takes any name. A real name changes
// only for a name from a trusted source, never from a handle to a display name
// (ytcfg gives CHANNEL_HANDLE on one load and USER_NAME on the next, for the
// same account), and only once two probes in a row report the same new name.
// Returns { rename, pending }: pending is the name the next probe must repeat.
// The cost: an account swapped for one with no channel (no handle) keeps
// showing the old handle until it is reconnected.
function youtubeRenameDecision({ stored, name, source, pending = null } = {}) {
  if (!name || !String(name).trim()) return { rename: false, pending: null };
  if (isPlaceholderName(stored)) return { rename: true, pending: null };
  if (sameAccountName(name, stored)) return { rename: false, pending: null };
  if (!YOUTUBE_TRUSTED_NAME_SOURCES.has(source)) return { rename: false, pending: null };
  if (isHandle(stored) && !isHandle(name)) return { rename: false, pending: null };
  if (pending && sameAccountName(pending, name)) return { rename: true, pending: null };
  return { rename: false, pending: name };
}

// Per-platform write counters. Every path that signs an account in or out
// bumps it; a background check snapshots it before its slow await and drops
// its result if anything moved meanwhile. The name comparison catches writers
// that change a name without bumping: get-twitch-follows, and the background
// lookups that name an account (the YouTube health check's rename, the Kick
// placeholder lookup, validateSavedSessions' Twitch recovery).
function createAccountEpochs() {
  const epochs = new Map();
  const current = (p) => epochs.get(p) || 0;
  return {
    bump(platform) { epochs.set(platform, current(platform) + 1); },
    current,
    snapshot(platform, accounts) {
      return { platform, epoch: current(platform), name: accounts ? accounts[platform] : undefined };
    },
    isCurrent(snap, accounts) {
      if (!snap || current(snap.platform) !== snap.epoch) return false;
      const now = accounts ? accounts[snap.platform] : undefined;
      return now === snap.name;
    },
  };
}

// Counts, per platform, the moments a running import lost its right to go on: a
// sign-out, a login made in the app, a sign-in by hand taking the platform over.
// The receiver checks what is switched off when a request arrives, but an import
// then awaits Twitch's account check, a probe page and every cookie write, and a
// Sign Out clicked meanwhile used to be undone by the import finishing (F53). An
// import takes a ticket first and asks valid() before it writes, before every
// cookie it removes or sets, and again before it saves the account. Only an
// automatic one can be blocked: a click or a paste is the user deciding, and is
// stopped by what they do after it, never by what was switched off before.
// claim(): this import takes the platform over, so every other one running for
// it ends and it goes on.
function createSyncTickets() {
  const counts = new Map();
  const current = (p) => counts.get(p) || 0;
  return {
    bump(platform) { counts.set(platform, current(platform) + 1); },
    take(platform, { auto, isBlocked }) {
      let at = current(platform);
      // Once false, false for good. An import that stopped part way through
      // its cookie writes must go on to undo; if the block that stopped it
      // had lifted by its next check (a paste that failed), it would save
      // the account over half a session.
      let lost = false;
      return {
        valid: () => {
          if (!lost && ((auto && isBlocked(platform)) || current(platform) !== at)) lost = true;
          return !lost;
        },
        claim: () => {
          at = current(platform) + 1;
          counts.set(platform, at);
        },
      };
    },
  };
}

// Longer than a sign-in by hand can take: two pages of 45 s (hidden-page.js)
// and the cookie writes around them.
const MANUAL_IMPORT_MAX_MS = 3 * 60 * 1000;
// Counted in steps, so a PC that sleeps through one of them uses up that step
// only, not the time a check still needs after it wakes.
const MANUAL_IMPORT_STEP_MS = 15 * 1000;
const defaultTimers = { setTimeout, clearTimeout };

// One sign-in by hand at a time per platform: a Connect click in the extension
// or a paste. It tries its cookies in the jar and puts the previous ones back
// when the platform refuses them, so a second one that started meanwhile took
// the first one's cookies for the previous session and restored those, or had
// its own wiped by the first one's restore. The extension's popup closes as soon
// as it loses focus while the import goes on here, so a second click is easy.
// begin() gives the hold, or null while another one runs. Between claim() and
// end() the jar holds cookies on trial (onTrial): re-syncs stay out and health
// checks do not judge the account by them. An import that never ends (Chromium
// drops a cookie call for good when its network service crashes) lets go after
// MANUAL_IMPORT_MAX_MS, and onAbandoned(platform) takes its right to write away.
function createManualImports({
  onAbandoned = () => {}, timers = defaultTimers, maxMs = MANUAL_IMPORT_MAX_MS, stepMs = MANUAL_IMPORT_STEP_MS,
} = {}) {
  const running = new Map(); // platform -> its hold
  const onTrial = (platform) => running.has(platform) && running.get(platform).claimed;
  return {
    begin(platform) {
      if (running.has(platform)) return null;
      let left = maxMs;
      let timer = null;
      const hold = {
        claimed: false,
        claim() { hold.claimed = true; },
        get current() { return running.get(platform) === hold; },
        end() {
          timers.clearTimeout(timer);
          if (hold.current) running.delete(platform);
        },
      };
      const step = () => {
        left -= stepMs;
        if (left > 0) { timer = timers.setTimeout(step, stepMs); return; }
        hold.end();
        onAbandoned(platform);
      };
      running.set(platform, hold);
      timer = timers.setTimeout(step, stepMs);
      return hold;
    },
    onTrial,
    running: (platform) => running.has(platform),
    // Whether an import other than `hold`'s now has its cookies in the jar.
    takenFrom: (platform, hold) => onTrial(platform) && running.get(platform) !== hold,
  };
}

// Which config keys a dashboard save may carry (and so which main keeps, the
// expiry marker included) is decided in config-boundary.js.

module.exports = {
  PLACEHOLDER_NAMES,
  placeholderName,
  isPlaceholderName,
  sameAccountName,
  kickTokenIn,
  hasKickSessionToken,
  youtubeAuthFingerprint,
  isNewYouTubeSignIn,
  youtubeRenameDecision,
  createAccountEpochs,
  createSyncTickets,
  MANUAL_IMPORT_MAX_MS,
  createManualImports,
};
