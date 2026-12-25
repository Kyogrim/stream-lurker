// Whether a cell's player is really playing, and what to do when it is not.
//
// Why: a player can die without the page dying. Twitch gives up a few seconds
// into a network drop (Error #2000) and never retries, Kick stops with
// "Unable to reconnect automatically", and either can freeze with no message
// at all. No webview event fires for any of that, so such a cell sat dead for
// the rest of the broadcast while main kept crediting its minutes.
//
// multi-lurk.js probes every cell on a timer (playbackProbeScript in
// inject.js) and feeds each answer through watchPlayback;
// main/popout-watch.js does the same for every pop-out window. Pure: it keeps
// no state of its own and returns the next one, so every rule here runs under
// plain Node in test/renderer-playback-watch.test.js.
//
// Whatever cannot be told apart from normal playback is left alone. A reload
// costs the viewer a pre-roll ad, and a lost minute of watch time cannot be
// given back.

// What a cell can be reported as. main/playback-credit.js keeps the same list
// (it cannot import this one) and a test holds the two together. 'starting' is
// "not decided yet"; 'unknown' is never reported.
export const PLAYBACK_STATES = ['starting', 'login', 'playing', 'prompt', 'error', 'blocked', 'user-paused', 'held', 'stalled', 'ended'];

// How often every player is looked at. Never the length of an ad: at 15 s, ten
// 15 s ads in a row were each looked at in the same place, so currentTime
// seemed to stand still and a healthy stream was loaded again in its break.
export const PLAYBACK_POLL_MS = 13 * 1000;

// For the log line that goes with a reload.
export const RELOAD_REASON = {
  error: 'the player stopped with an error',
  stalled: 'the player has stopped moving',
  ended: 'the player says the stream is over',
  login: 'Twitch is showing its login page',
};

// Playing means currentTime moved, never that frames were decoded: a ghosted
// or background cell decodes none (videoHeight goes stale too) while its
// currentTime still advances a second per second. Either direction, because an
// ad starting or ending moves it back to 0.
const MOVED_S = 0.5;
// Longer than this between two looks and the PC slept, or the dashboard was
// frozen: the player gets a fresh start instead of a verdict on the gap.
const GAP_MS = 60 * 1000;
// An error screen has to stand this long. Kick's player reconnected by itself
// within 9 s of a drop.
const ERROR_MS = 30 * 1000;
// A player that stopped without saying why. YouTube needed 87 s to come back
// by itself after an outage.
const STALL_MS = 120 * 1000;
// A sign-in passes through id.twitch.tv in a second or so. This long on it
// means Twitch wants a login before it shows the channel.
export const LOGIN_MS = 10 * 1000;
// If Twitch insists on a login for a channel, asking again more often than
// this is only traffic.
const LOGIN_RELOAD_MS = 10 * 60 * 1000;
const PROMPT_SAMPLES = 2;

// The wait before reload 1, 2, 3 and every later one, since the one before.
// Slow on purpose: a stream that cannot play on this PC must not cost a page
// load every few minutes for days. This much healthy playback earns a fresh
// budget; a page that plays for a moment after each reload does not.
export const RELOAD_WAITS_MS = [0, 2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000];
const HEALTHY_MS = 10 * 60 * 1000;

function freshState() {
  return {
    lookedAt: null,      // the last look, answered or not
    doc: null,           // which document the times below belong to
    times: null,         // currentTime of every <video> at the last answer
    seenPlaying: false,  // this document has played
    pausedInView: false, // and was then seen paused while the user could see it
    cutOff: false,       // and Chromium stopped it once it was out of sight
    errorSince: null,
    stuckSince: null,
    promptSamples: 0,
    needsClick: false,
    // The last dead state, until the player shows otherwise. A reloaded page
    // says nothing for a while; without this a dead stream would earn a few
    // more minutes after every reload.
    dead: null,
    healthySince: null,
    reloads: 0,
    reloadedAt: null,
    loginReloadAt: null,
    askedDoc: null,      // the document that was loaded again because they pressed Play
  };
}

// What every "not enough to go on" answer does to the counters.
function resetCounters(st) {
  st.errorSince = null;
  st.stuckSince = null;
  st.promptSamples = 0;
}

function mayReload(st, now) {
  if (!st.reloads) return true;
  return now - st.reloadedAt >= RELOAD_WAITS_MS[Math.min(st.reloads, RELOAD_WAITS_MS.length - 1)];
}

