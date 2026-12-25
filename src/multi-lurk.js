// Multi-Lurk grid: in-app stream tabs and grid cells.
// Each lurked stream has (1) a sidebar tab button and (2) a webview cell in
// the grid. createStreamTab builds both; removeStreamTab tears them down.

import {
  state, getPlatformSVG, appendLogMessage, fmtDuration, formatViewerCount, escapeHtml,
  safeHttpsUrl, STREAM_HOSTS, streamTabId, gridCellId,
} from './state.js';
import { switchTab } from './tabs.js';
import { createStreamWebview, reattachStreamWebview, streamWebviewSrc } from './stream-webview.js';
import {
  describeCellFailure, planCellRecovery, isChannelPage, isTwitchLoginPage, openedByUser,
  MAX_RELOADS, RELOAD_WINDOW_MS, LOAD_RETRY_LOG_MS,
} from './cell-recovery.js';
import { watchPlayback, stoppedByHand, LOGIN_MS, PLAYBACK_POLL_MS, RELOAD_REASON } from './playback-watch.js';
import { guestReady, holdWhilePending, withTimeout } from './guest-call.js';
import { theaterKeyDecision } from './theater-key.js';
import { guestLogLine, createLineDeduper } from './guest-console.js';
import { orderedCells, movedOrder } from './grid-order.js';
import {
  qualityAndTheaterScript,
  setQualityScript,
  autoQualityScript,
  ghostSuspendScript,
  ghostResumeScript,
  playbackProbeScript,
  keepMutedPlayingScript,
  playingVideoScript,
  startPlaybackScript,
} from './inject.js';

// Pages the quality/theatre script is injected into. Matched on the exact host
// or a subdomain: a substring test let twitch.tv.example.net through.
const INJECT_HOSTS = ['twitch.tv', 'kick.com', 'youtube.com'];

// At dom-ready the platform has usually not inserted its <video> yet, and the
// ghost script does nothing without one, so a reloaded ghosted cell re-applies
// it a few times while the player comes up.
const GHOST_REAPPLY_DELAYS_MS = [0, 3000, 10000, 25000];

// How long a cell keeps the keyboard focus it took for a native Alt+T. The key
// travels renderer -> main -> guest, so it needs a moment to land first.
const ALT_T_FOCUS_RETURN_MS = 500;

// Timers and listeners a cell owns outside its DOM. removeStreamTab disposes
// them, so nothing fires against a removed webview (reload() on one throws).
const cellLife = new WeakMap();

// How long a recovery reload may take before it counts as another failure.
const RECOVERY_WATCHDOG_MS = 60 * 1000;

// How long a page gets to answer a look at its player.
const PROBE_TIMEOUT_MS = 5 * 1000;
// The pop-out button waits only this long for the page to say whose it is.
const POPOUT_ASK_MS = 1000;
// Webviews whose last look has not come back (see guest-call.js).
const probing = new WeakSet();

// A cell on Twitch's login page, or on any other page the user opened in it,
// keeps the page this long after the user last clicked, typed or scrolled in it:
// they may be reading, or in another window, fetching a password or a code. Not
// for as long as the focus stays there, which can be all night, with the stream
// behind that page long dead.
const AWAY_MS = 10 * 60 * 1000;

function lifeOf(cell) {
  let life = cellLife.get(cell);
  if (!life) {
    life = {
      reloadTimes: [],     // when recovery reloads ran (see cell-recovery.js)
      crashReloadTimes: [], // the ones among them a crash led to
      loadRetries: 0,      // failed loads in a row, and when that was last logged
      loadRetryLoggedAt: 0,
      reloadTimer: null,
      recoveryWatchdog: null, // gives up on a recovery load that never finishes
      onlineListener: null,
      loadFailed: false,   // the current main-frame load failed
      givingUp: false,
      lastFailure: '',     // log phrase of the latest failure (describeCellFailure)
      failureKind: 'crash', // 'crash' or 'load' (planCellRecovery)
      watch: null,         // what the playback watch remembers (playback-watch.js)
      watchReloaded: false, // it loaded this stream again and has not seen it play since
      stopsUnseen: null,   // whether Chromium would stop the player out of sight, at the last look
      workedAt: 0,         // when the user last did something in this page
      openedByUser: false, // its YouTube page is one they went to, not the channel's
      dueBroadcast: null,  // a new broadcast that waits until they have left it (refreshStreamTab)
      movedTo: '',         // the address a page opened on a guessed one was sent on to
      loginSince: null,    // when this cell landed on Twitch's login page
      loginTimer: null,
      // Bound in bindCellActions: one look at the player, and a fresh load.
      look: null,
      usersPage: null,
      loadAgain: null,
      // Restarts recovery with a fresh budget (bound in bindCellActions);
      // setCellPoppedOut calls it when the pop-out that held it off closes.
      restartRecovery: null,
      // Loads the channel's own address again (bound in bindCellActions);
      // refreshStreamTab calls it when the channel starts a new broadcast.
      loadChannel: null,
      quality: null,       // the default quality its page was last given
      ghostTimers: [],
      altTSent: 0,         // native Alt+T presses sent to the current page
      guestLog: createLineDeduper(), // forwarded page lines (guest-console.js)
      resolvedUrl: '',     // the address the last good check gave (cellStatus)
    };
    cellLife.set(cell, life);
  }
  return life;
}

function disposeCell(cell) {
  const life = cellLife.get(cell);
  if (!life) return;
  clearTimeout(life.reloadTimer);
  clearTimeout(life.recoveryWatchdog);
  clearTimeout(life.loginTimer);
  life.ghostTimers.forEach(clearTimeout);
  if (life.onlineListener) window.removeEventListener('online', life.onlineListener);
  cellLife.delete(cell);
}

// Whether the user can currently see this cell's page. Mirrors style.css: in
// single view only the maximized cell shows, and it shows even when it is
// excluded from the grid (its sidebar tab is how such a stream is watched;
// the single-view rule outranks .excluded-from-grid).
function isCellOnScreen(cell) {
  if (!document.getElementById('tab-multi-lurk')?.classList.contains('active')) return false;
  if (cell.dataset.ghostMode === 'true') return false;
  if (cell.parentNode?.classList?.contains('single-view')) return cell.classList.contains('maximized');
  return !cell.classList.contains('excluded-from-grid');
}

const defaultQuality = () => state.currentConfig?.defaultQuality || '160p';

// Whether the whole dashboard is out of sight (in the tray, or minimized).
const windowHidden = () => document.visibilityState === 'hidden';

// "This one needs you": a badge in the cell's header and a dot on its sidebar
// tab. In the header, not over the page, because the page is where the click
// has to go.
function showNeedsClick(cell, on) {
  const username = cell.dataset.username;
  const tabBtn = document.querySelector(`[data-tab="${CSS.escape(streamTabId(cell.dataset.platform, username))}"]`);
  for (const el of [cell, tabBtn]) {
    if (!el) continue;
    if (on) el.dataset.needsClick = 'true';
    else delete el.dataset.needsClick;
  }
  const badge = cell.querySelector('.stream-cell-needs-click');
  if (badge) {
    badge.title = cell.dataset.ghostMode === 'true'
      ? 'The page is asking something before it plays. Turn Ghost Mode off for this stream, then answer it.'
      : 'The page is asking something before it plays. Answer it in this cell.';
  }
  if (tabBtn) {
    tabBtn.title = on
      ? `${username} is waiting on a content prompt`
      : `Watch ${username} on ${cell.dataset.platform.toUpperCase()}`;
  }
}

