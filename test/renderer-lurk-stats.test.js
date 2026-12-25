// Lurk Stats (src/leaderboard.js) on the fake DOM from renderer-fake-dom.js:
//   audit 43  today's heatmap cell is drawn where the clocks go forward at
//             midnight
//   audit 45  sessions, average and record follow the platforms turned off
//   audit 46  the panel is redrawn when it is opened and when the day changes
// Run: node --test test/renderer-lurk-stats.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('url');
const { createDocument } = require('./renderer-fake-dom.js');

const ROOT = path.join(__dirname, '..');
const url = rel => pathToFileURL(path.join(ROOT, rel)).href;
// Each test gets its own copy of leaderboard.js (it remembers the open
// streamer page), while state.js stays shared, as in the app.
let fresh = 0;
const loadLeaderboard = () => import(`${url('src/leaderboard.js')}?t=${++fresh}`);

let state;
test.before(async () => { ({ state } = await import(url('src/state.js'))); });

function setup(t) {
  const doc = createDocument();
  const nav = doc.add('button', null, 'nav-btn');
  nav.setAttribute('data-tab', 'leaderboard');
  const panel = doc.add('div', 'leaderboard-panel');
  const saved = globalThis.document;
  globalThis.document = doc;
  t.after(() => { globalThis.document = saved; });
  // { 'Lurk Sessions': '110', ... }
  const cards = () => Object.fromEntries(panel.querySelectorAll('.lb-stat-card')
    .map(c => [c.querySelector('.lb-stat-lbl').textContent, c.querySelector('.lb-stat-val').textContent]));
  return { doc, nav, panel, cards };
}

// ── Audit 43 ────────────────────────────────────────────────────────────────

// Renders the heatmap at each local time given and reports its cells. TZ
// applies per process, so each zone runs in a child.
const HEATMAP_CHILD = `
  const [root, ...times] = process.argv.slice(1);
  const RealDate = Date;
  let fixed;
  globalThis.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(fixed); }
    static now() { return fixed; }
  };
  const { createDocument } = require(root + '/test/renderer-fake-dom.js');
  const { pathToFileURL } = require('url');
  const load = rel => import(pathToFileURL(root + '/' + rel).href);
  (async () => {
    const doc = globalThis.document = createDocument();
    const panel = doc.add('div', 'leaderboard-panel');
    const { state } = await load('src/state.js');
    const { renderLeaderboard } = await load('src/leaderboard.js');
    console.log(JSON.stringify(times.map(iso => {
      fixed = new RealDate(iso).getTime();
      const today = new Date();
      const key = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map(n => String(n).padStart(2, '0')).join('-');
      state.currentConfig = { watchTime: { streamers: { 'twitch:a': 60 }, sessions: 1, daily: { [key]: 60 } } };
      renderLeaderboard();
      const cells = panel.querySelector('.lb-hm-grid').children;
      const drawn = cells.filter(c => c.dataset.level !== '-1');
      return {
        weekday: today.getDay(),
        label: today.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }),
        cells: cells.length,
        future: cells.length - drawn.length,
        last: { level: drawn.at(-1).dataset.level, title: drawn.at(-1).title },
        titles: new Set(drawn.map(c => c.title)).size,
      };
    })));
  })();
`;

