// The playback watch's rules (src/playback-watch.js): one case per state, built
// from samples measured in the real app, and the reload budget over simulated
// hours. The wiring is in renderer-cell-lifecycle.test.js, the page script in
// page-playback-probe.test.js.
// Run: node --test test/renderer-playback-watch.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PLAYBACK_STATES: MAIN_STATES, FRESH_MS, createPlaybackCredit } = require('../main/playback-credit');

const T0 = 1_780_000_000_000;
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const POLL = 13 * SEC;
// The first look at or after `ms`.
const lookAfter = ms => Math.ceil(ms / POLL) * POLL;

let watchPlayback, stoppedByHand, PLAYBACK_STATES, RELOAD_WAITS_MS, LOGIN_MS, PLAYBACK_POLL_MS, RELOAD_REASON;
test.before(async () => {
  ({ watchPlayback, stoppedByHand, PLAYBACK_STATES, RELOAD_WAITS_MS, LOGIN_MS, PLAYBACK_POLL_MS, RELOAD_REASON } = await import('../src/playback-watch.js'));
});

// What playbackProbeScript returns, for one <video>. `byHand` is false once the
// video has started, and true from the user's pause until it starts again.
function sample(video, extra = {}) {
  const v = video && { t: 0, rs: 4, paused: false, ended: false, muted: false, ahead: 3, byHand: false, ...video };
  return {
    doc: 1, pageHidden: false, focused: false, idleMs: 0, movedByHand: false, videos: v ? [v] : [], main: v || null,
    player: null, gate: false, prompt: false, ytError: false, ...extra,
  };
}

// Players that stand still, as the real app showed them on 2026-12-25 (Electron
// 44, signed out; a click on the player's own button, and a network that went
// silent without closing a connection). A pause and a player that died can agree
// in everything but the click.
const STANDING = {
  byHand: {
    twitch: sample({ t: 0, rs: 1, paused: true, ahead: 0, byHand: true }, { player: 'paused' }),
    'twitch, in an ad': sample({ t: 46.31, rs: 4, paused: true, ahead: 3.92, byHand: true }, { player: 'paused' }),
    kick: sample({ t: 0, rs: 1, paused: true, ahead: 0, byHand: true }),
    'kick, behind live': sample({ t: 5764.78, rs: 4, paused: true, ahead: 35.87, byHand: true }),
    youtube: sample({ t: 46817.42, rs: 4, paused: true, ahead: 12, byHand: true }, { player: 'paused' }),
  },
  ranDry: {
    twitch: sample({ t: 43.95, rs: 2, paused: true, ahead: 0.02 }, { player: 'playing' }),
    kick: sample({ t: 38.5, rs: 2, paused: true, ahead: 0.04 }),
    'kick, behind live': sample({ t: 5400.75, rs: 4, paused: true, ahead: 0.05 }),
  },
  // Emptied by a quality switch, and never filled again: frames stay counted,
  // so those do not tell it from a pause either.
  midSwitch: {
    twitch: sample({ t: 0, rs: 1, paused: true, ahead: 0 }, { player: 'playing' }),
    kick: sample({ t: 0, rs: 1, paused: true, ahead: 0 }),
  },
  // Refused by Chromium: muted, out of sight, 4 frames shown.
  refused: { kick: sample({ t: 0, rs: 1, paused: true, muted: true, ahead: 0 }) },
};
const platformOf = what => what.split(',')[0];

// A cell under watch: look() is one poll, `looks` everything it answered.
function watched(platform = 'twitch', base = {}) {
  let st = null;
  let now = T0;
  const looks = [];
  const look = (s, obs = {}) => {
    const r = watchPlayback(st, {
      now, down: false, unknown: false, login: null, platform, onChannel: true,
      hidden: false, appMuted: true, offline: false, sample: s, ...base, ...obs,
    });
    st = r.st;
    looks.push({ at: now, ...r });
    now += POLL;
    return r;
  };
  return {
    look, looks,
    get now() { return now; },
    skip(ms) { now += ms; },
    // Plays for `ms` from currentTime `from`.
    play(ms, { from = 100, ...extra } = {}, obs) {
      let r;
      for (let i = 0; i * POLL <= ms; i++) r = look(sample({ t: from + i * 15 }, { player: 'playing', ...extra }), obs);
      return r;
    },
    // The same answer for `ms`; returns the states and actions seen.
    hold(ms, s, obs) {
      const first = looks.length;
      for (let i = 0; i * POLL < ms; i++) look(s, obs);
      return looks.slice(first);
    },
    actions: () => looks.filter(l => l.action).map(l => l.action),
    reloads: () => looks.filter(l => l.action === 'reload').map(l => l.at - T0),
  };
}

