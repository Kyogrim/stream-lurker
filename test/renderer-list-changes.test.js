// What the dashboard shows after the monitored list, the platform switches or
// the whole config changes between two scans, and what the Save buttons say:
//   60      removing a channel takes its card, counts and Live Now row at once
//   59, 47  an import redraws the grid, the counts and the calendar
//   67      a platform switched off leaves Live Now too
//   68      a list hidden by the platform switches says so; nothing to add to
//   69      the follows panel goes with Twitch, its only platform
//   70      the follows list moves between Add and Monitored
//   62      a Save button says when nothing reached the disk
//   stats#1 Lurk Stats follows the platform switches at once
//   pages D2 a new default quality is handed to the streams already open
//   config D4, D5 a message is not hidden by the timer of the one before it,
//           and the follows list says when a channel is not on disk
// Runs the real src/settings.js, streamers.js and renderer.js on the fake DOM.
// Run: node --test test/renderer-list-changes.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');
const { createDocument } = require('./renderer-fake-dom.js');

const ROOT = path.join(__dirname, '..');
const load = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

// Set per test; anything else the page calls answers undefined.
let api = {};
globalThis.window = {
  api: new Proxy({}, { get: (_, name) => (typeof name === 'string' ? (api[name] || (() => Promise.resolve(undefined))) : undefined) }),
  addEventListener() {},
  removeEventListener() {},
};
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
globalThis.ResizeObserver = class { observe() {} unobserve() {} };

const PLATFORMS = ['twitch', 'kick', 'youtube', 'rumble'];
const HINT = 'Click Scan Live to list the channels you follow that are live now.';

// src/state.js keeps the log element it found first, so every page shares it.
let logs = null;

// The parts of index.html these modules touch.
function page() {
  const doc = createDocument();
  // The fake DOM does not parse :checked; the radios keep it as a property.
  const qs = doc.querySelector;
  doc.querySelector = sel => (sel === 'input[name="platform"]:checked'
    ? doc.querySelectorAll('input[name="platform"]').find(r => r.checked) || null
    : /:/.test(sel) ? null : qs(sel));
  const qsa = doc.querySelectorAll;
  doc.querySelectorAll = sel => (/:/.test(sel) ? [] : qsa(sel));
  doc.readyState = 'complete';
  doc.hasFocus = () => false;
  if (logs) doc.body.appendChild(logs);
  else logs = doc.add('div', 'console-logs');
  doc.add('div', 'streams-grid');
  doc.add('div', 'monitored-channels-list');
  for (const id of ['total-streamers-stat', 'live-streamers-stat', 'containers-stat', 'live-now-count']) doc.add('span', id);
  doc.add('button', 'live-now-btn');
  doc.add('div', 'live-now-list');
  doc.add('div', 'leaderboard-panel');
  doc.add('div', null, 'days-columns');
  const form = doc.add('form', 'add-streamer-form');
  form.innerHTML = `${PLATFORMS.map(p => `<label class="platform-option ${p}-opt"><input type="radio" name="platform" value="${p}"></label>`).join('')}
    <input type="text" id="streamer-username"><button type="submit">Add</button><div id="add-streamer-error" class="error-msg hidden"></div>`;
  for (const r of form.querySelectorAll('input[name="platform"]')) { r.value = r.getAttribute('value'); r.checked = r.value === 'twitch'; }
  const follows = doc.add('div', null, 'follows-import-panel');
  follows.innerHTML = `<button class="follows-tab-btn active" data-platform="twitch">Twitch</button>
    <div id="follows-list-container"><div class="no-follows-message">${HINT}</div></div>`;
  for (const p of PLATFORMS) doc.add('input', `${p}-enabled-toggle`);
  for (const id of ['twitch-client-id', 'twitch-client-secret']) doc.add('input', id).value = '';
  doc.add('select', 'quality-select');
  for (const id of ['save-general-settings', 'save-twitch-settings', 'export-config-btn', 'import-config-btn']) doc.add('button', id);
  doc.add('div', 'general-settings-success', 'success-msg hidden').textContent = 'Settings saved!';
  doc.add('div', 'twitch-settings-success', 'success-msg hidden').textContent = 'Twitch API keys saved!';
  doc.add('div', 'config-transfer-msg', 'success-msg hidden');
  globalThis.document = doc;
  return doc;
}

