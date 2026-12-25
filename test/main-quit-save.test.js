// Gate tests for main/quit-save.js: quitting while config.json cannot be
// written used to drop everything since the last good save without a word.
// First the question itself, then the real main.js (main-session-lab) on a
// real temp folder, driven the way the user, Windows and the installer do it.
// The fake app keeps Electron's own rules (shell/browser/browser.cc).
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('node:events');
const { UNSEEN_LIMIT, createQuitSave } = require('../main/quit-save');
const { quitInProgress } = require('../main/dashboard-window');
const { createLab } = require('./main-session-lab');

const TIMEOUT = { timeout: 10000 }; // a loop here must fail, not hang the run
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
const preventable = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });

// Electron's quit: ignored while quitting, before-quit first, then every
// window is closed, and one that refuses calls it off without telling anyone.
function fakeApp() {
  const app = new EventEmitter();
  let quitting = false;
  Object.assign(app, { windows: [], ended: false, quitCalls: 0 });
  const closed = () => {
    if (app.windows.length) return;
    if (quitting) app.ended = true;
    else app.emit('window-all-closed');
  };
  app.quit = () => {
    app.quitCalls += 1;
    assert.ok(app.quitCalls < 50, 'a quit that asks for itself again and again');
    if (quitting || app.ended) return;
    const event = preventable();
    app.emit('before-quit', event);
    if (event.defaultPrevented) return;
    quitting = true;
    for (const win of [...app.windows]) win.close();
    closed();
  };
  app.windowClosed = (win) => { app.windows = app.windows.filter((w) => w !== win); closed(); };
  app.windowRefused = () => { quitting = false; };
  return app;
}

// ── The question ───────────────────────────────────────────────────────────

// saves: whether each attempt lands, the last value repeating.
function harness({ saves = [false], ask } = {}) {
  const app = fakeApp();
  const h = { app, boxes: [], tries: 0, clock: 0, errors: [] };
  const save = () => saves[Math.min(h.tries++, saves.length - 1)];
  h.quitSave = createQuitSave({
    persist: save,
    save,
    ask: ask || (({ signal, installing }) => new Promise((resolve) => {
      const box = { installing, open: true };
      box.answer = (again) => { h.clock += 1000; box.open = false; resolve(again); };
      signal.addEventListener('abort', () => box.answer(true));
      h.boxes.push(box);
    })),
    quit: () => app.quit(),
    onError: (e) => h.errors.push(e.message),
    now: () => h.clock,
  });
  app.on('before-quit', (e) => h.quitSave.beforeQuit(e));
  return h;
}

test('a save that lands: the quit goes on and nothing is asked', () => {
  const h = harness({ saves: [true] });
  h.app.quit();
  assert.deepEqual([h.app.ended, h.boxes.length, h.tries], [true, 0, 1]);
});

test('a save that fails: one box, and the quit waits for it', TIMEOUT, async () => {
  const h = harness();
  h.app.quit();
  await flush();
  assert.equal(h.app.ended, false);
  assert.equal(h.boxes.length, 1);
  assert.equal(h.boxes[0].installing, false);
  assert.equal(h.quitSave.asking, true);
  h.boxes[0].answer(false);
  await flush();
  assert.equal(h.app.ended, true, 'Quit anyway quits');
  assert.equal(h.boxes.length, 1, 'and is not asked about again');
  assert.equal(h.quitSave.asking, false);
});

test('Try again quits once it saves, and asks again only while it does not', TIMEOUT, async () => {
  const h = harness({ saves: [false, false, true] });
  h.app.quit();
  h.boxes[0].answer(true);
  await flush();
  assert.equal(h.app.ended, false);
  assert.equal(h.boxes.length, 2, 'still not saved, and it says so');
  h.boxes[1].answer(true);
  await flush();
  assert.deepEqual([h.app.ended, h.boxes.length], [true, 2]);
});

test('Quit pressed again with the box open: never two boxes, and it is a Try again', TIMEOUT, async () => {
  const h = harness({ saves: [false, false, true] });
  h.app.quit();
  h.app.quit();
  await flush();
  assert.deepEqual(h.boxes.map((b) => b.open), [false, true], 'a new box, in front, for the old one');
  assert.equal(h.app.ended, false);
  h.app.quit();
  await flush();
  assert.equal(h.app.ended, true, 'the save has landed since');
  assert.equal(h.boxes.length, 2);
});