const GATE = { gate: true, player: 'playing' };
const deadTwitch = () => sample({ t: 0, rs: 0, paused: true, ahead: 0 }, GATE);

test('the list of states is the one main accepts', () => {
  assert.deepEqual(PLAYBACK_STATES, MAIN_STATES);
});

test('these tests look as often as the app does, and every reload has a reason to log', () => {
  assert.equal(PLAYBACK_POLL_MS, POLL);
  // Main goes on a report for 90 s: a few may be missed.
  assert.ok(FRESH_MS >= 5 * PLAYBACK_POLL_MS);
  assert.deepEqual(Object.keys(RELOAD_REASON).sort(), ['ended', 'error', 'login', 'stalled']);
});

test('playing: currentTime moving is enough, with no frames to show for it', () => {
  const c = watched();
  c.look(sample({ t: 100 }));
  assert.equal(c.look(sample({ t: 115 })).state, 'playing');
  // Barely alive still counts; not moving does not.
  assert.equal(c.look(sample({ t: 115.5 })).state, 'playing');
  assert.equal(c.look(sample({ t: 115.6 })).state, 'starting');
});

test('playing: an ad that jumps currentTime back to 0 is playback', () => {
  const c = watched();
  c.play(MIN, { from: 500 });
  assert.equal(c.look(sample({ t: 2 }, { player: 'playing' })).state, 'playing');
  // Kick plays ads in another element while the stream's own stands still.
  const k = watched('kick');
  const ad = t => ({ ...sample({ t: 50 }), videos: [{ t: 50 }, { t }] });
  k.look(ad(1));
  assert.equal(k.look(ad(16)).state, 'playing');
});

test('finding 1: Twitch\'s error screen is reloaded after 30 s, once', () => {
  const c = watched();
  c.play(MIN);
  const seen = c.hold(90 * SEC, deadTwitch());
  // The first look at it is a jump back to 0, which reads as movement.
  assert.deepEqual(seen.map(l => [l.state, l.action]), [
    ['playing', null], ['starting', null], ['starting', null], ['starting', null], ['error', 'reload'], ['starting', null], ['starting', null],
  ]);
  assert.deepEqual(seen.map(l => l.report).slice(4), ['error', 'error', 'error'], 'still dead to main while it starts over');
});

test('finding 1: a freeze with the player still saying "playing" is reloaded after 2 minutes', () => {
  // Measured: readyState 4, paused, 0.05 s buffered, no error screen.
  const c = watched();
  c.play(MIN, { from: 0 });
  const frozen = sample({ t: 46.2, rs: 4, paused: true, ahead: 0.05 }, { player: 'playing' });
  c.look(frozen);
  const seen = c.hold(3 * MIN, frozen);
  const at = seen.findIndex(l => l.action === 'reload');
  assert.equal(seen[at].state, 'stalled');
  assert.equal(at * POLL, lookAfter(2 * MIN));
  assert.equal(seen.filter(l => l.action).length, 1);
});

test('finding 1: a pre-roll that froze before anything played is reloaded', () => {
  const c = watched();
  const seen = c.hold(3 * MIN, sample({ t: 0, rs: 1, paused: true, ahead: 0 }, { player: 'playing' }));
  assert.deepEqual(seen.filter(l => l.action).map(l => l.state), ['stalled']);
});

test('finding 1: Kick with its media gone after playing is an error; before playing it may be loading', () => {
  const gone = sample({ t: 0, rs: 0, paused: true, ahead: 0 });
  const played = watched('kick');
  played.play(MIN, { player: null });
  assert.deepEqual(played.hold(MIN, gone).filter(l => l.action).map(l => l.state), ['error']);
  const fresh = watched('kick');
  assert.deepEqual(fresh.hold(MIN, gone).filter(l => l.action), []);
  assert.deepEqual(fresh.hold(2 * MIN, gone).filter(l => l.action).map(l => l.state), ['stalled']);
});