// Where keyboard focus sits relative to `webview` (see theater-key.js).
function focusOwnerFor(webview) {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return 'none';
  if (el === webview) return 'self';
  const tag = el.tagName;
  if (tag === 'WEBVIEW' || tag === 'IFRAME') return 'webview';
  if (el.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return 'editable';
  return 'other';
}

// The webview is a fixed 1280x720 (style.css) so platform sites keep their
// desktop layout. Scale it uniformly and center it in the cell to preserve 16:9.
const webviewResizeObserver = new ResizeObserver(entries => {
  for (const entry of entries) {
    const container = entry.target;
    const webview = container.querySelector('webview');
    if (!webview) continue;
    const { width: w, height: h } = entry.contentRect;
    if (w <= 0 || h <= 0) continue;

    const scale = Math.min(w / 1280, h / 720);
    const scaledW = 1280 * scale;
    const scaledH = 720 * scale;

    webview.style.transform = `scale(${scale})`;
    webview.style.left = `${(w - scaledW) / 2}px`;
    webview.style.top = `${(h - scaledH) / 2}px`;
  }
});

const isExcluded = cell => cell.classList.contains('excluded-from-grid');

export function updateGridLayout() {
  const gridContainer = document.getElementById('multi-lurk-grid');
  if (!gridContainer) return;

  const cells = orderedCells(gridContainer.querySelectorAll('.stream-grid-cell'));
  const visibleCells = cells.filter(c => !isExcluded(c));
  const visibleCount = visibleCells.length;
  const totalCount = cells.length;

  // Every cell gets its place in the order, a new one the last, and the same
  // place in the Tab order. The layouts in style.css go by data-slot, the place
  // among the cells that are shown: :first-child and :nth-child count the
  // hidden ones too, and know nothing of `order`.
  cells.forEach((c, i) => {
    c.style.order = String(i);
    c.style.readingOrder = String(i);
    delete c.dataset.slot;
  });
  visibleCells.forEach((c, i) => { c.dataset.slot = String(i); });

  gridContainer.dataset.streams = visibleCount;
  gridContainer.style.setProperty('--count', String(visibleCount));

  let placeholder = gridContainer.querySelector('.grid-empty-placeholder');
  if (visibleCount === 0 && totalCount > 0) {
    if (!placeholder) {
      placeholder = document.createElement('div');
      placeholder.className = 'grid-empty-placeholder';
      placeholder.innerHTML = `
        <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="3" width="7" height="9"/>
          <rect x="14" y="3" width="7" height="5"/>
          <rect x="14" y="12" width="7" height="9"/>
          <rect x="3" y="16" width="7" height="5"/>
        </svg>
        <h3>No streams in the grid viewspace</h3>
        <p>Toggle the grid icon next to each active stream in the sidebar to add them to your split-screen grid view space.</p>
      `;
      gridContainer.appendChild(placeholder);
    }
  } else if (placeholder) {
    placeholder.remove();
  }

  const tabBtn = document.getElementById('multi-lurk-tab-btn');
  const badge = tabBtn?.querySelector('.active-streams-badge');
  if (badge) badge.textContent = `[${visibleCount}/${totalCount}]`;
}

// The move buttons: one visible place left or right, without touching the DOM
// (see grid-order.js). Main is told, because the order it holds is the one a
// reloaded dashboard restores.
function moveCell(cell, step) {
  const cells = orderedCells(document.querySelectorAll('#multi-lurk-grid .stream-grid-cell'));
  const moved = movedOrder(cells, cell, step, isExcluded);
  if (!moved) return;
  moved.forEach((c, i) => { c.style.order = String(i); });
  updateGridLayout();
  syncActiveTabs();
}

// Re-render the meta line on every open cell. Called on each watch-time tick
// (totals climb) and each scan (viewers/uptime move), so the header stays
// current without rebuilding the cell — a rebuild would reload the webview.
export function refreshGridCellMeta() {
  const cells = document.querySelectorAll('#multi-lurk-grid .stream-grid-cell');
  cells.forEach(cell => {
    const meta = cell.querySelector('.stream-cell-meta');
    if (!meta) return;
    meta.innerHTML = cellMetaHTML(cell.dataset.platform, cell.dataset.username);
  });
}

export function updateGlobalGhostButtonState() {
  const globalGhostBtn = document.getElementById('global-ghost-btn');
  if (!globalGhostBtn) return;

  const cells = document.querySelectorAll('#multi-lurk-grid .stream-grid-cell');
  if (cells.length === 0) {
    globalGhostBtn.classList.remove('active');
    globalGhostBtn.title = 'Toggle Ghost Mode for All Streams (hides the video to save CPU; the streams keep running)';
    return;
  }

  const allGhost = Array.from(cells).every(c => c.dataset.ghostMode === 'true');
  globalGhostBtn.classList.toggle('active', allGhost);
  globalGhostBtn.title = allGhost
    ? 'Disable Ghost Mode for All Streams'
    : 'Enable Ghost Mode for All Streams';
}

export function setupGlobalGhostButton() {
  const globalGhostBtn = document.getElementById('global-ghost-btn');
  if (!globalGhostBtn) return;
  globalGhostBtn.addEventListener('click', () => {
    const cells = document.querySelectorAll('#multi-lurk-grid .stream-grid-cell');
    if (cells.length === 0) return;

    const hasNormalStream = Array.from(cells).some(c => c.dataset.ghostMode !== 'true');
    const targetGhostState = hasNormalStream;

    cells.forEach(cell => {
      const isGhostActive = cell.dataset.ghostMode === 'true';
      if (isGhostActive !== targetGhostState) {
        cell.querySelector('.ghost-mode-btn')?.click();
      }
    });

    updateGlobalGhostButtonState();
  });
}

export function syncActiveTabs() {
  const cells = orderedCells(document.querySelectorAll('#multi-lurk-grid .stream-grid-cell'));
  const tabsList = cells.map(c => `${c.dataset.platform.toLowerCase()}:${c.dataset.username.toLowerCase()}`);
  window.api.updateActiveTabs(tabsList);
}

function ensureMultiLurkButton() {
  let btn = document.getElementById('multi-lurk-tab-btn');
  if (btn) return btn;

  btn = document.createElement('button');
  btn.id = 'multi-lurk-tab-btn';
  btn.className = 'nav-btn stream-tab-btn';
  btn.dataset.tab = 'multi-lurk';
  btn.title = 'Watch Active Streams in Split-Screen Grid';
  btn.innerHTML = `
    <div class="platform-badge" style="background-color: var(--cyan-color); display: flex; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 50%;">
      <svg class="badge-logo" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" style="color: #fff;">
        <rect x="3" y="3" width="7" height="9"/>
        <rect x="14" y="3" width="7" height="5"/>
        <rect x="14" y="12" width="7" height="9"/>
        <rect x="3" y="16" width="7" height="5"/>
      </svg>
    </div>
    <span style="font-weight: 700;">Multi-Lurk Grid</span>
    <span class="active-streams-badge" style="margin-left: auto; background-color: var(--cyan-glow); color: var(--cyan-color); font-size: 0.75rem; padding: 2px 6px; border-radius: 10px; font-weight: 700; border: 1px solid var(--cyan-color);">[0/0]</span>
  `;
  btn.addEventListener('click', () => switchTab('multi-lurk'));

  const sidebarTabsContainer = document.getElementById('active-lurk-tabs');
  sidebarTabsContainer.insertBefore(btn, sidebarTabsContainer.firstChild);
  return btn;
}

// Look up the live status the scanner last reported for a stream.
function statusFor(platform, username) {
  const p = platform.toLowerCase();
  const u = username.toLowerCase();
  return state.currentStatuses.find(
    s => s.platform.toLowerCase() === p && s.username.toLowerCase() === u
  );
}

// The meta line under a cell's name: all-time watch time for this streamer,
// their current viewer count, and how long they've been live. Returns '' when
// there's nothing worth showing so the header stays compact.
function cellMetaHTML(platform, username) {
  const key = `${platform.toLowerCase()}:${username.toLowerCase()}`;
  const minutes = state.currentConfig?.watchTime?.streamers?.[key] || 0;
  const status = statusFor(platform, username);

  // Watch time is the headline figure and is pinned so it never truncates.
  const watched = minutes > 0
    ? `<span class="cell-meta-watched" title="Your all-time watch time for ${escapeHtml(username)}">${fmtDuration(minutes)} watched</span>`
    : '';

  // Viewers and uptime are secondary — labels stay terse (a dot for viewers,
  // "up" for uptime) so all three fit beside the eight action buttons.
  const rest = [];
  if (status?.isLive && status.viewerCount) {
    rest.push(`<span title="Current viewers"><span class="cell-meta-dot"></span>${formatViewerCount(status.viewerCount)}</span>`);
  }
  if (status?.isLive && status.liveSince) {
    const started = new Date(status.liveSince).getTime();
    if (!Number.isNaN(started)) {
      const upMins = Math.max(0, Math.floor((Date.now() - started) / 60000));
      if (upMins > 0) rest.push(`<span title="Live for ${fmtDuration(upMins)}">up ${fmtDuration(upMins)}</span>`);
    }
  }

  if (!watched && !rest.length) return '';
  const sep = '<span class="cell-meta-sep">·</span>';
  const restHTML = rest.length
    ? `<span class="cell-meta-rest">${watched ? sep : ''}${rest.join(sep)}</span>`
    : '';
  return watched + restHTML;
}

function buildCellHTML(platform, username, isQualityDisabled) {
  const p = platform.toLowerCase();
  return `
    <div class="stream-cell-header">
      <div class="stream-cell-identity">
        <div class="platform-badge ${escapeHtml(p)}">${getPlatformSVG(p)}</div>
        <span class="stream-cell-name">${escapeHtml(username)}</span>
        <span class="stream-cell-needs-click">Needs a click</span>
        <span class="stream-cell-meta">${cellMetaHTML(platform, username)}</span>
      </div>
      <div class="stream-cell-actions">
        <button class="cell-action-btn chat-popout-btn" title="Open chat in your browser (sign in there to chat)">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
        </button>
        <button class="cell-action-btn popout-btn" title="Pop out into a floating Picture-in-Picture window">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="4" width="18" height="14" rx="2"/>
            <rect x="12" y="10" width="7" height="6" rx="1"/>
          </svg>
        </button>
        <button class="cell-action-btn quality-toggle-btn ${isQualityDisabled ? '' : 'active'}" title="${isQualityDisabled ? 'Enable Auto Quality (Currently: Native Quality)' : 'Disable Auto Quality (Currently: Auto Quality Active)'}">
          <svg class="quality-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="3"/>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.5 1z"/>
          </svg>
        </button>
        <button class="cell-action-btn ghost-mode-btn" title="Enable Ghost Mode (hide the video to save CPU; the stream keeps running)">
          <svg class="ghost-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display: block;">
            <path d="M9 18v-6a3 3 0 0 1 6 0v6"/>
            <path d="M12 2a9 9 0 0 0-9 9v9c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2v-9a9 9 0 0 0-9-9z"/>
            <circle cx="9" cy="11" r="1"/>
            <circle cx="15" cy="11" r="1"/>
            <path d="M12 15a1 1 0 0 0 1-1h-2a1 1 0 0 0 1 1z"/>
          </svg>
        </button>
        <button class="cell-action-btn reload-btn" title="Reload Stream">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="23 4 23 10 17 10"></polyline>
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
          </svg>
        </button>
        <button class="cell-action-btn move-left-btn" title="Move Stream Left/Up">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"></polyline></svg>
        </button>
        <button class="cell-action-btn move-right-btn" title="Move Stream Right/Down">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
        </button>
        <button class="cell-action-btn mute-btn muted" title="Unmute Audio">
          <svg class="speaker-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
            <path class="volume-waves" d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/>
          </svg>
        </button>
        <button class="cell-action-btn close-btn" title="Close Lurk Stream">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"/>
            <line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
    </div>
    <div class="stream-cell-webview-container"></div>
  `;
}

// Build the URL we open in the user's DEFAULT browser so they can chat while
// signed in (embedded login is blocked by Google/Twitch anti-bot). For Twitch we
// use the dedicated chat-only popout; for YouTube we extract the live video id
// from the embedded webview's current URL to open the chat-only popout, falling
// back to the live watch page. Kick/Rumble open the channel page where chat is
// inline and the user can type once logged in.
function chatPopoutUrl(platform, username, webview, status) {
  const p = platform.toLowerCase();
  const u = username.toLowerCase();
  switch (p) {
    case 'twitch':
      return `https://www.twitch.tv/popout/${u}/chat`;
    case 'youtube': {
      try {
        const current = webview.getURL() || '';
        const m = current.match(/[?&]v=([\w-]{11})/)
          || current.match(/\/live\/([\w-]{11})/)
          || current.match(/youtu\.be\/([\w-]{11})/);
        if (m) return `https://www.youtube.com/live_chat?v=${m[1]}&is_popout=1`;
      } catch (e) { /* fall through */ }
      return `https://www.youtube.com/${u.startsWith('@') ? u : '@' + u}/live`;
    }
    case 'kick':
      return streamWebviewSrc(platform, username, status);
    case 'rumble':
      try { return webview.getURL() || `https://rumble.com/c/${u}`; }
      catch (e) { return `https://rumble.com/c/${u}`; }
    default:
      return '';
  }
}

function bindCellActions(cell, platform, username) {
  const p = platform.toLowerCase();
  const u = username.toLowerCase();
  const key = `${p}:${u}`;

  const webview = cell.querySelector('webview');
  const muteBtn = cell.querySelector('.mute-btn');
  const qualityToggleBtn = cell.querySelector('.quality-toggle-btn');
  const ghostBtn = cell.querySelector('.ghost-mode-btn');
  const reloadBtn = cell.querySelector('.reload-btn');
  const moveLeftBtn = cell.querySelector('.move-left-btn');
  const moveRightBtn = cell.querySelector('.move-right-btn');
  const closeBtn = cell.querySelector('.close-btn');
  const chatPopoutBtn = cell.querySelector('.chat-popout-btn');
  const popoutBtn = cell.querySelector('.popout-btn');

  const container = cell.querySelector('.stream-cell-webview-container');
  if (container) webviewResizeObserver.observe(container);

  const life = lifeOf(cell);

  // The scan's word on this channel, for the address its page is loaded from.
  // A Kick address can differ from the name, and an outage, a failed check or a
  // platform switched off can leave this cell without the one it was opened
  // from; the name alone would then load a 404. So the last address a check
  // that went through gave is kept for as long as the cell is open.
  const cellStatus = () => {
    const status = statusFor(platform, username);
    if (status?.resolvedUrl && !status.error) life.resolvedUrl = status.resolvedUrl;
    return life.resolvedUrl ? { resolvedUrl: life.resolvedUrl } : status;
  };
  cellStatus();

  const currentUrl = () => {
    try { return webview.getURL() || ''; } catch (err) { return ''; }
  };

  // The webContents mute follows the mute button, and a ghosted cell is always
  // silent. Re-applied on every dom-ready: a reload (the button, a recovery,
  // an extension install) brings back a page whose <video> is not muted.
  const applyAudio = () => {
    try {
      webview.setAudioMuted(muteBtn.classList.contains('muted') || cell.dataset.ghostMode === 'true');
    } catch (err) { /* not attached yet; dom-ready applies it */ }
  };

  const reapplyGhost = () => {
    life.ghostTimers.forEach(clearTimeout);
    life.ghostTimers = GHOST_REAPPLY_DELAYS_MS.map(ms => setTimeout(() => {
      if (!cell.isConnected || cell.dataset.ghostMode !== 'true') return;
      webview.executeJavaScript(ghostSuspendScript).catch(() => { /* page navigating */ });
    }, ms));
  };

  webview.addEventListener('console-message', (e) => {
    const message = typeof e.message === 'string' ? e.message : '';
    const line = guestLogLine(message, username);
    if (line) {
      // Only the quality script prints these, and it only runs on the
      // platform hosts; the same line within a minute is dropped.
      if (safeHttpsUrl(currentUrl(), INJECT_HOSTS) && life.guestLog(line, Date.now())) appendLogMessage(line);
      return;
    }
    if (message.includes('[Twitch Theater] Need Alt+T')) {
      const decision = theaterKeyDecision(life.altTSent, {
        url: currentUrl(),
        // False while the focus is in any webview, this one included: a cell
        // the user is working in gets its key once they have left it.
        windowFocused: document.hasFocus(),
        cellVisible: isCellOnScreen(cell),
        focusOwner: focusOwnerFor(webview),
      });
      if (!decision.send) return;
      life.altTSent++;
      const previous = document.activeElement;
      try {
        if (decision.focus) webview.focus();
        webview.sendInputEvent({ type: 'keyDown', keyCode: 't', modifiers: ['alt'] });
        webview.sendInputEvent({ type: 'keyUp', keyCode: 't', modifiers: ['alt'] });
        appendLogMessage(`[Lurk] Sent native Alt+T keyboard shortcut to maximize Twitch player for ${username}.`);
      } catch (err) {
        console.error('Failed to send native Alt+T keypress:', err);
      }
      // Hand focus back once the key has reached the page. Left on this
      // cell, it would read as "the user is in another cell" to every other
      // cell's request, and only the first cell would ever get theatre mode.
      if (decision.focus) {
        setTimeout(() => {
          if (document.activeElement !== webview) return; // moved on already
          if (previous?.isConnected && previous !== document.body && typeof previous.focus === 'function') previous.focus();
          else webview.blur();
        }, ALT_T_FOCUS_RETURN_MS);
      }
    }
  });

  // A new document gets its own Alt+T allowance; in-page (SPA) navigations
  // keep the same page and fire did-navigate-in-page instead.
  webview.addEventListener('did-navigate', () => { life.altTSent = 0; });

  // Twitch sends a cell whose session it rejects to its login page, and the
  // cell sat there for the rest of the broadcast. A sign-in passes through
  // the same pages in a second or so, hence the wait; what happens then is
  // watchPlayback's call.
  const noteLoginPage = (e) => {
    if (p !== 'twitch' || e?.isMainFrame === false) return;
    if (!isTwitchLoginPage(e?.url || currentUrl())) {
      clearTimeout(life.loginTimer);
      life.loginTimer = null;
      life.loginSince = null;
      return;
    }
    if (life.loginSince !== null) return;
    life.loginSince = Date.now();
    life.loginTimer = setTimeout(() => {
      life.loginTimer = null;
      if (cell.isConnected) sendPlaybackReports([life.look(null)]);
    }, LOGIN_MS);
  };
  webview.addEventListener('did-navigate', noteLoginPage);
  webview.addEventListener('did-navigate-in-page', noteLoginPage);

  // ── Dead page recovery (contract C6, policy in cell-recovery.js) ──
  const PLAT = platform.toUpperCase();

  // Loads the stream again, in whichever way brings it back right now.
  //
  // In the tray a reload does not: the new page is hidden from its first
  // moment, and in a hidden page neither Twitch nor Kick so much as fetches the
  // stream. The cell sat at 0 until the window was shown again, play() or not
  // (measured on both). A page in a <webview> that has just been attached
  // counts as visible there and plays, as a stream opened from the tray does.
  //
  // Anywhere but on the channel's own page a reload only brings that other page
  // back: Twitch's login page, the channel a raid led to, or an off-platform
  // page main refuses to reload. `fresh` says the broadcast that page belongs to
  // is over, so the channel's address is loaded even from the channel's page.
  const loadAgain = ({ fresh = false } = {}) => {
    life.dueBroadcast = null; // whichever way, this gets the channel's current one
    const status = cellStatus();
    const src = streamWebviewSrc(platform, username, status);
    try {
      if (src && windowHidden()) {
        reattachStreamWebview(webview, platform, username, status);
      } else if (!src || (!fresh && isChannelPage(currentUrl(), src))) {
        webview.reload();
      } else {
        Promise.resolve(webview.loadURL(src)).catch(err => console.error('Stream cell load failed:', err));
      }
    } catch (err) { console.error('Stream cell reload failed:', err); }
  };
  life.loadAgain = loadAgain;

  // How a dead page is brought back, by the recovery timer and by the reload
  // button alike. A load that is cancelled (main stops an off-platform page it
  // crashed on purpose; an aborted request) fires no failure and no dom-ready,
  // and a stalled one fires nothing at all: without the watchdog the cell would
  // sit at "Reconnecting" for the rest of the broadcast. An attempt still
  // unfinished counts as a failed load. `fresh` is loadAgain's.
  const recoveryLoad = ({ fresh = false } = {}) => {
    if (cell.dataset.crashed === 'true') {
      clearTimeout(life.recoveryWatchdog);
      life.recoveryWatchdog = setTimeout(() => {
        life.recoveryWatchdog = null;
        if (cell.isConnected && cell.dataset.crashed === 'true') scheduleRecovery('the reload did not finish', 'load');
      }, RECOVERY_WATCHDOG_MS);
    }
    loadAgain({ fresh });
  };

  // A load failing for hours is one outage, not a log line every two minutes.
  const announceRetry = (what, plan) => {
    const now = Date.now();
    life.loadRetries += 1;
    const wait = `${Math.round(plan.delayMs / 1000)}s`;
    if (life.loadRetries <= MAX_RELOADS) {
      appendLogMessage(`[Lurk] ${username} (${PLAT}): ${what}. Reloading in ${wait} (attempt ${plan.attempt}).`);
    } else if (now - life.loadRetryLoggedAt >= LOAD_RETRY_LOG_MS) {
      appendLogMessage(`[Lurk] ${username} (${PLAT}): ${what}. Still down after ${life.loadRetries - 1} attempts; trying again every ${wait} until it loads.`);
    } else return;
    life.loadRetryLoggedAt = now;
  };

  // `kind` is 'crash' or 'load', see planCellRecovery: only crashes give up.
  const scheduleRecovery = (what, kind) => {
    // One outage often fires several events; the first one drives recovery.
    if (life.reloadTimer || life.onlineListener || life.givingUp) return;

    // Offline, a reload can only fail again and burn an attempt. Wait for the
    // network instead (sleep/resume and Wi-Fi drops land here).
    if (navigator.onLine === false) {
      appendLogMessage(`[Lurk] ${username} (${PLAT}): ${what}. Offline; will reload when the network is back.`);
      life.onlineListener = () => {
        window.removeEventListener('online', life.onlineListener);
        life.onlineListener = null;
        // navigator.onLine lags the real network, so the page may already be
        // back (a manual reload, a late load). Reloading it then would only
        // interrupt a working stream and spend one of the allowed reloads.
        if (cell.isConnected && cell.dataset.crashed === 'true') scheduleRecovery(what, kind);
      };
      window.addEventListener('online', life.onlineListener);
      return;
    }

    const plan = planCellRecovery(life.reloadTimes, Date.now(), { kind, crashReloads: life.crashReloadTimes });
    life.reloadTimes = plan.recent;
    if (plan.action === 'give-up') {
      life.givingUp = true;
      // Popped out, this cell is only the suspended grid copy, and the close
      // path would also close the pop-out window the user is watching. Stop
      // retrying the copy instead; closing the pop-out restarts recovery.
      if (cell.dataset.poppedOut === 'true') {
        appendLogMessage(`[Lurk] ${username} (${PLAT}): ${what}. ${MAX_RELOADS} reloads in ${RELOAD_WINDOW_MS / 60000} minutes did not fix the grid copy; leaving the pop-out window open and retrying when it closes.`);
        return;
      }
      appendLogMessage(`[Lurk] ${username} (${PLAT}): ${what}. ${MAX_RELOADS} reloads in ${RELOAD_WINDOW_MS / 60000} minutes did not fix it; closing the stream.`);
      // The close button's path: main finalizes the session and stops
      // crediting watch time, and won't reopen it for this broadcast.
      Promise.resolve(window.api.closeStreamContainer(platform, username))
        .catch(err => console.error('Failed to close dead stream cell:', err));
      return;
    }
    if (kind === 'crash') appendLogMessage(`[Lurk] ${username} (${PLAT}): ${what}. Reloading in ${Math.round(plan.delayMs / 1000)}s (attempt ${plan.attempt}/${MAX_RELOADS}).`);
    else announceRetry(what, plan);
    life.reloadTimer = setTimeout(() => {
      life.reloadTimer = null;
      if (!cell.isConnected) return;
      life.reloadTimes.push(Date.now());
      if (kind === 'crash') life.crashReloadTimes = [...life.crashReloadTimes, Date.now()].slice(-MAX_RELOADS);
      recoveryLoad();
    }, plan.delayMs);
  };

  const onPageFailure = (type) => (e) => {
    // Closing a cell tears its guest down, which can report as a failure.
    if (!cell.isConnected) return;
    const what = describeCellFailure(type, e);
    if (!what) return;
    if (type === 'did-fail-load') life.loadFailed = true;
    cell.dataset.crashed = 'true';
    life.lastFailure = what;
    life.failureKind = type === 'render-process-gone' ? 'crash' : 'load';
    // A real failure event drives recovery from here, not the watchdog.
    clearTimeout(life.recoveryWatchdog);
    life.recoveryWatchdog = null;
    scheduleRecovery(what, life.failureKind);
  };
  life.restartRecovery = () => {
    life.givingUp = false;
    life.reloadTimes = [];
    life.crashReloadTimes = [];
    if (cell.isConnected && cell.dataset.crashed === 'true') scheduleRecovery(life.lastFailure || 'page still down', life.failureKind);
  };
  webview.addEventListener('render-process-gone', onPageFailure('render-process-gone'));
  webview.addEventListener('did-fail-load', onPageFailure('did-fail-load'));
  webview.addEventListener('did-start-loading', () => { life.loadFailed = false; });

  // Healthy again once any page comes up from a load that did not fail.
  // Chromium's error page also fires dom-ready and did-finish-load, but
  // did-fail-load reaches us first and sets loadFailed until the next load
  // starts. Either event clears it, so a page that never fires `load` can't
  // leave the overlay over a working stream. Off the platform counts too: a
  // YouTube cell's reload can land on Google's consent or sign-in page, which
  // fires no further failure, so the overlay would sit over it for good and
  // block the very click that gets back to the stream.
  const markHealthy = () => {
    if (life.loadFailed || cell.dataset.crashed !== 'true') return;
    delete cell.dataset.crashed;
    life.loadRetries = 0;
    // The page came back by another route (the reload button, an extension
    // change reloading every cell, a new broadcast). A recovery
    // reload still pending would interrupt the working stream and spend one
    // of the allowed reloads, closing the cell early on the next real failure.
    clearTimeout(life.reloadTimer);
    life.reloadTimer = null;
    clearTimeout(life.recoveryWatchdog);
    life.recoveryWatchdog = null;
    // After a reload for a dead player, a page that loads proves nothing; that
    // one is announced once the player moves (life.look).
    if (!life.watchReloaded && safeHttpsUrl(currentUrl(), STREAM_HOSTS)) appendLogMessage(`[Lurk] ${username} (${PLAT}) recovered.`);
  };
  webview.addEventListener('did-finish-load', markHealthy);

  // ── Dead player recovery (policy in playback-watch.js) ──
  // The user is at work in this page: it has the keyboard focus, in a window
  // that is on screen, and they did something in it a moment ago. Only the page
  // knows that last part (`focused` and `idleMs` in the probe): while the focus
  // is in a webview, document.hasFocus() is false out here. `since` is another
  // time they were known to be there.
  const hasTheKeyboard = () => document.activeElement === webview && !windowHidden();
  const userThere = (since = 0) => hasTheKeyboard() && Date.now() - Math.max(since, life.workedAt) < AWAY_MS;

  // The user is at work in this YouTube page, and it is one they went to or
  // stopped: a new broadcast has to wait for them. Not for a page that only had
  // a click on its volume, nor for a video YouTube went on to by itself.
  life.usersPage = (sample) => {
    // (A Google sign-in page has no script of ours to say when.)
    if (hasTheKeyboard() && sample?.focused) life.workedAt = Math.max(life.workedAt, Date.now() - (sample.idleMs ?? 0));
    const url = currentUrl();
    // Remembered until the page is the channel's again: a video they picked is
    // still theirs when YouTube goes on to the one after it.
    if (isChannelPage(url, streamWebviewSrc(platform, username, cellStatus()))) life.openedByUser = false;
    else if (openedByUser(url, sample)) life.openedByUser = true;
    return p === 'youtube' && userThere() && (life.openedByUser || stoppedByHand(sample));
  };

  // One look at this cell. `sample` is the page's answer, null when it gave
  // none. Returns what to tell main, or null.
  life.look = (sample) => {
    life.stopsUnseen = sample?.main ? sample.main.muted === true && !sample.main.kept : null;
    const usersPage = life.usersPage(sample);
    const url = currentUrl();
    const src = streamWebviewSrc(platform, username, cellStatus());
    const lookedBefore = !!sample && life.watch?.doc === sample.doc;
    const down = cell.dataset.crashed === 'true';
    const login = life.loginSince === null ? null : { since: life.loginSince, userThere: userThere(life.loginSince) };
    // Popped out, this copy goes on lurking, so it is looked after like any
    // other; the window is main/popout-watch.js's.
    const poppedOut = cell.dataset.poppedOut === 'true';
    const who = `${username} (${PLAT}${poppedOut ? ', the copy in the grid' : ''})`;
    const { st, state: playing, report, action, needsClick } = watchPlayback(life.watch, {
      now: Date.now(),
      down,
      unknown: !down && !login && !sample,
      login,
      platform: p,
      onChannel: isChannelPage(url, src)
        || (p === 'youtube' && !usersPage && /^https:\/\/www\.youtube\.com\/(watch\?|live\/)/.test(url)),
      userThere: userThere(),
      hidden: windowHidden() || !isCellOnScreen(cell),
      appMuted: muteBtn.classList.contains('muted') || cell.dataset.ghostMode === 'true',
      offline: navigator.onLine === false,
      sample,
    });
    life.watch = st;

    if (needsClick !== (cell.dataset.needsClick === 'true')) {
      showNeedsClick(cell, needsClick);
      if (needsClick) appendLogMessage(`[Lurk] ${username} (${PLAT}) is waiting on a content prompt. Open the cell and answer it.`);
    }
    if (playing === 'playing' && life.watchReloaded) {
      life.watchReloaded = false;
      appendLogMessage(`[Lurk] ${who} is playing again.`);
    }
    if (action === 'play') {
      webview.executeJavaScript(startPlaybackScript).catch(() => { /* page navigating */ });
    } else if (action === 'reload') {
      appendLogMessage(`[Lurk] ${who}: ${RELOAD_REASON[playing]}. Loading the stream again.`);
      life.watchReloaded = true;
      // The overlay and the watchdog of a dead page, but none of its limits:
      // watchPlayback spaces these out itself and never closes the cell.
      cell.dataset.crashed = 'true';
      recoveryLoad();
    } else if (!down && !usersPage && life.dueBroadcast !== null) {
      refreshStreamTab(platform, username, life.dueBroadcast);
    } else if (!down && lookedBefore && !st.seenPlaying && !userThere() && src !== life.movedTo
        && !isChannelPage(url, src) && isChannelPage(url, streamWebviewSrc(platform, username))) {
      // Opened before any check had given Kick's own address for this channel,
      // so on one made from its name, which can be a 404. A check has now, and
      // nothing has played here. Once per address, wherever it leads.
      life.movedTo = src;
      appendLogMessage(`[Lurk] ${username} (${PLAT}) was opened before its address was known. Loading the right one.`);
      life.loadChannel();
    }
    return report && { key, state: report };
  };

  webview.addEventListener('dom-ready', () => {
    markHealthy();
    applyAudio();
    if (cell.dataset.ghostMode === 'true') reapplyGhost();

    life.quality = null;
    const url = currentUrl();
    if (!safeHttpsUrl(url, INJECT_HOSTS)) return;

    webview.executeJavaScript(keepMutedPlayingScript).catch(err => console.error(err));

    const disabled = cell.dataset.autoQualityDisabled === 'true';
    webview.executeJavaScript(autoQualityScript(!disabled)).catch(err => console.error(err));

    life.quality = defaultQuality();
    webview.executeJavaScript(qualityAndTheaterScript(life.quality))
      .catch(err => console.error('Failed to inject quality script:', err));
  });

  qualityToggleBtn.addEventListener('click', () => {
    const newActive = !qualityToggleBtn.classList.contains('active');
    qualityToggleBtn.classList.toggle('active', newActive);
    qualityToggleBtn.title = newActive
      ? 'Disable Auto Quality (Currently: Auto Quality Active)'
      : 'Enable Auto Quality (Currently: Native Quality)';
    cell.dataset.autoQualityDisabled = newActive ? 'false' : 'true';

    webview.executeJavaScript(autoQualityScript(newActive)).catch(err => console.error(err));

    if (!state.currentConfig.disabledAutoQuality) state.currentConfig.disabledAutoQuality = {};
    if (newActive) {
      delete state.currentConfig.disabledAutoQuality[key];
    } else {
      state.currentConfig.disabledAutoQuality[key] = true;
    }
    window.api.saveConfig(state.currentConfig);
    appendLogMessage(`[Quality] ${newActive ? 'Re-enabled' : 'Disabled'} auto-quality adjustment for ${username}.`);
  });

  // The button is the user's choice; the webContents state can also be muted
  // by ghost mode, so it is not read back to decide the toggle.
  muteBtn.addEventListener('click', () => {
    const newMuted = !muteBtn.classList.contains('muted');
    muteBtn.classList.toggle('muted', newMuted);
    muteBtn.title = newMuted ? 'Unmute Audio' : 'Mute Audio';
    applyAudio();
  });

  // Never webview.reload(): a cell that has moved to a /watch address would
  // get the finished video back. Mute, ghost mode and quality are put back by
  // dom-ready, as after any reload.
  life.loadChannel = () => {
    // A recovery reload still pending would interrupt this load.
    clearTimeout(life.reloadTimer);
    life.reloadTimer = null;
    recoveryLoad({ fresh: true });
  };

  reloadBtn.addEventListener('click', () => {
    appendLogMessage(`[Lurk] Reloading active container: ${username} on ${platform.toUpperCase()}`);
    // The user is retrying now; an automatic reload still pending would only
    // interrupt the page they just asked for.
    clearTimeout(life.reloadTimer);
    life.reloadTimer = null;
    // Same for an armed wait for the network: if this load fails too, its
    // own did-fail-load arms a fresh one.
    if (life.onlineListener) window.removeEventListener('online', life.onlineListener);
    life.onlineListener = null;
    // The same step as automatic recovery: a click on a dead cell whose load
    // then stalls or is cancelled must not leave it stuck.
    recoveryLoad();
  });

  chatPopoutBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const url = chatPopoutUrl(platform, username, webview, cellStatus());
    if (!url) return;
    window.api.openExternal(url);
    appendLogMessage(`[Chat] Opened ${platform.toUpperCase()} chat for ${username} in your browser. Sign in there to send messages.`);
  });

  popoutBtn?.addEventListener('click', async (e) => {
    e.stopPropagation();
    // A YouTube video they went to in the cell stays theirs out there: no new
    // broadcast is loaded over it. Asked now, because the last look can be 13 s
    // old. (Only YouTube's pop-outs get one, and a raid is nobody's choice.)
    let theirs = false;
    if (p === 'youtube') {
      // A second click meanwhile would open the window with the old answer.
      if (life.poppingOut) return;
      life.poppingOut = true;
      const sample = await withTimeout(probePlayer(cell, webview), POPOUT_ASK_MS).catch(() => null);
      life.poppingOut = false;
      life.usersPage(sample);
      if (!cell.isConnected) return;
      theirs = life.openedByUser === true;
    }
    let url = '';
    try { url = webview.getURL() || ''; } catch (err) { /* webview not ready */ }
    window.api.popoutStream(platform, username, url, theirs);
    const note = cell.dataset.ghostMode === 'true' ? '' : ' (grid copy hidden to save CPU)';
    setCellPoppedOut(platform, username, true);
    appendLogMessage(`[Pop-out] Opened ${username} (${platform.toUpperCase()}) in a floating window${note}.`);
  });

  moveLeftBtn.addEventListener('click', () => moveCell(cell, -1));
  moveRightBtn.addEventListener('click', () => moveCell(cell, 1));

  closeBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    await window.api.closeStreamContainer(platform, username);
  });

  ghostBtn.addEventListener('click', () => {
    const newGhostState = cell.dataset.ghostMode !== 'true';
    cell.dataset.ghostMode = newGhostState ? 'true' : 'false';
    ghostBtn.classList.toggle('active', newGhostState);
    ghostBtn.title = newGhostState
      ? 'Disable Ghost Mode (show the video again)'
      : 'Enable Ghost Mode (hide the video to save CPU; the stream keeps running)';
    if (newGhostState) cell.setAttribute('data-ghost-mode', 'true');
    else cell.removeAttribute('data-ghost-mode');
    applyAudio();

    try {
      webview.executeJavaScript(newGhostState ? ghostSuspendScript : ghostResumeScript).catch(err => console.error(err));
    } catch (err) { /* not attached yet; dom-ready applies it */ }
    appendLogMessage(newGhostState
      ? `[Ghost Mode] Hid the video of ${username}. The stream keeps running.`
      : `[Ghost Mode] Showing the video of ${username} again.`);
    if (cell.dataset.needsClick === 'true') showNeedsClick(cell, true); // the way to answer it changed

    updateGlobalGhostButtonState();
  });
}