test('audit 43: today is drawn on the heatmap in zones whose clocks go forward at midnight', () => {
  const cases = {
    'America/Santiago': ['2026-12-25T12:00:00', '2026-09-06T12:00:00'], // 6 Sep 2026 has no midnight
    'Africa/Cairo': ['2027-05-10T12:00:00'],
    'America/Chicago': ['2026-12-25T12:00:00', '2027-03-14T00:30:00'], // the control: clocks change at 02:00
    'Pacific/Kiritimati': ['2027-01-01T00:30:00'],
  };
  for (const [tz, times] of Object.entries(cases)) {
    const r = spawnSync(process.execPath, ['-e', HEATMAP_CHILD, ROOT, ...times], { env: { ...process.env, TZ: tz }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    JSON.parse(r.stdout).forEach((seen, i) => {
      const where = `${tz} ${times[i]}`;
      assert.equal(seen.cells, 26 * 7, where);
      assert.equal(seen.future, 6 - seen.weekday, `${where}: only the days after today are blank`);
      assert.deepEqual(seen.last, { level: '4', title: `${seen.label}: 1h` }, `${where}: today's cell`);
      assert.equal(seen.titles, seen.cells - seen.future, `${where}: no day drawn twice`);
    });
  }
});

// ── Audit 45 ────────────────────────────────────────────────────────────────

const HOUR_MS = 60 * 60 * 1000;
const history = () => ({
  streamers: { 'twitch:a': 600, 'kick:b': 6000 },
  platforms: { twitch: 600, kick: 6000 },
  sessions: 110,
  streamerSessions: { 'twitch:a': 10, 'kick:b': 100 },
  longestSessionMs: 50 * HOUR_MS,
  streamerLongestMs: { 'twitch:a': 2 * HOUR_MS, 'kick:b': 50 * HOUR_MS },
});

test('audit 45: with a platform off, sessions, average and record leave it out like the watch time does', async (t) => {
  const { cards } = setup(t);
  const { renderLeaderboard } = await loadLeaderboard();
  const read = (cfg) => {
    state.currentConfig = cfg;
    renderLeaderboard();
    const c = cards();
    return [c['Total Watch Time'], c['Lurk Sessions'], c['Avg / Session'], c['Longest Session']];
  };
  assert.deepEqual(read({ watchTime: history(), rumbleEnabled: false }), ['110h', '110', '1h', '50h'], 'all on: the stored totals');
  assert.deepEqual(read({ watchTime: history(), rumbleEnabled: false, kickEnabled: false }), ['10h', '10', '1h', '2h']);

  // Rumble is off for everybody, so "a platform is off" alone must not drop
  // the sessions that have no streamer: those from before per-streamer counts.
  const legacy = { streamers: { 'twitch:a': 600 }, sessions: 50, longestSessionMs: 3 * HOUR_MS };
  assert.deepEqual(read({ watchTime: legacy, rumbleEnabled: false }), ['10h', '50', '12m', '3h']);
  // A shown session too short to have earned a minute has no watch time, and
  // still counts.
  const blip = history();
  blip.streamerSessions['twitch:c'] = 1;
  blip.sessions += 1;
  assert.equal(read({ watchTime: blip, kickEnabled: false })[1], '11');
  // Everything hidden is the empty state, not "110 sessions of 0m".
  state.currentConfig = { watchTime: history(), twitchEnabled: false, kickEnabled: false };
  renderLeaderboard();
  assert.match(globalThis.document.getElementById('leaderboard-panel').textContent, /No watch history tracked yet/);
});

// ── Audit 46 ────────────────────────────────────────────────────────────────

const NOON = new Date(2026, 8, 30, 12);
function fiveDayStreak() {
  const daily = {};
  for (let d = 26; d <= 30; d++) daily[`2026-09-${d}`] = 60;
  return {
    streamers: { 'twitch:a': 300 }, platforms: { twitch: 300 }, sessions: 5, daily,
    streamerLastSeen: { 'twitch:a': NOON.getTime() - 5 * 60000 },
  };
}

test('audit 46: opening Lurk Stats redraws it, so a broken streak does not read as running', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { nav, panel, cards } = setup(t);
  const { setupLeaderboard } = await loadLeaderboard();
  state.currentConfig = { watchTime: fiveDayStreak() };
  setupLeaderboard();
  assert.match(cards()['Current Streak'], /^5d/);
  const ahead = () => panel.querySelectorAll('.lb-hm-grid .lb-hm-cell').filter(c => c.dataset.level === '-1').length;
  assert.equal(ahead(), 3, 'a Wednesday');

  t.mock.timers.setTime(new Date(2026, 9, 2, 12).getTime()); // two idle days later
  await nav.dispatch('click');
  assert.equal(cards()['Current Streak'], '0d');
  assert.equal(ahead(), 1, 'a Friday');
});

test('audit 46: a new day, or the window coming back, redraws in place and keeps the open streamer page', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { doc, panel, cards } = setup(t);
  const { setupLeaderboard } = await loadLeaderboard();
  state.currentConfig = { watchTime: fiveDayStreak() };
  setupLeaderboard();
  const row = panel.querySelector('.lb-row-clickable');
  await panel.dispatch('click', { target: row });
  assert.equal(cards()['Last Lurked'], '5m ago');

  t.mock.timers.setTime(new Date(2026, 9, 2, 12).getTime());
  doc.dispatchEvent(new Event('day-changed'));
  assert.equal(cards()['Last Lurked'], '2d ago', 'still the streamer page, up to date');

  t.mock.timers.setTime(new Date(2026, 9, 3, 13).getTime());
  doc.visibilityState = 'hidden';
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(cards()['Last Lurked'], '2d ago', 'nothing is drawn for a hidden window');
  doc.visibilityState = 'visible';
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(cards()['Last Lurked'], '3d ago');
});