test('finding 1: a YouTube error, a page with no player, and a finished stream are all loaded again', () => {
  const err = watched('youtube');
  assert.deepEqual(err.hold(MIN, sample({ t: 9, rs: 1 }, { ytError: true })).filter(l => l.action).map(l => l.state), ['error']);
  const none = watched('twitch');
  assert.deepEqual(none.hold(3 * MIN, sample(null)).filter(l => l.action).map(l => l.state), ['stalled']);
  const over = watched('youtube');
  over.play(MIN);
  assert.deepEqual(over.hold(3 * MIN, sample({ t: 160, ended: true }, { player: 'ended' })).filter(l => l.action).map(l => l.state), ['ended']);
});

test('buffering shorter than 2 minutes is left alone (YouTube took 87 s to come back by itself)', () => {
  const c = watched('youtube');
  c.play(MIN);
  const seen = c.hold(105 * SEC, sample({ t: 160, rs: 2, ahead: 0 }, { player: 'buffering' }));
  assert.deepEqual(seen.filter(l => l.action), []);
  assert.equal(c.look(sample({ t: 175 }, { player: 'playing' })).state, 'playing');
});

test('a user\'s pause is left alone for hours on every platform', () => {
  for (const [what, s] of Object.entries(STANDING.byHand)) {
    const c = watched(platformOf(what));
    c.play(MIN);
    c.look(s); // back to 0 reads as movement once
    const seen = c.hold(3 * HOUR, s);
    assert.ok(seen.every(l => l.report === 'user-paused' && l.action === null), what);
  }
});

test('4-D1: a player that ran dry, or never came out of a quality switch, is nobody\'s pause', () => {
  for (const [what, s] of [...Object.entries(STANDING.ranDry), ...Object.entries(STANDING.midSwitch)]) {
    for (const obs of [{}, { hidden: true }, { appMuted: false }]) {
      const c = watched(platformOf(what), obs);
      c.play(MIN, { player: s.player });
      const seen = c.hold(3 * MIN, s);
      assert.deepEqual(seen.filter(l => l.action).map(l => [l.action, l.state]), [['reload', 'stalled']], `${what} ${JSON.stringify(obs)}`);
      assert.ok(seen.every(l => l.state !== 'user-paused'), what);
    }
  }
  // Then it loses its media, and Kick says so within 30 s.
  const c = watched('kick');
  c.play(MIN, { player: null });
  c.hold(80 * SEC, STANDING.ranDry.kick);
  const dead = c.hold(MIN, sample({ t: 0, rs: 0, paused: true, ahead: 0 }));
  assert.deepEqual(dead.filter(l => l.action).map(l => l.state), ['error']);
});

test('a pause is only a pause while the player has something to go on with', () => {
  // The network went away under a paused player: in the grid it is loaded again.
  for (const [platform, gone] of [
    ['twitch', sample({ t: 0, rs: 0, paused: true, ahead: 0, byHand: true }, { player: 'paused', gate: true })],
    ['kick', sample({ t: 0, rs: 0, paused: true, ahead: 0, byHand: true })],
    ['youtube', sample({ t: 46817.42, rs: 1, paused: true, ahead: 0, byHand: true }, { ytError: true })],
  ]) {
    // Never seen playing, so nothing but the pause says that it did.
    const c = watched(platform);
    c.hold(HOUR, STANDING.byHand[platform]);
    assert.deepEqual(c.hold(MIN, gone).filter(l => l.action).map(l => l.state), ['error'], platform);
    // And dead by the first look already.
    const d = watched(platform);
    assert.equal(d.hold(2.25 * MIN, gone).filter(l => l.action === 'reload').length, 1, platform);
  }
  // A quality switch the user picked, right after their click, and it never came
  // back: Twitch's player says that it is not a pause.
  const c = watched('twitch');
  c.play(MIN);
  const stuck = { ...STANDING.midSwitch.twitch, main: { ...STANDING.midSwitch.twitch.main, byHand: true } };
  assert.deepEqual(c.hold(3 * MIN, stuck).filter(l => l.action).map(l => l.state), ['stalled']);
});

