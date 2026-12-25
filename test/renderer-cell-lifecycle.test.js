// Stream-cell lifecycle in the Multi-Lurk grid, run against the real renderer
// modules on the fake DOM from renderer-fake-dom.js:
//   F15  a crashed or failed-to-load cell is reloaded with capped backoff
//        (contract C6). A crash loop closes it through the close button's path;
//        never a popped-out stream's pop-out window (r2-9), and never for a
//        page that will not load (cells#1). A page that is back before the
//        'online' event (r2-10) or its pending reload (r4-1) is left alone
//   Playback watch: a page that is fine with a player that is dead (findings
//        1, 15, 16 and 22, cells#2, ui#4)
//   F90  mute and ghost state survive a reload
//   F42  "Need Alt+T" never steals focus and is acted on once per page
//   F88  main closing a stream doesn't move a user off a static tab
//   F49  a dashed username's sidebar tab shows its own cell
//   G1.4 the quality script is injected on exact platform hosts only
//   pages D2/D3  a new default quality reaches the streams already open, and
//        the auto quality button starts the pick over
// Run: node --test test/renderer-cell-lifecycle.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');
const { createDocument, FakeElement } = require('./renderer-fake-dom.js');

const ROOT = path.join(__dirname, '..');
const load = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const T0 = 1_780_000_000_000;

// What the fake DOM lacks and multi-lurk.js uses.
Object.defineProperty(FakeElement.prototype, 'isConnected', {
  configurable: true,
  get() { for (let n = this; n; n = n.parentNode) if (n.tagName === 'HTML') return true; return false; },
});
FakeElement.prototype.focus = function focus() { this.ownerDocument.activeElement = this; };
FakeElement.prototype.blur = function blur() {
  if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
};
// The pop-out button ghosts the grid copy with ghostBtn.click().
FakeElement.prototype.click = function click() { this.dispatch('click'); };
globalThis.ResizeObserver = class { observe() {} unobserve() {} };
globalThis.CSS = { escape: s => String(s).replace(/["\\]/g, '\\$&') };

// One document for the file: appendLogMessage caches the console element the
// first time it runs.
const doc = createDocument();
const consoleEl = doc.add('div', 'console-logs');
doc.add('div', 'active-lurk-tabs');
const grid = doc.add('div', 'multi-lurk-grid', 'multi-lurk-grid');
const multiTab = doc.add('section', 'tab-multi-lurk', 'tab-content');
doc.add('section', 'tab-dashboard', 'tab-content active');
doc.add('section', 'tab-settings', 'tab-content');
for (const name of ['dashboard', 'settings']) {
  const b = doc.add('button', null, name === 'dashboard' ? 'nav-btn active' : 'nav-btn');
  b.setAttribute('data-tab', name);
}
doc.activeElement = doc.body;
doc.focused = true;
doc.hasFocus = () => doc.focused;
globalThis.document = doc;

const api = { calls: [] };
for (const name of ['updateActiveTabs', 'closeStreamContainer', 'saveConfig', 'openExternal', 'popoutStream', 'reportPlayback']) {
  api[name] = (...args) => { api.calls.push([name, ...args]); return Promise.resolve(true); };
}
const windowListeners = {};
globalThis.window = {
  api,
  addEventListener: (type, fn) => { (windowListeners[type] ||= []).push(fn); },
  removeEventListener: (type, fn) => { windowListeners[type] = (windowListeners[type] || []).filter(f => f !== fn); },
};
let online = true;
Object.defineProperty(globalThis, 'navigator', { configurable: true, get: () => ({ onLine: online }) });

const logs = () => consoleEl.children.map(c => c.textContent);
const callsOf = name => api.calls.filter(c => c[0] === name);

// The <webview> guest API the cell code calls, recorded.
function stubWebview(wv, url) {
  wv.url = url;
  wv.muted = true;
  wv.log = [];
  wv.getURL = () => wv.url;
  wv.setAudioMuted = m => { wv.muted = m; wv.log.push(['setAudioMuted', m]); };
  wv.isAudioMuted = () => wv.muted;
  // `sample` is what the page answers the playback probe with.
  wv.executeJavaScript = code => { wv.log.push(['exec', code]); return Promise.resolve(code === inject.playbackProbeScript ? wv.sample : undefined); };
  wv.isCrashed = () => false;
  wv.isLoadingMainFrame = () => false;
  wv.reload = () => wv.log.push(['reload']);
  wv.loadURL = u => { wv.log.push(['loadURL', u]); return Promise.resolve(); };
  wv.sendInputEvent = ev => wv.log.push(['input', ev.type]);
  const focus = wv.focus;
  wv.focus = () => { wv.log.push(['focus']); focus.call(wv); };
  return wv;
}
const count = (wv, kind) => wv.log.filter(e => e[0] === kind).length;

let ml, tabs, inject, recovery, state, PLAYBACK_POLL_MS;
test.before(async () => {
  ({ PLAYBACK_POLL_MS } = await load('src/playback-watch.js'));
  ({ state } = await load('src/state.js'));
  ml = await load('src/multi-lurk.js');
  tabs = await load('src/tabs.js');
  inject = await load('src/inject.js');
  recovery = await load('src/cell-recovery.js');
});

// Cells can hold timers (a pending reload, the recovery watchdog). Tear them
// down while the test that made them still has its mock clock: a later test's
// mock clearTimeout given another mock's timer can drop an unrelated entry.
test.afterEach(() => { ml.closeAllStreamTabs(); });

function reset() {
  ml.closeAllStreamTabs();
  api.calls.length = 0;
  consoleEl.children = [];
  online = true;
  doc.visibilityState = 'visible';
  doc.activeElement = doc.body;
  doc.focused = true;
  state.currentConfig = { streamers: [], disabledAutoQuality: {}, watchTime: { streamers: {} }, defaultQuality: '160p' };
  state.currentStatuses = [];
  tabs.switchTab('dashboard');
}

// Where a real cell of each platform sits. (A kick.tv or youtube.tv URL is off
// the platform, and recovery rightly treats such a cell as having wandered.)
const CELL_URL = {
  twitch: u => `https://www.twitch.tv/${u}`,
  kick: u => `https://kick.com/${u}`,
  youtube: u => `https://www.youtube.com/@${u}/live`,
  rumble: u => `https://rumble.com/c/${u}`,
};

function openCell(platform, username, url = CELL_URL[platform](username)) {
  ml.createStreamTab(platform, username);
  const cell = doc.getElementById(`grid-cell-${platform}-${username.toLowerCase()}`);
  return { cell, wv: stubWebview(cell.querySelector('webview'), url) };
}

// ── F15 ─────────────────────────────────────────────────────────────────────

test('F15 policy: which webview events are failures', () => {
  const d = recovery.describeCellFailure;
  assert.equal(d('render-process-gone', { details: { reason: 'crashed' } }), 'page process crashed');
  assert.equal(d('render-process-gone', { details: { reason: 'oom' } }), 'page process oom');
  assert.equal(d('render-process-gone', { reason: 'killed' }), 'page process killed');
  assert.equal(d('render-process-gone', { details: { reason: 'clean-exit' } }), null);
  assert.match(d('did-fail-load', { isMainFrame: true, errorCode: -106, errorDescription: 'ERR_INTERNET_DISCONNECTED' }), /ERR_INTERNET_DISCONNECTED/);
  // SPA navigations, redirects and cancelled navigations: ERR_ABORTED.
  assert.equal(d('did-fail-load', { isMainFrame: true, errorCode: -3 }), null);
  // Ad and chat subframes fail all the time.
  assert.equal(d('did-fail-load', { isMainFrame: false, errorCode: -105 }), null);
  assert.equal(d('did-fail-load', { errorCode: -105 }), null);
  assert.equal(d('did-fail-load', { isMainFrame: true, errorCode: 0 }), null);
  assert.equal(d('dom-ready', {}), null);
});

test('F15 policy: at most 3 reloads in any 10 minutes, backing off', () => {
  const plan = recovery.planCellRecovery;
  assert.deepEqual(recovery.RELOAD_DELAYS_MS, [5000, 30000, 120000]);
  assert.equal(recovery.MAX_RELOADS, 3);
  assert.deepEqual(plan([], T0), { action: 'reload', recent: [], attempt: 1, delayMs: 5000 });
  assert.equal(plan([T0], T0 + 10).delayMs, 30000);
  assert.equal(plan([T0, T0 + 1], T0 + 10).delayMs, 120000);
  assert.equal(plan([T0, T0 + 1, T0 + 2], T0 + 10).action, 'give-up');
  // Reloads older than the window no longer count, successful loads or not.
  const aged = plan([T0, T0 + 1, T0 + 2], T0 + 10 * 60 * 1000 + 2);
  assert.equal(aged.action, 'reload');
  assert.equal(aged.attempt, 1);
  assert.deepEqual(aged.recent, []);
  // Exactly 10 minutes old is out; a millisecond younger is in.
  const edge = plan([T0, T0 + 1, T0 + 2], T0 + 10 * 60 * 1000);
  assert.deepEqual(edge.recent, [T0 + 1, T0 + 2]);
  assert.equal(edge.delayMs, 120000);
  assert.equal(plan([T0 - 1, T0 + 1, T0 + 2], T0 + 10 * 60 * 1000 - 1).action, 'reload', 'only two within the window');
  assert.equal(plan(null, T0).action, 'reload');
  assert.equal(plan([NaN, 'x'], T0).attempt, 1);
});

test('F15: a crashed cell reloads after 5 s and clears once a platform page loads', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'crashy');

  await wv.dispatch('render-process-gone', { details: { reason: 'crashed', exitCode: 1 } });
  assert.equal(cell.dataset.crashed, 'true');
  assert.match(logs().at(-1), /crashy \(TWITCH\): page process crashed\. Reloading in 5s \(attempt 1\/3\)/);
  t.mock.timers.tick(4999);
  assert.equal(count(wv, 'reload'), 0);
  t.mock.timers.tick(1);
  assert.equal(count(wv, 'reload'), 1);

  await wv.dispatch('did-start-loading');
  await wv.dispatch('dom-ready');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, undefined);
  assert.match(logs().at(-1), /crashy \(TWITCH\) recovered/);
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('cells#1 policy: a page that will not load is retried for good, only a crash loop gives up', () => {
  const plan = recovery.planCellRecovery;
  const three = [T0, T0 + 1, T0 + 2];
  const load = plan(three, T0 + 10, { kind: 'load', crashReloads: [] });
  assert.deepEqual([load.action, load.delayMs], ['reload', 120000]);
  assert.equal(plan(three, T0 + 10, { kind: 'load' }).action, 'reload', 'whatever came before it');
  assert.equal(plan(three, T0 + 10, { kind: 'crash', crashReloads: three }).action, 'give-up');
  // A crash after an outage: the retries the outage used are not crashes.
  const after = plan(three, T0 + 10, { kind: 'crash', crashReloads: [T0 + 2] });
  assert.deepEqual([after.action, after.attempt, after.delayMs], ['reload', 2, 120000]);
});

test('F15: a recovery reload that never finishes still counts, and is tried again for as long as it takes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'stalls');
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  // Each recovery load starts and then goes silent: no failure, no dom-ready,
  // no did-finish-load (a cancelled navigation, a stalled request).
  for (const delay of [5000, 30000, 120000, 120000, 120000]) {
    t.mock.timers.tick(delay);
    await wv.dispatch('did-start-loading');
    t.mock.timers.tick(60 * 1000);
  }
  assert.equal(count(wv, 'reload'), 5, 'every silent attempt led to the next one');
  assert.equal(callsOf('closeStreamContainer').length, 0);
  assert.equal(cell.dataset.crashed, 'true');
});

test('cells#1: an outage of hours never closes the cell, and does not fill the log', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'router');
  const refused = async () => {
    await wv.dispatch('did-start-loading');
    await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -324, errorDescription: 'ERR_EMPTY_RESPONSE', validatedURL: wv.url });
  };
  await refused();
  for (let s = 0, seen = 0; s < 3 * 60 * 60; s += 5) {
    t.mock.timers.tick(5000);
    if (count(wv, 'reload') > seen) { seen = count(wv, 'reload'); await refused(); }
  }
  assert.equal(callsOf('closeStreamContainer').length, 0);
  assert.equal(cell.dataset.crashed, 'true');
  const tries = count(wv, 'reload');
  assert.ok(tries >= 85 && tries <= 95, `${tries} tries in 3 h`);
  const lines = logs().filter(l => /router/.test(l) && /ERR_EMPTY_RESPONSE/.test(l));
  assert.match(lines[0], /Reloading in 5s \(attempt 1\)/);
  assert.match(lines[2], /Reloading in 120s \(attempt 3\)/);
  assert.match(lines[3], /Still down after \d+ attempts; trying again every 120s until it loads/);
  assert.ok(lines.length <= 3 + 18, `${lines.length} lines in 3 h`);

  // The network is back: the next try brings it up.
  t.mock.timers.tick(120000);
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, undefined);
  assert.match(logs().at(-1), /router \(TWITCH\) recovered/);
  // A crash after all that is the first crash, not the fourth failure.
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  assert.match(logs().at(-1), /attempt 1\/3/);
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('F15: a cell that died off the platform recovers by loading its stream, not by reloading that page', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv } = openCell('youtube', 'offsite');
  wv.url = 'https://evil.example/landing';
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  t.mock.timers.tick(5000);
  assert.equal(count(wv, 'reload'), 0, 'main would stop a reload of the off-platform page');
  const loads = wv.log.filter(e => e[0] === 'loadURL');
  assert.equal(loads.length, 1);
  assert.match(loads[0][1], /^https:\/\/(www\.)?youtube\.com\//);
  // A recovered platform page cancels the watchdog: no extra attempt later.
  // Stepped: one long tick jumps the clock before due callbacks run, so a
  // reload scheduled by a late watchdog would never be seen.
  wv.url = 'https://www.youtube.com/@offsite/live';
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-finish-load');
  for (let i = 0; i < 20; i++) t.mock.timers.tick(60 * 1000);
  assert.equal(count(wv, 'reload') + wv.log.filter(e => e[0] === 'loadURL').length, 1);
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('F15: a crash loop gets 3 reloads, then the cell is closed through the close button path', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'loop');

  for (const delay of [5000, 30000, 120000]) {
    await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
    t.mock.timers.tick(delay);
    // Each reload loads fine and crashes again a minute later.
    await wv.dispatch('did-start-loading');
    await wv.dispatch('did-finish-load');
    t.mock.timers.tick(60000);
  }
  assert.equal(count(wv, 'reload'), 3);
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  assert.deepEqual(callsOf('closeStreamContainer'), [['closeStreamContainer', 'twitch', 'loop']]);
  assert.match(logs().at(-1), /3 reloads in 10 minutes did not fix it; closing the stream/);
  // No further reloads, and a second failure doesn't close it twice.
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(count(wv, 'reload'), 3);
  assert.equal(callsOf('closeStreamContainer').length, 1);

  // Main answers with close-stream-tab, the same as for the close button.
  ml.removeStreamTab('twitch', 'loop');
  assert.equal(cell.isConnected, false);
  assert.deepEqual(callsOf('updateActiveTabs').at(-1), ['updateActiveTabs', []]);
});

