// Measures the dashboard's layout, which node:test cannot see: it opens the
// real index.html, style.css and renderer modules in a hidden Electron window
// with a stubbed window.api, and fails on anything that overlaps, is cut off or
// cannot be scrolled to, on a cell whose page would load at the wrong size, on
// one that needs the user and does not show it, and on a Tab order that is not
// the one on screen. 10 to 30 seconds:
//   npm run check:layout
//   node scripts/check-layout.mjs [app dir] [--shots=<dir>]
//
// It never touches a real profile: Electron runs on a new empty one in the temp
// folder, deleted afterwards. Nothing goes to the network either. The cells
// hold no stream, because <webview> is switched off, so the web fonts are the
// fallback ones an offline start shows.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);
const args = process.argv.slice(process.argv.indexOf(SELF) + 1).filter(a => !a.startsWith('--user-data-dir='));
const shots = (args.find(a => a.startsWith('--shots=')) || '').slice('--shots='.length);
const root = path.resolve(args.find(a => !a.startsWith('--')) || path.join(path.dirname(SELF), '..'));

const TIMEOUT_MS = 120000;
const MAX_PRINTED = 60;

// Page sizes in CSS px. 1184x761 is the page of the default 1200x800 window,
// 1280x672 a whole 1080p screen at 150% scaling, 960x492 one at 200%, and
// 944x453 what the window's own frame leaves of that.
const SIZES = [[1184, 761], [1000, 700], [1280, 672], [960, 492], [944, 453]];
const COUNTS = [1, 2, 3, 5, 6, 12, 20];
const LAYOUTS = ['auto', 'grid-2x2', 'focus-1-3', 'pip'];

// The electron binary, from node_modules. A checkout without one finds an older
// engine in the folder above it, which does not know all of this CSS.
function installedElectron() {
  const wanted = require('../package.json').devDependencies.electron;
  const { version } = require('electron/package.json');
  if (version === wanted) return require('electron');
  console.error(`node_modules has Electron ${version}, package.json wants ${wanted}: run npm ci, or set ELECTRON_EXE`);
  process.exit(1);
}

if (!process.versions.electron) {
  const electron = process.env.ELECTRON_EXE || installedElectron();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-lurker-layout-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(electron, [SELF, ...args, `--user-data-dir=${profile}`], { stdio: 'inherit', env, timeout: TIMEOUT_MS });
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (run.error) console.error(`check:layout did not finish: ${run.error.message}`);
  process.exit(run.status ?? 1);
}

// ── In Electron ─────────────────────────────────────────────────────────────

const { app, BrowserWindow, protocol, session } = require('electron');
const { DASHBOARD_SCHEME, DASHBOARD_URL, DASHBOARD_SCHEME_PRIVILEGES, createDashboardHandler } = require('../main/dashboard-protocol.js');

if (!path.basename(app.getPath('userData')).startsWith('stream-lurker-layout-')) {
  console.error(`check:layout needs its own empty profile, not ${app.getPath('userData')}`);
  app.exit(1);
}
// On a GPU an offscreen window took up to 50 seconds to shut down.
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{ scheme: DASHBOARD_SCHEME, privileges: DASHBOARD_SCHEME_PRIVILEGES }]);
app.on('window-all-closed', () => {});