test('stoppedByHand: the answers it goes by, one at a time', () => {
  const paused = STANDING.byHand.youtube;
  const but = (video, extra) => ({ ...paused, ...extra, main: { ...paused.main, ...video } });
  assert.equal(stoppedByHand(paused), true);
  for (const [what, s] of [
    ['no answer', null], ['no video', { ...paused, main: null }], ['going again', but({ paused: false })],
    ['nobody touched it', but({ byHand: false })], ['the page did not say', but({ byHand: null })],
    ['its media is gone', but({ rs: 0 })], ['over', but({ ended: true })], ['over, says the player', but({}, { player: 'ended' })],
    ['an error on it', but({}, { ytError: true })], ['the player says it plays', but({}, { player: 'playing' })],
  ]) assert.equal(stoppedByHand(s), false, what);
});

test('8-D5: a stream paused before two looks saw it move is the user\'s pause too', () => {
  // Opened, watched for a few seconds, paused: the first look finds it stopped,
  // on Twitch and Kick at 0 (4-D2). In the grid, and in the tray right after.
  for (const [what, s] of Object.entries(STANDING.byHand)) {
    for (const obs of [{}, { hidden: true }, { hidden: true, appMuted: false }, { appMuted: false }]) {
      const c = watched(platformOf(what), obs);
      const seen = c.hold(3 * HOUR, s);
      assert.ok(seen.every(l => l.state === 'user-paused' && l.action === null), `${what} ${JSON.stringify(obs)}`);
      // And in the tray afterwards.
      assert.ok(c.hold(HOUR, s, { hidden: true }).every(l => l.state === 'user-paused' && l.action === null), `${what}, tray`);
    }
  }
});

test('4-D4: paused just before the window went to the tray, with the page muted: nothing starts it or takes the mute off', () => {
  for (const [what, s] of Object.entries(STANDING.byHand)) {
    const muted = { ...s, main: { ...s.main, muted: true } };
    muted.videos = [muted.main];
    for (const appMuted of [true, false]) {
      const c = watched(platformOf(what), { appMuted });
      c.play(MIN, { player: s.player && 'playing' });
      // The next look finds it out of sight and stopped.
      c.look(muted, { hidden: true });
      const seen = c.hold(3 * HOUR, muted, { hidden: true });
      assert.ok(seen.every(l => l.report === 'user-paused' && l.action === null), `${what}, cell silent: ${appMuted}`);
    }
  }
});

test('Play pressed on a media key in the tray loads the stream again at once', () => {
  // As the pages stood after it (measured): neither site had started. The one in
  // an ad had media ready, which without the key waits until the page is seen.
  for (const [what, state] of [
    ['twitch', { t: 0, rs: 1, ahead: 0 }], ['twitch, in an ad', { t: 46.31, rs: 4, ahead: 3.92 }], ['kick', { t: 0, rs: 1, ahead: 0 }],
  ]) {
    for (const obs of [{ hidden: true, appMuted: false }, { hidden: true, appMuted: true }]) {
      for (const muted of [false, true]) {
        const w = watched(platformOf(what), obs);
        const player = platformOf(what) === 'twitch' ? 'paused' : null;
        w.play(5 * MIN, { muted });
        w.hold(10 * MIN, STANDING.byHand[what]);
        assert.equal(w.looks.at(-1).state, 'user-paused');
        const asked = sample({ ...state, muted, paused: true }, { player, pageHidden: true, playAsked: true });
        const r = w.look(asked);
        assert.deepEqual([r.state, r.report, r.action], ['stalled', 'stalled', 'reload'], what);
        // A load that never came about: not one more at every look.
        const loads = w.hold(HOUR, asked).filter(l => l.action === 'reload').length;
        assert.ok(loads <= 4, `${what}: ${loads} in an hour`);
      }
    }
  }
  const off = watched('kick', { hidden: true, appMuted: false });
  off.play(5 * MIN);
  const asked = sample({ t: 0, rs: 1, ahead: 0, paused: true }, { pageHidden: true, playAsked: true });
  const without = off.hold(5 * MIN, asked, { offline: true });
  assert.equal(without.at(-1).state, 'stalled');
  assert.ok(without.every(l => l.action === null), 'not without a network');
  assert.equal(off.look(asked).action, 'reload', 'once it is back');
});