const S = (...ids) => ids.map(id => { const [platform, username] = id.split(':'); return { platform, username, mode: 'auto' }; });
const live = (id) => ({ ...S(id)[0], isLive: true, title: 't', viewerCount: 5, category: 'c' });
const off = (id) => ({ ...S(id)[0], isLive: false });
const cfg = (streamers, extra = {}) => ({
  streamers, watchTime: { streamers: {} }, accounts: {}, extensions: [], calendarEvents: [], syncedCalendarEvents: [], ...extra,
});

let state, settings, streamers, dashboard, liveNow, calendar, follows, leaderboard;
test.before(async () => {
  page();
  ({ state } = await load('src/state.js'));
  settings = await load('src/settings.js');
  streamers = await load('src/streamers.js');
  dashboard = await load('src/dashboard.js');
  liveNow = await load('src/live-now.js');
  calendar = await load('src/calendar.js');
  follows = await load('src/follows.js');
  leaderboard = await load('src/leaderboard.js');
});

function start(config, statuses = []) {
  const doc = page();
  api = {};
  Object.assign(state, {
    currentConfig: config, currentStatuses: statuses, activeContainers: [],
    followsCache: { twitch: [], kick: [] }, activeFollowsTab: 'twitch', platformSchedules: [],
  });
  settings.hydrateSettingsUI();
  settings.applyServiceToggles();
  settings.setupSettingsHandlers();
  liveNow.renderLiveNow();
  return doc;
}

const shown = (doc) => ({
  cards: doc.querySelectorAll('#streams-grid .stream-card').map(c => `${c.querySelector('.streamer-username').textContent} ${c.querySelector('.live-badge').textContent}`),
  live: Number(doc.getElementById('live-streamers-stat').textContent),
  total: Number(doc.getElementById('total-streamers-stat').textContent),
  pill: Number(doc.getElementById('live-now-count').textContent),
  liveNow: doc.querySelectorAll('.live-now-item-name').map(e => e.textContent),
});
const row = (doc, name) => doc.querySelectorAll('#monitored-channels-list .list-item').find(r => r.querySelector('.list-item-name').textContent === name);
const followRows = (doc) => doc.querySelectorAll('.follows-sync-item').map((r) => {
  const b = r.querySelector('button');
  return `${b.textContent.trim()}${b.getAttribute('disabled') !== null ? ' (disabled)' : ''}`;
});

test('60: removing a channel takes its card, the counts and its Live Now row at once', async () => {
  const doc = start(cfg(S('twitch:alpha', 'kick:bravo', 'youtube:@charlie')), [live('twitch:alpha'), live('kick:bravo'), off('youtube:@charlie')]);
  assert.deepEqual(shown(doc), { cards: ['alpha LIVE', 'bravo LIVE', '@charlie OFFLINE'], live: 2, total: 3, pill: 2, liveNow: ['alpha', 'bravo'] });
  api.deleteStreamer = async (p, u) => ({ success: true, streamers: state.currentConfig.streamers.filter(s => !(s.platform === p && s.username === u)) });
  await row(doc, 'alpha').querySelector('.delete-btn').dispatch('click');
  assert.deepEqual(shown(doc), { cards: ['bravo LIVE', '@charlie OFFLINE'], live: 1, total: 2, pill: 1, liveNow: ['bravo'] });
  // An open cell of the removed channel still finds its viewers and uptime.
  assert.equal(state.currentStatuses.length, 3);
  await row(doc, 'bravo').querySelector('.delete-btn').dispatch('click');
  await row(doc, '@charlie').querySelector('.delete-btn').dispatch('click');
  assert.deepEqual(shown(doc), { cards: [], live: 0, total: 0, pill: 0, liveNow: [] }, 'the last card goes too');
  assert.match(doc.getElementById('streams-grid').textContent, /No streamers added yet/);
});

test('scan#3: the status of an open cell that left the list reaches its header, and no list or count', () => {
  // A real scan sends it from now on (dashboardResults in main/scan-planner.js).
  const doc = start(cfg(S('twitch:alpha', 'kick:bravo'), { watchTime: { streamers: { 'twitch:alpha': 60 }, platforms: { twitch: 60 }, daily: {} } }), [live('twitch:alpha'), off('kick:bravo')]);
  leaderboard.renderLeaderboard();
  const before = { ...shown(doc), stats: doc.getElementById('leaderboard-panel').innerHTML };
  assert.match(before.stats, /alpha/);
  state.currentStatuses = [live('twitch:alpha'), off('kick:bravo'), live('kick:gone')];
  state.activeContainers = ['kick:gone'];
  dashboard.renderStreamsGrid();
  dashboard.updateStats();
  liveNow.renderLiveNow();
  leaderboard.renderLeaderboard();
  assert.deepEqual({ ...shown(doc), stats: doc.getElementById('leaderboard-panel').innerHTML }, before);
});

