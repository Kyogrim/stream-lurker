// What to do when the user asks for the dashboard (tray, second launch) and
// its window may be gone. Tested in test/main-dashboard-window.test.js.
//
// Why: Quit closes the dashboard first, and one window refusing to close calls
// the quit off after that. The process then lived on with no window while
// still holding the single-instance lock, so the tray did nothing and every
// relaunch handed over to it and exited: only Task Manager ended it.

// Whether Electron is quitting at this moment. Our own app.isQuitting cannot
// say: it is set when a quit starts, and no event reports one that was called
// off. Electron itself can. While it is quitting it ignores app.quit(), so no
// before-quit follows; otherwise one is emitted before app.quit() returns, and
// it is refused here, so asking starts nothing. Refused ahead of the app's own
// before-quit listener, which then sees event.defaultPrevented and does
// nothing either: no last save, no question about one (see quit-save.js).
function quitInProgress(app) {
  let asked = false;
  const refuse = (event) => {
    asked = true;
    event.preventDefault();
  };
  app.prependListener('before-quit', refuse);
  try {
    app.quit();
  } finally {
    app.removeListener('before-quit', refuse);
  }
  return !asked;
}

// 'show' the window there is, 'create' a new one, or 'nothing'.
// `quitting` is app.isQuitting: false means no quit has begun, so there is
// nothing to ask Electron about.
function dashboardRequest(app, { hasWindow, started, quitting }) {
  // A normal quit on its way out. A new window now would keep it from ever
  // finishing, and showing one that is being torn down can crash Electron.
  if (quitting && quitInProgress(app)) return 'nothing';
  if (hasWindow) return 'show';
  // Still starting: the window is on its way, and this would make two.
  return started ? 'create' : 'nothing';
}

module.exports = { quitInProgress, dashboardRequest };
