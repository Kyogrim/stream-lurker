// The half of `npm run check:live` that runs inside the app: Electron loads it
// before main.js (electron -r), and check-live.mjs, which started it, does the
// judging. It keeps the run off the desktop, opens one live channel per
// platform the way the dashboard does, and reports each cell every 5 s.
const fs = require('fs');
const http = require('http');
const path = require('path');
const { app, dialog, screen, webContents } = require('electron');
const { DASHBOARD_URL } = require('../main/dashboard-protocol');

// Electron falls back to the real profile when it cannot use --user-data-dir.
// The marker is only ever in the folder check-live.mjs made for this run.
if (!process.send || !fs.existsSync(path.join(app.getPath('userData'), '.check-live'))) {
  console.error(`check-live: refusing to run on ${app.getPath('userData')}`);
  process.exit(3);
}

app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('disable-blink-features', 'WebAuth'); // no passkey prompts
dialog.showErrorBox = (title, text) => console.error(`${title}: ${text}`);
dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
// The browser extension must not find this copy where it looks for the real app.
http.Server.prototype.listen = function () { return this; };

// Shown, or the cells are never painted (YouTube builds its watch page only
// then), but left of every screen, and never focused.
app.on('browser-window-created', (event, win) => {
  const park = () => win.setPosition(Math.min(...screen.getAllDisplays().map(d => d.bounds.x)) - 4000, 0);
  const showInactive = win.showInactive.bind(win);
  win.setSkipTaskbar(true);
  win.setFocusable(false);
  win.show = () => { park(); showInactive(); park(); };
  win.focus = () => {};
  win.webContents.openDevTools = () => {};
});

// Runs in the cell's page. Read only, and it does not trust what the app's own
// script recorded about theater mode: that flag was set while it was off.
const PROBE = `(() => {
  const video = document.querySelector('video');
  const yt = document.querySelector('#movie_player');
  const ytData = (yt && yt.getVideoData && yt.getVideoData()) || {};
  return {
    time: video ? video.currentTime : 0,
    height: video ? video.videoHeight : 0,
    ad: !!document.querySelector('.ad-showing, [data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]'),
    theater: !!document.querySelector('ytd-watch-flexy[theater], [data-theatre="true"], .persistent-player--theatre'),
    note: String(ytData.errorCode || (window.__qualityState && window.__qualityState.lastFail) || ''),
  };
})()`;

const HOSTS = { twitch: 'twitch.tv', kick: 'kick.com', youtube: 'youtube.com' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pages = (test) => webContents.getAllWebContents().filter(w => { try { return test(w); } catch (e) { return false; } });

async function run(channels) {
  await app.whenReady();
  // By its own address: on a new profile a short-lived hidden page of the same
  // origin (migrateFileOriginStorage) comes up first and is gone a moment later.
  let dashboard = null;
  while (!(dashboard = pages(w => w.getURL() === DASHBOARD_URL && !w.isLoading())[0])) await sleep(500);
  // The app's own scan says who is live.
  let statuses = [];
  while (!statuses.length) {
    await sleep(1000);
    statuses = await dashboard.executeJavaScript('window.api.getStatuses()');
  }
  const cells = {};
  for (const [platform, names] of Object.entries(channels)) {
    const live = names.find(n => statuses.some(s => s.isLive && s.platform === platform && s.username.toLowerCase() === n.toLowerCase()));
    if (live) {
      cells[platform] = live;
      await dashboard.executeJavaScript(`window.api.openStreamContainer(${JSON.stringify(platform)}, ${JSON.stringify(live)})`);
    }
    process.send({ type: 'channel', platform, username: live || null });
  }
  if (!Object.keys(cells).length) return;
  await sleep(1000);
  await dashboard.executeJavaScript("document.getElementById('multi-lurk-tab-btn').click()");
  for (;;) {
    await sleep(5000);
    for (const platform of Object.keys(cells)) {
      const cell = pages(w => w.getType() === 'webview' && new URL(w.getURL()).hostname.endsWith(HOSTS[platform]))[0];
      const seen = cell && await Promise.race([cell.executeJavaScript(PROBE), sleep(4000)]).catch(() => null);
      process.send({ type: 'sample', platform, at: Date.now(), ...(seen || { time: 0, height: 0, ad: false, theater: false, note: 'the page did not answer' }) });
    }
  }
}

process.on('disconnect', () => app.exit(0)); // check-live.mjs is done, or gone
process.once('message', ({ channels }) => run(channels).catch(err => {
  console.error(err);
  app.exit(4);
}));