// Runs in the page before its own scripts. Two manual events on every weekday
// and enough channels and errors to fill the tabs.
function installStubs() {
  const events = [];
  for (let day = 0; day < 7; day++) {
    for (const time of ['10:00', '18:30']) {
      events.push({ id: `${day}-${time}`, day, time, streamer: 'somestreamername', title: 'Weekly stream with a long title', platform: 'twitch', type: 'manual' });
    }
  }
  const config = {
    streamers: ['alpha', 'averyveryverylongstreamername', 'charlie'].map(username => ({ platform: 'twitch', username, mode: 'auto' })),
    calendarEvents: events, syncedCalendarEvents: [], extensions: [], disabledAutoQuality: {}, accounts: {},
    watchTime: { streamers: { 'twitch:alpha': 754 }, platforms: { twitch: 754 }, daily: {}, sessions: 3 },
    checkInterval: 3, defaultQuality: '160p', onboardingComplete: true,
  };
  const answers = {
    getConfig: config, getActiveContainers: [], getRecentLogs: [], listCatalogExtensions: [],
    getStatuses: [
      { platform: 'twitch', username: 'alpha', isLive: true, viewerCount: 1234, title: 'A title', category: 'A category with a long name' },
      { platform: 'twitch', username: 'charlie', isLive: false, error: 'Status 403' },
    ],
    getExtensionStatus: { unavailable: [] }, getExtensionInfo: { pairingCode: '0'.repeat(32), port: 0 },
    getAppVersion: '0.0.0', syncPlatformSchedules: { events: [], failed: [], ok: 0, saved: true },
  };
  const on = {};
  window.checkLayout = { on };
  window.api = new Proxy({}, {
    get: (_, name) => (/^on[A-Z]/.test(name) ? fn => { on[name] = fn; } : async () => structuredClone(answers[name] ?? true)),
  });
}