test('every pause of an evening ends at Play, and none is paid for by a stream that dies later', () => {
  const w = watched('twitch', { hidden: true, appMuted: false });
  let doc = 1;
  w.play(5 * MIN, {}, {});
  for (let i = 0; i < 6; i++) {
    w.hold(2 * MIN, { ...STANDING.byHand.twitch, doc });
    const r = w.look(sample({ t: 0, rs: 1, ahead: 0, paused: true }, { doc, player: 'paused', pageHidden: true, playAsked: true }));
    assert.equal(r.action, 'reload', `pause ${i + 1}`);
    doc += 1;
    for (let k = 0; k < 8; k++) w.look(sample({ t: 20 + k * 13 }, { doc, player: 'playing' }));
  }
  const died = w.hold(3 * MIN, sample({ t: 60, rs: 0, paused: true, ahead: 0 }, { doc, gate: true, player: 'paused' }));
  assert.ok(died.some(l => l.action === 'reload'), 'the first reload of a dead player is still free');
});

test('8-D5: and what is not a pause is still brought back', () => {
  const reloaded = (c, ms, s, obs) => c.hold(ms, s, obs).filter(l => l.action === 'reload').map(l => l.state);
  // Never started, whatever its player calls that.
  assert.deepEqual(reloaded(watched('twitch'), 3 * MIN, sample({ t: 0, rs: 1, paused: true, ahead: 0 }, { player: 'paused' })), ['stalled']);
  // Froze while its player says it plays.
  assert.deepEqual(reloaded(watched('twitch'), 3 * MIN, sample({ t: 6.2, rs: 4, paused: true, ahead: 0 }, { player: 'playing' })), ['stalled']);
  // Stopped in the tray before the first look, which nobody there did. Showing
  // the window does not turn it into the user's pause.
  const c = watched('twitch');
  const cut = sample({ t: 6.2, rs: 1, paused: true, ahead: 0 }, { player: 'paused' });
  c.look(cut, { hidden: true });
  assert.deepEqual(reloaded(c, 3 * MIN, cut), ['stalled']);
});

test('8-D7: a page the user is on is not taken away, and one they left is', () => {
  // Twitch opens its settings without loading a page: the same document, and
  // a stream that played in it before.
  const settings = sample(null);
  const c = watched('twitch');
  c.play(MIN);
  const seen = c.hold(3 * HOUR, settings, { onChannel: false, userThere: true });
  assert.ok(seen.every(l => l.action === null && l.report === null));
  // Gone for two minutes, not for the time they were there.
  const left = c.hold(4 * MIN, settings, { onChannel: false });
  assert.deepEqual(left.filter(l => l.action).map(l => l.at - left[0].at), [lookAfter(2 * MIN)]);
  // An error there is no more ours than the page is.
  const failed = watched('twitch');
  failed.play(MIN);
  assert.deepEqual(failed.hold(HOUR, deadTwitch(), { onChannel: false, userThere: true }).filter(l => l.action), []);
  // A video they opened there and stopped is said to stand still, and stays.
  const watching = watched('twitch');
  watching.play(MIN);
  watching.look(STANDING.byHand.twitch, { onChannel: false, userThere: true });
  assert.ok(watching.hold(HOUR, STANDING.byHand.twitch, { onChannel: false, userThere: true }).every(l => l.report === 'user-paused' && !l.action));
  // On the stream's own page the focus changes nothing: that is where a user
  // clicks to unmute it, and it dies like any other.
  const home = watched('twitch');
  home.play(MIN);
  assert.equal(home.hold(MIN, deadTwitch(), { userThere: true }).filter(l => l.action === 'reload').length, 1);
});

test('Chromium\'s own pause of a page out of sight is left alone, and only there', () => {
  const held = sample({ t: 160, rs: 4, paused: true, ahead: 3 }, { player: 'playing' });
  const c = watched();
  c.play(MIN);
  const seen = c.hold(3 * HOUR, held, { hidden: true });
  assert.deepEqual(seen.filter(l => l.action), []);
  assert.equal(seen.at(-1).report, 'held');
  // The same on screen is a freeze.
  const shown = watched();
  shown.play(MIN);
  assert.equal(shown.hold(3 * MIN, held).filter(l => l.action === 'reload').length, 1);
});