function buildSidebarTabButton(platform, username, tabId, cellId) {
  const p = platform.toLowerCase();

  const tabBtn = document.createElement('div');
  tabBtn.className = `nav-btn stream-tab-btn ${p}-tab`;
  tabBtn.dataset.tab = tabId;
  tabBtn.title = `Watch ${username} on ${platform.toUpperCase()}`;
  tabBtn.style.cursor = 'pointer';

  tabBtn.innerHTML = `
    <button class="grid-toggle-btn included" title="Toggle Grid Visibility">
      <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
        <rect x="3" y="3" width="7" height="9"/>
        <rect x="14" y="3" width="7" height="5"/>
        <rect x="14" y="12" width="7" height="9"/>
        <rect x="3" y="16" width="7" height="5"/>
      </svg>
    </button>
    <div class="platform-badge ${escapeHtml(p)}">${getPlatformSVG(p)}</div>
    <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 90px; font-weight: 500;">${escapeHtml(username)}</span>
    <button class="stream-tab-close" title="Close Lurk Stream">
      <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
    </button>
  `;

  const gridToggle = tabBtn.querySelector('.grid-toggle-btn');
  gridToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    const cellElement = document.getElementById(cellId);
    if (!cellElement) return;
    const isIncluded = gridToggle.classList.contains('included');
    gridToggle.classList.toggle('included', !isIncluded);
    cellElement.classList.toggle('excluded-from-grid', isIncluded);
    appendLogMessage(`[Lurk] ${isIncluded ? 'Excluded' : 'Added'} ${username} ${isIncluded ? 'from' : 'to'} Multi-Lurk Grid.`);
    updateGridLayout();
  });

  tabBtn.addEventListener('click', (e) => {
    if (e.target.closest('.stream-tab-close') || e.target.closest('.grid-toggle-btn')) return;
    switchTab(tabId);
  });

  tabBtn.querySelector('.stream-tab-close').addEventListener('click', async (e) => {
    e.stopPropagation();
    await window.api.closeStreamContainer(platform, username);
  });

  return tabBtn;
}

