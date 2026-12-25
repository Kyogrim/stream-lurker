// Keyboard, screen reader and contrast:
//   61  the controls of a tab that is not shown are out of the Tab order
//   71  the setup guide takes the focus, keeps it, and gives it back
//   72  every control has a name, and shows when it has the focus
//   73  muted text is readable on the panels
// and that a broken focus fails these tests at once.
// Run: node --test test/renderer-a11y.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { inspect } = require('util');
const { pathToFileURL } = require('url');
const { createDocument } = require('./renderer-fake-dom.js');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const load = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const html = read('index.html');
const css = read('style.css');

let state, tabs, onboarding, calendar, streamers;
test.before(async () => {
  ({ state } = await load('src/state.js'));
  tabs = await load('src/tabs.js');
  onboarding = await load('src/onboarding.js');
  calendar = await load('src/calendar.js');
  streamers = await load('src/streamers.js');
});

function setup() {
  const doc = createDocument();
  const keydown = [];
  doc.addEventListener = (type, fn) => { if (type === 'keydown') keydown.push(fn); };
  doc.removeEventListener = (type, fn) => { if (keydown.includes(fn)) keydown.splice(keydown.indexOf(fn), 1); };
  const app = doc.add('div', null, 'app-container');
  const add = (tag, id, cls) => { const el = doc.add(tag, id, cls); app.appendChild(el); return el; };
  add('div', 'console-logs');
  for (const name of ['dashboard', 'settings', 'streamers', 'logins']) add('button', null, 'nav-btn').setAttribute('data-tab', name);
  const sections = ['dashboard', 'multi-lurk', 'settings', 'streamers', 'logins']
    .map(name => add('section', `tab-${name}`, name === 'dashboard' ? 'tab-content active' : 'tab-content'));
  globalThis.CSS = { escape: s => String(s).replace(/["\\]/g, '\\$&') };
  globalThis.document = doc;
  globalThis.window = { api: { saveConfig: async () => true }, addEventListener() {} };
  state.currentConfig = { streamers: [], calendarEvents: [] };
  return { doc, app, add, keydown, live: () => sections.filter(s => !s.inert).map(s => s.id) };
}

// ── 61 ──────────────────────────────────────────────────────────────────────

test('61: only the tab on screen takes focus, from the start and after every switch', () => {
  const { add, live } = setup();
  add('div', 'multi-lurk-grid');
  // Nothing has been switched yet: the reported case.
  tabs.setupTabs();
  assert.deepEqual(live(), ['tab-dashboard']);
  tabs.switchTab('settings');
  assert.deepEqual(live(), ['tab-settings']);
  tabs.switchTab('stream-twitch-a'); // one stream alone is shown in the grid's tab
  assert.deepEqual(live(), ['tab-multi-lurk']);
  tabs.switchTab('dashboard');
  assert.deepEqual(live(), ['tab-dashboard']);
});

// ── 71 ──────────────────────────────────────────────────────────────────────

test('71: the setup guide takes the focus, and Next and Back keep it there', async () => {
  const { doc, app, add } = setup();
  add('button', 'rerun').focus();
  onboarding.openOnboarding();
  const overlay = doc.getElementById('onboarding-overlay');
  const next = () => overlay.querySelector('.ob-next');
  assert.equal(app.inert, true, 'Tab cannot walk the app behind the guide');
  assert.equal(app.contains(overlay), false, 'which must not hold the guide itself');
  assert.equal(doc.activeElement, next(), 'Next has the focus');

  const dialog = overlay.querySelector('.ob-modal');
  const titled = () => doc.getElementById(dialog.getAttribute('aria-labelledby')).textContent;
  assert.equal(titled(), 'Welcome to Stream Lurker');

  // The step is rebuilt, and with it the button that had the focus.
  const first = next();
  await overlay.dispatch('click', { target: first });
  assert.notEqual(next(), first);
  assert.equal(doc.activeElement, next(), 'the new Next has the focus');
  assert.equal(titled(), 'Sign in to your platforms');
  await overlay.dispatch('click', { target: overlay.querySelector('.ob-back') });
  assert.equal(doc.activeElement, next(), 'Next has the focus after Back');
});

test('71: a failing assert on an element prints the element, not the document around it', () => {
  // Through its parent it printed the whole document again and again: with the
  // focus lost, the test above ran for six minutes before it said so.
  const { app, add } = setup();
  const button = add('button', 'rerun');
  assert.ok(button.parentNode === app && button.ownerDocument, 'it still knows both');
  const printed = inspect(button, { depth: 2, customInspect: false });
  assert.match(printed, /rerun/);
  assert.doesNotMatch(printed, /parentNode|ownerDocument/);
});

test('71: every way out of the guide gives the app back', async () => {
  const outs = {
    Finish: async (overlay) => { for (let i = 0; i < 4; i++) await overlay.dispatch('click', { target: overlay.querySelector('.ob-next') }); },
    Skip: overlay => overlay.dispatch('click', { target: overlay.querySelector('.ob-skip') }),
    Escape: (_, keydown) => [...keydown].forEach(fn => fn({ key: 'Escape', preventDefault() {} })),
    'the action button': async (overlay) => {
      await overlay.dispatch('click', { target: overlay.querySelector('.ob-next') });
      await overlay.dispatch('click', { target: overlay.querySelector('.ob-action') });
    },
  };
  for (const [name, leave] of Object.entries(outs)) {
    const { doc, app, add, keydown } = setup();
    const opener = add('button', 'rerun');
    opener.focus();
    onboarding.openOnboarding();
    const overlay = doc.getElementById('onboarding-overlay');
    assert.equal(app.inert, true);
    await leave(overlay, keydown);
    assert.equal(overlay.classList.contains('open'), false, name);
    assert.equal(app.inert, false, `${name} left the whole app dead`);
    assert.equal(doc.activeElement, opener, `${name} gives the focus back`);
    assert.deepEqual(keydown, [], name);
  }
});

// ── 72 ──────────────────────────────────────────────────────────────────────

test('72: every toggle, list and time field in index.html has a name', () => {
  const nameless = [];
  let count = 0;
  for (const [tag] of html.matchAll(/<(?:input|select)\b[^>]*>/g)) {
    if (tag.startsWith('<input') && !/type="(?:checkbox|time)"/.test(tag)) continue;
    count++;
    const id = /\bid="([^"]+)"/.exec(tag)?.[1];
    const named = /\baria-label(?:ledby)?="[^"]+"/.test(tag) || (id && html.includes(`<label for="${id}"`));
    if (!named) nameless.push(id || tag);
  }
  assert.ok(count >= 13, `${count} controls found`);
  assert.deepEqual(nameless, []);
  for (const [, id] of html.matchAll(/<label for="([^"]+)"/g)) assert.ok(html.includes(`id="${id}"`), `label for a missing ${id}`);
});

