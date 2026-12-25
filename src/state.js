// Shared mutable renderer state + small platform helpers.
// Importing modules read/write these via the exported `state` object so
// every module sees the same data without circular-import pitfalls.

export const PLATFORMS = ['twitch', 'kick', 'youtube', 'rumble'];

export const state = {
  currentConfig: null,
  currentStatuses: [],
  activeContainers: [],
  followsCache: { twitch: [], kick: [] },
  activeFollowsTab: 'twitch',
  platformSchedules: [],
  draggedItem: null,
};

// The monitored list, minus any entry the dashboard cannot render. Main
// normalizes config.streamers on load, import and save, so this only matters
// for a bad entry that reached the renderer some other way; one used to throw
// out of every render and out of startup. Same objects, same order.
export function monitoredStreamers(cfg = state.currentConfig) {
  const list = Array.isArray(cfg?.streamers) ? cfg.streamers : [];
  return list.filter(s => s && typeof s === 'object'
    && typeof s.platform === 'string' && typeof s.username === 'string');
}

// Which channel an entry of the monitored list, or a scan result, is about.
export function streamKeyOf(s) {
  return `${s.platform.toLowerCase()}:${s.username.toLowerCase()}`;
}

// The last scan's results that are about the monitored list as it is now: a
// channel removed, imported away or switched off since then is left out.
// state.currentStatuses has more: an open cell of a removed channel still reads
// its viewers, uptime and address there, and every scan covers it.
export function visibleStatuses() {
  const monitored = new Set(monitoredStreamers().map(streamKeyOf));
  return state.currentStatuses.filter(s => isPlatformEnabled(s.platform) && monitored.has(streamKeyOf(s)));
}

export function isPlatformEnabled(platform) {
  const cfg = state.currentConfig;
  if (!cfg) return true;
  return cfg[`${platform.toLowerCase()}Enabled`] !== false;
}

// Only the four known platforms get a colour var. The platform string comes
// from config (import-config merges arbitrary files) and lands inside style
// attributes and cssText, so an unknown value must never be echoed back.
export function platformColorVar(platform) {
  const p = String(platform ?? '').toLowerCase();
  return PLATFORMS.includes(p) ? `var(--${p}-color)` : 'var(--text-muted)';
}

// Always returns a number or a number plus a K/M suffix: viewer counts come
// off the network and are interpolated into HTML templates unescaped.
export function formatViewerCount(count) {
  const n = Number(count) || 0;
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return n;
}

// Escape a value for an HTML text node or a quoted attribute. Every string
// from config, localStorage or the network goes through this (or through
// textContent / DOM properties) before it reaches innerHTML; the guard in
// test/renderer-html-guard.test.js enforces it. Quotes matter as much as
// angle brackets: a bare " breaks out of title="..." or src="...".
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => HTML_ESCAPES[c]);
}

// Hosts a URL may point at before it is used as an <img>/<webview> src or
// handed to a clip/download IPC. A match is the host itself or a subdomain.
export const TWITCH_PAGE_HOSTS = ['twitch.tv'];
export const TWITCH_MEDIA_HOSTS = ['twitch.tv', 'jtvnw.net', 'twitchcdn.net'];
// Clip video files (videoQualities[].sourceURL, handed to download-clip).
// Twitch serves current clips from this one CloudFront distribution; it is
// named exactly because anyone can host on bare cloudfront.net. Kept apart
// from TWITCH_MEDIA_HOSTS, which the CSP's img-src mirrors for thumbnails.
// main/clip-download.js holds the same list.
export const TWITCH_CLIP_FILE_HOSTS = [...TWITCH_MEDIA_HOSTS, 'd1ndex63qxojbr.cloudfront.net'];
export const STREAM_HOSTS = ['twitch.tv', 'kick.com', 'youtube.com', 'rumble.com'];

// Returns the normalized URL when it is https: on one of `allowedHosts`, else
// ''. Callers treat '' as "do not load". Credentials in the URL are refused
// so a user:pass@ prefix can't dress up a lookalike host.
export function safeHttpsUrl(value, allowedHosts) {
  if (typeof value !== 'string' || !value) return '';
  let url;
  try { url = new URL(value); } catch { return ''; }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  const host = url.hostname.toLowerCase();
  const ok = allowedHosts.some(h => host === h || host.endsWith(`.${h}`));
  return ok ? url.href : '';
}

