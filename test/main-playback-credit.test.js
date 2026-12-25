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

// Reports every 15 s, a credit decision every minute, the way the app runs.
function run(credit, { from = T0, minutes, state, reporting = true }) {
  const out = [];
  for (let s = 15; s <= minutes * 60; s += 15) {
    const now = from + s * SEC;
    if (reporting) credit.report([{ key: KEY, state }], now, () => true);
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
  const last = T0 + 10 * MIN;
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