test('a muted player that Chromium stopped out of sight is started again, never taken for a user\'s pause', () => {
  // Measured on Kick in the tray: paused, readyState 1, buffer gone, muted.
  const cut = sample({ t: 0, rs: 1, paused: true, muted: true, ahead: 0 });
  const unmuted = sample({ t: 0, rs: 1, paused: true, muted: false, ahead: 0 });
  const moved = (c, s, obs) => { c.look(s, obs); }; // the jump back to 0 reads as movement
  const back = watched('kick', { hidden: true });
  back.play(MIN, { player: null, from: 50 });
  moved(back, cut);
  assert.deepEqual([back.look(cut).state, back.looks.at(-1).action], ['blocked', 'play']);
  assert.equal(back.look(sample({ t: 9 })).state, 'playing');
  assert.deepEqual(back.reloads(), []);

  // Starting it took the mute off and it still will not go: loaded again.
  const stuck = watched('kick', { hidden: true });
  stuck.play(MIN, { player: null, from: 50 });
  moved(stuck, cut);
  stuck.look(cut);
  const seen = stuck.hold(3 * MIN, unmuted);
  assert.deepEqual(seen.filter(l => l.action === 'reload').map(l => l.state), ['stalled']);
  assert.ok(seen.every(l => l.state !== 'user-paused'));

  // With the cell's sound on it cannot be unmuted; it goes on when shown.
  const loud = watched('kick', { hidden: true, appMuted: false });
  loud.play(MIN, { player: null, from: 50 });
  moved(loud, cut);
  assert.ok(loud.hold(3 * HOUR, cut).every(l => l.report === 'held' && l.action === null));

  // Standing still in plain view already: Chromium had no part in that, and the
  // page's mute stays on.
  const dry = watched('kick');
  dry.play(MIN);
  dry.hold(MIN, cut);
  const after = dry.hold(2 * MIN, cut, { hidden: true });
  assert.deepEqual(after.filter(l => l.action).map(l => l.action), ['reload']);
});

test('cells#2: a muted video that may not start out of sight is started, not reloaded', () => {
  // Measured on Kick: ghosted, reloaded, muted by the page.
  const blocked = STANDING.refused.kick;
  const c = watched('kick', { hidden: true });
  assert.equal(c.look(blocked).action, null, 'the page may be about to start it itself');
  assert.deepEqual([c.look(blocked).action, c.looks.at(-1).state], ['play', 'blocked']);
  assert.equal(c.look(sample({ t: 9 })).state, 'playing');
  assert.deepEqual(c.reloads(), []);
  // Twitch says 'paused' for the same thing; that is no user's pause.
  const tw = watched('twitch', { hidden: true });
  assert.deepEqual(tw.hold(3 * POLL, { ...blocked, player: 'paused' }).map(l => l.state), ['blocked', 'blocked', 'blocked']);
});

test('a cell the app does not silence is never unmuted: it waits to be shown', () => {
  const c = watched('twitch', { hidden: true, appMuted: false });
  const seen = c.hold(3 * HOUR, sample({ t: 0, rs: 4, paused: true, muted: true, ahead: 0 }, { player: 'paused' }));
  assert.deepEqual(seen.filter(l => l.action), []);
  assert.equal(seen.at(-1).report, 'blocked');
});

test('a page loaded in the tray, which never fetches its stream, is loaded again after 2 minutes', () => {
  // Measured on both platforms: readyState 0 for as long as the window is away.
  for (const appMuted of [true, false]) {
    const c = watched('twitch', { hidden: true, appMuted });
    c.hold(4 * MIN, sample({ t: 0, rs: 0, paused: true, ahead: 0 }, { player: 'paused', pageHidden: true }));
    assert.deepEqual(c.reloads(), [lookAfter(2 * MIN)], `appMuted ${appMuted}`);
  }
});

test('finding 16: a content prompt raises the badge and is never reloaded', () => {
  // Measured on kick:razzgo: readyState 1, paused at 0 for 30+ minutes.
  const c = watched('kick');
  const prompt = sample({ t: 0, rs: 1, paused: true, ahead: 0 }, { prompt: true });
  assert.equal(c.look(prompt).needsClick, false, 'one look is not enough');
  assert.equal(c.look(prompt).needsClick, true);
  const seen = c.hold(8 * HOUR, prompt);
  assert.deepEqual(c.actions(), []);
  assert.ok(seen.every(l => l.report === 'prompt' && l.needsClick));
  // Answered: the badge goes at once.
  c.look(sample({ t: 0 }));
  assert.equal(c.look(sample({ t: 15 })).needsClick, false);
});