test('60: a channel no scan has covered yet is "Checking...", among the others and by priority', () => {
  const doc = start(cfg(S('twitch:quiet', 'twitch:fresh', 'twitch:on', 'kick:last')), [off('twitch:quiet'), live('twitch:on'), off('kick:last')]);
  assert.deepEqual(shown(doc).cards, ['on LIVE', 'quiet OFFLINE', 'fresh Checking...', 'last OFFLINE']);
  // The scan spells a name its own way at most in case.
  state.currentStatuses = [live('twitch:FRESH')];
  dashboard.renderStreamsGrid();
  assert.deepEqual(shown(doc).cards, ['FRESH LIVE', 'quiet Checking...', 'on Checking...', 'last Checking...']);
});

const importButton = (doc) => doc.getElementById('import-config-btn').dispatch('click');
const today = () => new Date().getDay();
const manual = (title) => ({ id: title, streamer: 's', platform: 'twitch', day: today(), time: '22:00', title, type: 'manual' });
const synced = (title) => ({ streamer: 's', platform: 'twitch', day: today(), time: '23:00', title, type: 'auto' });
const calendarTitles = (doc) => doc.querySelectorAll('.cal-ev-title').map(e => e.textContent).sort();

test('59/47: an import redraws the cards, the counts, Live Now, the calendar and the follows list', async () => {
  const doc = start(cfg(S('twitch:alpha', 'kick:bravo'), { calendarEvents: [manual('OLD')] }), [live('twitch:alpha'), live('kick:bravo')]);
  state.platformSchedules = [synced('OLD SYNCED')];
  state.followsCache.twitch = ['alpha', 'newone'];
  calendar.renderCalendar();
  follows.renderFollowsList();
  assert.deepEqual(calendarTitles(doc), ['OLD', 'OLD SYNCED']);
  const next = cfg(S('twitch:newone', 'kick:newtwo'), { calendarEvents: [manual('NEW')], syncedCalendarEvents: [synced('NEW SYNCED')] });
  api.importConfig = async () => ({ success: true, config: next, streamers: 2, skipped: 0 });
  await importButton(doc);
  assert.deepEqual(shown(doc), { cards: ['newone Checking...', 'newtwo Checking...'], live: 0, total: 2, pill: 0, liveNow: [] });
  assert.deepEqual(calendarTitles(doc), ['NEW', 'NEW SYNCED']);
  assert.deepEqual(state.platformSchedules.map(e => e.title), ['NEW SYNCED'], 'what the next sync merges into');
  assert.deepEqual(followRows(doc), ['[+] Add to Lurk', 'Monitored (disabled)']);
  assert.equal(doc.getElementById('config-transfer-msg').textContent, 'Imported 2 streamers.');
  // A backup without synced events: none, not the old ones.
  api.importConfig = async () => ({ success: true, config: { ...next, syncedCalendarEvents: undefined }, streamers: 2, skipped: 0 });
  await importButton(doc);
  assert.deepEqual(calendarTitles(doc), ['NEW']);
});

test('39: an import that could not be saved yet says so, and one that was refused changes nothing', async () => {
  const doc = start(cfg(S('twitch:alpha')), [live('twitch:alpha')]);
  const msg = doc.getElementById('config-transfer-msg');
  api.importConfig = async () => ({ success: false, error: 'Nothing was imported: a copy of your current setup could not be saved first (ENOSPC).' });
  await importButton(doc);
  assert.match(msg.textContent, /Nothing was imported/);
  assert.deepEqual(shown(doc).cards, ['alpha LIVE']);
  api.importConfig = async () => ({ success: true, config: cfg(S('twitch:newone')), streamers: 1, skipped: 0, saveError: 'the disk is full' });
  await importButton(doc);
  assert.equal(msg.textContent, 'Imported 1 streamer, but not saved to disk yet: the disk is full.');
  assert.equal(msg.style.color, 'var(--danger-color)');
  assert.deepEqual(shown(doc).cards, ['newone Checking...'], 'it is in effect all the same');
});