// Whether the player in this answer stands still because the user stopped it.
// Only the click tells (`byHand`, noted by noteUserScript in inject.js). A pause
// puts Twitch and Kick back to 0 with nothing buffered (readyState 1), and so
// does a quality switch that never finished; one that ran dry stops itself where
// it was, and Kick's player never says which. Without a click it is a dead
// player, or one the page stopped, and a lurked stream is to go on.
//
// Twitch and YouTube do say, and are believed: a Twitch player that stopped
// itself still calls itself 'playing'. And one whose media is gone (readyState
// 0) has died since, paused or not.
export function stoppedByHand(sample) {
  const v = sample && sample.main;
  return !!v && v.paused && v.byHand === true && v.rs >= 1 && !v.ended && !sample.ytError
    && (!sample.player || sample.player === 'paused');
}

// `obs` is one look at a cell:
//   now       Date.now()
//   down      its page crashed or failed to load; cell-recovery.js is on it
//   unknown   the page could not be asked (loading, no answer in time)
//   login     on Twitch's login page: { since, userThere }, else null
//   platform, onChannel (the page is the one this cell was opened for)
//   userThere the user is at work in this page: it has the keyboard focus
//   hidden    the user cannot see this cell right now
//   appMuted  the app itself silences the cell
//   offline   the PC knows it has no network
//   sample    playbackProbeScript's answer
//
// Returns { st, state, report, action, needsClick }:
//   state     one of PLAYBACK_STATES
//   report    the state to tell main, null when there is nothing to tell. Main
//             goes on what it last heard for 90 s, then credits again.
//   action    'reload' | 'play' | null
export function watchPlayback(prev, obs) {
  const { now } = obs;
  const st = prev ? { ...prev } : freshState();
  if (st.lookedAt !== null && now - st.lookedAt > GAP_MS) {
    resetCounters(st);
    st.times = null;
    st.dead = null;
    st.healthySince = null;
  }
  st.lookedAt = now;

  const answer = (state, { action = null, report = state } = {}) => ({ st, state, report, action, needsClick: st.needsClick });
  const dead = (state, options) => {
    st.dead = state;
    st.healthySince = null;
    return answer(state, options);
  };
  // Not playing, but not for long enough (or not clearly enough) to say so.
  const undecided = (state, options = {}) => answer(state, { ...options, report: st.dead || state });
  const reloadIfAllowed = () => {
    if (obs.offline || !mayReload(st, now)) return null;
    st.reloads += 1;
    st.reloadedAt = now;
    resetCounters(st);
    return 'reload';
  };

  if (obs.unknown) {
    resetCounters(st);
    return answer('unknown', { report: null });
  }

  // Not credited while it lasts: a cell whose page cannot load stays open and
  // keeps trying, and scans may well see the channel live all the while.
  if (obs.down) {
    resetCounters(st);
    return dead('error');
  }

  if (obs.login) {
    resetCounters(st);
    if (now - obs.login.since < LOGIN_MS || obs.login.userThere) return answer('unknown', { report: null });
    const due = !obs.offline && (st.loginReloadAt === null || now - st.loginReloadAt >= LOGIN_RELOAD_MS);
    if (due) st.loginReloadAt = now;
    return dead('login', { action: due ? 'reload' : null });
  }

  const s = obs.sample;
  if (s.doc !== st.doc) {
    st.doc = s.doc;
    st.times = null;
    st.seenPlaying = false;
    st.pausedInView = false;
    st.cutOff = false;
    resetCounters(st);
  }

  st.promptSamples = s.prompt ? st.promptSamples + 1 : 0;
  if (!s.prompt) st.needsClick = false;
  else if (st.promptSamples >= PROMPT_SAMPLES) st.needsClick = true;

  const before = st.times;
  st.times = s.videos.map(v => v.t);
  // Any video, not just the main one: Kick plays its ads in separate elements.
  const moved = !!before && st.times.some((t, i) => before[i] !== undefined && Math.abs(t - before[i]) >= MOVED_S);
  if (moved) {
    st.errorSince = null;
    st.stuckSince = null;
    st.seenPlaying = true;
    st.pausedInView = false;
    st.cutOff = false;
    st.dead = null;
    if (st.healthySince === null) st.healthySince = now;
    else if (now - st.healthySince >= HEALTHY_MS) st.reloads = 0;
    return answer('playing');
  }

  // Ten healthy minutes in a row, or a page that plays for a moment after each
  // reload would earn its budget back.
  st.healthySince = null;

  // Never reloaded: the prompt comes straight back, and a Twitch stream that
  // was playing behind one came back paused at 0. Never clicked either; the
  // answer is the user's to give.
  if (s.prompt) {
    st.errorSince = null;
    st.stuckSince = null;
    return st.promptSamples >= PROMPT_SAMPLES ? dead('prompt') : undecided('starting');
  }

  // The user opened another page in this cell (their settings, another channel)
  // and is still in it. Loading the channel now would take it away from them,
  // with whatever they had typed. One they stopped the player on is known to be
  // standing still, and is left alone as well (below).
  if (!obs.onChannel && obs.userThere && !stoppedByHand(s)) {
    st.errorSince = null;
    st.stuckSince = null;
    return answer('unknown', { report: null });
  }

  const v = s.main;
  // Kick has no error element to look for, and a player with no media at all
  // is also what a page still loading looks like, so it has to have played.
  const failed = (s.gate && (!v || v.rs === 0)) || s.ytError
    || (obs.platform === 'kick' && st.seenPlaying && !!v && v.rs === 0);
  if (failed) {
    if (st.errorSince === null) st.errorSince = now;
    if (now - st.errorSince < ERROR_MS) return undecided('starting');
    return dead('error', { action: reloadIfAllowed() });
  }
  st.errorSince = null;

  // Off the channel's own page with nothing ever played: the user is browsing,
  // or answering a consent page. A cell that followed a raid did play, so it
  // is still looked after.
  if (!st.seenPlaying && !obs.onChannel) {
    st.stuckSince = null;
    return answer('unknown', { report: null });
  }

  // Asked before anything below: in the tray the rest would take a pause the
  // user made just before for Chromium's, start the player again and take the
  // page's mute off for it.
  if (stoppedByHand(s)) {
    st.seenPlaying = true; // only a video that was playing can be paused
    st.stuckSince = null;
    st.dead = null;
    return answer('user-paused');
  }

  // They pressed Play and are waiting for it. Neither Twitch nor Kick starts a
  // page in the tray, so it is loaded again, and not after two minutes. Outside
  // the budget, or the third pause of an evening would last ten minutes: the new
  // page knows nothing of that key, so each press is worth one load.
  if (s.playAsked) {
    if (obs.offline || st.askedDoc === s.doc) return dead('stalled', { action: reloadIfAllowed() });
    st.askedDoc = s.doc;
    resetCounters(st);
    return dead('stalled', { action: 'reload' });
  }

  if (st.stuckSince === null) st.stuckSince = now;
  const stuckFor = now - st.stuckSince;

  if (v && !v.ended && s.player !== 'ended') {
    // Chromium will not start a muted video in a page nobody can see, and
    // starts it the moment the page is shown. With the app silencing the page
    // anyway, the video's own mute can come off. Left alone at first: the page
    // may be about to start it by itself.
    // It waits for good only when it is just the user's own mute in the way:
    // media ready, in a page that is not hidden. A page loaded while the window
    // was in the tray never even fetches the stream (readyState stays 0), and
    // that one is started by loading it again (see loadAgain in multi-lurk.js).
    const startsWhenShown = !obs.appMuted && !s.pageHidden && v.rs >= 1;
    if (obs.hidden && v.paused && v.t < MOVED_S && !st.seenPlaying && (startsWhenShown || stuckFor < STALL_MS)) {
      return undecided('blocked', { action: obs.appMuted && before ? 'play' : null });
    }

    // Chromium also stops a muted video that was already playing, when its page
    // goes out of sight (keepMutedPlayingScript in inject.js is there to
    // prevent it). One seen standing still before that was not stopped by it.
    // Remembered, because starting it takes the mute off, and the mute is what
    // gives this away.
    if (v.paused && st.seenPlaying) {
      if (!obs.hidden && !st.cutOff) st.pausedInView = true;
      else if (obs.hidden && v.muted && !st.pausedInView) st.cutOff = true;
    }
    if (v.paused && st.cutOff) {
      if (obs.hidden && !obs.appMuted) {
        st.stuckSince = null;
        return undecided('held');
      }
      if (stuckFor < STALL_MS) return undecided('blocked', { action: obs.hidden ? 'play' : null });
      return dead('stalled', { action: reloadIfAllowed() });
    }

    // Chromium's own pause of a page nobody is looking at: it has media ready
    // and goes on when it is shown.
    if (obs.hidden && v.paused && v.rs >= 3 && v.ahead >= 2) {
      st.stuckSince = null;
      st.dead = null;
      return answer('held');
    }
  }

  if (stuckFor < STALL_MS) return undecided('starting');
  const ended = !!v && (v.ended || s.player === 'ended');
  return dead(ended ? 'ended' : 'stalled', { action: reloadIfAllowed() });
}