test('F15: reloads older than 10 minutes stop counting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv } = openCell('kick', 'daily');
  for (const delay of [5000, 30000, 120000]) {
    await wv.dispatch('render-process-gone', { details: { reason: 'oom' } });
    t.mock.timers.tick(delay);
    await wv.dispatch('did-start-loading');
    await wv.dispatch('did-finish-load');
  }
  t.mock.timers.tick(11 * 60 * 1000);
  await wv.dispatch('render-process-gone', { details: { reason: 'oom' } });
  assert.match(logs().at(-1), /attempt 1\/3/);
  t.mock.timers.tick(5000);
  assert.equal(count(wv, 'reload'), 4);
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('F15: a failed load reloads, and its error page never counts as recovered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('youtube', '@chan', 'https://www.youtube.com/@chan/live');

  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED', validatedURL: wv.url });
  // Chromium's error page: dom-ready and a finish-load on the same URL.
  await wv.dispatch('dom-ready');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, 'true');
  // One outage, several events: still one pending reload.
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  t.mock.timers.tick(5000);
  assert.equal(count(wv, 'reload'), 1);

  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, undefined);
});

test('F15: a recovered page that never fires load still clears on dom-ready', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'noload');
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  t.mock.timers.tick(5000);
  await wv.dispatch('did-start-loading');
  await wv.dispatch('dom-ready');
  assert.equal(cell.dataset.crashed, undefined);
  // Off the platform (a consent or login bounce) is a working page too: the
  // overlay goes so the user can click through it. It fires no further
  // failure, so the overlay would otherwise stay over it for good. Not
  // logged as "recovered", since it is not the stream.
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  t.mock.timers.tick(30000);
  assert.equal(count(wv, 'reload'), 2);
  wv.url = 'https://accounts.google.com/ServiceLogin';
  const linesBefore = logs().length;
  await wv.dispatch('did-start-loading');
  await wv.dispatch('dom-ready');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, undefined, 'the overlay no longer covers the page');
  assert.ok(!logs().slice(linesBefore).some(l => /recovered/.test(l)), logs().slice(linesBefore).join('\n'));
  // A failed load off the platform still keeps it (and reloads).
  wv.url = 'https://consent.google.com/ml?continue=x';
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED', validatedURL: wv.url });
  await wv.dispatch('dom-ready');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, 'true', "Chromium's error page is never healthy");
  t.mock.timers.tick(120000);
  // Off the platform, recovery goes back to the stream itself rather than
  // reloading the page it failed on.
  assert.equal(count(wv, 'reload'), 2);
  const loads = wv.log.filter(e => e[0] === 'loadURL').map(e => e[1]);
  assert.equal(loads.length, 1);
  assert.match(loads[0], /^https:\/\/www\.twitch\.tv\/noload/);
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, undefined);
});

test('F15: a page back by another route cancels the pending recovery reload', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'rerouted');

  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  t.mock.timers.tick(5000);
  assert.equal(count(wv, 'reload'), 1);
  // The recovery reload fails too: the second one is 30 s out.
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED', validatedURL: wv.url });
  assert.match(logs().at(-1), /Reloading in 30s \(attempt 2\)/);

  // An extension install makes main reload every cell, and this one comes up.
  ml.reloadAllStreamContainers();
  assert.equal(count(wv, 'reload'), 2);
  await wv.dispatch('did-start-loading');
  await wv.dispatch('dom-ready');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, undefined);
  assert.ok(logs().some(l => /rerouted \(TWITCH\) recovered/.test(l)), logs().join('\n'));

  // The stale timer must not reload the working stream or spend a reload.
  t.mock.timers.tick(30000);
  assert.equal(count(wv, 'reload'), 2, 'no reload of the healthy page');
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  assert.match(logs().at(-1), /Reloading in 30s \(attempt 2\/3\)/, 'only the one real recovery reload counts');
  t.mock.timers.tick(30000);
  assert.equal(count(wv, 'reload'), 3);
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('F15: routine failures are ignored', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'calm');
  await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -3 });
  await wv.dispatch('did-fail-load', { isMainFrame: false, errorCode: -105 });
  await wv.dispatch('render-process-gone', { details: { reason: 'clean-exit' } });
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(cell.dataset.crashed, undefined);
  assert.equal(count(wv, 'reload'), 0);
});

test('F15: closing a cell cancels its pending reload and ignores the teardown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv } = openCell('twitch', 'gone');
  const { wv: healthy } = openCell('twitch', 'fine');
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  ml.removeStreamTab('twitch', 'gone');
  ml.removeStreamTab('twitch', 'fine');
  const linesAfterClose = logs().length;
  // Tearing the guest down may still report in.
  await wv.dispatch('render-process-gone', { details: { reason: 'killed' } });
  await healthy.dispatch('render-process-gone', { details: { reason: 'killed' } });
  await healthy.dispatch('did-fail-load', { isMainFrame: true, errorCode: -2 });
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(count(wv, 'reload') + count(healthy, 'reload'), 0);
  assert.equal(callsOf('closeStreamContainer').length, 0);
  assert.equal(logs().length, linesAfterClose, 'nothing announced for a closed cell');
});

test('F15: offline, recovery waits for the network instead of burning attempts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv } = openCell('twitch', 'wifi');
  online = false;
  await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -106 });
  t.mock.timers.tick(60 * 60 * 1000);
  assert.equal(count(wv, 'reload'), 0);
  assert.match(logs().at(-1), /Offline; will reload when the network is back/);
  assert.equal(windowListeners.online.length, 1);

  online = true;
  windowListeners.online.slice().forEach(fn => fn());
  assert.equal(windowListeners.online.length, 0);
  assert.match(logs().at(-1), /attempt 1\)/);
  t.mock.timers.tick(5000);
  assert.equal(count(wv, 'reload'), 1);
});

test('r2-10: a page back before the network event is not reloaded by it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'lagging');
  online = false;
  await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -106 });
  assert.equal(windowListeners.online.length, 1);

  // The user retries by hand and it works: navigator.onLine had not caught up.
  await cell.querySelector('.reload-btn').dispatch('click');
  assert.equal(windowListeners.online.length, 0, 'the manual reload drops the armed wait');
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, undefined);
  const linesBefore = logs().length;
  online = true;
  (windowListeners.online || []).slice().forEach(fn => fn());
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(count(wv, 'reload'), 1, 'only the manual reload');
  assert.deepEqual(logs().slice(linesBefore), []);

  // Same without the button: the page came back on its own before 'online'.
  online = false;
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -106 });
  assert.equal(windowListeners.online.length, 1);
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-finish-load');
  online = true;
  windowListeners.online.slice().forEach(fn => fn());
  assert.equal(windowListeners.online.length, 0);
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(count(wv, 'reload'), 1);
  assert.ok(!logs().some(l => /Reloading in/.test(l)), logs().join('\n'));

  // Still down when the network returns: recovery runs as before.
  online = false;
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -106 });
  online = true;
  windowListeners.online.slice().forEach(fn => fn());
  assert.match(logs().at(-1), /attempt 1\)/);
  t.mock.timers.tick(5000);
  assert.equal(count(wv, 'reload'), 2);
});

