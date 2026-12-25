// Size of the dashboard window, in the same scaled pixels Electron uses for a
// work area (the screen without its taskbar).
//
// A 1366x768 laptop, or a 1080p one at 150% scaling, has less room than the
// size asked for: the bottom of the window lay under the taskbar, and the
// minimum height kept it from being dragged any smaller. So neither the size
// nor the minimum may ask for more than there is.

const WANTED = { width: 1200, height: 800, minWidth: 1000, minHeight: 700 };

function fitWindow(workArea) {
  // A display can report no area at all (none attached): take the size as is.
  const fit = (want, have) => (have > 0 ? Math.min(want, have) : want);
  const { width, height } = workArea || {};
  return {
    width: fit(WANTED.width, width),
    height: fit(WANTED.height, height),
    minWidth: fit(WANTED.minWidth, width),
    minHeight: fit(WANTED.minHeight, height),
  };
}

module.exports = { fitWindow };
