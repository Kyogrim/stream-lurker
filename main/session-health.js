// Whether the platform sessions in the cookie jar still work, and how much a
// signed-out answer has to show before it ends an account. No Electron: what
// it reads is passed in. Tested in test/main-session-health.test.js, and wired
// into main.js against simulated days in test/main-session-wiring.test.js.
//
// The browser extension's re-sync is the only way in for most users (Google
// and Twitch refuse in-app sign-ins), so a false "expired" costs as much as a
// missed one. One rule for every platform: the session itself is asked, only
// a clear "no" counts, and it takes two of them. Anything else (a page that
// did not load, a proxy's 403, a 5xx) changes nothing.

// Two pages loaded back to back are one answer: a health check and a re-sync
// often look at the same moment, and a short outage covers both.
const VERDICT_GAP_MS = 10 * 60 * 1000;

// How long a missing cookie is given to turn up. An import removes a
// platform's cookies before it writes the new ones, which takes well under a
// second.
const JAR_SETTLE_MS = 5000;

// Counts signed-out verdicts about one platform's account.
function createExpiryJudge({ now = Date.now, gapMs = VERDICT_GAP_MS } = {}) {
  let first = null; // the verdict waiting for a second one: { at, key }
  return {
    get suspect() { return first !== null; },
    reset() { first = null; },
    // The platform accepted the session. True when that cleared a verdict.
    signedIn() {
      const cleared = first !== null;
      first = null;
      return cleared;
    },
    // True when this verdict ends the account. key: the session it is about,
    // when that is known (a Twitch token), so that two different tokens each
    // rejected once are not one session rejected twice. certain: something
    // else already saw the session refused, so this is the second sign.
    signedOut({ key = '', certain = false } = {}) {
      if (certain) { first = null; return true; }
      const at = now();
      // at < first.at: the clock was set back, so the wait starts over.
      if (!first || at < first.at || (key && first.key && key !== first.key)) {
        first = { at, key };
        return false;
      }
      if (at - first.at < gapMs) return false;
      first = null;
      return true;
    },
  };
}

// What a page's verdict on a background re-sync's cookies does to the account:
//   'keep'          save it (or connect it) as an accepted import does
//   'expire'        the second signed-out verdict: end the account
//   'disconnected'  none is stored, and these cookies do not bring one back
// expired: YouTube ended this account before. 'unknown' then leaves it ended,
// or a dead session would come back, and expire and notify again, every time
// one page load failed.
function resyncOutcome({ state, stored, expired = false, judge }) {
  if (state === 'live') {
    judge.signedIn();
    return 'keep';
  }
  if (state === 'signed-out') {
    if (!stored) return 'disconnected';
    return judge.signedOut() ? 'expire' : 'keep';
  }
  return !stored && expired ? 'disconnected' : 'keep';
}

// What a loaded kick.com page says about the session_token it was given.
// found: resolveKickUser's { name, source } or null. Kick's own page deletes a
// token its API refuses, within a second, which is the clear "no". An API
// answer without a user is not one: a missing XSRF header gives the same.
function kickSessionState(found, tokenLeft) {
  if (found && found.source === 'api') return 'live';
  return tokenLeft ? 'unknown' : 'signed-out';
}

// The value read() finds, looked for again after JAR_SETTLE_MS when there is
// none, so a cookie an import is replacing at this moment is not taken for a
// deleted one.
async function readSettled(read, pause) {
  const found = await read();
  if (found) return found;
  await pause(JAR_SETTLE_MS);
  return read();
}

// One look at the stored Twitch session:
//   { state: 'live', login }
//   { state: 'signed-out', key, why }
//   { state: 'unknown', why }
// readToken(): the auth-token in the jar, '' for none. askTwitch(token):
// resolveTwitchUser's result. Only a 401 is a rejection here. A made-up token
// gets one; the resolver's 'rejected' also covers 403 and a 200 without a
// user, which a proxy or a Twitch hiccup produces for a token that is fine. A
// token that is gone counts too: Twitch's page deletes a dead one itself.
async function lookAtTwitchSession({ readToken, askTwitch, pause }) {
  const token = await readSettled(readToken, pause);
  if (!token) return { state: 'signed-out', key: '', why: 'the app no longer holds its sign-in cookie' };
  const answer = await askTwitch(token);
  if (answer.reason === 'ok') return { state: 'live', login: answer.login };
  if (answer.status !== 401) return { state: 'unknown', why: 'Twitch could not be asked' };
  // Not blamed on a token the extension replaced while Twitch was asked.
  const current = await readSettled(readToken, pause);
  if (current && current !== token) return { state: 'unknown', why: 'the session was replaced meanwhile' };
  return { state: 'signed-out', key: token, why: 'Twitch rejected it' };
}

module.exports = {
  VERDICT_GAP_MS,
  JAR_SETTLE_MS,
  createExpiryJudge,
  resyncOutcome,
  kickSessionState,
  readSettled,
  lookAtTwitchSession,
};