test('r2-9: a popped-out stream whose grid copy crash-loops keeps its pop-out window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'pip');
  await cell.querySelector('.popout-btn').dispatch('click');
  assert.equal(cell.dataset.poppedOut, 'true');
  assert.equal(cell.dataset.ghostMode, 'true', 'the grid copy is suspended');

  const crashLoop = async (delays) => {
    for (const delay of delays) {
      await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
      t.mock.timers.tick(delay);
      await wv.dispatch('did-start-loading');
      await wv.dispatch('did-finish-load');
      t.mock.timers.tick(60000);
    }
  };
  await crashLoop([5000, 30000, 120000]);
  assert.equal(count(wv, 'reload'), 3);
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  // close-stream-container would close the pop-out too (main closePopout).
  assert.equal(callsOf('closeStreamContainer').length, 0);
  assert.match(logs().at(-1), /did not fix the grid copy; leaving the pop-out window open/);
  // It stops retrying the grid copy and says so once.
  const linesBefore = logs().length;
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  // Longer than the longest backoff, shorter than the 10-minute window.
  t.mock.timers.tick(3 * 60 * 1000);
  assert.equal(count(wv, 'reload'), 3);
  assert.equal(logs().length, linesBefore);
  assert.equal(cell.dataset.crashed, 'true');

  // The pop-out closes: the grid copy is the stream again, gets a fresh
  // round of reloads (the 3 above are still inside the window, so without
  // the reset this would close it at once) and, if that fails too, the
  // normal close.
  ml.setCellPoppedOut('twitch', 'pip', false);
  assert.equal(cell.dataset.poppedOut, undefined);
  assert.equal(cell.dataset.ghostMode, 'false', 'the auto-ghost is undone');
  assert.match(logs().at(-1), /pip \(TWITCH\): page process crashed\. Reloading in 5s \(attempt 1\/3\)/);
  t.mock.timers.tick(5000);
  assert.equal(count(wv, 'reload'), 4);
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-finish-load');
  await crashLoop([30000, 120000]);
  assert.equal(count(wv, 'reload'), 6);
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  assert.deepEqual(callsOf('closeStreamContainer'), [['closeStreamContainer', 'twitch', 'pip']]);
  assert.match(logs().at(-1), /closing the stream/);
});

test('r2-9: closing the pop-out of a healthy stream reloads nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('kick', 'fine', 'https://kick.com/fine');
  await cell.querySelector('.popout-btn').dispatch('click');
  ml.setCellPoppedOut('kick', 'fine', false);
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(count(wv, 'reload'), 0);
  assert.equal(cell.dataset.crashed, undefined);
  // Unknown cell (already closed): nothing to do, nothing thrown.
  ml.setCellPoppedOut('kick', 'nobody', false);
});

test('F15: a reload click on a dead cell whose load goes silent is still followed up, and never closes it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'clicked');
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  t.mock.timers.tick(2000);
  await cell.querySelector('.reload-btn').dispatch('click');
  await wv.dispatch('did-start-loading'); // then nothing: cancelled or stalled
  for (let i = 0; i < 60; i++) {
    t.mock.timers.tick(60 * 1000);
    await wv.dispatch('did-start-loading');
  }
  assert.ok(count(wv, 'reload') >= 2, 'the silent click led to automatic attempts');
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('F15: a reload click on a cell that died off the platform loads its stream', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('youtube', 'offclick');
  wv.url = 'https://evil.example/landing';
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  await cell.querySelector('.reload-btn').dispatch('click');
  assert.equal(count(wv, 'reload'), 0, 'main would stop a reload of the off-platform page');
  const loads = wv.log.filter(e => e[0] === 'loadURL').map(e => e[1]);
  assert.equal(loads.length, 1);
  assert.match(loads[0], /^https:\/\/(www\.)?youtube\.com\//);
});

test('F15: a reload click on a healthy cell arms no watchdog', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'fine');
  await cell.querySelector('.reload-btn').dispatch('click');
  for (let i = 0; i < 20; i++) t.mock.timers.tick(60 * 1000);
  assert.equal(count(wv, 'reload'), 1, 'only the click');
  assert.equal(cell.dataset.crashed, undefined);
});

test('F15: the manual reload button takes over a pending automatic reload', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'manual');
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  await cell.querySelector('.reload-btn').dispatch('click');
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(count(wv, 'reload'), 1);
});

// ── F90 ─────────────────────────────────────────────────────────────────────

test('F90: a reload keeps the mute button and the audio in agreement', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset();
  const { cell, wv } = openCell('twitch', 'loud');
  const muteBtn = cell.querySelector('.mute-btn');
  const lastMute = () => wv.log.filter(e => e[0] === 'setAudioMuted').at(-1)?.[1];

  await wv.dispatch('dom-ready');
  assert.equal(lastMute(), true, 'a new cell starts muted');

  await muteBtn.dispatch('click');
  assert.equal(lastMute(), false);
  assert.equal(muteBtn.classList.contains('muted'), false);
  assert.equal(muteBtn.title, 'Mute Audio');

  // Reload button, recovery or an extension install: same dom-ready.
  await wv.dispatch('dom-ready');
  assert.equal(lastMute(), false, 'the user unmuted it, so it stays unmuted');
  assert.equal(muteBtn.classList.contains('muted'), false);
});

test('F90: a ghosted cell stays silent and suspended across a reload', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset();
  const { cell, wv } = openCell('twitch', 'ghosty');
  const muteBtn = cell.querySelector('.mute-btn');
  const ghostBtn = cell.querySelector('.ghost-mode-btn');
  const lastMute = () => wv.log.filter(e => e[0] === 'setAudioMuted').at(-1)?.[1];
  const suspends = () => wv.log.filter(e => e[0] === 'exec' && e[1] === inject.ghostSuspendScript).length;

  await muteBtn.dispatch('click'); // user unmutes
  await ghostBtn.dispatch('click'); // then ghosts it
  assert.equal(lastMute(), true, 'ghost mode mutes the page itself');
  assert.equal(suspends(), 1);

  // Toggling mute while ghosted changes the button, never the silence. The
  // toggle follows the button, not the webContents, which ghost muted.
  await muteBtn.dispatch('click');
  assert.equal(muteBtn.classList.contains('muted'), true);
  assert.equal(lastMute(), true);
  await muteBtn.dispatch('click');
  assert.equal(muteBtn.classList.contains('muted'), false);
  assert.equal(lastMute(), true);

  wv.log.length = 0;
  await wv.dispatch('dom-ready');
  assert.equal(lastMute(), true, 'reloaded while ghosted: still silent');
  // The player's <video> appears after dom-ready; suspension is retried.
  t.mock.timers.tick(30000);
  assert.equal(suspends(), 4);

  await ghostBtn.dispatch('click'); // un-ghost
  assert.equal(lastMute(), false, 'back to what the mute button says');
  wv.log.length = 0;
  await wv.dispatch('dom-ready');
  t.mock.timers.tick(30000);
  assert.equal(suspends(), 0, 'an un-ghosted cell is not re-suspended');
});

test('F90: un-ghosting while suspension retries are pending cancels them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset();
  const { cell, wv } = openCell('kick', 'flip', 'https://kick.com/flip');
  const ghostBtn = cell.querySelector('.ghost-mode-btn');
  await ghostBtn.dispatch('click');
  await wv.dispatch('dom-ready');
  t.mock.timers.tick(0);
  await ghostBtn.dispatch('click');
  wv.log.length = 0;
  t.mock.timers.tick(30000);
  assert.equal(wv.log.filter(e => e[0] === 'exec' && e[1] === inject.ghostSuspendScript).length, 0);
});

// ── G1.4 ────────────────────────────────────────────────────────────────────

test('G1.4: the quality script goes into exact platform hosts only', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset();
  const { wv } = openCell('twitch', 'hosty');
  const injected = () => wv.log.filter(e => e[0] === 'exec' && /__autoQualityDisabled/.test(e[1])).length;
  const cases = [
    ['https://www.twitch.tv/hosty', true],
    ['https://twitch.tv/hosty', true],
    ['https://kick.com/hosty', true],
    ['https://www.youtube.com/@hosty/live', true],
    ['https://twitch.tv.example.net/hosty', false],
    ['https://evil.tld/?next=twitch.tv', false],
    ['https://nottwitch.tv/x', false],
    ['http://www.twitch.tv/hosty', false],
    ['', false],
  ];
  for (const [url, expected] of cases) {
    wv.url = url;
    wv.log.length = 0;
    await wv.dispatch('dom-ready');
    assert.equal(injected() > 0, expected, url);
  }
});

// ── F42 ─────────────────────────────────────────────────────────────────────

// ── A new default quality ───────────────────────────────────────────────────

const qualityCalls = wv => wv.log.filter(e => e[0] === 'exec' && /^window\.__quality = /.test(e[1])).map(e => e[1]);

test('pages D2: a new default quality goes to every open page that was given another one, and only then', async () => {
  reset();
  const cells = [openCell('twitch', 'one'), openCell('kick', 'two'), openCell('youtube', 'three')];
  const off = openCell('twitch', 'byhand');
  await off.cell.querySelector('.quality-toggle-btn').dispatch('click');
  const loading = openCell('twitch', 'loading');
  const elsewhere = openCell('youtube', 'consent', 'https://consent.youtube.example/');
  const dead = openCell('kick', 'dead');
  for (const { wv } of [...cells, off, elsewhere, dead]) await wv.dispatch('dom-ready');
  await dead.wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  // Ghosted and popped-out copies are open streams like any other.
  await cells[1].cell.querySelector('.ghost-mode-btn').dispatch('click');
  cells[2].cell.dataset.poppedOut = 'true';
  const all = [...cells, off, loading, elsewhere, dead];
  const sent = () => all.map(({ wv }) => { const c = qualityCalls(wv); wv.log.length = 0; return c.length ? c.join() : '-'; });
  sent();

  // Saved with the same quality: no page is called at all.
  ml.applyDefaultQuality();
  assert.ok(all.every(({ wv }) => wv.log.length === 0));

  consoleEl.children = [];
  state.currentConfig.defaultQuality = 'source';
  // Between dom-ready and the end of the load Electron holds the call; a page
  // that got the old quality at dom-ready must not be passed over.
  cells[0].wv.isLoadingMainFrame = () => true;
  ml.applyDefaultQuality();
  const set = 'window.__quality = "source";';
  assert.deepEqual(sent(), [set, set, set, set, '-', '-', '-']);
  assert.deepEqual(logs(), ['[Quality] Default quality is now Source. Switching 3 open streams to it.'], 'the one switched off is not counted');
  ml.applyDefaultQuality();
  assert.deepEqual(sent(), ['-', '-', '-', '-', '-', '-', '-'], 'once');

  // The others get the current one with their next page.
  for (const { wv } of [loading, dead]) {
    await wv.dispatch('dom-ready');
    assert.ok(wv.log.some(e => e[0] === 'exec' && e[1].includes('window.__quality = "source";')));
  }
  // Being put back in the document: the call throws, and the others still get theirs.
  cells[0].wv.executeJavaScript = () => { throw new Error('The WebView must be attached to the DOM'); };
  state.currentConfig.defaultQuality = '360p';
  sent();
  ml.applyDefaultQuality();
  assert.equal(sent()[1], 'window.__quality = "360p";');
});

test('pages D3: the auto quality button starts the pick over, however short it was off', async () => {
  reset();
  const { cell, wv } = openCell('youtube', '@chan', 'https://www.youtube.com/@chan/live');
  await wv.dispatch('dom-ready');
  wv.log.length = 0;
  const btn = cell.querySelector('.quality-toggle-btn');
  await btn.dispatch('click');
  await btn.dispatch('click');
  assert.deepEqual(wv.log.map(e => e[1]), [inject.autoQualityScript(false), inject.autoQualityScript(true)]);
  assert.match(inject.autoQualityScript(true), /__qualitySet = null.*__autoQualityDisabled = false/);
  assert.equal(cell.dataset.autoQualityDisabled, 'false');
  assert.deepEqual(state.currentConfig.disabledAutoQuality, {});
});

