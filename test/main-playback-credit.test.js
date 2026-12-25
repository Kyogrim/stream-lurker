// Gate tests for main/playback-credit.js (finding 15): an open cell whose
// player is dead stops earning watch time after three minutes of evidence, and
// everything short of evidence goes on earning it. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { PLAYBACK_STATES, NOT_PLAYING, PAUSE_AFTER_MS, FRESH_MS, createPlaybackCredit } = require('../main/playback-credit');

const T0 = Date.UTC(2026, 8, 27);
const SEC = 1000;
const MIN = 60 * SEC;
const KEY = 'twitch:someone';

// Reports every 13 s, a credit decision every minute, the way the app runs.
// `popout` is what the pop-out window of the same stream says, if it has one.
function run(credit, { from = T0, minutes, state, popout, reporting = true }) {
  const out = [];
  for (let s = 1; s <= minutes * 60; s++) {
    const now = from + s * SEC;
    if (s % 13 === 0) {
      if (reporting && state) credit.report([{ key: KEY, state }], now, () => true);
      if (popout) credit.report([{ key: KEY, state: popout }], now, () => true, 'popout');
    }
    if (s % 60 === 0) out.push(credit.credit(KEY, now));
  }
  return out;
}
const credited = list => list.filter(r => r.credit).length;

test('an hour of a dead player credits its first three minutes, not sixty', () => {
  for (const state of NOT_PLAYING) {
    const c = createPlaybackCredit();
    const got = run(c, { minutes: 60, state });
    assert.equal(credited(got), 3, state);
    assert.deepEqual(got.map(r => r.credit).slice(0, 4), [true, true, true, false], state);
  }
  assert.deepEqual([...NOT_PLAYING].sort(), ['error', 'login', 'prompt', 'stalled']);
  assert.equal(PAUSE_AFTER_MS, 3 * MIN);
});

test('the pause and the end of it are reported once each', () => {
  const c = createPlaybackCredit();
  const dead = run(c, { minutes: 30, state: 'stalled' });
  assert.deepEqual(dead.map(r => r.transition).filter(Boolean), ['paused']);
  assert.equal(dead.find(r => r.transition).state, 'stalled');
  const back = run(c, { from: T0 + 30 * MIN, minutes: 10, state: 'playing' });
  assert.equal(credited(back), 10, 'from the first playing report on');
  assert.deepEqual(back.map(r => r.transition).filter(Boolean), ['resumed']);
});

test('everything that proves nothing credits for hours', () => {
  for (const state of PLAYBACK_STATES.filter(s => !NOT_PLAYING.has(s))) {
    assert.equal(credited(run(createPlaybackCredit(), { minutes: 240, state })), 240, state);
  }
  assert.equal(credited(run(createPlaybackCredit(), { minutes: 240, reporting: false })), 240, 'a cell never reported on');
  // Never on the list: the dashboard does not send it, and it is dropped here.
  assert.equal(PLAYBACK_STATES.includes('unknown'), false);
});

test('three minutes in a row: a moment of playing starts the count again', () => {
  const c = createPlaybackCredit();
  for (let i = 0; i < 20; i++) {
    const from = T0 + i * 3 * MIN;
    assert.equal(credited(run(c, { from, minutes: 2, state: 'stalled' })), 2);
    assert.equal(credited(run(c, { from: from + 2 * MIN, minutes: 1, state: 'playing' })), 1);
  }
  // So does silence: what came before it is not part of an unbroken run.
  const gap = createPlaybackCredit();
  run(gap, { minutes: 2, state: 'error' });
  assert.equal(credited(run(gap, { from: T0 + 10 * MIN, minutes: 2, state: 'error' })), 2);
});

test('a dashboard that stops reporting stops costing anything', () => {
  const c = createPlaybackCredit();
  run(c, { minutes: 10, state: 'error' });
  const last = T0 + Math.floor(600 / 13) * 13 * SEC;
  assert.equal(c.credit(KEY, last + FRESH_MS).credit, false, '90 s old still counts');
  assert.deepEqual([c.credit(KEY, last + FRESH_MS + 1).credit, c.credit(KEY, last + 10 * MIN).credit], [true, true]);
});