test('67: a platform switched off leaves Live Now with its cards', () => {
  const doc = start(cfg(S('twitch:alpha', 'kick:bravo')), [live('twitch:alpha'), live('kick:bravo')]);
  assert.equal(shown(doc).pill, 2);
  state.currentConfig.kickEnabled = false;
  settings.applyServiceToggles();
  assert.deepEqual(shown(doc), { cards: ['alpha LIVE'], live: 1, total: 1, pill: 1, liveNow: ['alpha'] });
});

test('stats#1: saving the platform switches redraws Lurk Stats', async () => {
  const doc = start(cfg(S('twitch:alpha', 'kick:bravo'), {
    watchTime: { streamers: { 'twitch:alpha': 60, 'kick:bravo': 120 }, platforms: { twitch: 60, kick: 120 }, daily: {} },
  }));
  leaderboard.renderLeaderboard();
  const panel = doc.getElementById('leaderboard-panel');
  assert.match(panel.textContent, /bravo/);
  api.saveConfig = async () => ({ saved: true });
  doc.getElementById('kick-enabled-toggle').checked = false;
  await doc.getElementById('save-general-settings').dispatch('click');
  assert.equal(state.currentConfig.kickEnabled, false);
  assert.match(panel.textContent, /alpha/);
  assert.doesNotMatch(panel.textContent, /bravo/);
});

test('68: a list whose platforms are all off says where the channels went, and nothing can be added', () => {
  const all = { twitchEnabled: false, kickEnabled: false, youtubeEnabled: false, rumbleEnabled: false };
  const doc = start(cfg(S('twitch:a', 'kick:b', 'youtube:@c'), all));
  const list = doc.getElementById('monitored-channels-list');
  const submit = doc.querySelector('#add-streamer-form button');
  const input = doc.getElementById('streamer-username');
  assert.match(list.textContent, /Your 3 channels are hidden because their platforms are turned off in System Settings\./);
  assert.deepEqual([submit.disabled, input.disabled], [true, true]);
  assert.equal(submit.style.opacity, '0.5', 'and it looks it');
  // On again: the list and the form are back.
  state.currentConfig.kickEnabled = true;
  settings.applyServiceToggles();
  assert.deepEqual(doc.querySelectorAll('.list-item-name').map(e => e.textContent), ['b']);
  assert.doesNotMatch(list.textContent, /hidden/);
  assert.deepEqual([submit.disabled, input.disabled], [false, false]);
  assert.equal(submit.style.opacity, '');
});

test('68: the same when the platforms that are on have no channel', () => {
  const doc = start(cfg(S('twitch:a'), { twitchEnabled: false, kickEnabled: false }));
  assert.match(doc.getElementById('monitored-channels-list').textContent, /Your 1 channel is hidden because its platform is turned off in System Settings\./);
  assert.equal(doc.querySelector('#add-streamer-form button').disabled, false, 'YouTube is on');
});

test('69: the follows panel is there only while Twitch is on', () => {
  const doc = start(cfg(S('kick:b'), { twitchEnabled: false }));
  const panel = doc.querySelector('.follows-import-panel');
  assert.ok(panel.classList.contains('hidden'), 'Kick has no follows to list');
  assert.equal(state.activeFollowsTab, 'twitch');
  state.currentConfig.twitchEnabled = true;
  settings.applyServiceToggles();
  assert.ok(!panel.classList.contains('hidden'));
  assert.match(panel.textContent, /Click Scan Live to list/);
});

test('70: a removed channel can be added back from the follows list; an unscanned list keeps its hint', async () => {
  const doc = start(cfg(S('twitch:alpha', 'twitch:beta')));
  api.deleteStreamer = async (p, u) => ({ success: true, streamers: state.currentConfig.streamers.filter(s => s.username !== u) });
  await row(doc, 'beta').querySelector('.delete-btn').dispatch('click');
  assert.equal(doc.getElementById('follows-list-container').textContent.trim(), HINT, 'nothing scanned: left alone');
  state.followsCache.twitch = ['alpha'];
  follows.renderFollowsList();
  assert.deepEqual(followRows(doc), ['Monitored (disabled)']);
  await row(doc, 'alpha').querySelector('.delete-btn').dispatch('click');
  assert.deepEqual(followRows(doc), ['[+] Add to Lurk']);
});