// sync: false leaves telling main to the caller. A dashboard reload restores
// every open stream in one pass and syncs once after it: a sync per stream
// sent main [A], [A,B], [A,B,C], and main ended and restarted the sessions of
// B and C each time one was missing from the list.
export function createStreamTab(platform, username, { sync = true } = {}) {
  const p = platform.toLowerCase();
  const u = username.toLowerCase();
  const tabId = streamTabId(p, u);
  const cellId = gridCellId(p, u);
  const key = `${p}:${u}`;

  appendLogMessage(`[Lurk] Initializing active container: ${username} on ${platform.toUpperCase()}`);

  const sidebarTabsContainer = document.getElementById('active-lurk-tabs');
  sidebarTabsContainer.querySelector('.no-active-lurks')?.remove();

  ensureMultiLurkButton();

  const gridContainer = document.getElementById('multi-lurk-grid');
  let cell = document.getElementById(cellId);
  if (!cell) {
    if (!state.currentConfig.disabledAutoQuality) state.currentConfig.disabledAutoQuality = {};
    const isQualityDisabled = state.currentConfig.disabledAutoQuality[key] === true;

    cell = document.createElement('div');
    cell.id = cellId;
    cell.className = `stream-grid-cell ${p}-cell`;
    cell.dataset.platform = p;
    cell.dataset.username = username;
    cell.dataset.autoQualityDisabled = isQualityDisabled ? 'true' : 'false';
    cell.innerHTML = buildCellHTML(platform, username, isQualityDisabled);
    // The webview is created separately (src/stream-webview.js) so the
    // username never reaches its attributes as markup.
    cell.querySelector('.stream-cell-webview-container')
      .appendChild(createStreamWebview(platform, username, statusFor(platform, username)));

    bindCellActions(cell, platform, username);
    gridContainer.appendChild(cell);
  }

  // CSS.escape: the id embeds the username, and a quote in it would otherwise
  // throw here and leave the stream without a sidebar tab.
  if (!document.querySelector(`[data-tab="${CSS.escape(tabId)}"]`)) {
    sidebarTabsContainer.appendChild(buildSidebarTabButton(platform, username, tabId, cellId));
  }

  updateGridLayout();
  updateGlobalGhostButtonState();

  // Opening a stream never changes the active view. Auto-jumping to the
  // Multi-Lurk grid (or any tab) is disruptive when the user is watching a
  // stream full-screen or batch-opening streams from the monitor panel — the
  // new tab/cell is created in the background and the user navigates to it when
  // they choose.

  if (sync) syncActiveTabs();
}