// Everything below runs in the page and returns the problems it found.
function installChecks() {
  const problems = [];
  let where = '';
  const say = text => { if (!problems.includes(`${where}: ${text}`)) problems.push(`${where}: ${text}`); };
  const box = el => el.getBoundingClientRect();
  const shown = el => box(el).width > 0 && box(el).height > 0;
  const inside = (r, o) => r.left >= o.left - 1 && r.top >= o.top - 1 && r.right <= o.right + 1 && r.bottom <= o.bottom + 1;
  const px = r => [r.left, r.top, r.width, r.height].map(Math.round).join(',');
  const page = () => ({ left: 0, top: 0, right: innerWidth, bottom: innerHeight });
  const $ = s => document.querySelector(s);
  const all = s => [...document.querySelectorAll(s)];
  const streamName = i => `stream_name_${i}`;

  // The first ancestor that hides part of a control sideways, unless
  // something between them scrolls to it.
  function cutOff(el) {
    let r = box(el);
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const o = box(a);
      const overflow = getComputedStyle(a).overflowX;
      if (overflow === 'visible' || (r.left >= o.left - 1 && r.right <= o.right + 1)) continue;
      if (overflow === 'auto' || overflow === 'scroll') r = o;
      else return a;
    }
    return r.left < -1 || r.right > innerWidth + 1 ? document.body : null;
  }
  const nameOf = el => el.id || el.getAttribute('aria-label') || el.textContent.trim().slice(0, 30) || el.className;

  // The cells on screen, in their order. The others are parked to the left of
  // the window. Every one of them, parked or not, holds a page that takes its
  // size from the webview when it loads.
  function cellsOnScreen() {
    return all('.stream-grid-cell').filter(c => {
      const { offsetWidth: w, offsetHeight: h } = c.querySelector('webview');
      if (w !== 1280 || h !== 720) say(`the page of ${c.dataset.username} loads at ${w}x${h}`);
      const parked = box(c).right < 0;
      if (parked !== (getComputedStyle(c).interactivity === 'inert')) say(`${c.dataset.username} is ${parked ? 'parked and takes' : 'shown and does not take'} the focus`);
      return !parked;
    }).sort((a, b) => a.style.order - b.style.order);
  }
  const places = cells => cells.map(c => px(box(c))).join(' ');

  function checkGrid(n, layout) {
    const grid = $('#multi-lurk-grid');
    const g = box(grid);
    const cells = cellsOnScreen();
    const boxes = cells.map(box);
    if (cells.length !== n) say(`${cells.length} cells shown`);
    if (!inside(g, page())) say(`the grid ${px(g)} leaves the window`);
    // Up to six streams every cell shows some picture; past that it keeps at
    // least its header, with the close button, and a strip of video.
    const [minW, minH] = n <= 6 ? [100, innerHeight < 600 ? 70 : 80] : [46, 58];
    cells.forEach((cell, i) => {
      const r = boxes[i];
      if (!inside(r, g)) say(`cell ${i} ${px(r)} leaves the grid ${px(g)}`);
      if (r.width < minW || r.height < minH) say(`cell ${i} is only ${Math.round(r.width)}x${Math.round(r.height)}`);
      for (const b of cell.querySelectorAll('.cell-action-btn')) {
        if (shown(b) && !inside(box(b), r)) say(`cell ${i} cuts off its ${b.className.split(' ')[1]}`);
      }
      for (let j = layout === 'pip' && i === 0 ? cells.length : i + 1; j < cells.length; j++) {
        const o = boxes[j];
        if (r.left < o.right - 1 && o.left < r.right - 1 && r.top < o.bottom - 1 && o.top < r.bottom - 1) say(`cells ${i} and ${j} overlap`);
      }
    });
    const area = r => r.width * r.height;
    if (layout === 'pip' && cells.length && area(boxes[0]) < area(g) * 0.99) say('the first cell does not fill the PiP grid');
    if (layout === 'focus-1-3' && cells.length) {
      if (boxes.some(r => area(r) > area(boxes[0]))) say('the first cell is not the big one');
      if (boxes[0].height < g.height - 1 || boxes.slice(1).some(r => r.left < boxes[0].right)) say('the big cell does not have its column to itself');
    }
    return places(cells);
  }

  // Every cell waiting for the user: which one it is can be seen at any size.
  function checkNeedsClick() {
    const cells = cellsOnScreen();
    const border = cell => getComputedStyle(cell).borderTopColor;
    const before = cells.map(border);
    cells.forEach(c => { c.dataset.needsClick = 'true'; });
    cells.forEach((cell, i) => {
      const who = cell.dataset.username;
      if (border(cell) === before[i]) say(`${who} needs a click and its frame does not say so`);
      const header = cell.querySelector('.stream-cell-header');
      const room = header.clientWidth - 24; // without its padding
      const seen = box(cell.querySelector('.stream-cell-identity'));
      const badge = box(cell.querySelector('.stream-cell-needs-click'));
      const name = cell.querySelector('.stream-cell-name');
      // Up to 40 px there is the close button and nothing else.
      if (room > 40 && (badge.width < 10 || !inside(badge, seen))) say(`the badge of ${who} is cut off, ${px(badge)} in ${px(seen)}`);
      if (room > 100 && name.clientWidth < 24) say(`only ${name.clientWidth} px of the name of ${who} are left beside its badge`);
      for (const b of cell.querySelectorAll('.cell-action-btn')) {
        if (shown(b) && !inside(box(b), box(cell))) say(`${who} needs a click and cuts off its ${b.className.split(' ')[1]}`);
      }
    });
    cells.forEach(c => { delete c.dataset.needsClick; });
  }

  // One stream watched alone has the whole grid.
  function checkAlone(n) {
    all('#active-lurk-tabs .stream-tab-btn:not(#multi-lurk-tab-btn)')[n - 1].click();
    const cells = cellsOnScreen();
    const grid = px(box($('#multi-lurk-grid')));
    if (cells.length !== 1 || cells[0].dataset.username !== streamName(n) || places(cells) !== grid) say(`${cells.map(c => c.dataset.username)} at ${places(cells)} in a grid of ${grid}`);
    $('#multi-lurk-tab-btn').click();
  }

  function checkSidebar() {
    const list = $('.sidebar-section');
    const l = box(list);
    const nav = $('.nav-menu');
    const rows = all('#active-lurk-tabs .stream-tab-btn');
    list.scrollTop = 0;
    if (!inside(l, page())) say(`the open streams ${px(l)} leave the window`);
    if (rows.filter(r => inside(box(r), l)).length < Math.min(2, rows.length)) say('the open streams do not show the grid button and a stream');
    list.scrollTop = 1e6;
    if (rows.length && !inside(box(rows.at(-1)), l)) say('the last open stream cannot be scrolled to');
    list.scrollTop = 0;
    if (!inside(box(nav), page())) say(`the menu ${px(box(nav))} leaves the window`);
    nav.scrollTop = 1e6;
    if (!inside(box($('.nav-btn[data-tab="settings"]')), box(nav))) say('System Settings cannot be reached');
    nav.scrollTop = 0;
    if (box(nav).height < 100) say(`the menu is only ${Math.round(box(nav).height)} px high`);
    if (!inside(box($('.sidebar-footer')), page())) say('the sidebar runs past the window');
  }

  const checks = {
    grid(size, counts, layouts) {
      const { onOpenStreamTab, onCloseStreamTab } = window.checkLayout.on;
      const open = () => all('.stream-grid-cell').length;
      const openOne = () => onOpenStreamTab({ platform: 'twitch', username: streamName(open() + 1) });
      const toggle = i => all('#active-lurk-tabs .grid-toggle-btn')[i].click();
      const setLayout = layout => $(`.switcher-btn[data-layout="${layout}"]`).click();
      for (const n of counts) {
        while (open() < n) openOne();
        where = `${size}, ${n} open`;
        checkSidebar();
        $('#multi-lurk-tab-btn').click();
        const placed = {};
        for (const layout of layouts) {
          setLayout(layout);
          where = `${size}, ${layout}, ${n} streams`;
          placed[layout] = checkGrid(n, layout);
          checkNeedsClick();
          where = `${size}, ${layout}, one of ${n} alone`;
          checkAlone(n);
        }
        // One more, and the first of them hidden: the layout goes by what is
        // shown, so everything is where it was without the hidden one.
        openOne();
        toggle(0);
        for (const layout of layouts) {
          setLayout(layout);
          where = `${size}, ${layout}, ${n} streams and a hidden first one`;
          const now = checkGrid(n, layout);
          if (now !== placed[layout]) say(`the cells are at ${now}, without the hidden one at ${placed[layout]}`);
        }
        toggle(0);
        onCloseStreamTab({ platform: 'twitch', username: streamName(n + 1) });
        // None left in the grid, and one watched alone all the same.
        for (let i = 0; i < n; i++) toggle(i);
        for (const layout of layouts) {
          setLayout(layout);
          where = `${size}, ${layout}, ${n} streams, all hidden`;
          if (cellsOnScreen().length || !inside(box($('.grid-empty-placeholder')), box($('#multi-lurk-grid')))) say('the grid does not say that it is empty');
          where += ', one of them alone';
          checkAlone(n);
        }
        for (let i = 0; i < n; i++) toggle(i);
        $('.nav-btn[data-tab="dashboard"]').click();
      }
      all('.stream-grid-cell').forEach(c => window.checkLayout.on.onCloseStreamTab({ platform: c.dataset.platform, username: c.dataset.username }));
      return problems.splice(0);
    },

    tabs(size) {
      for (const btn of all('.nav-menu .nav-btn')) {
        btn.click();
        const tab = $(`#tab-${btn.dataset.tab}`);
        where = `${size}, ${btn.dataset.tab}`;
        if (tab.scrollWidth > tab.clientWidth) say(`${tab.scrollWidth - tab.clientWidth} px reach past the right edge`);
        for (const el of tab.querySelectorAll('button, a, input, select, textarea')) {
          if (!shown(el)) continue;
          const by = cutOff(el);
          if (by) say(`"${nameOf(el)}" is cut off by ${by.id || by.className || by.tagName}`);
        }
        // Text that runs under the switch or button beside it.
        for (const el of tab.querySelectorAll('.switch, .priority-controls, .btn')) {
          const before = el.previousElementSibling;
          if (!shown(el) || !before) continue;
          const r = box(el);
          const texts = document.createTreeWalker(before, NodeFilter.SHOW_TEXT);
          while (texts.nextNode()) {
            const text = texts.currentNode;
            if (getComputedStyle(text.parentElement).overflowX !== 'visible') continue; // cut short on purpose
            const range = document.createRange();
            range.selectNodeContents(text);
            const under = [...range.getClientRects()].some(t => t.width > 1 && t.right > r.left + 1 && t.left < r.right && t.bottom > r.top && t.top < r.bottom);
            if (under) say(`"${text.data.trim()}" runs under what follows it`);
          }
        }
      }
      $('.nav-btn[data-tab="calendar"]').click();
      where = `${size}, calendar`;
      const days = $('.days-columns');
      const panel = box($('.calendar-days-container'));
      days.scrollLeft = 1e6;
      const last = box(days.lastElementChild);
      if (days.childElementCount !== 7 || last.right > panel.right + 1 || last.left < panel.left - 1) say(`the last day ${px(last)} cannot be scrolled into ${px(panel)}`);
      days.scrollLeft = 0;
      $('.nav-btn[data-tab="dashboard"]').click();
      return problems.splice(0);
    },

    dialogs(size) {
      const fits = (dialog, buttons) => {
        if (!inside(box(dialog), page())) say(`${px(box(dialog))} leaves the window`);
        for (const b of buttons) {
          b.scrollIntoView({ block: 'nearest' });
          if (!inside(box(b), page())) say(`"${nameOf(b)}" cannot be reached`);
        }
      };
      $('#rerun-onboarding-btn').click();
      for (let step = 1; ; step++) {
        where = `${size}, setup guide step ${step}`;
        fits($('.ob-modal'), all('.ob-modal button'));
        const next = $('.ob-next');
        const done = next.textContent === 'Finish';
        next.click();
        if (done) break;
      }
      for (const overlay of all('.ti-overlay')) {
        where = `${size}, ${overlay.id}`;
        const was = overlay.style.display;
        overlay.style.display = 'flex';
        fits(overlay.querySelector('.ti-modal'), overlay.querySelectorAll('button'));
        overlay.style.display = was;
      }
      return problems.splice(0);
    },
  };
  Object.assign(window.checkLayout, checks);
}