test('33: a removal that is not on disk yet is said in the log', async () => {
  const doc = start(cfg(S('twitch:alpha')));
  api.deleteStreamer = async () => ({ success: true, streamers: [], saveError: 'the disk is full' });
  await row(doc, 'alpha').querySelector('.delete-btn').dispatch('click');
  assert.match(logs.children.at(-1).textContent, /not saved to disk yet: the disk is full\./);
  assert.deepEqual(state.currentConfig.streamers, [], 'removed on the page as in main');
});

test('62: a Save button says why nothing reached the disk, and its own text again once it did', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = start(cfg(S('twitch:alpha')));
  for (const [btn, line, okText] of [['save-general-settings', 'general-settings-success', 'Settings saved!'], ['save-twitch-settings', 'twitch-settings-success', 'Twitch API keys saved!']]) {
    const el = doc.getElementById(line);
    const click = async (answer) => { api.saveConfig = async () => answer; await doc.getElementById(btn).dispatch('click'); };
    await click({ saved: true });
    assert.equal(el.textContent, okText);
    t.mock.timers.tick(2000);
    await click({ saved: false, error: 'the disk is full' });
    assert.equal(el.textContent, 'Not saved to disk: the disk is full. The change is lost if Stream Lurker closes before it can be written.', line);
    assert.equal(el.style.color, 'var(--danger-color)');
    t.mock.timers.tick(3000); // the first click's 3 s are over
    assert.ok(!el.classList.contains('hidden'), 'still there to be read');
    t.mock.timers.tick(7000);
    assert.ok(el.classList.contains('hidden'));
    await click({ saved: true });
    assert.equal(el.textContent, okText);
    assert.equal(el.style.color, '');
    assert.ok(!el.classList.contains('hidden'));
    t.mock.timers.tick(3000);
    assert.ok(el.classList.contains('hidden'));
    // Anything but an explicit saved: false is an answer from before it existed.
    for (const answer of [true, {}, undefined]) { await click(answer); assert.equal(el.textContent, okText, String(answer)); }
  }
});

test('config D4: a message is not hidden by the timer of the one before it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = start(cfg(S('twitch:alpha')));
  const msg = doc.getElementById('config-transfer-msg');
  api.exportConfig = async () => ({ success: true, filePath: 'x.json' });
  api.importConfig = async () => ({ success: true, config: cfg(S('twitch:newone')), streamers: 1, skipped: 0, saveError: 'the disk is full' });
  await doc.getElementById('export-config-btn').dispatch('click');
  assert.equal(msg.textContent, 'Settings exported.');
  t.mock.timers.tick(4500);
  await importButton(doc);
  t.mock.timers.tick(4500); // the export's 5 s are over
  assert.ok(!msg.classList.contains('hidden'), 'the import message is still there to be read');
  assert.match(msg.textContent, /not saved to disk yet: the disk is full/);
  t.mock.timers.tick(500);
  assert.ok(msg.classList.contains('hidden'));
});

test('config D5: the follows list says when an added channel is not on disk', async () => {
  const doc = start(cfg(S('twitch:alpha')));
  state.followsCache.twitch = ['zed', 'yan'];
  follows.renderFollowsList();
  const add = () => doc.querySelectorAll('.follows-sync-item button').find(b => /Add to Lurk/.test(b.textContent)).dispatch('click');
  api.addStreamer = async (platform, username) => ({ success: true, streamers: [...state.currentConfig.streamers, ...S(`${platform}:${username}`)], saveError: 'the disk is full' });
  await add();
  assert.equal(logs.children.at(-1).textContent, '[System] Added streamer: zed from TWITCH follows, but not saved to disk yet: the disk is full.');
  assert.deepEqual(state.currentConfig.streamers.map(s => s.username), ['alpha', 'zed'], 'on the page as in main');
  api.addStreamer = async (platform, username) => ({ success: true, streamers: [...state.currentConfig.streamers, ...S(`${platform}:${username}`)] });
  await add();
  assert.equal(logs.children.at(-1).textContent, '[System] Added streamer: yan from TWITCH follows.');
});