test('F42 policy: theaterKeyDecision', async () => {
  const { theaterKeyDecision, ALT_T_PER_PAGE } = await load('src/theater-key.js');
  assert.equal(ALT_T_PER_PAGE, 1);
  const ok = { url: 'https://www.twitch.tv/x', windowFocused: true, cellVisible: true, focusOwner: 'none' };
  assert.deepEqual(theaterKeyDecision(0, ok), { send: true, focus: true, reason: 'ok' });
  assert.deepEqual(theaterKeyDecision(0, { ...ok, focusOwner: 'self' }), { send: true, focus: false, reason: 'ok' });
  assert.equal(theaterKeyDecision(0, { ...ok, focusOwner: 'other' }).send, true);
  assert.equal(theaterKeyDecision(1, ok).reason, 'cap');
  assert.equal(theaterKeyDecision(0, { ...ok, url: 'https://kick.com/x' }).reason, 'not-twitch');
  assert.equal(theaterKeyDecision(0, { ...ok, url: 'https://twitch.tv.evil.net/x' }).reason, 'not-twitch');
  assert.equal(theaterKeyDecision(0, { ...ok, url: undefined }).reason, 'not-twitch');
  assert.equal(theaterKeyDecision(0, { ...ok, windowFocused: false }).reason, 'not-visible');
  assert.equal(theaterKeyDecision(0, { ...ok, cellVisible: false }).reason, 'not-visible');
  assert.equal(theaterKeyDecision(0, { ...ok, focusOwner: 'editable' }).reason, 'user-busy');
  assert.equal(theaterKeyDecision(0, { ...ok, focusOwner: 'webview' }).reason, 'user-busy');
});

test('F42: Alt+T only for a visible Twitch cell, once per page, never out of an input', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset();
  const { cell, wv } = openCell('twitch', 'theatre');
  const ask = () => wv.dispatch('console-message', { message: '[Twitch Theater] Need Alt+T' });
  const sent = () => count(wv, 'input');

  // On the dashboard: the grid isn't visible, so nothing happens.
  await ask();
  assert.equal(sent(), 0);

  // Typing in Settings... and on the grid but typing in a form field.
  tabs.switchTab('multi-lurk');
  const input = doc.createElement('input');
  doc.body.appendChild(input);
  doc.activeElement = input;
  await ask();
  assert.equal(sent(), 0);
  assert.equal(doc.activeElement, input, 'focus stays in the field');

  // Another cell has focus (the user is using its chat).
  const other = doc.createElement('webview');
  doc.activeElement = other;
  await ask();
  assert.equal(sent(), 0);

  // The window isn't focused.
  doc.activeElement = doc.body;
  doc.focused = false;
  await ask();
  assert.equal(sent(), 0);

  // Visible, focused window, nobody typing: exactly one press.
  doc.focused = true;
  await ask();
  assert.equal(sent(), 2, 'keyDown + keyUp');
  assert.equal(count(wv, 'focus'), 1);
  for (let i = 0; i < 5; i++) await ask();
  assert.equal(sent(), 2, 'a page that still asks gets no second press');
  assert.equal(logs().filter(l => /Sent native Alt\+T/.test(l)).length, 1);

  // A new document gets a fresh allowance; focus already there isn't re-taken.
  await wv.dispatch('did-navigate');
  await ask();
  assert.equal(sent(), 4);
  assert.equal(count(wv, 'focus'), 1);
  // Focus goes back where it was once the key has landed.
  assert.equal(doc.activeElement, wv);
  t.mock.timers.tick(500);
  assert.equal(doc.activeElement, doc.body);

  // Hidden in single view of another stream.
  await wv.dispatch('did-navigate');
  openCell('twitch', 'other');
  tabs.switchTab('stream-twitch-other');
  await ask();
  assert.equal(sent(), 4);
  assert.ok(cell.isConnected);
});

test('F42: a stream excluded from the grid still gets its Alt+T when watched from its sidebar tab', async (t) => {
  // In single view style.css shows the maximized cell even when it is
  // excluded from the grid, so the user sees this page full-size.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset();
  const { cell, wv } = openCell('twitch', 'solo');
  openCell('twitch', 'rest');
  const ask = () => wv.dispatch('console-message', { message: '[Twitch Theater] Need Alt+T' });
  const toggle = doc.querySelector('[data-tab="stream-twitch-solo"] .grid-toggle-btn');
  await toggle.dispatch('click');
  assert.ok(cell.classList.contains('excluded-from-grid'));

  // Excluded on the grid view: hidden, so nothing is sent.
  tabs.switchTab('multi-lurk');
  await ask();
  assert.equal(count(wv, 'input'), 0);

  // Another stream full-size: still hidden.
  tabs.switchTab('stream-twitch-rest');
  await ask();
  assert.equal(count(wv, 'input'), 0);

  // Its own sidebar tab: on screen, one press.
  tabs.switchTab('stream-twitch-solo');
  assert.ok(grid.classList.contains('single-view'));
  assert.ok(cell.classList.contains('maximized'));
  await ask();
  assert.equal(count(wv, 'input'), 2, 'keyDown + keyUp');
  assert.ok(cell.classList.contains('excluded-from-grid'), 'still excluded from the grid view');
});

test('F42: every visible cell gets its Alt+T, and focus returns to where it was', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset();
  tabs.switchTab('multi-lurk');
  const { wv: a } = openCell('twitch', 'first');
  const { wv: b } = openCell('twitch', 'second');
  const ask = wv => wv.dispatch('console-message', { message: '[Twitch Theater] Need Alt+T' });

  // The user last clicked a toolbar button (not a text field).
  const button = doc.createElement('button');
  doc.body.appendChild(button);
  doc.activeElement = button;
  await ask(a);
  await ask(b); // a holds focus for a moment: b waits its turn
  assert.deepEqual([count(a, 'input'), count(b, 'input')], [2, 0]);
  t.mock.timers.tick(500);
  assert.equal(doc.activeElement, button, 'focus went back to the button');
  await ask(b);
  assert.deepEqual([count(a, 'input'), count(b, 'input')], [2, 2]);

  // If the user moves focus meanwhile, it is left alone.
  const input = doc.createElement('input');
  doc.body.appendChild(input);
  await b.dispatch('did-navigate');
  doc.activeElement = doc.body;
  await ask(b);
  doc.activeElement = input;
  t.mock.timers.tick(500);
  assert.equal(doc.activeElement, input);
});

test('F42: an off-Twitch page printing the string gets nothing', async () => {
  reset();
  tabs.switchTab('multi-lurk');
  const { wv } = openCell('twitch', 'spoof', 'https://www.twitch.tv.example.net/spoof');
  await wv.dispatch('console-message', { message: 'ad says [Twitch Theater] Need Alt+T' });
  wv.url = 'https://kick.com/spoof';
  await wv.dispatch('console-message', { message: '[Twitch Theater] Need Alt+T' });
  assert.equal(count(wv, 'input'), 0);
  assert.equal(count(wv, 'focus'), 0);
});

// ── F88 ─────────────────────────────────────────────────────────────────────

const activeTab = () => doc.querySelector('.tab-content.active')?.id;

test('F88: main closing a stream leaves a user on a static tab where they are', () => {
  reset();
  openCell('twitch', 'a');
  openCell('twitch', 'b');
  openCell('kick', 'c');
  tabs.switchTab('settings');
  ml.removeStreamTab('twitch', 'a'); // offline auto-close / preemption
  assert.equal(activeTab(), 'tab-settings');
  assert.ok(doc.querySelector('.nav-btn[data-tab="settings"]').classList.contains('active'));
  // Closing everything (closeAllStreamTabs) also leaves them there.
  ml.closeAllStreamTabs();
  assert.equal(activeTab(), 'tab-settings');
});

test('F88: closing the stream being watched full-size falls back to the grid', () => {
  reset();
  openCell('twitch', 'a');
  openCell('twitch', 'b');
  tabs.switchTab('stream-twitch-a');
  assert.ok(grid.classList.contains('single-view'));
  ml.removeStreamTab('twitch', 'a');
  assert.equal(activeTab(), 'tab-multi-lurk');
  assert.equal(grid.classList.contains('single-view'), false);
  assert.ok(doc.getElementById('multi-lurk-tab-btn').classList.contains('active'));
});

test('F88: the grid view stays the grid view; the last close still goes to the dashboard', () => {
  reset();
  openCell('twitch', 'a');
  openCell('twitch', 'b');
  tabs.switchTab('multi-lurk');
  ml.removeStreamTab('twitch', 'a');
  assert.equal(activeTab(), 'tab-multi-lurk');
  // Watching another stream full-size: closing a background one keeps it.
  openCell('twitch', 'c');
  tabs.switchTab('stream-twitch-c');
  ml.removeStreamTab('twitch', 'b');
  assert.equal(activeTab(), 'tab-multi-lurk');
  assert.ok(doc.getElementById('grid-cell-twitch-c').classList.contains('maximized'));
  assert.ok(grid.classList.contains('single-view'));
  ml.removeStreamTab('twitch', 'c');
  assert.equal(activeTab(), 'tab-dashboard');
});

// ── F49 ─────────────────────────────────────────────────────────────────────

test('F49: a dashed username shows its own cell, not a prefix match', async () => {
  const { streamTabId, gridCellId, gridCellIdForTab } = await load('src/state.js');
  for (const [p, u] of [['kick', 'some-user'], ['youtube', '@foo-bar'], ['twitch', 'xqc'], ['kick', 'a-b-c-d'], ['youtube', '@Mixed-Case']]) {
    assert.equal(gridCellIdForTab(streamTabId(p, u)), gridCellId(p, u), `${p}/${u}`);
  }
  assert.equal(gridCellIdForTab('settings'), '');
  assert.equal(gridCellIdForTab(undefined), '');

  reset();
  openCell('kick', 'some', 'https://kick.com/some');
  openCell('kick', 'some-user', 'https://kick.com/some-user');
  openCell('youtube', '@foo-bar', 'https://www.youtube.com/@foo-bar/live');
  const maximized = () => grid.children.filter(c => c.classList.contains('maximized')).map(c => c.id);

  // Clicking the sidebar tab is what calls switchTab.
  await doc.querySelector('[data-tab="stream-kick-some-user"]').dispatch('click', { target: doc.querySelector('[data-tab="stream-kick-some-user"]') });
  assert.deepEqual(maximized(), ['grid-cell-kick-some-user']);
  tabs.switchTab('stream-youtube-@foo-bar');
  assert.deepEqual(maximized(), ['grid-cell-youtube-@foo-bar']);
  tabs.switchTab('stream-kick-some');
  assert.deepEqual(maximized(), ['grid-cell-kick-some']);
  assert.equal(activeTab(), 'tab-multi-lurk');
});

// ── 8/20: the channel started a new broadcast ───────────────────────────────

const LIVE = 'https://www.youtube.com/@chan/live';
const loadsOf = wv => wv.log.filter(e => e[0] === 'loadURL').map(e => e[1]);

