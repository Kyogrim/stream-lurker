// Gate tests for main/youtube-live.js. The fixtures reproduce the parts of a
// real /live page the parser reads: the canonical link, videoDetails (whose
// viewCount is every view the video ever had), the player microformat's
// liveBroadcastDetails, and ytInitialData's "N watching now". Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { youtubePageRequest, youtubePageProblem, parseYoutubeLivePage } = require('../main/youtube-live');

// liveNow null: a page without liveBroadcastDetails.
function livePage({ videoId = 'jfKfPfyJRdk', start = '2026-09-27T06:00:04+00:00', liveNow = true, watching = '5747', extra = '' } = {}) {
  const broadcast = liveNow === null ? '' : `,"liveBroadcastDetails":{"isLiveNow":${liveNow}${start === null ? '' : `,"startTimestamp":"${start}"`}}`;
  const count = watching === null ? '' : `{"videoViewCountRenderer":{"viewCount":{"runs":[{"text":"5,747"},{"text":" watching now"}]},"isLive":true,`
    + `"extraShortViewCount":{"simpleText":"5.7K"},"entityKey":"EgtqZktmUGZ5SlJkayDCASgB","originalViewCount":"${watching}"}}`;
  return `<!DOCTYPE html><html><head><link rel="canonical" href="https://www.youtube.com/watch?v=${videoId}"></head><body>`
    + `<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"${videoId}","title":"lofi hip hop radio","viewCount":"5977321","isLiveContent":true},`
    + `"microformat":{"playerMicroformatRenderer":{"title":{"simpleText":"x"}${broadcast},"viewCount":"5977321"}}${extra}};</script>`
    + `<script>var ytInitialData = {"contents":[${count}]};</script></body></html>`;
}

// The parts of the real page that matter here: HTTP 200, a canonical link of
// its own, and neither of YouTube's two data objects.
const CONSENT_PAGE = '<!doctype html><html><head><base href="https://consent.youtube.com/"><link rel="canonical" href="https://consent.youtube.com/d">'
  + '</head><body><form action="https://consent.youtube.com/save">Before you continue to YouTube</form></body></html>';

test('F12: a live page yields a stable session id and the real start time', () => {
  const first = parseYoutubeLivePage(livePage());
  assert.deepEqual(first, {
    isLive: true,
    title: 'lofi hip hop radio',
    viewerCount: 5747,
    liveSince: '2026-09-27T06:00:04.000Z',
    sessionId: 'jfKfPfyJRdk',
  });
  // Same page an hour later: identical identity (the old code returned the scan time).
  assert.deepEqual(parseYoutubeLivePage(livePage()), first);
});

test('F12: video ids with - and _ are kept whole', () => {
  assert.equal(parseYoutubeLivePage(livePage({ videoId: 'a-B_c-D_e1Z' })).sessionId, 'a-B_c-D_e1Z');
});

test('F12: no start time means no uptime, never the scan time', () => {
  const page = parseYoutubeLivePage(livePage({ start: null }));
  assert.equal(page.isLive, true);
  assert.equal(parseYoutubeLivePage(livePage({ liveNow: null })).liveSince, '');
  assert.equal(page.liveSince, '');
  assert.equal(page.sessionId, 'jfKfPfyJRdk', 'the session is still keyed by the video id');
  assert.equal(parseYoutubeLivePage(livePage({ start: 'not a date' })).liveSince, '');
});

test('F12: only liveBroadcastDetails supplies the start time', () => {
  const html = livePage({ start: null, extra: ',"someOtherObject":{"startTimestamp":"2001-01-01T00:00:00Z"}' });
  assert.equal(parseYoutubeLivePage(html).liveSince, '');
});

// An offline channel's /live address answers with the channel page.
const CHANNEL_PAGE = '<html><head><link rel="canonical" href="https://www.youtube.com/channel/UCSJ4gkVC6NrvII8umztf0Ow"></head>'
  + '<script>var ytInitialData = {"header":{}};</script></html>';

test('offline channels, scheduled and ended broadcasts are a clean offline', () => {
  assert.deepEqual(parseYoutubeLivePage(CHANNEL_PAGE), { isLive: false });
  assert.deepEqual(parseYoutubeLivePage('<html><script>var ytInitialData = {};</script>no canonical</html>'), { isLive: false });
  // The player's own word: a watch page whose broadcast is not on now.
  assert.deepEqual(parseYoutubeLivePage(livePage({ liveNow: false })), { isLive: false });
  // Without it, the markers decide, as before.
  assert.deepEqual(parseYoutubeLivePage(livePage({ liveNow: null, extra: ',"upcomingEventData":{"startTime":"1"}' })), { isLive: false });
  assert.deepEqual(parseYoutubeLivePage(livePage({ liveNow: null, extra: ',"offlineSlate":{}' })), { isLive: false });
});

test('6: a page without the player data still reads live from its canonical link', () => {
  // YouTube withholds it (LOGIN_REQUIRED) on addresses it suspects; requiring
  // it would turn every live channel into an error for those users.
  const page = parseYoutubeLivePage(livePage({ liveNow: null }));
  assert.equal(page.isLive, true);
  assert.equal(page.sessionId, 'jfKfPfyJRdk');
});

test('6: a live broadcast is live whatever else the page mentions', () => {
  // "isUpcoming" on a recommended video says nothing about this one.
  assert.equal(parseYoutubeLivePage(livePage({ extra: ',"sidebar":{"isUpcoming":true}' })).isLive, true);
});

test('6: a page that says nothing about the channel is an error, never an offline', () => {
  assert.deepEqual(parseYoutubeLivePage(CONSENT_PAGE), { isLive: false, error: 'YouTube sent its cookie consent page' });
  for (const html of ['<html>no canonical</html>', '<html><head><link rel="canonical" href="https://www.youtube.com/@lofigirl"></head></html>', '', undefined, null]) {
    assert.deepEqual(parseYoutubeLivePage(html), { isLive: false, error: 'not a YouTube channel page' }, String(html));
  }
  assert.equal(youtubePageProblem(CHANNEL_PAGE), '');
  assert.equal(youtubePageProblem(livePage()), '');
  // A channel page that links to the consent host is still a channel page.
  assert.equal(youtubePageProblem(`${CHANNEL_PAGE}<a href="https://consent.youtube.com/">`), '');
});

test('6: the request answers the consent question itself, with "Reject all", and carries no stored cookie', () => {
  const init = youtubePageRequest('ua/1');
  // A SOCS stored by the consent page beats the header unless cookies are off.
  assert.equal(init.credentials, 'omit');
  assert.equal(init.headers.Cookie, 'SOCS=CAE=');
  assert.equal(init.headers['User-Agent'], 'ua/1');
  assert.match(init.headers['Accept-Language'], /^en-US/);
});

test('7: viewers is the "watching now" number, never the video\'s lifetime views', () => {
  assert.equal(parseYoutubeLivePage(livePage({ watching: '5747' })).viewerCount, 5747);
  assert.equal(parseYoutubeLivePage(livePage({ watching: '0' })).viewerCount, 0);
  // Only videoDetails.viewCount (5977321) on the page: unknown, not that.
  assert.equal(parseYoutubeLivePage(livePage({ watching: null })).viewerCount, 0);
  // Another object's originalViewCount far from the renderer is not it either.
  assert.equal(parseYoutubeLivePage(livePage({ watching: null, extra: `,"videoViewCountRenderer":{"pad":"${'x'.repeat(3000)}"},"x":{"originalViewCount":"9"}` })).viewerCount, 0);
});