// Puts a cell in the state that goes with an open pop-out window, or back in its
// own. Called when the window is opened, when main says it was closed, and for
// every window still open when the dashboard has been loaded again.
export function setCellPoppedOut(platform, username, on) {
  const cell = document.getElementById(gridCellId(platform, username));
  if (!cell) return;

  const btn = cell.querySelector('.popout-btn');
  if (btn) {
    btn.classList.toggle('active', on);
    btn.title = on
      ? 'Pop-out window open (click to re-focus it)'
      : 'Pop out into a floating Picture-in-Picture window';
  }

  if (on) {
    cell.dataset.poppedOut = 'true';
    // Hide the in-grid copy so the same stream isn't drawn twice.
    // Mark it as auto-ghosted so we only resume it (not a manually-ghosted cell)
    // when the pop-out window closes.
    if (cell.dataset.ghostMode !== 'true') {
      cell.dataset.autoGhostedByPopout = 'true';
      cell.querySelector('.ghost-mode-btn')?.click();
    }
  } else {
    delete cell.dataset.poppedOut;
    // Show the video again if we hid it when this cell was popped out
    // (leave it alone if the user had ghosted it manually).
    if (cell.dataset.autoGhostedByPopout === 'true') {
      delete cell.dataset.autoGhostedByPopout;
      if (cell.dataset.ghostMode === 'true') cell.querySelector('.ghost-mode-btn')?.click();
    }
    // The grid copy is the stream again. If recovery stood down while the
    // pop-out was open, a dead copy would otherwise sit blank for good while
    // main keeps crediting it; give it a fresh round, and the normal close.
    cellLife.get(cell)?.restartRecovery?.();
  }
}

