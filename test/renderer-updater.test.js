// What the App Updates card says when the updater fails. Main reports a failed
// check or download twice: with the updater's error event, and with the answer
// to the call. It reads as one message, whichever comes first, and either is
// enough by itself.
// Runs the real renderer.js on the fake DOM from renderer-fake-dom.js.
// Run: node --test test/renderer-updater.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');
const { createDocument } = require('./renderer-fake-dom.js');

const ROOT = path.join(__dirname, '..');
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
let boots = 0;

async function boot(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const saved = { log: console.log, error: console.error, warn: console.warn };
  Object.assign(console, { log: () => {}, warn: () => {}, error: () => {} });
  t.after(() => Object.assign(console, saved));
  const doc = createDocument();
  // The fake DOM does not parse pseudo-classes.
  const { querySelector: qs, querySelectorAll: qsa } = doc;
  doc.querySelector = sel => (/:/.test(sel) ? null : qs(sel));
  doc.querySelectorAll = sel => (/:/.test(sel) ? [] : qsa(sel));
  doc.readyState = 'complete';
  doc.hasFocus = () => false;
  globalThis.document = doc;
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  globalThis.ResizeObserver = class { observe() {} unobserve() {} };

  const page = { event: null, answers: [] };
  const pending = () => new Promise(resolve => page.answers.push(resolve));
  const api = {
    getConfig: async () => ({ streamers: [], watchTime: { streamers: {} }, accounts: {}, extensions: [], calendarEvents: [] }),
    getActiveContainers: async () => [], getStatuses: async () => [], getRecentLogs: async () => [],
    getAppVersion: async () => '0', getExtensionInfo: async () => ({}),
    checkForUpdates: pending, downloadUpdate: pending,
    onUpdateStatus: (fn) => { page.event = fn; },
  };
  globalThis.window = {
    api: new Proxy({}, { get: (_, name) => (typeof name === 'string' ? api[name] || (() => Promise.resolve(undefined)) : undefined) }),
    addEventListener() {}, removeEventListener() {},
  };

  const text = doc.add('span', 'update-status-text');
  // Every text the status was given, not only the last.
  const said = [];
  const own = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Object.getPrototypeOf(text)), 'textContent')
    || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(text), 'textContent');
  Object.defineProperty(text, 'textContent', { get() { return own.get.call(this); }, set(v) { said.push(v); own.set.call(this, v); } });
  const wrapper = doc.add('div', 'update-progress-wrapper', 'hidden');
  doc.add('div', 'update-progress-bar');
  doc.add('span', 'update-progress-text');
  for (const id of ['check-updates-btn', 'download-update-btn', 'install-update-btn']) doc.add('button', id);
  await import(`${pathToFileURL(path.join(ROOT, 'renderer.js')).href}?updater=${++boots}`);
  await flush();
  assert.equal(typeof page.event, 'function', 'the dashboard listens for update events');
  const btn = id => doc.getElementById(id);
  return { ...page, said, wrapper, text, btn, answer: (res) => page.answers.shift()(res), fail: (message) => page.event({ state: 'error', message }) };
}

const WHY = 'GitHub is not available right now (error 503). Try again later.';

for (const order of ['event first', 'answer first', 'event only', 'answer only']) {
  test(`a failed check is one message: ${order}`, async (t) => {
    const p = await boot(t);
    p.btn('check-updates-btn').dispatch('click');
    assert.deepEqual(p.said, ['Checking for updates…']);
    if (order === 'event first' || order === 'event only') p.fail(WHY);
    if (order !== 'event only') { p.answer({ ok: false, error: WHY }); await flush(); }
    if (order === 'answer first') p.fail(WHY);
    assert.deepEqual(p.said, ['Checking for updates…', `Update check failed: ${WHY}`]);
    // The same failure on the next click is said again.
    if (order === 'event only') return;
    assert.equal(p.btn('check-updates-btn').disabled, false);
    p.btn('check-updates-btn').dispatch('click');
    p.fail(WHY);
    assert.deepEqual(p.said.slice(2), ['Checking for updates…', `Update check failed: ${WHY}`]);
  });

  test(`a failed download is one message, hides the bar and gives the button back: ${order}`, async (t) => {
    const p = await boot(t);
    p.btn('check-updates-btn').dispatch('click');
    p.answer({ ok: true });
    p.event({ state: 'available', version: '9.9.9' });
    p.btn('download-update-btn').dispatch('click');
    await flush();
    assert.ok(!p.wrapper.classList.contains('hidden'));
    p.said.length = 0;
    if (order === 'event first' || order === 'event only') p.fail(WHY);
    if (order !== 'event only') { p.answer({ ok: false, error: WHY }); await flush(); }
    if (order === 'answer first') p.fail(WHY);
    assert.deepEqual(p.said, [`Download failed: ${WHY}`]);
    assert.ok(p.wrapper.classList.contains('hidden'));
    assert.equal(p.btn('download-update-btn').disabled, false);
  });
}

test('an install that cannot start, and an error on a page that asked for nothing, say so', async (t) => {
  const p = await boot(t);
  p.fail(WHY); // the dashboard reloaded while a check was running
  assert.equal(p.text.textContent, `Update failed: ${WHY}`);
  p.btn('install-update-btn').dispatch('click');
  p.fail('EPERM: operation not permitted');
  assert.equal(p.text.textContent, 'Install failed: EPERM: operation not permitted');
});