// Real presses of Tab through a grid whose first two streams were swapped. The
// Tab order has to be the one on screen in every layout, and back in the first.
async function checkTabOrder(win, inPage, cdp) {
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  win.webContents.focus();
  await inPage(`for (const username of ['a', 'b', 'c', 'd']) checkLayout.on.onOpenStreamTab({ platform: 'twitch', username });
    document.getElementById('multi-lurk-tab-btn').click();
    document.querySelector('.stream-grid-cell .move-right-btn').click()`);
  const problems = [];
  for (const layout of [...LAYOUTS, LAYOUTS[0]]) {
    await inPage(`document.querySelector('.switcher-btn[data-layout="${layout}"]').click(); document.getElementById('global-ghost-btn').focus()`);
    let seen = '';
    for (let presses = 0; presses < 60 && seen.length < 4; presses++) {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
      const at = await inPage(`document.activeElement.closest('.stream-grid-cell')?.dataset.username ?? ''`);
      if (at && !seen.endsWith(at)) seen += at;
    }
    if (seen !== 'bacd') problems.push(`${layout}: Tab goes through the cells as ${seen || 'nothing'}, the screen shows bacd`);
  }
  await inPage(`document.querySelectorAll('.stream-grid-cell').forEach(c => checkLayout.on.onCloseStreamTab({ platform: c.dataset.platform, username: c.dataset.username }))`);
  return problems;
}