test('only open cells and known states are taken', () => {
  const c = createPlaybackCredit();
  const open = key => key === KEY;
  assert.deepEqual(c.report([
    { key: KEY, state: 'error' },
    { key: 'kick:closed', state: 'error' },
    { key: KEY, state: 'unknown' },
    { key: KEY, state: '<b>' },
    { key: 5, state: 'error' },
    { state: 'error' }, null, 'x',
  ], T0, open), [{ key: KEY, state: 'error' }]);
  for (const bad of [null, undefined, 'x', {}, 7]) assert.deepEqual(c.report(bad, T0, open), []);
  assert.deepEqual(c.credit('kick:closed', T0 + HOURS(1)), { credit: true, transition: null, state: undefined });
});
const HOURS = n => n * 60 * MIN;

test('a cell that is closed and opened again starts clean', () => {
  const c = createPlaybackCredit();
  run(c, { minutes: 10, state: 'error' });
  c.forget(KEY);
  const got = run(c, { from: T0 + 10 * MIN, minutes: 3, state: 'error' });
  assert.equal(credited(got), 3);
  assert.deepEqual(got.map(r => r.transition).filter(Boolean), [], 'and no "resumed" for the old one');
});

test('5-D1: a popped-out stream earns while either copy plays, and stops when both are dead', () => {
  // Measured: a network drop kills both, and they used to be credited for the
  // rest of the broadcast.
  assert.equal(credited(run(createPlaybackCredit(), { minutes: 60, state: 'error', popout: 'error' })), 3);
  for (const [state, popout] of [['error', 'playing'], ['playing', 'stalled']]) {
    const got = run(createPlaybackCredit(), { minutes: 240, state, popout });
    assert.equal(credited(got), 240, `${state} / ${popout}`);
    assert.deepEqual(got.map(r => r.transition).filter(Boolean), []);
  }
  // One comes back: said once, with what that one is doing.
  const c = createPlaybackCredit();
  const dead = run(c, { minutes: 20, state: 'error', popout: 'error' });
  assert.deepEqual(dead.map(r => r.transition).filter(Boolean), ['paused']);
  const back = run(c, { from: T0 + 20 * MIN, minutes: 5, state: 'error', popout: 'playing' });
  assert.deepEqual([credited(back), back[0].transition, back[0].state], [5, 'resumed', 'playing']);
});

test('5-D1: a pop-out that is closed or silent is no copy any more', () => {
  // Closed while playing over a dead cell: the cell is on its own at once.
  const c = createPlaybackCredit();
  run(c, { minutes: 10, state: 'error', popout: 'playing' });
  c.forget(KEY, 'popout');
  assert.equal(credited(run(c, { from: T0 + 10 * MIN, minutes: 10, state: 'error' })), 0);
  // The user took it to another page, where nothing is reported: 90 s later.
  const away = createPlaybackCredit();
  run(away, { minutes: 10, state: 'error', popout: 'playing' });
  assert.equal(credited(run(away, { from: T0 + 10 * MIN, minutes: 10, state: 'error' })), 1);
  // A dead pop-out that is closed takes nothing from a cell that plays.
  const fine = createPlaybackCredit();
  run(fine, { minutes: 10, state: 'playing', popout: 'error' });
  fine.forget(KEY, 'popout');
  assert.equal(credited(run(fine, { from: T0 + 10 * MIN, minutes: 10, state: 'playing' })), 10);
  createPlaybackCredit().forget('kick:never', 'popout'); // nothing there: nothing thrown
  // Closing the stream forgets both.
  c.forget(KEY);
  assert.deepEqual(c.credit(KEY, T0 + 21 * MIN), { credit: true, transition: null, state: undefined });
});