test('finding 16: a Twitch stream playing behind its prompt has the badge and keeps its credit', () => {
  const c = watched('twitch');
  const r = c.play(5 * MIN, { from: 17, prompt: true });
  assert.deepEqual([r.state, r.report, r.needsClick], ['playing', 'playing', true]);
});

test('finding 22: the login page gets 10 s, then one load in 10 minutes', () => {
  const c = watched('twitch');
  const since = T0;
  const at = (ms, userThere = false) => {
    c.skip(T0 + ms - c.now);
    return c.look(null, { login: { since, userThere } });
  };
  assert.deepEqual([at(LOGIN_MS - 1).action, c.looks.at(-1).report], [null, null], 'a sign-in passing through');
  assert.deepEqual([at(LOGIN_MS).action, c.looks.at(-1).report], ['reload', 'login']);
  for (let ms = 30 * SEC; ms < 10 * MIN; ms += POLL) assert.equal(at(ms).action, null);
  assert.equal(at(10 * MIN + LOGIN_MS).action, 'reload');
  // Someone typing there is left to it.
  const typing = watched('twitch');
  for (let i = 0; i < 100; i++) assert.equal(typing.look(null, { login: { since, userThere: true } }).action, null);
});

test('nothing to go on: no answer, a page that wandered', () => {
  const c = watched();
  c.play(MIN);
  const seen = c.hold(3 * HOUR, null, { unknown: true });
  assert.ok(seen.every(l => l.action === null && l.report === null));
  // Unanswered looks do not add up to a verdict: the clock starts over.
  assert.deepEqual(c.hold(90 * SEC, sample({ t: 160, paused: true, rs: 2, ahead: 0 }, { player: 'playing' })).filter(l => l.action), []);
  // Off the channel with nothing ever played: a consent page, or browsing.
  const away = watched('youtube', { onChannel: false });
  assert.ok(away.hold(3 * HOUR, sample(null)).every(l => l.action === null && l.report === null));
});

test('a raid that moved the cell to another channel is still looked after', () => {
  const c = watched();
  c.play(MIN);
  c.play(MIN, { from: 400 }, { onChannel: false });
  assert.equal(c.hold(MIN, deadTwitch(), { onChannel: false }).filter(l => l.action === 'reload').length, 1);
});

test('sleep: the gap is no evidence, and playback gets a fresh start', () => {
  const c = watched();
  const frozen = sample({ t: 46, rs: 4, paused: true, ahead: 0 }, { player: 'playing' });
  c.play(MIN);
  c.hold(105 * SEC, frozen);
  c.skip(8 * HOUR);
  const seen = c.hold(105 * SEC, frozen);
  assert.deepEqual(seen.filter(l => l.action), []);
  assert.equal(seen[0].report, 'starting');
});

test('offline: no reload is spent, and one goes out when the network is back', () => {
  const c = watched();
  c.play(MIN);
  assert.deepEqual(c.hold(30 * MIN, deadTwitch(), { offline: true }).filter(l => l.action), []);
  assert.equal(c.look(deadTwitch()).action, 'reload');
});

test('a cell whose page is down is not credited, and cell-recovery.js has it to itself', () => {
  const c = watched();
  const seen = c.hold(HOUR, null, { down: true });
  assert.ok(seen.every(l => l.action === null && l.report === 'error'));
});

// ── The budget, over hours ──────────────────────────────────────────────────

// `page(sinceReload, doc)` is what the page shows that long after it (re)loaded.
// Each reload takes 20 s, in which nothing answers.
function simulate(hours, page, platform = 'twitch') {
  const c = watched(platform);
  const reports = createPlaybackCredit();
  let doc = 1;
  let loadedAt = T0;
  let credited = 0;
  let minuteAt = T0 + MIN;
  while (c.now < T0 + hours * HOUR) {
    const since = c.now - loadedAt;
    const now = c.now;
    const loading = doc > 1 && since < 20 * SEC;
    const r = c.look(loading ? null : { ...page(since, doc), doc }, { unknown: loading });
    assert.ok(['reload', 'play', null].includes(r.action), 'it has no way to close a cell');
    if (r.report) reports.report([{ key: 'k', state: r.report }], now, () => true);
    if (r.action === 'reload') { doc += 1; loadedAt = now; }
    if (now >= minuteAt) { if (reports.credit('k', now).credit) credited += 1; minuteAt += MIN; }
  }
  return { reloads: c.reloads(), credited };
}