// sync: false, as for createStreamTab: the dashboard's boot applies stream
// events that land before its restore without telling main a partial list.
export function removeStreamTab(platform, username, { sync = true } = {}) {
  const tabId = streamTabId(platform, username);
  const cellId = gridCellId(platform, username);

  appendLogMessage(`[Lurk] Terminating active container: ${username} on ${platform.toUpperCase()}`);

  // Read before the button goes: only closing the stream the user is looking
  // at should move them. Main closes streams on its own (offline, preempted),
  // and that must not drag someone out of Settings or the Calendar.
  const tabBtn = document.querySelector(`[data-tab="${CSS.escape(tabId)}"]`);
  const wasActive = !!tabBtn?.classList.contains('active');
  tabBtn?.remove();

  const cell = document.getElementById(cellId);
  if (cell) {
    disposeCell(cell);
    const container = cell.querySelector('.stream-cell-webview-container');
    if (container) webviewResizeObserver.unobserve(container);
    cell.remove();
  }

  updateGridLayout();
  updateGlobalGhostButtonState();

  const gridContainer = document.getElementById('multi-lurk-grid');
  const cellsCount = gridContainer ? gridContainer.querySelectorAll('.stream-grid-cell').length : 0;

  if (cellsCount === 0) {
    const sidebarTabsContainer = document.getElementById('active-lurk-tabs');
    if (sidebarTabsContainer) {
      document.getElementById('multi-lurk-tab-btn')?.remove();
      sidebarTabsContainer.innerHTML = `<div class="no-active-lurks">No active streams open</div>`;
    }

    const currentActiveTab = document.querySelector('.tab-content.active');
    if (currentActiveTab?.id === 'tab-multi-lurk') switchTab('dashboard');
  } else if (wasActive) {
    switchTab('multi-lurk');
  }

  if (sync) syncActiveTabs();
}

