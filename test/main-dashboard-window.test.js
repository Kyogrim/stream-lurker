// Gate tests for main/dashboard-window.js (audit-30): asking for a dashboard
// that is gone opens a new one, except while a quit is really running. The
// fake app keeps Electron's own rules (shell/browser/browser.cc): app.quit()
// is ignored while quitting, emits before-quit first otherwise, and a window
// that refuses to close calls the quit off without telling anyone.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { quitInProgress, dashboardRequest } = require('../main/dashboard-window');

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