test('a stream that never comes back: at once, +2 min, +10 min, then every 30 min', () => {
  assert.deepEqual(RELOAD_WAITS_MS, [0, 2 * MIN, 10 * MIN, 30 * MIN]);
  const { reloads, credited } = simulate(24, () => deadTwitch());
  const gaps = reloads.map((at, i) => at - (reloads[i - 1] ?? 0));
  assert.ok(gaps[0] <= MIN, `first after ${gaps[0]}`);
  for (const [i, wait] of [[1, 2 * MIN], [2, 10 * MIN]]) assert.ok(gaps[i] >= wait && gaps[i] <= wait + MIN, `gap ${i}: ${gaps[i]}`);
  assert.ok(gaps.slice(3).every(g => g >= 30 * MIN && g <= 31 * MIN), gaps.join());
  assert.ok(reloads.length <= 50, `${reloads.length} reloads in 24 h`);
  // Finding 15: before, all 1440 of these minutes were credited.
  assert.ok(credited <= 5, `${credited} minutes credited`);
});

test('a page that plays for a while after each reload does not earn the budget back', () => {
  for (const good of [MIN, 5 * MIN, 9 * MIN]) {
    const { reloads } = simulate(24, (since) => (since < good ? sample({ t: since / 1000 }, { player: 'playing' }) : deadTwitch()));
    assert.ok(reloads.length <= 50, `${good / MIN} min each: ${reloads.length} reloads in 24 h`);
  }
});

test('ten minutes with stalls in them are not ten healthy minutes', () => {
  // Three reloads spent, then 90 s of playing and 60 s of standing still, over
  // and over for 20 minutes, then dead again.
  const choppy = (since) => {
    const slice = since % (150 * SEC);
    const played = Math.floor(since / (150 * SEC)) * 90 + Math.min(slice / 1000, 90);
    return sample({ t: 100 + played, rs: slice < 90 * SEC ? 4 : 2, ahead: 0 }, { player: 'playing' });
  };
  const { reloads } = simulate(2, (since, doc) => (doc === 4 && since < 20 * MIN ? choppy(since) : deadTwitch()));
  assert.ok(reloads[3] - reloads[2] >= 30 * MIN, `the fourth came ${(reloads[3] - reloads[2]) / MIN} min after the third`);
});

test('ten healthy minutes earn a fresh budget: the next outage is met at once', () => {
  const { reloads } = simulate(3, (since, doc) => (since < (doc === 1 ? MIN : 20 * MIN)
    ? sample({ t: since / 1000 }, { player: 'playing' }) : deadTwitch()));
  const gaps = reloads.map((at, i) => at - (reloads[i - 1] ?? 0)).slice(1);
  assert.ok(gaps.length >= 7 && gaps.every(g => g >= 20 * MIN && g <= 22 * MIN), gaps.join());
});

test('a healthy stream is never touched and never loses a minute', () => {
  const { reloads, credited } = simulate(24, since => sample({ t: since / 1000 }, { player: 'playing' }));
  assert.deepEqual(reloads, []);
  assert.ok(credited >= 24 * 60 - 1, `${credited}`);
});

test('8-D4: an ad break of equal ads is never mistaken for a frozen player', () => {
  // Every ad starts over at 0. A look that falls on the same second of each one
  // sees the same currentTime every time: at one look every 15 s, a break of
  // 15 s ads.
  const hit = [];
  for (const length of [15, 20, 30, 60]) {
    for (const count of [8, 10, 12, 16]) {
      for (const gap of [0, 0.03, 0.1, 0.3]) {
        for (let phase = 0; phase < POLL; phase += 500) {
          const c = watched('twitch');
          const breakEnds = 60 + count * (length + gap);
          c.skip(phase);
          for (let s = phase / SEC; s < breakEnds + 60; s += POLL / SEC) {
            const inBreak = s >= 60 && s < breakEnds;
            const t = inBreak ? Math.min(length, (s - 60) % (length + gap)) : 1000 + s;
            c.look(sample({ t }, { player: 'playing' }));
          }
          if (c.reloads().length) hit.push(`${count} x ${length} s, ${gap} s apart, phase ${phase}`);
        }
      }
    }
  }
  assert.deepEqual(hit, []);
});