async function main() {
  await app.whenReady();
  protocol.handle(DASHBOARD_SCHEME, createDashboardHandler(root));
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: /^(https?|wss?):/.test(d.url) }));

  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true } });
  const pageErrors = [];
  win.webContents.on('console-message', (e) => { if (e.level === 'error' && !/ERR_BLOCKED_BY_CLIENT/.test(e.message)) pageErrors.push(`page error: ${e.message}`); });
  const cdp = (method, params) => win.webContents.debugger.sendCommand(method, params);
  const inPage = code => win.webContents.executeJavaScript(code);
  // A window that has loaded nothing has no page to answer the debugger.
  await win.loadURL('about:blank');
  win.webContents.debugger.attach('1.3');
  await cdp('Page.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(${installStubs})()` });
  await win.loadURL(DASHBOARD_URL);
  await inPage(`(${installChecks})()`);
  // Transitions would be measured halfway.
  await win.webContents.insertCSS('*, *::before, *::after { transition: none !important; animation: none !important; }');
  while (!(await inPage('!!window.checkLayout.on.onOpenStreamTab && document.querySelectorAll(".day-column").length > 0'))) await new Promise(r => setTimeout(r, 50));

  const problems = [];
  for (const [width, height] of SIZES) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const size = `${width}x${height}`;
    problems.push(...await inPage(`checkLayout.tabs('${size}')`));
    problems.push(...await inPage(`checkLayout.dialogs('${size}')`));
    problems.push(...await inPage(`checkLayout.grid('${size}', ${JSON.stringify(COUNTS)}, ${JSON.stringify(LAYOUTS)})`));
  }
  problems.push(...await checkTabOrder(win, inPage, cdp));
  if (shots) await takeShots(win, inPage, cdp);
  return [...problems, ...pageErrors];
}