test('pages D2: saving a new default quality, or importing one, hands it to the streams already open', async (t) => {
  const { createStreamTab, closeAllStreamTabs } = await load('src/multi-lurk.js');
  globalThis.CSS = { escape: s => String(s) };
  const doc = start(cfg([], { defaultQuality: '160p' }));
  doc.add('div', 'active-lurk-tabs');
  doc.add('div', 'multi-lurk-grid', 'multi-lurk-grid');
  t.after(() => closeAllStreamTabs());
  createStreamTab('kick', 'open1');
  const wv = doc.querySelector('webview');
  const ran = [];
  Object.assign(wv, { getURL: () => 'https://kick.com/open1', setAudioMuted() {}, executeJavaScript: async code => { ran.push(code); } });
  await wv.dispatch('dom-ready');
  ran.length = 0;
  api.saveConfig = async () => ({ saved: true });
  const save = async (q) => {
    doc.getElementById('quality-select').value = q;
    await doc.getElementById('save-general-settings').dispatch('click');
    return ran.splice(0);
  };
  assert.deepEqual(await save('160p'), [], 'not changed: the player is left alone');
  assert.deepEqual(await save('source'), ['window.__quality = "source";']);
  assert.equal(state.currentConfig.defaultQuality, 'source');
  assert.deepEqual(await save('source'), []);
  // In effect although it is not on disk yet.
  api.saveConfig = async () => ({ saved: false, error: 'the disk is full' });
  assert.deepEqual(await save('360p'), ['window.__quality = "360p";']);
  const imported = async (extra) => {
    api.importConfig = async () => ({ success: true, config: cfg([], extra), streamers: 0, skipped: 0 });
    await importButton(doc);
    return ran.splice(0);
  };
  assert.deepEqual(await imported({ defaultQuality: '360p' }), []);
  assert.deepEqual(await imported({ defaultQuality: '480p' }), ['window.__quality = "480p";']);
  assert.deepEqual(await imported({}), ['window.__quality = "160p";'], 'a backup from before the setting existed');
});

test('68/70/33: the add form refuses a platform that is off, redraws the follows list, and says when the channel is not on disk', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const saved = { log: console.log, error: console.error, warn: console.warn };
  const errors = [];
  Object.assign(console, { log: () => {}, warn: () => {}, error: (...a) => errors.push(a.join(' ')) });
  t.after(() => Object.assign(console, saved));
  const doc = page();
  const config = cfg(S('twitch:alpha'), { twitchEnabled: false, kickEnabled: false, youtubeEnabled: false, rumbleEnabled: false });
  const added = [];
  api = {
    getConfig: async () => config, getActiveContainers: async () => [], getStatuses: async () => [], getRecentLogs: async () => [],
    getAppVersion: async () => '0', getExtensionInfo: async () => ({}),
    addStreamer: async (platform, username) => { added.push(`${platform}:${username}`); return { success: true, streamers: [...config.streamers, ...S(`${platform}:${username}`)], saveError: 'the disk is full' }; },
  };
  await import(`${pathToFileURL(path.join(ROOT, 'renderer.js')).href}?list-changes`);
  await flush();
  const form = doc.getElementById('add-streamer-form');
  const input = doc.getElementById('streamer-username');
  const err = doc.getElementById('add-streamer-error');
  // Submitted all the same (Enter, a script): the hidden Twitch option is checked.
  input.value = 'zed';
  await form.dispatch('submit');
  assert.deepEqual(added, []);
  assert.match(err.textContent, /turned off.*System Settings/);
  assert.ok(!err.classList.contains('hidden'));
  assert.equal(input.value, 'zed', 'kept for when it is on');

  state.currentConfig.twitchEnabled = true;
  settings.applyServiceToggles();
  state.followsCache.twitch = ['zed'];
  follows.renderFollowsList();
  assert.deepEqual(followRows(doc), ['[+] Add to Lurk']);
  await form.dispatch('submit');
  assert.deepEqual(added, ['twitch:zed']);
  assert.deepEqual(state.currentConfig.streamers.map(s => s.username), ['alpha', 'zed'], 'on the page as in main, or its next save would drop it');
  assert.deepEqual(followRows(doc), ['Monitored (disabled)']);
  assert.equal(err.textContent, 'Added, but not saved to disk yet: the disk is full.');
  assert.ok(!err.classList.contains('hidden'));
  api.addStreamer = async () => ({ success: true, streamers: state.currentConfig.streamers });
  input.value = 'zed2';
  await form.dispatch('submit');
  assert.ok(err.classList.contains('hidden'), 'no message for an ordinary add');
  assert.ok(!errors.some(e => /startup step failed/.test(e)), errors.join('\n'));
});