// Main's scan found another broadcast on the channel of an open cell whose page
// stays with the old one (YouTube, see main/scan-planner.js). The page may have
// moved on already, when the playback watch or the user loaded it again after
// the old broadcast ended: then it is left alone. A user at work in another page
// of the cell, or who has stopped the player and is still there, keeps it until
// they have left (life.look asks again then). No answer, or any other answer,
// and it is loaded.
export async function refreshStreamTab(platform, username, videoId) {
  const cell = document.getElementById(gridCellId(platform, username));
  if (!cell) return;
  const webview = cell.querySelector('webview');
  if (videoId && guestReady(cell, webview)) {
    let on = '';
    try {
      on = await withTimeout(webview.executeJavaScript(playingVideoScript), PROBE_TIMEOUT_MS);
    } catch { /* hung, or gone while it was being asked */ }
    if (on === videoId) {
      if (cellLife.has(cell)) cellLife.get(cell).dueBroadcast = null;
      appendLogMessage(`[Lurk] ${username} (${platform.toUpperCase()}) is already on that broadcast.`);
      return;
    }
  }
  const sample = await probePlayer(cell, webview);
  const life = cellLife.get(cell);
  if (life?.usersPage?.(sample)) {
    if (life.dueBroadcast === null) appendLogMessage(`[Lurk] You are using the page of ${username} (${platform.toUpperCase()}). The broadcast is loaded once you have left it.`);
    life.dueBroadcast = videoId || '';
    return;
  }
  // Nothing left to load when the cell was closed in the meantime: its life went
  // with it.
  life?.loadChannel?.();
}