test('showDashboard() asking whether a quit is running: no save, no box, nothing refused twice', TIMEOUT, async () => {
  const h = harness();
  assert.equal(quitInProgress(h.app), false);
  await flush();
  assert.deepEqual([h.tries, h.boxes.length, h.app.ended], [0, 0, false]);
  // Nor does it answer an open question.
  h.app.quit();
  assert.equal(quitInProgress(h.app), false);
  await flush();
  assert.deepEqual([h.boxes.length, h.boxes[0].open], [1, true]);
});

test('an answer is for one quit: called off by a window, the next quit asks anew', TIMEOUT, async () => {
  const h = harness();
  h.app.windows = [{ close: () => h.app.windowRefused() }];
  h.app.quit();
  h.boxes[0].answer(false);
  await flush();
  assert.equal(h.app.ended, false, 'a window refused');
  h.app.quit();
  await flush();
  assert.equal(h.boxes.length, 2);
});

test('never after neverAsk, not even with a question still open', TIMEOUT, async () => {
  const h = harness();
  h.quitSave.neverAsk();
  h.app.quit();
  assert.deepEqual([h.app.ended, h.boxes.length, h.tries], [true, 0, 1], 'the save is still tried');
  const open = harness();
  open.app.quit();
  open.quitSave.neverAsk();
  open.app.quit();
  assert.deepEqual([open.app.ended, open.boxes.length], [true, 1]);
});

test('a box that cannot be shown never keeps the app from quitting', TIMEOUT, async () => {
  const throws = harness({ ask: async () => { throw new Error('not ready'); } });
  throws.app.quit();
  await flush();
  assert.deepEqual([throws.app.ended, throws.errors], [true, ['not ready']]);
  // Windows answers one it could not create at once, as closed: Try again.
  let asked = 0;
  const instant = harness({ ask: async () => { asked += 1; if (asked > 50) throw new Error('asked for ever'); return true; } });
  instant.app.quit();
  await flush();
  assert.equal(asked, UNSEEN_LIMIT);
  assert.equal(instant.app.ended, true);
});

test('before an install: nothing asked when saved, one shared question when not', TIMEOUT, async () => {
  const fine = harness({ saves: [true] });
  await fine.quitSave.beforeInstall();
  assert.equal(fine.boxes.length, 0);
  const h = harness({ saves: [false, false, true] });
  const done = [];
  h.quitSave.beforeInstall().then(() => done.push('install'));
  assert.equal(h.boxes[0].installing, true);
  h.quitSave.beforeInstall().then(() => done.push('second'));
  await flush();
  assert.deepEqual([h.boxes.length, done], [1, []]);
  h.boxes[0].answer(false);
  await flush();
  assert.deepEqual([h.boxes.length, done], [1, ['install', 'second']]);
  assert.equal(h.app.ended, false, 'quitting is up to the installer');
});

test('before an install: a box left open by an earlier quit does not hold it once a later save landed', TIMEOUT, async () => {
  const h = harness({ saves: [false, true] });
  h.app.quit();
  await flush();
  assert.equal(h.boxes.length, 1);
  let ready = false;
  h.quitSave.beforeInstall().then(() => { ready = true; });
  await flush();
  assert.deepEqual([ready, h.boxes.length], [true, 1], 'nothing is left to lose, so nothing is left to answer');
});

// ── main.js ────────────────────────────────────────────────────────────────

const madeDirs = [];
test.after(() => { for (const d of madeDirs) fs.rmSync(d, { recursive: true, force: true }); });

const ON_DISK = { streamers: [{ platform: 'kick', username: 'old', mode: 'auto' }], watchTime: { streamers: { 'kick:old': 90 } }, dashboardStorageMigrated: true };

