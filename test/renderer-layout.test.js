// The Multi-Lurk grid's slots and order, and the CSS the layout stands on.
// Geometry itself is measured by `npm run check:layout`, which needs Electron;
// these run the real modules on the fake DOM and pin the CSS as text.
//   18     a layout's special cell is the first one shown, not a hidden one
//   19     the fixed layouts hold any number of streams, single view fills the
//          grid whatever the layout, and PiP cells do not cover each other
//   21     moving a cell never takes it out of the document (that reloads the
//          stream), steps over hidden cells, and is told to the main process
//   parked a page loads at 1280x720 wherever its cell is, shown or not, and a
//          cell that is not shown stays laid out, out of reach
//   badge  a cell that needs the user says so in its frame at any size
//   ui#1   the sidebar's two lists stay reachable in a short window
//   58, 75 the calendar's last day and the clips header fit
// Run: node --test test/renderer-layout.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { createDocument } = require('./renderer-fake-dom.js');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const load = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const html = read('index.html');

// Every rule of style.css as { selectors, body }, comments out. Rules inside
// an at-rule are included, the at-rule's own line is not.
const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)]
  .map(m => ({ selectors: m[1].split(',').map(s => s.trim()), body: m[2] }));
const decl = (selector, prop) => {
  const found = rules.filter(r => r.selectors.includes(selector));
  assert.ok(found.length, `no rule ${selector}`);
  const values = found.map(r => new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+)`).exec(r.body)?.[1].trim());
  return values.find(Boolean) ?? null;
};

let resized; // the grid's own observer callback
globalThis.ResizeObserver = class { constructor(fn) { resized = fn; } observe() {} unobserve() {} };
globalThis.CSS = { escape: s => String(s).replace(/["\\]/g, '\\$&') };
const doc = createDocument();
doc.hasFocus = () => true;
doc.add('div', 'console-logs');
doc.add('div', 'active-lurk-tabs');
const grid = doc.add('div', 'multi-lurk-grid', 'multi-lurk-grid');
doc.add('section', 'tab-multi-lurk', 'tab-content');
doc.add('section', 'tab-dashboard', 'tab-content active');
globalThis.document = doc;
let orders = []; // every order sent to the main process
globalThis.window = {
  addEventListener() {}, removeEventListener() {},
  api: new Proxy({}, { get: (_, name) => async (arg) => { if (name === 'updateActiveTabs') orders.push(arg); return true; } }),
};

let ml, order;
test.before(async () => {
  const { state } = await load('src/state.js');
  state.currentConfig = { streamers: [], disabledAutoQuality: {}, watchTime: { streamers: {} }, defaultQuality: '160p' };
  ml = await load('src/multi-lurk.js');
  order = await load('src/grid-order.js').catch(() => null); // absent before the fix
});
test.afterEach(() => { ml.closeAllStreamTabs(); });

function open(...names) {
  names.forEach(n => ml.createStreamTab('twitch', n));
  orders = [];
  return names.map(cellOf);
}
const cellOf = name => doc.getElementById(`grid-cell-twitch-${name}`);
// The sidebar button that takes a stream out of the grid or puts it back.
const toggle = name => doc.querySelector(`[data-tab="stream-twitch-${name}"]`).querySelector('.grid-toggle-btn').dispatch('click');
const move = (name, way) => cellOf(name).querySelector(`.move-${way}-btn`).dispatch('click');
const slots = (...names) => names.map(n => cellOf(n).dataset.slot);
// The cells as they are laid out: by CSS order.
const shownOrder = () => [...grid.querySelectorAll('.stream-grid-cell')]
  .sort((a, b) => Number(a.style.order) - Number(b.style.order)).map(c => c.dataset.username).join('');

// ── 18: slots ───────────────────────────────────────────────────────────────

test('18: slots count the cells shown, so hiding the first makes the next one first', async () => {
  open('a', 'b', 'c');
  assert.deepEqual(slots('a', 'b', 'c'), ['0', '1', '2']);
  await toggle('a');
  assert.deepEqual(slots('a', 'b', 'c'), [undefined, '0', '1']);
  assert.equal(grid.style.getPropertyValue('--count'), '2', 'the layouts size themselves by the cells shown');
  await toggle('a');
  assert.deepEqual(slots('a', 'b', 'c'), ['0', '1', '2']);
});

test('18: two hidden cells among five leave slots 0 to 2 for the rest', async () => {
  open('a', 'b', 'c', 'd', 'e');
  await toggle('b');
  await toggle('d');
  assert.deepEqual(slots('a', 'b', 'c', 'd', 'e'), ['0', undefined, '1', undefined, '2']);
  assert.equal(String(grid.dataset.streams), '3');
});

test('18: no layout rule goes by the place in the document', () => {
  const layoutRules = rules.flatMap(r => r.selectors).filter(s => /^\.multi-lurk-grid.*\[data-(layout|streams)/.test(s));
  assert.ok(layoutRules.length > 15, 'the layout rules were found');
  for (const s of layoutRules) assert.doesNotMatch(s, /:(first|last|nth|only)-/, s);
  // The spans that fill a gap belong to Auto: in a fixed layout they put two
  // cells on one place.
  for (const r of rules) {
    for (const s of r.selectors) {
      if (/^\.multi-lurk-grid.*\[data-streams="\d"\] >/.test(s)) assert.match(s, /\[data-layout="auto"\]/, s);
    }
  }
});

// ── 19, ui#2, ui#3: layouts for any number of streams ───────────────────────

test('19: the fixed layouts add rows and columns with the number of streams', () => {
  assert.equal(decl('.multi-lurk-grid', 'grid-auto-rows'), '1fr', 'a row past the template is as high as the others');
  assert.match(decl('.multi-lurk-grid', 'grid-template-columns'), /var\(--count/, 'more than ten streams get columns too');
  assert.match(decl('.multi-lurk-grid[data-layout="grid-2x2"]', 'grid-template-columns'), /var\(--count/);
  assert.match(decl('.multi-lurk-grid[data-layout="focus-1-3"]', 'grid-template-rows'), /var\(--count/);
  assert.equal(decl('.multi-lurk-grid[data-layout="focus-1-3"] > [data-slot="0"]', 'grid-row'), '1 / -1 !important');
});

test('19: every PiP rule stands back in single view, and its small cells are laid out side by side', () => {
  const pip = rules.flatMap(r => r.selectors.map(s => ({ s, body: r.body }))).filter(r => r.s.includes('[data-layout="pip"]'));
  assert.ok(pip.length >= 4);
  for (const { s, body } of pip) {
    assert.match(s, /:not\(\.single-view\)/, s);
    // Only the big cell is positioned; positioned alike, the others stacked up.
    if (/position:\s*absolute/.test(body)) assert.match(s, /> \[data-slot="0"\]$/, s);
  }
});

// ── 21: moving ──────────────────────────────────────────────────────────────

test('21: a move changes the CSS order only, and tells the main process', async () => {
  open('a', 'b', 'c');
  const inDocument = [...grid.children];
  const { insertBefore, appendChild } = grid;
  let reinserted = 0;
  grid.insertBefore = (...args) => { reinserted++; return insertBefore.apply(grid, args); };
  grid.appendChild = (...args) => { reinserted++; return appendChild.apply(grid, args); };
  await move('a', 'right');
  delete grid.insertBefore;
  delete grid.appendChild;
  assert.equal(reinserted, 0, 'no cell left the document: a reinserted webview reloads its stream');
  assert.ok(grid.children.length === 3 && inDocument.every((c, i) => c === grid.children[i]), 'nor its place in it');
  assert.equal(shownOrder(), 'bac');
  assert.deepEqual(slots('a', 'b', 'c'), ['1', '0', '2'], 'and the layout follows it');
  assert.deepEqual(orders.at(-1), ['twitch:b', 'twitch:a', 'twitch:c']);
  await move('c', 'left');
  assert.equal(shownOrder(), 'bca');
});

test('21: a move steps over a hidden cell, and stops at the ends', async () => {
  open('a', 'b', 'c');
  await toggle('b');
  await move('a', 'right');
  assert.equal(shownOrder(), 'bca', 'one click, one place on screen');
  assert.deepEqual(slots('a', 'b', 'c'), ['1', undefined, '0']);
  orders = [];
  await move('a', 'right');
  await move('c', 'left'); // only the hidden one is before it
  assert.equal(shownOrder(), 'bca');
  assert.deepEqual(orders, []);
});

test('21: a stream opened after a move goes last, and closing one keeps the order', async () => {
  open('a', 'b');
  await move('b', 'left');
  open('c');
  assert.equal(shownOrder(), 'bac');
  ml.removeStreamTab('twitch', 'b');
  await move('c', 'left');
  assert.equal(shownOrder(), 'ca');
  assert.deepEqual(orders.at(-1), ['twitch:c', 'twitch:a']);
});

test('21: orderedCells and movedOrder', () => {
  const cell = (name, o) => ({ name, style: { order: o } });
  const names = cells => cells && cells.map(c => c.name).join('');
  const cells = [cell('a', '10'), cell('b', '9'), cell('new', ''), cell('c', '0'), cell('newer', undefined)];
  assert.equal(names(order.orderedCells(cells)), 'cbanewnewer', 'by number, the ones without an order last and in turn');

  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(n => cell(n));
  const all = [a, b, c, d];
  const hidden = (...h) => x => h.includes(x);
  assert.equal(names(order.movedOrder(all, a, 1, hidden())), 'bacd');
  assert.equal(names(order.movedOrder(all, d, -1, hidden())), 'abdc');
  assert.equal(names(order.movedOrder(all, a, 1, hidden(b, c))), 'bcda');
  assert.equal(names(order.movedOrder(all, d, -1, hidden(b, c))), 'dabc');
  assert.equal(order.movedOrder(all, a, -1, hidden()), null);
  assert.equal(order.movedOrder(all, d, 1, hidden()), null);
  assert.equal(order.movedOrder(all, b, 1, hidden(c, d)), null);
  assert.equal(order.movedOrder(all, cell('gone'), 1, hidden()), null);
  assert.equal(names(all), 'abcd', 'the list it was given is left alone');
});

test('21: Tab follows the order on screen', async () => {
  // Not grid-order: it fell back to the document's order after Theater or PiP.
  // check:layout presses Tab through every layout.
  assert.equal(decl('.multi-lurk-grid', 'reading-flow'), 'source-order');
  const tabOrder = () => [...grid.querySelectorAll('.stream-grid-cell')]
    .sort((a, b) => a.style.readingOrder - b.style.readingOrder).map(c => c.dataset.username).join('');
  open('a', 'b', 'c');
  await move('a', 'right');
  assert.equal(tabOrder(), 'bac');
  await toggle('b');
  await move('a', 'right');
  assert.equal(shownOrder(), 'bca');
  assert.equal(tabOrder(), 'bca');
  open('d');
  ml.removeStreamTab('twitch', 'c');
  assert.equal(tabOrder(), 'bad');
});

// ── parked: cells that are not shown ────────────────────────────────────────

const PARKED = ['.multi-lurk-grid.single-view .stream-grid-cell:not(.maximized)', '.multi-lurk-grid:not(.single-view) .stream-grid-cell.excluded-from-grid'];

test('parked: every page gets 1280x720 from the stylesheet, before and without the ResizeObserver', () => {
  // At the cell's own size, or 0x0, Kick serves its phone layout. The observer
  // runs only once the cell is seen.
  const webview = '.stream-cell-webview-container webview';
  assert.equal(decl(webview, 'width'), '1280px');
  assert.equal(decl(webview, 'height'), '720px');
  assert.equal(decl(webview, 'position'), 'absolute', 'or it would stretch the cell');
  assert.equal(decl(webview, 'transform-origin'), 'top left');
  // Fullscreen inside the app has to beat it.
  assert.equal(decl('webview:fullscreen', 'width'), '100vw !important');
  assert.equal(decl('webview:fullscreen', 'height'), '100vh !important');
});

test('parked: the observer scales a page to its cell, and leaves one with no room alone', () => {
  open('a');
  const container = cellOf('a').querySelector('.stream-cell-webview-container');
  const { style } = container.querySelector('webview');
  const see = (width, height) => { resized([{ target: container, contentRect: { width, height } }]); return [style.transform, style.left, style.top]; };
  assert.deepEqual(see(640, 400), ['scale(0.5)', '0px', '20px']);
  assert.deepEqual(see(24, 0), ['scale(0.5)', '0px', '20px'], 'parked, it is as it was when it comes back');
  assert.deepEqual(see(1400, 720), ['scale(1)', '60px', '0px']);
});

test('parked: a cell that is not shown stays laid out, off screen and out of reach', () => {
  for (const s of PARKED) {
    assert.equal(decl(s, 'position'), 'absolute !important', s);
    assert.match(decl(s, 'left'), /^-9{4,}px !important$/, s);
    assert.equal(decl(s, 'interactivity'), 'inert', `${s}: no Tab stop and nothing for a screen reader`);
  }
  // display: none is what gave a page that loads in there no size at all.
  for (const r of rules) {
    const cells = r.selectors.filter(s => /\.(stream-grid-cell|excluded-from-grid|maximized)[^\s>]*$/.test(s));
    if (cells.length) assert.doesNotMatch(r.body, /display:\s*none/, cells.join());
  }
  // `left` is 0 in the big cell of PiP, so a transition over all of them had
  // it fly in from where it was parked.
  assert.equal(decl('.stream-grid-cell', 'transition-property'), 'border-color, box-shadow, opacity');
});

test('parked: one stream watched alone does not share the grid with the empty-grid box', () => {
  assert.equal(decl('.multi-lurk-grid.single-view .grid-empty-placeholder', 'display'), 'none');
});

// ── badge: a cell that needs the user ───────────────────────────────────────

test('badge: the frame of a cell that needs the user outranks every other colour', () => {
  const cell = '.stream-grid-cell[data-needs-click="true"]';
  assert.match(decl(cell, 'border-color'), /^hsl\(38, .*!important$/);
  assert.equal(decl(cell, 'opacity'), '1', 'Ghost Mode does not dim it');
  // Same weight as the ghost rules, so it has to come after them.
  const at = s => css.indexOf(`${s} {`);
  assert.ok(at(cell) > at('.stream-grid-cell[data-ghost-mode="true"]') && at('.stream-grid-cell[data-ghost-mode="true"]') > 0);
});

// ── ui#1: sidebar ───────────────────────────────────────────────────────────

test('ui#1: in a short window the menu scrolls and the open streams keep their height', () => {
  assert.equal(decl('.nav-menu', 'overflow-y'), 'auto');
  assert.equal(decl('.nav-menu', 'min-height'), '0');
  assert.equal(decl('.nav-menu .nav-btn', 'flex-shrink'), '0', 'the entries scroll instead of being squashed');
  assert.equal(decl('.sidebar-section', 'flex'), '0 0 auto');
  assert.match(decl('.sidebar-section', 'max-height'), /vh/, 'but never take the window');
});

// ── 58, 75: calendar and clips ──────────────────────────────────────────────

const styleOf = marker => {
  const tag = new RegExp(`<[^>]*(?:class|id)="${marker}"[^>]*>`).exec(html);
  assert.ok(tag, marker);
  return tag[0];
};

test('58: the week scrolls inside its own panel', () => {
  const days = styleOf('days-columns');
  assert.match(days, /overflow-x: auto/);
  assert.match(days, /grid-template-columns: repeat\(7, minmax\(\d+px, 1fr\)\)/, 'a day keeps a readable width');
  assert.match(days, /min-width: 0/, 'a wider minimum pushed the last days past the panel, which clips them');
});

test('75: the clips header wraps, and no clip column is wider than its panel', () => {
  assert.match(styleOf('clips-layout-grid'), /320px minmax\(0, 1fr\)/);
  assert.match(styleOf('clips-header-row'), /flex-wrap: wrap/);
  const row = html.slice(html.indexOf('class="clips-header-row"'), html.indexOf('id="clips-filter-select"'));
  assert.match(row.slice(row.lastIndexOf('<div')), /flex-wrap: wrap/, 'the filter and Refresh wrap too');
  assert.match(html.slice(html.indexOf('id="trending-clips-grid"')).split('>')[0], /minmax\(min\(260px, 100%\), 1fr\)/);
});