test('8: a refresh loads the channel address, never the page the cell is on', async () => {
  reset();
  // The cell has moved to the finished broadcast's own address.
  const { cell, wv } = openCell('youtube', '@chan', 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
  const other = openCell('twitch', 'other');
  api.calls.length = 0;
  await ml.refreshStreamTab('youtube', '@Chan');
  assert.deepEqual(loadsOf(wv), [LIVE]);
  assert.equal(count(wv, 'reload'), 0, 'a reload would bring the finished video back');
  assert.deepEqual(other.wv.log, []);
  // The same cell, in the same place, and nothing for main to count.
  assert.equal(doc.getElementById('grid-cell-youtube-@chan'), cell);
  assert.deepEqual(api.calls, []);
  // No cell (closed in the meantime): nothing to do.
  await ml.refreshStreamTab('youtube', '@gone');
});

// The page's answer to "which video are you on": a value, or a function that
// returns a promise.
function onVideo(wv, answer) {
  const run = wv.executeJavaScript;
  wv.asked = 0;
  wv.executeJavaScript = (code) => {
    if (code !== inject.playingVideoScript) return run(code);
    wv.asked++;
    return typeof answer === 'function' ? answer() : Promise.resolve(answer);
  };
}

test('scan#2: a cell that is on the new broadcast already is left alone', async () => {
  reset();
  // The playback watch loaded the channel again when the old one ended.
  const { wv } = openCell('youtube', '@chan', LIVE);
  onVideo(wv, 'BBBBBBBBBBB');
  await ml.refreshStreamTab('youtube', '@Chan', 'BBBBBBBBBBB');
  assert.deepEqual([wv.asked, loadsOf(wv), count(wv, 'reload')], [1, [], 0]);
  assert.match(logs().at(-1), /@Chan \(YOUTUBE\) is already on that broadcast\./, 'main has just logged that it is being loaded');
  // In the tray too, where a load takes the page out of the document.
  doc.visibilityState = 'hidden';
  const src = wv.getAttribute('src');
  wv.setAttribute('src', 'https://www.youtube.com/unchanged');
  await ml.refreshStreamTab('youtube', '@chan', 'BBBBBBBBBBB');
  assert.equal(wv.getAttribute('src'), 'https://www.youtube.com/unchanged');
  await ml.refreshStreamTab('youtube', '@chan', 'CCCCCCCCCCC');
  assert.equal(wv.getAttribute('src'), src, 'the next broadcast is loaded there');
});

test('scan#2: any other answer, or none, and the channel is loaded once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const answers = {
    'the old broadcast': 'AAAAAAAAAAA', 'nothing it can name': '', 'not a YouTube page': undefined,
    'navigated away': () => Promise.reject(new Error('Script failed to execute')),
    'not attached': () => { throw new Error('The WebView must be attached to the DOM'); },
  };
  for (const [what, answer] of Object.entries(answers)) {
    reset();
    const { wv } = openCell('youtube', '@chan', LIVE);
    onVideo(wv, answer);
    await ml.refreshStreamTab('youtube', '@chan', 'BBBBBBBBBBB');
    assert.deepEqual([wv.asked, loadsOf(wv)], [1, [LIVE]], what);
  }
  // Not asked at all while it could not answer: loading, or down.
  for (const state of ['loading', 'crashed']) {
    reset();
    const { cell, wv } = openCell('youtube', '@chan', LIVE);
    onVideo(wv, 'BBBBBBBBBBB');
    if (state === 'loading') wv.isLoadingMainFrame = () => true;
    else cell.dataset.crashed = 'true';
    await ml.refreshStreamTab('youtube', '@chan', 'BBBBBBBBBBB');
    assert.deepEqual([wv.asked, loadsOf(wv)], [0, [LIVE]], state);
  }
  // Hung: loaded after five seconds, and a late answer changes nothing.
  reset();
  const { wv } = openCell('youtube', '@chan', LIVE);
  let late;
  onVideo(wv, () => new Promise((resolve) => { late = resolve; }));
  const refresh = ml.refreshStreamTab('youtube', '@chan', 'BBBBBBBBBBB');
  t.mock.timers.tick(4999);
  await Promise.resolve();
  assert.deepEqual(loadsOf(wv), []);
  t.mock.timers.tick(1);
  await refresh;
  late('BBBBBBBBBBB');
  await Promise.resolve();
  assert.deepEqual(loadsOf(wv), [LIVE]);
});

test('scan#2: a cell closed while its page was being asked is not loaded', async () => {
  reset();
  const { wv } = openCell('youtube', '@chan', LIVE);
  let answer;
  onVideo(wv, () => new Promise((resolve) => { answer = resolve; }));
  const refresh = ml.refreshStreamTab('youtube', '@chan', 'BBBBBBBBBBB');
  ml.removeStreamTab('youtube', '@chan');
  const again = openCell('youtube', '@chan', LIVE).wv; // opened again at once: a page of its own
  answer('AAAAAAAAAAA');
  await refresh;
  assert.deepEqual([loadsOf(wv), loadsOf(again)], [[], []]);
});

test('8: a refreshed cell gets its mute, ghost mode and quality back', async () => {
  reset();
  const { cell, wv } = openCell('youtube', '@chan', LIVE);
  await cell.querySelector('.mute-btn').dispatch('click');
  assert.equal(wv.muted, false);
  await ml.refreshStreamTab('youtube', '@chan');
  wv.muted = true; // the new page
  await wv.dispatch('dom-ready');
  assert.equal(wv.muted, false, 'unmuted by the user, so unmuted again');
  assert.ok(wv.log.some(e => e[0] === 'exec' && e[1].includes('__autoQualityDisabled')));
});

test('8: a refresh takes over from a pending recovery reload, and is watched like one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('youtube', '@chan', LIVE);
  await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
  await ml.refreshStreamTab('youtube', '@chan');
  t.mock.timers.tick(5000);
  assert.deepEqual([loadsOf(wv), count(wv, 'reload')], [[LIVE], 0], 'the reload that was due did not interrupt it');
  // It never finishes: recovery picks the dead cell up again.
  t.mock.timers.tick(55 * 1000);
  t.mock.timers.tick(5000);
  assert.equal(count(wv, 'reload'), 1);
  await wv.dispatch('did-start-loading');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, undefined);
});

test('10: the chat button of a Kick cell uses the address the scan found', async () => {
  reset();
  state.currentStatuses = [{ platform: 'kick', username: 'Foo_Bar', isLive: true, resolvedUrl: 'https://kick.com/foo-bar' }];
  const { cell } = openCell('kick', 'Foo_Bar', 'https://kick.com/foo-bar');
  assert.equal(cell.querySelector('webview').getAttribute('src'), 'https://kick.com/foo-bar');
  await cell.querySelector('.chat-popout-btn').dispatch('click');
  const plain = openCell('kick', 'plain').cell;
  await plain.querySelector('.chat-popout-btn').dispatch('click');
  assert.deepEqual(callsOf('openExternal'), [['openExternal', 'https://kick.com/foo-bar'], ['openExternal', 'https://kick.com/plain']]);
});

test('scan#3: a Kick cell keeps its address when the scan has no good answer for it any more', async () => {
  const SLUG = 'https://kick.com/foo-bar';
  const status = (extra) => ({ platform: 'kick', username: 'Foo_Bar', isLive: false, ...extra });
  const without = {
    'no status (off the list)': [],
    'a failed check that had to start over from the name': [status({ error: 'Status 404', resolvedUrl: 'https://kick.com/foo_bar' })],
    'the platform switched off': [status({ skipped: true })],
  };
  for (const [what, statuses] of Object.entries(without)) {
    // Learned when it was opened, or from a later scan.
    for (const late of [false, true]) {
      reset();
      const known = [status({ isLive: true, resolvedUrl: SLUG })];
      if (!late) state.currentStatuses = known;
      const { wv } = openCell('kick', 'Foo_Bar', SLUG);
      if (late) {
        state.currentStatuses = known;
        await ml.pollPlayback();
      }
      state.currentStatuses = statuses;
      const reload = doc.getElementById('grid-cell-kick-foo_bar').querySelector('.reload-btn');
      await reload.dispatch('click');
      assert.deepEqual([count(wv, 'reload'), loadsOf(wv)], [1, []], `${what}: the page it is on`);
      wv.url = 'https://kick.com/raided';
      await reload.dispatch('click');
      assert.deepEqual(loadsOf(wv), [SLUG], `${what}: back to the channel`);
      doc.visibilityState = 'hidden';
      ml.reloadAllStreamContainers();
      assert.equal(wv.getAttribute('src'), SLUG, `${what}: in the tray`);
      await doc.getElementById('grid-cell-kick-foo_bar').querySelector('.chat-popout-btn').dispatch('click');
      assert.deepEqual(callsOf('openExternal'), [['openExternal', SLUG]], what);
    }
  }
  // A newer good answer still wins.
  reset();
  state.currentStatuses = [status({ isLive: true, resolvedUrl: SLUG })];
  const { cell, wv } = openCell('kick', 'Foo_Bar', SLUG);
  state.currentStatuses = [status({ isLive: true, resolvedUrl: 'https://kick.com/foo_bar' })];
  await cell.querySelector('.reload-btn').dispatch('click');
  assert.deepEqual(loadsOf(wv), ['https://kick.com/foo_bar']);
});

// ── Playback watch (rules in renderer-playback-watch.test.js) ───────────────

const reportsFor = key => callsOf('reportPlayback').flatMap(c => c[1]).filter(r => r.key === key).map(r => r.state);

// A probe answer for one <video>.
let docId = 0;
function player(video = {}, extra = {}) {
  const v = { t: 0, rs: 4, paused: false, ended: false, muted: false, ahead: 3, byHand: false, ...video };
  return {
    doc: docId, pageHidden: false, focused: false, idleMs: 0, movedByHand: false, videos: [v], main: v,
    player: 'playing', gate: false, prompt: false, ytError: false, ...extra,
  };
}
// The user clicked in a page and is at work in it, as measured in the app: the
// focus is in the webview, so the page around it has none, and the page in it
// has. In another window, neither has.
function clickIn(wv) { doc.activeElement = wv; doc.focused = false; }
const atWork = (s, idleMs = 2000) => ({ ...s, focused: true, idleMs });
const NO_PLAYER = { videos: [], main: null, player: null };
const GATE = () => player({ rs: 0, paused: true, ahead: 0 }, { gate: true });

// `ms` of the app's own polls. `each` runs before every one.
async function watchFor(t, ms, each = () => {}) {
  for (let at = 0; at < ms; at += PLAYBACK_POLL_MS) {
    t.mock.timers.tick(PLAYBACK_POLL_MS);
    each();
    await ml.pollPlayback();
  }
}
const playing = wv => { let s = 100; return () => { s += 13; wv.sample = player({ t: s }); }; };