// Compact human-readable duration from minutes ("45m", "2h 13m").
// Shared by the Lurk Stats panel and the grid cell headers.
export function fmtDuration(totalMinutes) {
  const mins = Math.round(totalMinutes || 0);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// Reusable platform badge SVGs.
const PLATFORM_SVG = {
  twitch: `<svg class="badge-logo" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z"/></svg>`,
  kick: `<svg class="badge-logo" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M19 0h-5v5h-5v5H4v14h10v-5h5V0zM12 12H9v-2h3v2zm5-5h-3v5h-2V7H9V5h3v2h2v5h3V7z"/></svg>`,
  youtube: `<svg class="badge-logo" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M23.498 6.163a3.003 3.003 0 0 0-2.11-2.108C19.516 3.5 12 3.5 12 3.5s-7.516 0-9.388.555A3.002 3.002 0 0 0 .502 6.163C0 8.07 0 12 0 12s0 3.93.502 5.837a3.003 3.003 0 0 0 2.11 2.108C4.484 20.5 12 20.5 12 20.5s7.516 0 9.388-.555a3.003 3.003 0 0 0 2.11-2.108C24 15.93 24 12 24 12s0-3.93-.502-5.837zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>`,
  rumble: `<svg class="badge-logo" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M12 0a12 12 0 1 0 12 12A12.013 12.013 0 0 0 12 0zm5.176 13.916a2.766 2.766 0 0 1-2.316.643c-.482-.093-2.025-.561-3.69-.974l-2.023 3.947a.384.384 0 0 1-.68 0L7.02 14.77a.384.384 0 0 1 0-.34l2.128-4.156a6.837 6.837 0 0 1-1.391-2.327.384.384 0 0 1 .494-.482l8.473 2.782a2.766 2.766 0 0 1 1.776 2.502 2.76 2.76 0 0 1-1.324 1.171z"/></svg>`,
};

// Own-property lookup only, so a stored platform like "constructor" can't
// pull a non-SVG value off the prototype chain into the markup.
export function getPlatformSVG(platform) {
  const key = String(platform ?? '').toLowerCase();
  return Object.hasOwn(PLATFORM_SVG, key) ? PLATFORM_SVG[key] : '';
}

// The ids a lurked stream's sidebar tab and grid cell carry. Both end in the
// same `${platform}-${username}` suffix, and usernames may contain '-' (Kick
// slugs, YouTube handles), so a tab id is mapped to its cell by slicing off the
// prefix, never by splitting on '-'.
export function streamTabId(platform, username) {
  return `stream-${String(platform).toLowerCase()}-${String(username).toLowerCase()}`;
}

export function gridCellId(platform, username) {
  return `grid-cell-${String(platform).toLowerCase()}-${String(username).toLowerCase()}`;
}

export function gridCellIdForTab(tabId) {
  const s = String(tabId ?? '');
  return s.startsWith('stream-') ? `grid-cell-${s.slice('stream-'.length)}` : '';
}

export function streamUrl(platform, username, status) {
  const u = username.toLowerCase();
  switch (platform.toLowerCase()) {
    case 'twitch': return `https://www.twitch.tv/${u}`;
    // Kick's URL name can differ from the name it shows (main/kick-scan.js).
    case 'kick': return status?.resolvedUrl || `https://kick.com/${u}`;
    case 'youtube': return `https://www.youtube.com/${u.startsWith('@') ? u : '@' + u}/live`;
    case 'rumble': return status?.resolvedUrl || `https://rumble.com/c/${u}`;
    default: return '';
  }
}

// Activity log writer (used everywhere). Console host element is grabbed lazily
// so this module doesn't require DOM to exist at import time.
const MAX_CONSOLE_LINES = 300;
let consoleLogs = null;
function getConsoleLogs() {
  if (!consoleLogs) consoleLogs = document.getElementById('console-logs');
  return consoleLogs;
}

export function appendLogMessage(message) {
  const host = getConsoleLogs();
  if (!host) return;

  const line = document.createElement('div');
  line.textContent = message;

  if (message.includes('[Lurk]') || message.includes('online') || message.includes('LIVE')) {
    line.style.color = '#53FC18';
  } else if (message.includes('[ERROR]') || message.includes('failed') || message.includes('Error')) {
    line.style.color = '#ef4444';
  } else if (message.includes('[Extensions]') || message.includes('Loaded')) {
    line.style.color = '#e9d5ff';
  }

  host.appendChild(line);

  // Trim old lines. The console streams for as long as the app is open, so
  // without a cap the DOM grows unbounded and eventually OOMs the renderer
  // (the window goes dark after multi-day uptime). The main process only keeps
  // the last 200 log entries anyway.
  while (host.childElementCount > MAX_CONSOLE_LINES) {
    host.removeChild(host.firstElementChild);
  }

  host.scrollTop = 10000000;
}