// The real main.js with a dashboard and a tray, on its own config.json.
// d.locked: another program holds config.json, as Windows reports it (the
// rename onto it fails); 'startup' keeps it from being read as well.
function desktop({ locked = false, tray = true, bak = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-quit-save-'));
  madeDirs.push(dir);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(ON_DISK));
  if (bak) fs.writeFileSync(`${file}.bak`, JSON.stringify(ON_DISK));
  const d = { dir, locked, boxes: [], installs: 0, tries: 0, events: [] };
  const refuse = (p, code) => { throw Object.assign(new Error(`${code}: operation not permitted, '${p}'`), { code }); };
  const lockedFs = {
    ...fs,
    readFileSync: (p, ...rest) => (d.locked === 'startup' && p === file ? refuse(p, 'EBUSY') : fs.readFileSync(p, ...rest)),
    renameSync: (from, to) => {
      if (to === file) d.tries += 1;
      return d.locked && (from === file || to === file) ? refuse(`${from}' -> '${to}`, 'EPERM') : fs.renameSync(from, to);
    },
  };

  const app = Object.assign(fakeApp(), {
    isPackaged: true, requestSingleInstanceLock: () => true, getPath: () => dir, whenReady: () => new Promise(() => {}),
    getVersion: () => '9.9.9', commandLine: { appendSwitch() {} }, setAppUserModelId() {},
  });
  class Win extends EventEmitter {
    constructor() {
      super();
      this.visible = false;
      this.webContents = Object.assign(new EventEmitter(), { send: (channel) => d.events.push(channel), isDestroyed: () => this.gone });
      app.windows.push(this);
    }
    static getAllWindows() { return app.windows; }
    isDestroyed() { return !!this.gone; }
    isVisible() { return this.visible; }
    isMinimized() { return false; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    setMenuBarVisibility() {}
    async loadURL() {}
    close() {
      const event = preventable();
      this.emit('close', event);
      if (event.defaultPrevented || this.refuses) { app.windowRefused(); return; }
      this.gone = true;
      this.emit('closed');
      app.windowClosed(this);
    }
  }
  const handlers = new Map();
  const updater = new EventEmitter();
  const nativeUpdater = new EventEmitter();
  // BaseUpdater.quitAndInstall: the installer is started first. Called again
  // it starts nothing, forgets that one runs, and its quit handler starts another.
  updater.quitAndInstallCalled = false;
  updater.quitAndInstall = () => {
    if (updater.quitAndInstallCalled) { updater.quitAndInstallCalled = false; d.installs += 1; return; }
    d.installs += 1;
    if (d.noInstaller) return;
    updater.quitAndInstallCalled = true;
    setImmediate(() => { nativeUpdater.emit('before-quit-for-update'); app.quit(); });
  };
  let menu = [];
  class FakeTray extends EventEmitter { constructor() { super(); } setToolTip() {} popUpContextMenu() {} isDestroyed() { return false; } }
  const lab = createLab({
    electron: () => ({
      app, BrowserWindow: Win, Tray: FakeTray, autoUpdater: nativeUpdater,
      ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
      Menu: { buildFromTemplate: (items) => { menu = items; return items; } },
      dialog: {
        showMessageBox: (...args) => new Promise((resolve) => {
          const options = args.pop();
          const box = { options, parent: args[0] || null, open: true };
          box.answer = (label) => { assert.ok(box.open); box.open = false; resolve({ response: options.buttons.indexOf(label) }); };
          // Electron: aborted is as if the user had cancelled.
          options.signal?.addEventListener('abort', () => box.answer(options.buttons[options.cancelId]));
          d.boxes.push(box);
        }),
      },
    }),
    modules: { fs: lockedFs, 'electron-updater': { autoUpdater: updater } },
    expose: ['loadConfig', 'saveConfig', 'createMainWindow', 'createTray', 'buildTrayMenu', 'showDashboard', 'sessionStarts', 'sessionMinutes'],
  });
  const { main } = lab;
  main.loadConfig();
  main.createMainWindow();
  if (tray) main.createTray();
  Object.assign(d, {
    app, lab, main,
    window: () => app.windows[0],
    // An edit that did not reach the disk, as the dashboard's handlers leave it.
    edit(username = 'new') { main.config.streamers.push({ platform: 'kick', username, mode: 'auto' }); return main.saveConfig(); },
    onDisk: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    names: () => d.onDisk().streamers.map((s) => s.username),
    trayQuit() { main.buildTrayMenu(); menu.find((m) => /^Quit/.test(m.label)).click(); },
    install: () => handlers.get('install-update')({ senderFrame: { parent: null, url: 'app://bundle/index.html' }, sender: d.window().webContents }),
  });
  return d;
}

test('main: Quit with the settings saved asks nothing', TIMEOUT, async () => {
  const d = desktop();
  assert.equal(d.edit(), true);
  d.trayQuit();
  await flush();
  assert.deepEqual([d.app.ended, d.boxes.length, d.names()], [true, 0, ['old', 'new']]);
});

test('main: Quit while config.json is held asks, and Try again saves the change', TIMEOUT, async () => {
  const d = desktop({ locked: true });
  assert.equal(d.edit(), false);
  d.trayQuit();
  await flush();
  assert.equal(d.app.ended, false);
  assert.equal(d.boxes.length, 1);
  const { options, parent } = d.boxes[0];
  assert.deepEqual([...options.buttons], ['Quit anyway', 'Try again']);
  assert.equal(options.cancelId, 1, 'Esc and the close button never throw anything away');
  assert.equal(options.defaultId, 1);
  assert.match(options.detail, /^Reason: another program is holding the settings file, or it is protected\.\n\n.*config\.json\n\n/);
  assert.equal(parent, null, 'the dashboard is in the tray');
  d.trayQuit();
  await flush();
  assert.deepEqual(d.boxes.map((b) => b.open), [false, true], 'Quit again: the box comes back in front');
  d.locked = false;
  d.boxes[1].answer('Try again');
  await flush();
  assert.deepEqual([d.app.ended, d.boxes.length, d.names()], [true, 2, ['old', 'new']]);
});

test('main: Quit anyway quits, and is asked once', TIMEOUT, async () => {
  const d = desktop({ locked: true });
  d.window().show();
  d.edit();
  d.trayQuit();
  await flush();
  assert.equal(d.boxes[0].parent, d.window(), 'in front of the dashboard when it is on screen');
  d.boxes[0].answer('Quit anyway');
  await flush();
  assert.deepEqual([d.app.ended, d.boxes.length, d.names()], [true, 1, ['old']]);
});

test('main: while it waits the app is not quitting: X hides the dashboard, the tray shows it, sessions go on', TIMEOUT, async () => {
  const d = desktop({ locked: true });
  d.window().show();
  d.main.sessionStarts.set('kick:old', Date.UTC(2026, 11, 24));
  d.main.sessionMinutes.set('kick:old', 30);
  d.edit();
  d.trayQuit();
  await flush();
  assert.equal(d.main.config.watchTime.streamerLongestMs['kick:old'], 30 * 60000, 'the save had the session so far');
  d.window().close();
  assert.equal(d.app.windows.length, 1, 'hidden, not closed');
  assert.equal(d.window().visible, false);
  d.main.showDashboard();
  assert.equal(d.window().visible, true);
  assert.deepEqual([d.boxes.length, d.boxes[0].open], [1, true]);
  d.main.sessionMinutes.set('kick:old', 45);
  d.locked = false;
  d.boxes[0].answer('Try again');
  await flush();
  assert.equal(d.app.ended, true);
  assert.equal(d.onDisk().watchTime.streamerLongestMs['kick:old'], 45 * 60000);
});

test('main: showDashboard() after a quit a window called off: no save, no box, sessions kept', TIMEOUT, async () => {
  const d = desktop();
  d.window().refuses = true;
  d.trayQuit();
  assert.equal(d.app.ended, false);
  d.locked = true;
  d.edit();
  d.main.sessionStarts.set('kick:old', 1);
  const tries = d.tries;
  d.main.showDashboard();
  await flush();
  assert.deepEqual([d.boxes.length, d.tries - tries, d.main.sessionStarts.size, d.window().visible], [0, 0, 1, true]);
  // The question is still there for the next real quit.
  d.window().refuses = false;
  d.trayQuit();
  await flush();
  assert.equal(d.boxes.length, 1);
});

test('main: Windows ending the session tries the save and never asks', TIMEOUT, async () => {
  const d = desktop({ locked: true });
  d.edit();
  const tries = d.tries;
  d.window().emit('session-end');
  assert.equal(d.tries - tries, 5, 'one round of tries');
  d.app.quit();
  await flush();
  assert.deepEqual([d.app.ended, d.boxes.length], [true, 0]);
  // A box that was open already does not get in the way of the save either.
  const open = desktop({ locked: true });
  open.edit();
  open.trayQuit();
  open.locked = false;
  open.window().emit('session-end');
  assert.deepEqual([open.boxes.length, open.names()], [1, ['old', 'new']]);
});

test('main: Restart & Install asks before the installer starts, and not once it runs', TIMEOUT, async () => {
  const d = desktop({ locked: true });
  d.window().show();
  d.edit();
  const first = d.install();
  await flush();
  assert.deepEqual([d.boxes.length, d.installs], [1, 0], 'the installer would end the app under the box');
  assert.deepEqual([...d.boxes[0].options.buttons], ['Install anyway', 'Try again']);
  assert.match(d.boxes[0].options.detail, /If you install the update now/);
  const second = d.install();
  d.boxes[0].answer('Install anyway');
  await Promise.all([first, second]);
  await flush();
  assert.deepEqual([d.app.ended, d.boxes.length, d.installs], [true, 1, 1]);
});

test('main: an install that cannot start leaves an app that still hides to the tray', TIMEOUT, async () => {
  const d = desktop();
  d.window().show();
  d.noInstaller = true;
  await d.install();
  await flush();
  d.window().close();
  assert.deepEqual([d.app.windows.length, d.window().visible, d.app.ended], [1, false, false]);
  d.noInstaller = false;
  await d.install();
  await flush();
  assert.deepEqual([d.installs, d.app.ended], [2, true], 'and the next click tries again');
});

test('main: a double click on Restart & Install starts one installer', TIMEOUT, async () => {
  const d = desktop();
  d.window().show();
  const first = d.install();
  const second = d.install();
  await Promise.all([first, second]);
  assert.equal((await d.install()).ok, true);
  await flush();
  assert.deepEqual([d.installs, d.app.ended], [1, true]);
});

test('main: Restart & Install is not held by the box of an earlier quit once the settings are saved', TIMEOUT, async () => {
  const d = desktop({ locked: true });
  d.edit();
  d.trayQuit();
  await flush();
  assert.equal(d.boxes.length, 1);
  d.locked = false;
  assert.equal(d.main.saveConfig(), true, 'the minute flush');
  d.app.emit('second-instance', {}, ['x']);
  d.install(); // not awaited: held by the box, it would never answer
  await flush();
  assert.deepEqual([d.installs, d.boxes.length, d.app.ended, d.names()], [1, 1, true, ['old', 'new']]);
});

test('main: closing the dashboard without a tray icon asks too, and can still end', TIMEOUT, async () => {
  const d = desktop({ locked: true, tray: false });
  d.edit();
  d.window().close();
  await flush();
  assert.deepEqual([d.app.windows.length, d.app.ended, d.boxes.length], [0, false, 1]);
  d.boxes[0].answer('Quit anyway');
  await flush();
  assert.equal(d.app.ended, true);
});

test('main: running on defaults because config.json could not be read, Quit asks nothing', TIMEOUT, async () => {
  const d = desktop({ locked: 'startup' });
  assert.equal(d.edit(), false);
  d.main.sessionStarts.set('kick:x', 1);
  d.main.sessionMinutes.set('kick:x', 5);
  d.trayQuit();
  await flush();
  assert.deepEqual([d.app.ended, d.boxes.length, d.tries], [true, 0, 0], 'the user was told at startup, and chose to go on');
});

// Report 2 D3: the message of each attempt names a new config.json.unread-<time>.
test('main: a config.json that stays locked after startup is logged once, not on every save', TIMEOUT, async () => {
  const d = desktop({ locked: 'startup', bak: true });
  for (let i = 0; i < 7; i++) {
    await d.lab.clock.advance(60000);
    assert.equal(d.edit(`n${i}`), false);
  }
  const lines = () => d.main.logs.filter((l) => l.includes('Error saving config'));
  assert.equal(lines().length, 1, lines().join('\n'));
  // A different failure is news, and so is the same one after a save worked.
  d.locked = false;
  assert.equal(d.edit('kept'), true);
  assert.equal(d.main.logs.filter((l) => l.includes('are on disk again')).length, 1);
  d.locked = true;
  d.edit('again');
  assert.equal(lines().length, 2);
});