test('finding 1: a dead player gets one reload and says when it plays again; a healthy cell gets nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'gated');
  const { wv: fine } = openCell('twitch', 'fine');
  const runA = playing(wv);
  const runB = playing(fine);
  await watchFor(t, 60000, () => { runA(); runB(); });
  assert.deepEqual([...new Set(reportsFor('twitch:gated'))], ['starting', 'playing']);

  // No event of any kind says that this player gave up.
  await watchFor(t, 60000, () => { wv.sample = GATE(); runB(); });
  assert.equal(count(wv, 'reload'), 1);
  assert.equal(cell.dataset.crashed, 'true', 'under the "Reconnecting" overlay while it loads');
  assert.match(logs().at(-1), /gated \(TWITCH\): the player stopped with an error\. Loading the stream again\./);
  assert.equal(reportsFor('twitch:gated').at(-1), 'error');

  await wv.dispatch('did-start-loading');
  await wv.dispatch('dom-ready');
  await wv.dispatch('did-finish-load');
  assert.equal(cell.dataset.crashed, undefined);
  assert.ok(!logs().some(l => /recovered/.test(l)), 'a page that loads is not yet a stream that plays');
  docId += 1;
  await watchFor(t, 60000, () => { runA(); runB(); });
  assert.equal(logs().filter(l => /gated \(TWITCH\) is playing again/.test(l)).length, 1);
  assert.equal(reportsFor('twitch:gated').at(-1), 'playing');

  assert.equal(count(wv, 'reload'), 1);
  assert.equal(count(fine, 'reload') + loadsOf(fine).length, 0);
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('finding 1: a player that stays dead for hours costs few reloads and never the cell', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv } = openCell('twitch', 'hopeless');
  let seen = 0;
  for (let at = 0; at < 8 * 60 * 60000; at += PLAYBACK_POLL_MS) {
    t.mock.timers.tick(PLAYBACK_POLL_MS);
    wv.sample = GATE();
    await ml.pollPlayback();
    if (count(wv, 'reload') > seen) {
      seen = count(wv, 'reload');
      docId += 1;
      await wv.dispatch('did-start-loading');
      await wv.dispatch('did-finish-load');
    }
  }
  assert.ok(seen >= 15 && seen <= 18, `${seen} reloads in 8 h`);
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('finding 1: a reload for a dead player that fails to load goes on as a load failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'outage');
  await watchFor(t, 60000, playing(wv));
  await watchFor(t, 60000, () => { wv.sample = GATE(); });
  assert.equal(count(wv, 'reload'), 1);
  for (const delay of [5000, 30000, 120000, 120000, 120000]) {
    await wv.dispatch('did-start-loading');
    await wv.dispatch('did-fail-load', { isMainFrame: true, errorCode: -324, errorDescription: 'ERR_EMPTY_RESPONSE', validatedURL: wv.url });
    await ml.pollPlayback(); // the error page is never asked anything
    t.mock.timers.tick(delay);
  }
  assert.equal(count(wv, 'reload'), 6);
  assert.equal(cell.dataset.crashed, 'true');
  assert.equal(reportsFor('twitch:outage').at(-1), 'error');
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('findings 1 and 22: anywhere but on its channel a cell loads its stream, by hand and by itself', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  for (const url of ['https://www.twitch.tv/login?client_id=x', 'https://id.twitch.tv/oauth2/authorize?x=1', 'https://www.twitch.tv/raided']) {
    reset();
    const { cell, wv } = openCell('twitch', 'astray');
    wv.url = url;
    await cell.querySelector('.reload-btn').dispatch('click');
    assert.deepEqual([count(wv, 'reload'), loadsOf(wv)], [0, ['https://www.twitch.tv/astray']], `button, ${url}`);
    await wv.dispatch('render-process-gone', { details: { reason: 'crashed' } });
    t.mock.timers.tick(5000);
    assert.deepEqual([count(wv, 'reload'), loadsOf(wv).length], [0, 2], `recovery, ${url}`);
  }
  // On its own page it reloads, whatever the case, slash or query.
  for (const url of ['https://www.twitch.tv/astray', 'https://twitch.tv/Astray/?referrer=raid#x']) {
    reset();
    const { cell, wv } = openCell('twitch', 'astray', url);
    await cell.querySelector('.reload-btn').dispatch('click');
    assert.deepEqual([count(wv, 'reload'), loadsOf(wv)], [1, []], url);
  }
});

test('cells: a page is started afresh in the tray, where a reload would never play', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('kick', 'tray');
  const { cell: other, wv: healthy } = openCell('twitch', 'steady');
  const attached = [];
  const container = wv.parentNode;
  const append = container.appendChild;
  container.appendChild = (el) => { attached.push([el === wv, el.getAttribute('src'), el.isConnected]); return append.call(container, el); };
  await watchFor(t, 60000, playing(wv));

  doc.visibilityState = 'hidden';
  await watchFor(t, 60000, () => { wv.sample = player({ rs: 0, paused: true, ahead: 0 }, { player: null, pageHidden: true }); });
  assert.deepEqual(attached, [[true, 'https://kick.com/tray', false]], 'the same element, taken out and put back');
  assert.equal(cell.querySelector('webview'), wv);
  assert.deepEqual([count(wv, 'reload'), loadsOf(wv)], [0, []]);
  assert.equal(other.querySelector('webview'), healthy);

  // An extension change reloads every cell, with the window away as well.
  ml.reloadAllStreamContainers();
  assert.equal(attached.length, 2);
  assert.deepEqual([count(wv, 'reload'), count(healthy, 'reload')], [0, 0]);
  assert.equal(healthy.isConnected, true);
});

test('finding 22: Twitch\'s login page is left after 10 s, once in 10 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv } = openCell('twitch', 'expired');
  const goTo = async (url) => { wv.url = url; await wv.dispatch('did-navigate', { url }); };

  // A sign-in passes through in a second.
  await goTo('https://id.twitch.tv/oauth2/authorize?x=1');
  t.mock.timers.tick(1000);
  await goTo('https://www.twitch.tv/expired');
  t.mock.timers.tick(60000);
  assert.deepEqual(loadsOf(wv), []);

  // From one login page to the other is still one visit.
  await goTo('https://id.twitch.tv/oauth2/authorize?x=1');
  t.mock.timers.tick(4000);
  await goTo('https://www.twitch.tv/login');
  t.mock.timers.tick(5999);
  assert.deepEqual(loadsOf(wv), []);
  t.mock.timers.tick(1);
  assert.deepEqual([count(wv, 'reload'), loadsOf(wv)], [0, ['https://www.twitch.tv/expired']]);
  assert.match(logs().at(-1), /expired \(TWITCH\): Twitch is showing its login page\. Loading the stream again\./);
  assert.deepEqual(reportsFor('twitch:expired'), ['login'], 'main hears of it at once');

  // Sent straight back there: no second load for ten minutes.
  await wv.dispatch('did-finish-load');
  await goTo('https://www.twitch.tv/login');
  await watchFor(t, 9 * 60000);
  assert.equal(loadsOf(wv).length, 1);
  await watchFor(t, 2 * 60000);
  assert.equal(loadsOf(wv).length, 2);
});

test('finding 22: a user signing in inside the cell is not pulled away', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv } = openCell('twitch', 'typing');
  wv.url = 'https://www.twitch.tv/login';
  clickIn(wv);
  await wv.dispatch('did-navigate', { url: wv.url });
  await watchFor(t, 60 * 60000, () => { wv.sample = atWork(player({}, NO_PLAYER)); });
  assert.deepEqual(loadsOf(wv), [], 'typing in it for an hour, window in front');
  // Off to a password manager: ten minutes, counted from the login page, or
  // from the last thing they did on it.
  for (const typed of [false, true]) {
    reset();
    const { wv: away } = openCell('twitch', 'away');
    away.url = 'https://www.twitch.tv/login';
    clickIn(away);
    await away.dispatch('did-navigate', { url: away.url });
    if (typed) await watchFor(t, 8 * 60000, () => { away.sample = atWork(player({}, NO_PLAYER)); });
    away.sample = player({}, NO_PLAYER);
    await watchFor(t, 9 * 60000);
    assert.deepEqual(loadsOf(away), []);
    await watchFor(t, 90 * 1000);
    assert.equal(loadsOf(away).length, 1);
  }
});

test('finding 22: closing a cell on the login page cancels the wait', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv } = openCell('twitch', 'closing');
  wv.url = 'https://www.twitch.tv/login';
  await wv.dispatch('did-navigate', { url: wv.url });
  ml.removeStreamTab('twitch', 'closing');
  t.mock.timers.tick(60000);
  assert.deepEqual(loadsOf(wv), []);
  assert.equal(callsOf('reportPlayback').length, 0);
});

test('finding 16: a content prompt marks the cell and its sidebar tab, says so once, and is left to the user', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('kick', 'mature');
  const tab = doc.querySelector('[data-tab="stream-kick-mature"]');
  const badge = cell.querySelector('.stream-cell-needs-click');
  assert.equal(badge.textContent, 'Needs a click');
  const prompt = () => { wv.sample = player({ rs: 1, paused: true, ahead: 0 }, { player: null, prompt: true }); };

  await watchFor(t, 60 * 60000, prompt);
  assert.deepEqual([cell.dataset.needsClick, tab.dataset.needsClick], ['true', 'true']);
  assert.match(tab.title, /mature is waiting on a content prompt/);
  assert.equal(logs().filter(l => l === '[Lurk] mature (KICK) is waiting on a content prompt. Open the cell and answer it.').length, 1);
  assert.deepEqual([count(wv, 'reload'), loadsOf(wv), count(wv, 'input')], [0, [], 0]);
  assert.ok(wv.log.every(e => e[0] !== 'exec' || e[1] === inject.playbackProbeScript), 'nothing is run in the page but the probe');
  assert.equal(reportsFor('kick:mature').at(-1), 'prompt');

  // Ghosted, the page takes no clicks, and the badge says what to do.
  assert.doesNotMatch(badge.title, /Ghost Mode/);
  await cell.querySelector('.ghost-mode-btn').dispatch('click');
  assert.match(badge.title, /Turn Ghost Mode off/);
  await cell.querySelector('.ghost-mode-btn').dispatch('click');
  assert.doesNotMatch(badge.title, /Ghost Mode/);

  await watchFor(t, 2 * PLAYBACK_POLL_MS, playing(wv));
  assert.deepEqual([cell.dataset.needsClick, tab.dataset.needsClick], [undefined, undefined]);
  assert.equal(tab.title, 'Watch mature on KICK');
});

test('finding 1: a hung or loading cell is not judged', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv: busy } = openCell('twitch', 'busy');
  busy.isLoadingMainFrame = () => true;
  const { wv: hung } = openCell('twitch', 'hung');
  hung.executeJavaScript = () => new Promise(() => {});
  // The first look waits for its answer; after that there is nothing to ask.
  const first = ml.pollPlayback();
  t.mock.timers.tick(5000);
  await first;
  await watchFor(t, 60 * 60000, () => { busy.sample = GATE(); });
  assert.deepEqual([count(busy, 'reload'), count(hung, 'reload')], [0, 0]);
  assert.equal(callsOf('reportPlayback').length, 0);
});

test('5-D1: the grid copy of a popped-out stream is looked after like any other cell', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('twitch', 'floating');
  const { cell: fineCell, wv: fine } = openCell('kick', 'fine');
  for (const c of [cell, fineCell]) await c.querySelector('.popout-btn').dispatch('click');
  const runA = playing(wv);
  const runB = playing(fine);
  await watchFor(t, 60000, () => { runA(); runB(); });
  assert.equal(reportsFor('twitch:floating').at(-1), 'playing');

  await watchFor(t, 60000, () => { wv.sample = GATE(); runB(); });
  assert.equal(count(wv, 'reload'), 1, 'a network drop kills this copy as well');
  assert.equal(reportsFor('twitch:floating').at(-1), 'error');
  assert.match(logs().at(-1), /floating \(TWITCH, the copy in the grid\): the player stopped with an error\. Loading the stream again\./);
  await wv.dispatch('did-start-loading');
  await wv.dispatch('dom-ready');
  await wv.dispatch('did-finish-load');
  assert.equal(wv.muted, true, 'and it comes back as silent as it was');
  docId += 1;
  await watchFor(t, 60 * 60000, () => { runA(); runB(); });
  assert.equal(reportsFor('twitch:floating').at(-1), 'playing');
  assert.deepEqual([count(wv, 'reload'), count(fine, 'reload'), loadsOf(fine)], [1, 0, []]);
  assert.deepEqual([cell.dataset.poppedOut, cell.dataset.ghostMode], ['true', 'true']);
  assert.equal(callsOf('closeStreamContainer').length, 0);
});

