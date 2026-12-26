// Keeps a pop-out window playing: the same look at its player that the
// dashboard takes at every cell, with the same rules (src/playback-watch.js).
// Tested in test/main-popout-watch.test.js.
//
// Why: nothing watched these windows. Twitch's player gives up a few seconds
// into a network drop and never tries again, so the copy the user was looking
// at stayed on "There was a network error" until they clicked its button.
//
// A pop-out is the user's own window, so it is loaded again only on the page the
// app opened it on. One they took somewhere else, or paused, is left as it is.

const PROBE_TIMEOUT_MS = 5 * 1000;
// How long loading a failed page again may take before it counts as another
// failure, as for a cell in the grid.
const RECOVERY_WATCHDOG_MS = 60 * 1000;

const defaultTimers = { setTimeout, clearTimeout, setInterval, clearInterval };

// The part of an address that says which stream it is, or null. On YouTube that
// is in the query: every video is /watch.
function streamPage(value) {
  let url;
  try { url = new URL(String(value)); } catch (e) { return null; }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const video = (host === 'youtube.com' && url.searchParams.get('v')) || '';
  return `${host}${url.pathname.toLowerCase().replace(/\/+$/, '')}?${video}`;
}

// The scripts and rules the dashboard uses, which are ES modules under src/.
async function loadRules() {
  const [watch, inject, recovery, guest] = await Promise.all([
    import('../src/playback-watch.js'), import('../src/inject.js'), import('../src/cell-recovery.js'), import('../src/guest-call.js'),
  ]);
  return { ...watch, ...inject, ...recovery, ...guest };
}

// Has a page note what the user does in it (noteUserScript in inject.js), for
// the watch of a pop-out and of a cell alike. Through the frame: the
// executeJavaScript of the contents waits until the page has stopped loading,
// measured at 10 to 13 s after dom-ready on Kick and Twitch. Twitch played after
// 3.5 s, and a pause in between would have been taken for a dead player.
function noteUser(contents, rules) {
  try {
    contents.mainFrame.executeJavaScript(rules.noteUserScript).catch(() => { /* page navigating */ });
  } catch (err) { /* closed, or its process is gone */ }
}