async function takeShots(win, inPage, cdp) {
  fs.mkdirSync(shots, { recursive: true });
  const shot = async (name) => {
    // A capture right after a change can still show the frame before it.
    const painted = new Promise(resolve => win.webContents.once('paint', resolve));
    win.webContents.invalidate();
    await painted;
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  for (const [width, height] of SIZES) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    for (const tab of await inPage(`[...document.querySelectorAll('.nav-menu .nav-btn')].map(b => b.dataset.tab)`)) {
      await inPage(`document.querySelector('.nav-menu .nav-btn[data-tab="${tab}"]').click()`);
      await shot(`${width}x${height}-tab-${tab}`);
    }
    for (const n of COUNTS) {
      await inPage(`while (document.querySelectorAll('.stream-grid-cell').length < ${n}) checkLayout.on.onOpenStreamTab({ platform: 'twitch', username: 'stream_name_' + (document.querySelectorAll('.stream-grid-cell').length + 1) }); document.getElementById('multi-lurk-tab-btn').click()`);
      for (const layout of LAYOUTS) {
        await inPage(`document.querySelector('.switcher-btn[data-layout="${layout}"]').click()`);
        const name = `${width}x${height}-${layout}-${String(n).padStart(2, '0')}`;
        await shot(name);
        await inPage(`document.querySelectorAll('.stream-grid-cell').forEach(c => { c.dataset.needsClick = 'true'; })`);
        await shot(`${name}-needs-click`);
        await inPage(`document.querySelectorAll('.stream-grid-cell').forEach(c => { delete c.dataset.needsClick; })`);
      }
    }
    // The last one alone, with the others in the grid and with the grid empty.
    for (const name of ['alone', 'alone-empty-grid']) {
      await inPage(`[...document.querySelectorAll('.stream-tab-btn')].at(-1).click()`);
      await shot(`${width}x${height}-${name}`);
      await inPage(`document.querySelectorAll('.grid-toggle-btn').forEach(b => b.click())`);
    }
    await inPage(`document.querySelectorAll('.stream-grid-cell').forEach(c => checkLayout.on.onCloseStreamTab({ platform: c.dataset.platform, username: c.dataset.username }))`);
  }
}

main().then((problems) => {
  // One broken rule shows up in every size, layout and count.
  const more = problems.length - MAX_PRINTED;
  if (problems.length) console.error(`Layout: ${problems.length} problem(s)\n- ${problems.slice(0, MAX_PRINTED).join('\n- ')}${more > 0 ? `\n(and ${more} more)` : ''}`);
  else console.log(`Layout OK: ${SIZES.length} window sizes, ${COUNTS.join('/')} streams in ${LAYOUTS.length} layouts, every tab and dialog.`);
  app.exit(problems.length ? 1 : 0);
}).catch((err) => {
  console.error('check:layout failed to run:', err);
  app.exit(1);
});