test('8-D7: a page the user opened in a cell is theirs while they are in it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  tabs.switchTab('multi-lurk');
  const { wv } = openCell('twitch', 'browsing');
  await watchFor(t, 60000, playing(wv));
  // Twitch's settings open in the same document, with no player in it.
  wv.url = 'https://www.twitch.tv/settings/profile';
  const settings = () => { wv.sample = player({}, NO_PLAYER); };
  const typing = () => { wv.sample = atWork(player({}, NO_PLAYER)); };
  clickIn(wv);
  await watchFor(t, 60 * 60000, typing);
  assert.deepEqual([loadsOf(wv), count(wv, 'reload')], [[], 0], 'typing there for an hour');
  // Off to a password manager: ten minutes from when they were last here.
  await watchFor(t, 9 * 60000, settings);
  assert.deepEqual(loadsOf(wv), []);
  await watchFor(t, 4 * 60000, settings);
  assert.deepEqual(loadsOf(wv), ['https://www.twitch.tv/browsing'], 'a cell left there goes back to its stream');

  // Gone from the PC with the focus still in the page: it stays there all
  // night, and the stream must not be dead for as long.
  reset();
  const { wv: asleep } = openCell('twitch', 'asleep');
  await watchFor(t, 60000, playing(asleep));
  asleep.url = 'https://www.twitch.tv/raided';
  clickIn(asleep);
  let idle = 0;
  const lingering = () => { idle += PLAYBACK_POLL_MS; asleep.sample = atWork(GATE(), idle); };
  await watchFor(t, 9 * 60000, lingering);
  assert.deepEqual(loadsOf(asleep), []);
  await watchFor(t, 2 * 60000, lingering);
  assert.deepEqual(loadsOf(asleep), ['https://www.twitch.tv/asleep']);

  // Clicked somewhere else in the app: two minutes, as before.
  reset();
  const { wv: left } = openCell('twitch', 'left');
  await watchFor(t, 60000, playing(left));
  left.url = 'https://www.twitch.tv/directory';
  clickIn(left);
  await watchFor(t, 5 * 60000, () => { left.sample = atWork(player({}, NO_PLAYER)); });
  assert.deepEqual(loadsOf(left), []);
  doc.activeElement = doc.body;
  doc.focused = true;
  await watchFor(t, 3 * 60000, () => { left.sample = player({}, NO_PLAYER); });
  assert.deepEqual(loadsOf(left), ['https://www.twitch.tv/left']);

  // 4-D5: the window put away while the focus was in the page. Nobody is at
  // work in a window that is in the tray, and the page still says it is.
  reset();
  const { wv: tray } = openCell('twitch', 'tray');
  await watchFor(t, 60000, playing(tray));
  tray.url = 'https://www.twitch.tv/directory';
  clickIn(tray);
  const inTray = () => { tray.sample = atWork(player({}, NO_PLAYER)); };
  await watchFor(t, 60000, inTray);
  doc.visibilityState = 'hidden';
  tray.setAttribute('src', 'https://www.twitch.tv/unchanged');
  await watchFor(t, 3 * 60000, inTray);
  assert.equal(tray.getAttribute('src'), 'https://www.twitch.tv/tray', 'loaded again, in the way that works in the tray');
});

// ── A new broadcast in a YouTube cell somebody is using (1-D2) ──────────────

test('1-D2: a YouTube page the user went to is theirs until they have left it, and then the new broadcast comes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const NEW = 'BBBBBBBBBBB';
  const pages = [
    ['their settings', 'https://www.youtube.com/account', () => player({}, { ...NO_PLAYER, movedByHand: true })],
    ['another video they picked', 'https://www.youtube.com/watch?v=USERSCHOICE', () => player({ t: Date.now() / 1000 }, { movedByHand: true })],
    ['a video that has ended', 'https://www.youtube.com/watch?v=USERSCHOICE', () => player({ t: 90, ended: true, paused: true }, { player: 'ended', movedByHand: true })],
    ['the old broadcast, paused', LIVE, () => player({ t: 46817.42, paused: true, ahead: 12, byHand: true }, { player: 'paused' })],
  ];
  for (const [what, url, answer] of pages) {
    reset();
    tabs.switchTab('multi-lurk');
    const { wv } = openCell('youtube', '@chan', LIVE);
    await watchFor(t, 60000, playing(wv));
    onVideo(wv, 'AAAAAAAAAAA');
    wv.url = url;
    clickIn(wv);
    const there = () => { wv.sample = atWork(answer()); };
    await watchFor(t, 60000, there);
    await ml.refreshStreamTab('youtube', '@Chan', NEW);
    await watchFor(t, 60 * 60000, there);
    assert.deepEqual([loadsOf(wv), count(wv, 'reload')], [[], 0], `${what}: an hour later`);
    assert.equal(logs().filter(l => /You are using the page of @Chan \(YOUTUBE\)/.test(l)).length, 1, what);
    // They click somewhere else in the app.
    doc.activeElement = doc.body;
    doc.focused = true;
    await watchFor(t, PLAYBACK_POLL_MS, () => { wv.sample = answer(); });
    await new Promise(setImmediate);
    assert.deepEqual([loadsOf(wv), count(wv, 'reload')], [[LIVE], 0], `${what}: at the next look`);
    // Once.
    wv.url = LIVE;
    onVideo(wv, NEW);
    await watchFor(t, 60 * 60000, playing(wv));
    assert.equal(loadsOf(wv).length, 1, what);
  }
});

test('1-D2: a new broadcast is loaded at once where the user only clicked in the page, or was taken along by YouTube', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  for (const [what, url, extra] of [
    ['a click on the volume of the old broadcast', LIVE, {}],
    ['a video YouTube went on to', 'https://www.youtube.com/watch?v=nextUpNext1', {}],
    ['nobody in the page', 'https://www.youtube.com/watch?v=USERSCHOICE', { movedByHand: true }],
  ]) {
    reset();
    const { wv } = openCell('youtube', '@chan', LIVE);
    await watchFor(t, 60000, playing(wv));
    onVideo(wv, 'AAAAAAAAAAA');
    wv.url = url;
    let s = 500;
    const here = () => { s += 13; wv.sample = player({ t: s }, extra); if (doc.activeElement === wv) wv.sample = atWork(wv.sample); };
    if (what !== 'nobody in the page') clickIn(wv);
    await watchFor(t, 60000, here);
    await ml.refreshStreamTab('youtube', '@chan', 'BBBBBBBBBBB');
    assert.deepEqual(loadsOf(wv), [LIVE], what);
  }
});

test('1-D2: a user back on the channel\'s page after another video gets the new broadcast at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv } = openCell('youtube', '@chan', LIVE);
  await watchFor(t, 60000, playing(wv));
  onVideo(wv, 'AAAAAAAAAAA');
  clickIn(wv);
  let s = 500;
  const at = (url, movedByHand) => () => { wv.url = url; s += 13; wv.sample = atWork(player({ t: s }, { movedByHand })); };
  await watchFor(t, 60000, at('https://www.youtube.com/watch?v=USERSCHOICE', true));
  await watchFor(t, 60000, at(LIVE, true));
  await ml.refreshStreamTab('youtube', '@chan', 'BBBBBBBBBBB');
  assert.deepEqual(loadsOf(wv), [LIVE], 'although they are still in the page');
});

test('1-D1: the pop-out button says whether the page is one the user went to', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  for (const [what, url, movedByHand, theirs] of [
    ['the channel', LIVE, false, false],
    ['a video they picked', 'https://www.youtube.com/watch?v=USERSCHOICE', true, true],
    ['a video YouTube went on to', 'https://www.youtube.com/watch?v=nextUpNext1', false, false],
  ]) {
    reset();
    const { cell, wv } = openCell('youtube', '@chan', LIVE);
    let s = 500;
    await watchFor(t, 60000, () => { wv.url = url; s += 13; wv.sample = player({ t: s }, { movedByHand }); });
    api.calls.length = 0;
    await cell.querySelector('.popout-btn').dispatch('click');
    assert.deepEqual(callsOf('popoutStream'), [['popoutStream', 'youtube', '@chan', url, theirs]], what);
  }
  // Picked a moment before, so no look has seen it yet: the page is asked.
  const picked = 'https://www.youtube.com/watch?v=USERSCHOICE';
  const late = async () => {
    reset();
    const { cell, wv } = openCell('youtube', '@chan', LIVE);
    await watchFor(t, 60000, playing(wv));
    wv.url = picked;
    wv.sample = player({ t: 1 }, { movedByHand: true });
    api.calls.length = 0;
    return { cell, wv };
  };
  const a = await late();
  await a.cell.querySelector('.popout-btn').dispatch('click');
  assert.deepEqual(callsOf('popoutStream'), [['popoutStream', 'youtube', '@chan', picked, true]]);
  // A page that does not answer holds the window up for a second, and no longer.
  const b = await late();
  b.wv.executeJavaScript = () => new Promise(() => {});
  const click = b.cell.querySelector('.popout-btn').dispatch('click');
  await new Promise(setImmediate);
  t.mock.timers.tick(999);
  await new Promise(setImmediate);
  assert.deepEqual(callsOf('popoutStream'), []);
  t.mock.timers.tick(1);
  await click;
  assert.deepEqual(callsOf('popoutStream'), [['popoutStream', 'youtube', '@chan', picked, false]]);
  // Clicked twice while the page is slow to answer: one window, with its answer.
  const d = await late();
  let answer;
  d.wv.executeJavaScript = () => new Promise(resolve => { answer = resolve; });
  const button = d.cell.querySelector('.popout-btn');
  const clicks = [button.dispatch('click'), button.dispatch('click')];
  await new Promise(setImmediate);
  assert.deepEqual(callsOf('popoutStream'), []);
  answer(d.wv.sample);
  await Promise.all(clicks);
  assert.deepEqual(callsOf('popoutStream'), [['popoutStream', 'youtube', '@chan', picked, true]]);
  api.calls.length = 0;
  delete d.wv.executeJavaScript;
  await button.dispatch('click');
  assert.equal(callsOf('popoutStream').length, 1, 'and it works again after that');
  // Closed meanwhile.
  const c = await late();
  c.wv.executeJavaScript = () => new Promise(() => {});
  const gone = c.cell.querySelector('.popout-btn').dispatch('click');
  await new Promise(setImmediate);
  ml.removeStreamTab('youtube', '@chan');
  t.mock.timers.tick(1000);
  await gone;
  assert.deepEqual(callsOf('popoutStream'), []);
});

test('a raid is nobody\'s choice: popped out after one, the window is watched on the page it was opened on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  for (const [platform, home, raided] of [
    ['twitch', 'https://www.twitch.tv/chan', 'https://www.twitch.tv/raided?referrer=raid'], ['kick', 'https://kick.com/chan', 'https://kick.com/raided'],
  ]) {
    reset();
    const { cell, wv } = openCell(platform, 'chan', home);
    await watchFor(t, 60000, playing(wv));
    wv.url = raided;
    await watchFor(t, 60000, playing(wv));
    api.calls.length = 0;
    await cell.querySelector('.popout-btn').dispatch('click');
    assert.deepEqual(callsOf('popoutStream'), [['popoutStream', platform, 'chan', raided, false]]);
  }
});

