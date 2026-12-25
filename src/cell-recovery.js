// Recovery policy for a Multi-Lurk cell whose page died (the guest renderer
// crashed or was OOM-killed after days of uptime) or never loaded (opened
// during a network drop, so it sits on Chromium's error page). Left alone, such
// a cell stays blank for the whole broadcast while main keeps crediting watch
// time for it, because the cell is still in the grid.
//
// Contract C6: reload with backoff. A page that keeps crashing gets at most
// MAX_RELOADS reloads in any RELOAD_WINDOW_MS, then the cell is closed through
// the same path as the close button, so main finalizes the session and stops
// counting. A page that will not load is a network problem, not a crash loop:
// that one is retried for as long as the cell is open. Giving up on it after
// 155 s closed streams for the rest of the broadcast over a router restart, and
// main does not reopen a stream it was told to close.
// Pure functions; the DOM wiring lives in multi-lurk.js.

export const RELOAD_DELAYS_MS = [5000, 30000, 120000];
export const RELOAD_WINDOW_MS = 10 * 60 * 1000;
export const MAX_RELOADS = RELOAD_DELAYS_MS.length;
// Once the first attempts of an outage are in the log, one line this often.
export const LOAD_RETRY_LOG_MS = 10 * 60 * 1000;

// net::ERR_ABORTED: a navigation replaced by another one. Twitch and YouTube
// fire it on every SPA hop and redirect, and main's navigation guard produces
// it when it cancels an off-platform navigation. Neither is a dead page.
const ERR_ABORTED = -3;

// What went wrong, as a log phrase, or null when the event is not a failure
// of the cell's page. `type` is the <webview> event name.
export function describeCellFailure(type, e = {}) {
  if (type === 'render-process-gone') {
    // Electron puts the reason on e.details; older builds put it on the event.
    const reason = e.details?.reason ?? e.reason ?? 'gone';
    // clean-exit is the guest shutting down normally (the cell was closed).
    if (reason === 'clean-exit') return null;
    return `page process ${reason}`;
  }
  if (type === 'did-fail-load') {
    // Subframes (ads, chat embeds) fail all the time without hurting the stream.
    if (e.isMainFrame !== true) return null;
    const code = Number(e.errorCode);
    if (!code || code === ERR_ABORTED) return null;
    return `page failed to load (${e.errorDescription || code})`;
  }
  return null;
}

const withinWindow = (times, now) => (Array.isArray(times) ? times : [])
  .filter(t => Number.isFinite(t) && now - t < RELOAD_WINDOW_MS);

// Decide what to do about a failure at `now`, given the times of the reloads
// already done for this cell. The history is never cleared by a good load: a
// page that loads and then crashes again every minute is a crash loop, and
// only the window ageing out earns it more reloads.
//
// `kind` is 'crash' (the page's process died) or 'load' (it never came up).
// Every reload counts towards the backoff, but only the ones a crash led to
// (`crashReloads`) count towards giving up: a crash right after an outage must
// not close the cell for the retries the outage used.
export function planCellRecovery(reloadTimes, now, { kind = 'crash', crashReloads = reloadTimes } = {}) {
  const recent = withinWindow(reloadTimes, now);
  const crashes = withinWindow(crashReloads, now).length;
  if (kind === 'crash' && crashes >= MAX_RELOADS) return { action: 'give-up', recent };
  return {
    action: 'reload',
    recent,
    attempt: (kind === 'crash' ? crashes : recent.length) + 1,
    delayMs: RELOAD_DELAYS_MS[Math.min(recent.length, RELOAD_DELAYS_MS.length - 1)],
  };
}

// Whether `current` is the page this cell was opened for (`channelUrl`, from
// streamWebviewSrc). Only then does a reload bring the stream back: Twitch
// sends a cell whose session it rejects to its login page, a raid moves it to
// another channel, and reloading either just loads that page again.
export function isChannelPage(current, channelUrl) {
  const parts = (value) => {
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.protocol !== 'https:') return null;
    return url.hostname.toLowerCase().replace(/^www\./, '') + url.pathname.toLowerCase().replace(/\/+$/, '');
  };
  const here = parts(current);
  return here !== null && here === parts(channelUrl);
}

// Whether the user opened the page a YouTube tab is on, given that it is not the
// channel's own. YouTube goes on to the next video by itself, so there only the
// click tells (`sample.movedByHand`, see noteUserScript in inject.js). It never
// leaves its site by itself: a Google sign-in is somebody's.
export function openedByUser(value, sample) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) return sample?.movedByHand === true;
  return !host.startsWith('consent.');
}

// Twitch's own sign-in pages. A cell belongs on neither.
export function isTwitchLoginPage(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  const host = url.hostname.toLowerCase();
  if (host === 'id.twitch.tv') return true;
  return (host === 'twitch.tv' || host === 'www.twitch.tv') && /^\/login(\/|$)/i.test(url.pathname);
}
