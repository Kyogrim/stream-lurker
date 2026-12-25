// Reads a YouTube channel's /live page (keyless: it is the watch page of the
// channel's running or next broadcast, or the channel's own page when there is
// neither). Tested against page fixtures in test/main-youtube-live.test.js.
//
// The session identity must hold still for the whole broadcast, because the
// scanner keys its go-live alert and auto-open dedupe on it. It used to be the
// scan time, so every scan re-alerted, reopened a cell the user had closed and
// counted a new session.

// The request for that page, for the scan and the calendar sync alike. SOCS is
// YouTube's cookie-consent answer, and CAE= is "Reject all". Without one, a
// request from the EU or the UK is answered with Google's consent page (HTTP
// 200, nothing about the channel on it), and every channel read as offline.
// credentials 'omit' because the consent page stores a SOCS of its own, and a
// stored cookie wins over this header; it also keeps these requests anonymous.
function youtubePageRequest(userAgent) {
  return {
    credentials: 'omit',
    headers: { 'User-Agent': userAgent, 'Accept-Language': 'en-US,en;q=0.9', Cookie: 'SOCS=CAE=' },
  };
}

// Why a page that answered 200 says nothing about the channel, or ''. Every
// channel and watch page embeds one of these two objects; the consent page and
// YouTube's error pages have neither. Read as "not live", such a page is a
// false offline: no alert, no auto-open, and open cells are closed.
function youtubePageProblem(html) {
  const page = typeof html === 'string' ? html : '';
  if (/ytInitialData|ytInitialPlayerResponse/.test(page)) return '';
  return page.includes('consent.youtube.com') ? 'YouTube sent its cookie consent page' : 'not a YouTube channel page';
}

// The player's own word on the broadcast the page is about. Absent when
// YouTube withholds the player data (LOGIN_REQUIRED on addresses it suspects,
// VPNs mostly); the canonical link and these markers then decide.
const IS_LIVE_NOW = /"liveBroadcastDetails":\{[^}]*"isLiveNow":(true|false)/;

// Any of these on the page means the canonical /watch link is a scheduled or
// ended broadcast, not a live one.
const NOT_LIVE_MARKERS = [
  'upcomingEventData',
  'scheduledStartTime',
  'liveStreamOfflineSlateRenderer',
  'offlineSlate',
  'LIVE_STREAM_OFFLINE',
  'isUpcoming',
];

// Video ids use - and _ as well as word characters.
const VIDEO_ID = /[?&]v=([\w-]{11})/;
// Anchored on liveBroadcastDetails: the 1 MB page embeds other objects that
// carry their own startTimestamp.
const BROADCAST_START = /"liveBroadcastDetails":\{[^}]*"startTimestamp":"([^"]+)"/;
// The number behind "5,747 watching now". The page's first "viewCount" is
// videoDetails', every view the video ever had: a 24/7 stream with a dozen
// people watching showed as millions. Never fall back to it.
const WATCHING_NOW = /"videoViewCountRenderer":\{[^]{0,2000}?"originalViewCount":"(\d+)"/;

// How far past "videoDetails": the title may be. It is the object's second
// key; the bound keeps a page whose videoDetails has no title from picking up
// some later, unrelated "title".
const VIDEO_DETAILS_WINDOW = 4000;

// The video title from a watch or /live page, decoded from its JSON string
// (& is "&", \" is a quote). The old pattern stopped at the first
// escaped quote and at the first "}" in the title, and showed escapes
// literally. The decoded text can hold < and >: it is plain text, and every
// place that shows it must treat it so. `fallback` when there is none.
function extractYtVideoTitle(html, fallback) {
  const page = typeof html === 'string' ? html : '';
  const at = page.indexOf('"videoDetails":');
  if (at < 0) return fallback;
  const m = page.slice(at, at + VIDEO_DETAILS_WINDOW).match(/"title":("(?:[^"\\]|\\.)*")/);
  if (!m) return fallback;
  try {
    const title = JSON.parse(m[1]);
    return typeof title === 'string' && title.trim() ? title : fallback;
  } catch (e) {
    return fallback;
  }
}

// Returns { isLive: false }, { isLive: false, error } for a page that says
// nothing about the channel (the scanner must not read that as offline), or
// { isLive: true, title, viewerCount, liveSince, sessionId }. viewerCount is 0
// when the page has none. liveSince is the broadcast's real start as ISO text,
// or '' when the page does not say (the dashboard then shows no uptime rather
// than a wrong one). sessionId is the video id, stable for the broadcast and
// new when a 24/7 channel restarts it.
function parseYoutubeLivePage(html) {
  const page = typeof html === 'string' ? html : '';
  const problem = youtubePageProblem(page);
  if (problem) return { isLive: false, error: problem };

  const canonicalMatch = page.match(/<link rel="canonical" href="([^"]+)"/);
  const canonicalUrl = canonicalMatch ? canonicalMatch[1] : '';
  const liveNow = page.match(IS_LIVE_NOW);
  const isLive = liveNow
    ? liveNow[1] === 'true'
    : canonicalUrl.includes('/watch?v=') && !NOT_LIVE_MARKERS.some(m => page.includes(m));
  if (!isLive) return { isLive: false };

  const title = extractYtVideoTitle(page, 'YouTube Live Stream');

  const watching = page.match(WATCHING_NOW);
  const viewerCount = watching ? parseInt(watching[1], 10) || 0 : 0;

  let liveSince = '';
  const startMatch = page.match(BROADCAST_START);
  if (startMatch) {
    const t = Date.parse(startMatch[1]);
    if (Number.isFinite(t)) liveSince = new Date(t).toISOString();
  }

  const idMatch = canonicalUrl.match(VIDEO_ID);
  return { isLive: true, title, viewerCount, liveSince, sessionId: idMatch ? idMatch[1] : '' };
}

module.exports = { youtubePageRequest, youtubePageProblem, parseYoutubeLivePage, extractYtVideoTitle };