test('1-D2: a broadcast that waits is not loaded twice, nor into a cell that is gone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const waiting = async () => {
    reset();
    const { cell, wv } = openCell('youtube', '@chan', LIVE);
    await watchFor(t, 60000, playing(wv));
    onVideo(wv, 'AAAAAAAAAAA');
    wv.url = 'https://www.youtube.com/account';
    clickIn(wv);
    const there = () => { wv.sample = atWork(player({}, { ...NO_PLAYER, movedByHand: true })); };
    await watchFor(t, 30000, there);
    await ml.refreshStreamTab('youtube', '@chan', 'BBBBBBBBBBB');
    assert.deepEqual(loadsOf(wv), []);
    return { cell, wv, there };
  };
  // The user asks for the stream themselves.
  const a = await waiting();
  await a.cell.querySelector('.reload-btn').dispatch('click');
  assert.deepEqual(loadsOf(a.wv), [LIVE]);
  a.wv.url = LIVE;
  onVideo(a.wv, ''); // still loading
  doc.activeElement = doc.body;
  await watchFor(t, 10 * 60000, playing(a.wv));
  assert.equal(loadsOf(a.wv).length, 1);
  // The channel starts yet another one meanwhile: that is the one they get.
  const b = await waiting();
  await ml.refreshStreamTab('youtube', '@chan', 'CCCCCCCCCCC');
  doc.activeElement = doc.body;
  onVideo(b.wv, 'CCCCCCCCCCC');
  await watchFor(t, 10 * 60000, playing(b.wv));
  assert.deepEqual(loadsOf(b.wv), [], 'on it already');
  assert.equal(logs().filter(l => /already on that broadcast/.test(l)).length, 1, 'asked once, not at every look');
  // Closed, by the scan or by hand.
  const c = await waiting();
  ml.removeStreamTab('youtube', '@chan');
  doc.activeElement = doc.body;
  await watchFor(t, 10 * 60000);
  assert.deepEqual(loadsOf(c.wv), []);
});

test('1-D3: a Kick cell on an address made from its name goes to the real one once a check has given it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const GUESS = 'https://kick.com/foo_bar';
  const SLUG = 'https://kick.com/foo-bar';
  const known = [{ platform: 'kick', username: 'Foo_Bar', isLive: true, resolvedUrl: SLUG }];
  const notFound = wv => () => { wv.sample = player({}, NO_PLAYER); }; // Kick's 404 page has no video in it
  reset();
  const { wv } = openCell('kick', 'Foo_Bar', GUESS);
  assert.equal(wv.getAttribute('src'), GUESS);
  await watchFor(t, 60000, notFound(wv));
  assert.deepEqual([loadsOf(wv), count(wv, 'reload')], [[], 0]);
  state.currentStatuses = known;
  await watchFor(t, PLAYBACK_POLL_MS, notFound(wv));
  assert.deepEqual(loadsOf(wv), [SLUG], 'at the next look');
  assert.match(logs().at(-1), /Foo_Bar \(KICK\) was opened before its address was known\. Loading the right one\./);
  wv.url = SLUG;
  docId += 1;
  await watchFor(t, 60 * 60000, playing(wv));
  assert.deepEqual([loadsOf(wv), count(wv, 'reload')], [[SLUG], 0]);
  // Kick leads back to the first one: said once, then left to the slow rules.
  docId += 1;
  wv.url = GUESS;
  await watchFor(t, 60 * 60000, notFound(wv));
  assert.equal(loadsOf(wv).length, 1);

  // It plays there: Kick knows the channel by both. And a page that has just
  // come up has not had the time to.
  for (const late of [0, 1]) {
    reset();
    const { wv: fine } = openCell('kick', 'Foo_Bar', GUESS);
    docId += 1;
    state.currentStatuses = known;
    if (late) await watchFor(t, PLAYBACK_POLL_MS, () => { fine.sample = player({ rs: 0, ahead: 0 }, { player: null }); });
    await watchFor(t, 60 * 60000, playing(fine));
    assert.deepEqual([loadsOf(fine), count(fine, 'reload')], [[], 0]);
  }
  // The user is doing something on it.
  reset();
  const { wv: busy } = openCell('kick', 'Foo_Bar', GUESS);
  state.currentStatuses = known;
  clickIn(busy);
  await watchFor(t, 5 * 60000, () => { busy.sample = atWork(player({}, NO_PLAYER)); });
  assert.deepEqual(loadsOf(busy), []);
});

// ── 5-D3 ────────────────────────────────────────────────────────────────────

test('5-D3: a cell whose stream is popped out looks the same after the dashboard was loaded again, and comes back when the window closes', async () => {
  reset();
  const looks = cell => ({
    poppedOut: cell.dataset.poppedOut, auto: cell.dataset.autoGhostedByPopout, ghost: cell.dataset.ghostMode,
    active: cell.querySelector('.popout-btn').classList.contains('active'), title: cell.querySelector('.popout-btn').title,
    ghostTitle: cell.querySelector('.ghost-mode-btn').title,
  });
  const { cell: byButton } = openCell('twitch', 'one');
  await byButton.querySelector('.popout-btn').dispatch('click');
  // The other one is put back by renderer.js, on a webview with no page yet:
  // Electron throws at any call into it.
  const { cell: restored, wv } = openCell('kick', 'two');
  const run = wv.executeJavaScript;
  const setMuted = wv.setAudioMuted;
  const notYet = () => { throw new Error('The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.'); };
  Object.assign(wv, { executeJavaScript: notYet, setAudioMuted: notYet });
  ml.setCellPoppedOut('kick', 'Two', true);
  assert.deepEqual(looks(restored), looks(byButton));
  assert.deepEqual([restored.dataset.poppedOut, restored.dataset.autoGhostedByPopout, restored.dataset.ghostMode], ['true', 'true', 'true']);
  Object.assign(wv, { executeJavaScript: run, setAudioMuted: setMuted });
  await wv.dispatch('dom-ready');
  assert.equal(wv.muted, true, 'silent, as the window is the one to hear');
  for (const [cell, platform, name] of [[byButton, 'twitch', 'one'], [restored, 'kick', 'two']]) {
    ml.setCellPoppedOut(platform, name, false);
    assert.deepEqual([cell.dataset.poppedOut, cell.dataset.ghostMode, cell.querySelector('.popout-btn').classList.contains('active')], [undefined, 'false', false]);
  }
  // Ghosted by the user before: it stays that way.
  const { cell: manual } = openCell('twitch', 'three');
  await manual.querySelector('.ghost-mode-btn').dispatch('click');
  await manual.querySelector('.popout-btn').dispatch('click');
  assert.match(logs().at(-1), /in a floating window\.$/);
  ml.setCellPoppedOut('twitch', 'three', false);
  assert.equal(manual.dataset.ghostMode, 'true');
});

test('8-D2: every platform page is kept playing when it is muted, from the moment it has a document', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset();
  const { wv } = openCell('kick', 'quiet');
  const steps = () => wv.log.filter(e => e[0] === 'setAudioMuted' || e[1] === inject.keepMutedPlayingScript);
  wv.log.length = 0;
  await wv.dispatch('dom-ready');
  assert.deepEqual(steps(), [['setAudioMuted', true], ['exec', inject.keepMutedPlayingScript]],
    'the app silences the page first');
  for (const url of ['https://evil.tld/?next=kick.com', 'https://accounts.google.com/x', '']) {
    wv.url = url;
    wv.log.length = 0;
    await wv.dispatch('dom-ready');
    assert.equal(steps().filter(e => e[0] === 'exec').length, 0, url);
  }
});

test('finding 15: a page that answers nonsense does not cost the other cells their report', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { wv: odd } = openCell('twitch', 'odd');
  const { wv: fine } = openCell('twitch', 'fine');
  const error = console.error;
  console.error = () => {};
  try {
    await watchFor(t, 60000, () => { odd.sample = { videos: [null] }; fine.sample = GATE(); });
  } finally { console.error = error; }
  assert.deepEqual([reportsFor('twitch:odd').length, reportsFor('twitch:fine').at(-1)], [0, 'error']);
});

test('cells#2: a muted player that cannot start out of sight is started while the app has the cell silent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('kick', 'ghosted');
  tabs.switchTab('multi-lurk');
  await cell.querySelector('.ghost-mode-btn').dispatch('click');
  const started = () => wv.log.filter(e => e[0] === 'exec' && e[1] === inject.startPlaybackScript).length;
  const blocked = () => { wv.sample = player({ paused: true, muted: true, ahead: 0 }, { player: null }); };
  await watchFor(t, 2 * PLAYBACK_POLL_MS, blocked);
  assert.equal(started(), 1);
  // On screen and silenced by nobody but the page: its mute is the user's.
  await cell.querySelector('.ghost-mode-btn').dispatch('click');
  await cell.querySelector('.mute-btn').dispatch('click');
  tabs.switchTab('dashboard');
  await watchFor(t, 60000, blocked);
  assert.equal(started(), 1);
});

test('ui#4: going to the tray hides a ghosted Kick cell once more, and no other', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  reset();
  const { cell, wv } = openCell('kick', 'ghost');
  const { wv: plain } = openCell('kick', 'plain');
  // Hidden once more, a player that is muted on its own page stops for good.
  const { cell: mutedCell, wv: muted } = openCell('kick', 'muted');
  // Unless it has been given its moment of sound (keepMutedPlayingScript).
  const { cell: keptCell, wv: kept } = openCell('kick', 'kept');
  const { cell: twitchCell, wv: twitch } = openCell('twitch', 'ghost');
  for (const c of [cell, mutedCell, keptCell, twitchCell]) await c.querySelector('.ghost-mode-btn').dispatch('click');
  for (const el of [wv, plain, twitch]) el.sample = player({ t: 100 });
  muted.sample = player({ t: 100, muted: true, kept: false });
  kept.sample = player({ t: 100, muted: true, kept: true });
  await ml.pollPlayback();
  // Not asked yet, so not known: left alone too.
  const { cell: newCell, wv: unasked } = openCell('kick', 'unasked');
  await newCell.querySelector('.ghost-mode-btn').dispatch('click');
  const steps = [];
  for (const [name, el] of [['ghost', wv], ['plain', plain], ['muted', muted], ['kept', kept], ['twitch', twitch], ['unasked', unasked]]) {
    el.style.setProperty = (...args) => steps.push([name, 'set', ...args]);
    el.style.removeProperty = (...args) => steps.push([name, 'remove', ...args]);
  }
  globalThis.getComputedStyle = () => { steps.push('layout'); return {}; };
  const listeners = {};
  const original = doc.addEventListener;
  doc.addEventListener = (type, fn) => { listeners[type] = fn; };
  ml.startPlaybackWatch();
  doc.addEventListener = original;

  listeners.visibilitychange();
  assert.deepEqual(steps, [], 'not while the window is on screen');
  doc.visibilityState = 'hidden';
  listeners.visibilitychange();
  // Without a layout pass between them the two would cancel out.
  assert.deepEqual(steps, [
    ['ghost', 'set', 'visibility', 'visible', 'important'], 'layout',
    ['ghost', 'remove', 'visibility'], 'layout',
    ['kept', 'set', 'visibility', 'visible', 'important'], 'layout',
    ['kept', 'remove', 'visibility'], 'layout',
  ]);

  // The same call started the poll.
  const probes = () => wv.log.filter(e => e[0] === 'exec' && e[1] === inject.playbackProbeScript).length;
  wv.log.length = 0;
  t.mock.timers.tick(PLAYBACK_POLL_MS - 1);
  assert.equal(probes(), 0);
  t.mock.timers.tick(1);
  assert.equal(probes(), 1);
});