test('72: a switch, a platform choice, a list, a time field and a slider show the keyboard focus', () => {
  // The inputs themselves are 0x0 and transparent.
  const flat = css.replace(/\s+/g, ' ');
  const at = flat.indexOf('.switch input:focus-visible + .slider, .platform-option input:focus-visible + .platform-card {');
  assert.ok(at >= 0);
  assert.match(flat.slice(at, flat.indexOf('}', at)), /outline: 2px solid var\(--cyan-color\)/);
  // The lists and the time field turn their own outline off inline, the sliders
  // in style.css.
  const fields = flat.indexOf('select:focus-visible, input[type="time"]:focus-visible, .slider-input:focus-visible, ');
  assert.ok(fields >= 0);
  for (const [tag] of html.matchAll(/<input type="range"[^>]*>/g)) assert.match(tag, /class="slider-input"/, tag);
  assert.match(flat.slice(fields, flat.indexOf('}', fields)), /outline: 2px solid var\(--cyan-color\) !important/);
});

test("72: a calendar event's remove button says what it removes, and shows while focused", async () => {
  const { doc, add } = setup();
  add('div', null, 'days-columns');
  add('select', 'event-day');
  const hostile = '"><img src=x>';
  state.currentConfig.calendarEvents = [{ id: 'e1', day: new Date().getDay(), time: '18:30', streamer: hostile, title: 't', platform: 'twitch', type: 'manual' }];
  calendar.renderCalendar();
  const button = doc.querySelector('.delete-event-btn');
  assert.equal(button.getAttribute('aria-label'), `Remove ${hostile} 18:30`);
  assert.equal(doc.querySelector('img'), null, 'set as an attribute, not as markup');
  const card = button.parentNode;
  for (const [on, off] of [['focusin', 'focusout'], ['mouseenter', 'mouseleave']]) {
    await card.dispatch(on);
    assert.equal(button.style.opacity, '1', on);
    await card.dispatch(off);
    assert.equal(button.style.opacity, '0', off);
  }
});

// ── 73 ──────────────────────────────────────────────────────────────────────

// WCAG contrast from the tokens in :root. A translucent colour is laid over
// the one below it first.
const token = name => {
  const m = new RegExp(`${name}:\\s*hsla?\\(([\\d.]+),\\s*([\\d.]+)%,\\s*([\\d.]+)%(?:,\\s*([\\d.]+))?\\)`).exec(css);
  assert.ok(m, `${name} is an hsl() colour`);
  const [h, s, l] = [Number(m[1]), m[2] / 100, m[3] / 100];
  const f = n => { const k = (n + h / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return { rgb: [f(0), f(8), f(4)], alpha: m[4] === undefined ? 1 : Number(m[4]) };
};
const over = (top, bottom) => top.rgb.map((c, i) => c * top.alpha + bottom[i] * (1 - top.alpha));
const luminance = rgb => {
  const [r, g, b] = rgb.map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('73: muted text has a contrast of 4.5:1 or more on the page and on a panel', () => {
  assert.equal(contrast([1, 1, 1], [0, 0, 0]).toFixed(1), '21.0', 'the formula');
  const muted = token('--text-muted').rgb;
  const page = token('--bg-app').rgb;
  const panel = over(token('--panel-glass'), page);
  for (const [where, back] of Object.entries({ page, panel })) {
    const ratio = contrast(muted, back);
    assert.ok(ratio >= 4.5, `${ratio.toFixed(2)}:1 on the ${where}`);
  }
});

test('73: nothing dims the text further', () => {
  const { add } = setup();
  const list = add('div', 'monitored-channels-list');
  state.currentConfig.streamers = [{ platform: 'twitch', username: 'a', mode: 'auto' }];
  streamers.renderMonitoredList();
  const count = list.querySelectorAll('span').find(s => /1 Monitored/.test(s.textContent) && !s.children.length);
  assert.ok(count, 'the count was rendered');
  assert.doesNotMatch(count.getAttribute('style'), /opacity/);

  // An offline card that says why (an error) is read, not skipped over.
  const dimmed = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{([^{}]*)\}/g)]
    .filter(m => m[1].includes('.stream-card.offline') && /opacity/.test(m[2])).map(m => m[1].trim());
  assert.ok(dimmed.length > 0);
  for (const s of dimmed) assert.match(s, /\.compact/, s);
});
