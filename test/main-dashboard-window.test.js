// Gate tests for main/dashboard-window.js (audit-30): asking for a dashboard
// that is gone opens a new one, except while a quit is really running. The
// fake app keeps Electron's own rules (shell/browser/browser.cc): app.quit()
// is ignored while quitting, emits before-quit first otherwise, and a window
// that refuses to close calls the quit off without telling anyone. Also what
// happens to a new window once it is ready (8-D1).
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { quitInProgress, dashboardRequest, presentNewWindow } = require('../main/dashboard-window');

function fakeApp({ windows = 1 } = {}) {
  const app = new EventEmitter();
  app.windows = windows;
  app.ended = false;
  let electronQuitting = false;
  app.quit = () => {
    if (electronQuitting) return;
    let prevented = false;
    app.emit('before-quit', { preventDefault() { prevented = true; } });
    if (prevented) return;
    electronQuitting = true;
    if (!app.windows) app.ended = true;
  };
  app.windowClosed = () => {
    app.windows -= 1;
    if (!app.windows && electronQuitting) app.ended = true;
  };
  app.windowRefused = () => { electronQuitting = false; };
  // As main.js: our flag is set by before-quit and nothing clears it.
  app.isQuitting = false;
  app.on('before-quit', () => { app.isQuitting = true; });
  return app;
}
const ask = (app, over = {}) => dashboardRequest(app, { hasWindow: false, started: true, quitting: app.isQuitting, ...over });

test('a dashboard that exists is brought forward, unless a quit is tearing it down', () => {
  const app = fakeApp({ windows: 2 });
  assert.equal(ask(app, { hasWindow: true }), 'show');
  assert.equal(ask(app, { hasWindow: true, started: false }), 'show');
  app.quit();
  // show() on a window whose page is already gone crashed Electron 44.13.3.
  assert.equal(ask(app, { hasWindow: true }), 'nothing');
  app.windowRefused();
  assert.equal(ask(app, { hasWindow: true }), 'show', 'the quit was called off');
  assert.equal(app.ended, false);
});

test('a second launch while the app is still starting does not make a second dashboard', () => {
  assert.equal(ask(fakeApp(), { started: false }), 'nothing');
});

test('no window and no quit: a new one, without disturbing anything', () => {
  const app = fakeApp({ windows: 0 });
  let quits = 0;
  app.on('before-quit', () => { quits += 1; });
  assert.equal(ask(app), 'create');
  assert.equal(quits, 0, 'nothing to ask Electron about');
});

test('during a normal quit nothing is created, and the quit still finishes', () => {
  const app = fakeApp({ windows: 2 });
  app.quit();
  app.windowClosed(); // the dashboard; a pop-out is still closing
  assert.equal(ask(app), 'nothing');
  assert.equal(ask(app), 'nothing', 'however often it is asked');
  app.windowClosed();
  assert.equal(app.ended, true);
});

test('a quit a window called off: a new dashboard, no quit started, and Quit works again', () => {
  const app = fakeApp({ windows: 2 });
  app.quit();
  app.windowClosed();
  app.windowRefused(); // the pop-out stays, nothing says so
  assert.equal(app.isQuitting, true, 'our own flag cannot tell');
  assert.equal(ask(app), 'create');
  assert.equal(app.ended, false);
  app.windowClosed();
  assert.equal(app.ended, false, 'asking did not start a quit that finishes later');
  assert.equal(app.listenerCount('before-quit'), 1, 'and left no listener behind that would refuse the next one');
  app.quit();
  assert.equal(app.ended, true);
});

test('quitInProgress leaves no listener behind when quit() throws', () => {
  const app = new EventEmitter();
  app.quit = () => { throw new Error('x'); };
  assert.throws(() => quitInProgress(app), /x/);
  assert.equal(app.listenerCount('before-quit'), 0);
});

// A BrowserWindow made with show: false, as measured on Electron 44.13.3: its
// page reports itself visible until the window is hidden by name.
function newWindow({ visible = false, minimized = false } = {}) {
  const win = { calls: [], page: 'visible' };
  win.isVisible = () => visible;
  win.isMinimized = () => minimized;
  win.show = () => { win.calls.push('show'); visible = true; win.page = 'visible'; };
  win.hide = () => { win.calls.push('hide'); visible = false; win.page = 'hidden'; };
  return win;
}

test('8-D1: an app started into the tray tells its dashboard that nobody can see it', () => {
  const win = newWindow();
  assert.equal(win.page, 'visible', 'the trap: never shown, and its page thinks it is');
  assert.equal(presentNewWindow(win, { startHidden: true }), 'hidden');
  assert.deepEqual([win.page, win.calls], ['hidden', ['hide']]);
  // From the tray it opens like any other hidden window.
  win.show();
  assert.deepEqual([win.isVisible(), win.page], [true, 'visible']);
});

test('8-D1: a normal start shows the window, and one the user already opened is left alone', () => {
  const win = newWindow();
  assert.equal(presentNewWindow(win, { startHidden: false }), 'shown');
  assert.deepEqual(win.calls, ['show']);
  // Started into the tray, and its icon clicked before the page had loaded.
  for (const state of [{ visible: true }, { minimized: true }]) {
    for (const startHidden of [true, false]) {
      const open = newWindow(state);
      assert.equal(presentNewWindow(open, { startHidden }), 'open');
      assert.deepEqual(open.calls, []);
    }
  }
});