// The default quality may have changed: hands it to the page of every open
// stream that was given another one. A page that already has it is not called,
// so a hand-picked quality survives a save that changed something else. One
// whose auto quality is off gets it too, and does nothing with it until that is
// on again.
//
// No guestReady here: it also says no from dom-ready, where the page got the
// old quality, until the page has finished loading. Electron holds a call into
// a loading page until then, and a dead page is given the current quality by
// the load that brings it back.
export function applyDefaultQuality() {
  const quality = defaultQuality();
  let count = 0;
  document.querySelectorAll('#multi-lurk-grid .stream-grid-cell').forEach(cell => {
    const life = cellLife.get(cell);
    if (!life || life.quality === null || life.quality === quality || cell.dataset.crashed === 'true') return;
    life.quality = quality;
    if (cell.dataset.autoQualityDisabled !== 'true') count++;
    try {
      cell.querySelector('webview').executeJavaScript(setQualityScript(quality)).catch(() => { /* page navigating */ });
    } catch (err) { /* being re-attached; dom-ready gives it */ }
  });
  if (count) appendLogMessage(`[Quality] Default quality is now ${quality === 'source' ? 'Source' : quality}. Switching ${count} open stream${count === 1 ? '' : 's'} to it.`);
}

// Reload every open stream webview. Main asks for it whenever the loaded
// extensions change: a new one only injects its content scripts on a load, and
// what a removed one injected stays in a page until it reloads.
export function reloadAllStreamContainers() {
  const cells = document.querySelectorAll('#multi-lurk-grid .stream-grid-cell');
  cells.forEach(cell => cellLife.get(cell)?.loadAgain());
  if (cells.length) {
    appendLogMessage(`[Extensions] Reloaded ${cells.length} open stream container(s) to apply the extension change.`);
  }
}

// ── Playback watch ──

// What the player in `cell` is doing, or null when the page cannot say: still
// loading, crashed, hung, or gone while it was being asked.
async function probePlayer(cell, webview) {
  if (probing.has(webview) || !guestReady(cell, webview)) return null;
  try {
    const call = webview.executeJavaScript(playbackProbeScript);
    holdWhilePending(webview, call, probing);
    const sample = await withTimeout(call, PROBE_TIMEOUT_MS);
    return Array.isArray(sample?.videos) ? sample : null;
  } catch {
    return null;
  }
}

// Main stops crediting a cell that has not been playing for a while (see
// main/playback-credit.js).
function sendPlaybackReports(reports) {
  const known = reports.filter(Boolean);
  if (!known.length) return;
  Promise.resolve(window.api.reportPlayback(known)).catch(err => console.error('Failed to report playback:', err));
}

// One look at every open cell, all at once so a page that does not answer holds
// up nobody else for more than the timeout.
export async function pollPlayback() {
  const cells = Array.from(document.querySelectorAll('#multi-lurk-grid .stream-grid-cell'));
  sendPlaybackReports(await Promise.all(cells.map(async (cell) => {
    const webview = cell.querySelector('webview');
    if (!webview) return null;
    const sample = await probePlayer(cell, webview);
    // Closed while the page was being asked.
    if (!cell.isConnected) return null;
    try {
      return cellLife.get(cell)?.look(sample);
    } catch (err) {
      // One cell's trouble must not cost the others their report.
      console.error(`Playback check failed for ${cell.dataset.username}:`, err?.message || err);
      return null;
    }
  })));
}

// A ghosted Kick cell goes on decoding its video in the tray, where an ordinary
// one stops: Chromium does not tell a page that was already hidden by CSS that
// the window went away too, so ghosting cost more than it saved. Showing and
// hiding it once more, with nobody there to see it, tells it (measured: 60
// frames a second before, none after). Reading the computed style in between is
// what makes each step count.
//
// Never a player that may have been muted from its start, or is not known yet:
// Chromium takes the same news as a reason to stop that one altogether (see
// keepMutedPlayingScript), and a stream that plays matters more than the CPU.
// Twitch stops decoding by itself.
function hideGhostedCellsAgain() {
  document.querySelectorAll('#multi-lurk-grid .stream-grid-cell[data-ghost-mode="true"][data-platform="kick"]').forEach(cell => {
    const webview = cell.querySelector('webview');
    if (!webview || cellLife.get(cell)?.stopsUnseen !== false) return;
    webview.style.setProperty('visibility', 'visible', 'important');
    void webview.offsetWidth;
    void getComputedStyle(webview).visibility;
    webview.style.removeProperty('visibility');
    void webview.offsetWidth;
    void getComputedStyle(webview).visibility;
  });
}

export function startPlaybackWatch() {
  setInterval(() => {
    pollPlayback().catch(err => console.error('Error in the playback watch:', err?.message || err));
  }, PLAYBACK_POLL_MS);
  document.addEventListener('visibilitychange', () => { if (windowHidden()) hideGhostedCellsAgain(); });
}

export function closeAllStreamTabs({ sync = true } = {}) {
  document.querySelectorAll('#multi-lurk-grid .stream-grid-cell').forEach(cell => {
    removeStreamTab(cell.dataset.platform, cell.dataset.username, { sync });
  });
}