//   win         the pop-out's BrowserWindow
//   openedOn    the address it was opened on, or the channel's when that is a
//               page the user had gone to in the cell
//   theirs      whether it is such a page: then it is left alone until the
//               channel's own is back
//   channelUrl  () => the channel's own address
//   rules       loadRules()
//   isOnline    () => whether the PC has a network
//   report      (state) => void, one of PLAYBACK_STATES, on every look that
//               says something
// Returns { look, stop, isUsers }. It stops by itself when the window closes.
function watchPopout(win, {
  platform, username, openedOn, theirs = false, channelUrl, rules, isOnline, report, log, timers = defaultTimers,
}) {
  const contents = win.webContents;
  const name = `${username} (${String(platform).toUpperCase()})`;
  let st = null;
  let pending = null;        // a look the page has not answered yet
  let failure = null;        // { what, kind } while the page itself is down
  let reloadTimes = [];
  let crashReloads = [];
  let retryTimer = null;
  // The user stopped it. That player can die as well, and Twitch's calls itself
  // paused either way, but loading it again would start what they stopped.
  let pausedByUser = false;
  let openedByUser = theirs; // the page is one they went to, not the channel's
  let reloaded = false;      // and not seen playing since

  const isHome = (url) => {
    const here = streamPage(url);
    return here !== null && !rules.isTwitchLoginPage(url) && [openedOn, channelUrl()].some(home => streamPage(home) === here);
  };

  // A page that never answers gets no second question until it has gone: each
  // one would wait in it for good.
  const probe = async () => {
    if (pending || contents.isCrashed() || contents.isLoadingMainFrame()) return null;
    const call = contents.executeJavaScript(rules.playbackProbeScript);
    pending = call;
    const answered = () => { if (pending === call) pending = null; };
    call.then(answered, answered);
    const sample = await rules.withTimeout(call, PROBE_TIMEOUT_MS).catch(() => null);
    return sample && Array.isArray(sample.videos) ? sample : null;
  };

  // Remembered until the page is the channel's again: a video they picked is
  // still theirs when YouTube goes on to the one after it.
  const noteMove = (sample, url, home) => {
    if (home) openedByUser = false;
    else if (rules.openedByUser(url, sample)) openedByUser = true;
  };

  // Theirs to keep, whatever the channel does (refreshPopout in main.js): they
  // paused it, or went to another page in it. Asked again now, because the last
  // look can be 13 s old.
  const isUsers = async () => {
    const sample = failure ? null : await probe();
    if (win.isDestroyed()) return false;
    const url = contents.getURL();
    noteMove(sample, url, isHome(url));
    return openedByUser || pausedByUser || rules.stoppedByHand(sample);
  };

  const look = async () => {
    if (win.isDestroyed()) return;
    const sample = failure ? null : await probe();
    if (win.isDestroyed()) return;
    const url = contents.getURL();
    const home = isHome(url);
    noteMove(sample, url, home);
    const { st: next, state, report: said, action } = rules.watchPlayback(st, {
      now: Date.now(),
      down: !!failure,
      unknown: !failure && (!sample || !home),
      login: null,
      platform: String(platform).toLowerCase(),
      onChannel: home,
      // Chromium counts these pages as seen even while minimized
      // (backgroundThrottling is off for them), so it never stops one itself.
      hidden: !!sample && sample.pageHidden === true,
      appMuted: contents.isAudioMuted(),
      offline: pausedByUser || !isOnline(),
      sample,
    });
    st = next;
    // Not on 'playing' alone: a paused player that dies goes back to 0, which
    // reads as movement. And one they started again may never get to play: the
    // page then says that its pause is over (byHand is false from then on), or
    // Twitch's own button does, which says 'playing' for as long as it tries.
    if (state === 'user-paused') pausedByUser = true;
    else if (state === 'playing' && !(sample.main && sample.main.paused)) pausedByUser = false;
    else if (sample && sample.main && (sample.main.byHand === false || sample.player === 'playing')) pausedByUser = false;

    if (state === 'playing' && reloaded) {
      reloaded = false;
      log(`[Pop-out] ${name} is playing again.`);
    }
    if (action === 'reload') {
      log(`[Pop-out] ${name}: ${rules.RELOAD_REASON[state]}. Loading it again.`);
      reloaded = true;
      // The page of a finished YouTube broadcast only brings that one back. And
      // one opened before Kick's own address for this channel was known can be a
      // 404, however often it is loaded.
      const guessed = !st.seenPlaying && streamPage(url) === streamPage(`https://kick.com/${username}`);
      if (state === 'ended' || guessed) contents.loadURL(channelUrl()).catch(() => { /* did-fail-load has it */ });
      else contents.reload();
    }
    if (said) report(pausedByUser ? 'user-paused' : said);
  };

  // The page did not load, or its process died: cell-recovery.js's waits. The
  // window is never closed over it.
  const retry = () => {
    timers.clearTimeout(retryTimer);
    retryTimer = null;
    const plan = rules.planCellRecovery(reloadTimes, Date.now(), { kind: failure.kind, crashReloads });
    reloadTimes = plan.recent;
    if (plan.action === 'give-up') {
      log(`[Pop-out] ${name}: ${failure.what}. Loading it again did not help; close the window and open it again.`);
      return;
    }
    if (!failure.logged) log(`[Pop-out] ${name}: ${failure.what}. Loading it again until it works.`);
    failure.logged = true;
    retryTimer = timers.setTimeout(() => {
      if (win.isDestroyed()) return;
      reloadTimes.push(Date.now());
      if (failure.kind === 'crash') crashReloads = [...crashReloads, Date.now()].slice(-rules.MAX_RELOADS);
      retryTimer = timers.setTimeout(retry, RECOVERY_WATCHDOG_MS);
      contents.reload();
    }, plan.delayMs);
  };
  const onFailure = (type, details) => {
    const what = rules.describeCellFailure(type, details);
    if (!what || !isHome(details.url || contents.getURL())) return;
    failure = { what, kind: type === 'render-process-gone' ? 'crash' : 'load', logged: !!failure && failure.logged };
    pending = null;
    reloaded = true;
    retry();
  };

  contents.on('render-process-gone', (event, details) => onFailure('render-process-gone', { details }));
  contents.on('did-fail-load', (event, errorCode, errorDescription, url, isMainFrame) => {
    onFailure('did-fail-load', { errorCode, errorDescription, url, isMainFrame });
  });
  // A new document: the last one's answer is never coming, its pause is gone
  // with it, and this one has not failed. Chromium's error page is announced as
  // did-fail-load, never here.
  contents.on('did-navigate', () => {
    pending = null;
    pausedByUser = false;
    failure = null;
    timers.clearTimeout(retryTimer);
    retryTimer = null;
  });

  // Through the frame, as noteUser above.
  contents.on('dom-ready', async () => {
    let did = '';
    try { did = await contents.mainFrame.executeJavaScript(rules.closeWideChatScript); } catch (err) { /* page navigating or closed */ }
    if (did === 'closed') log(`[Pop-out] ${name}: closed YouTube's live chat, which was wider than the video. "Live chat" under the video brings it back.`);
    else if (did === 'stuck') log(`[Pop-out] ${name}: YouTube's live chat is wider than the video and did not close. Its X, or a larger window, gives the video more room.`);
  });

  const timer = timers.setInterval(() => {
    look().catch(err => log(`[Pop-out] Checking ${name} failed: ${err && err.message}`));
  }, rules.PLAYBACK_POLL_MS);
  const stop = () => {
    timers.clearInterval(timer);
    timers.clearTimeout(retryTimer);
  };
  win.once('closed', stop);
  return { look, stop, isUsers };
}

module.exports = { streamPage, loadRules, noteUser, watchPopout };
