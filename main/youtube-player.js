// Which video an open YouTube page is on. A scan that finds a new broadcast
// asks before it loads the channel's /live address again: a page that has moved
// on by itself (the playback watch, the user) is playing, and a second load
// would stop it and may cost another ad. Tested in
// test/main-youtube-player.test.js.

// How long the page gets to answer. The answer only saves a load.
const ANSWER_MS = 5000;

// The id of the video the page's own player has and is not done with, else ''.
// '' is the safe answer: the page is then loaded as if it had not been asked.
// The same script as playingVideoScript in src/inject.js, which the dashboard
// asks its cells with (main cannot import that one); a test holds the two
// together.
const PLAYING_VIDEO_SCRIPT = `
  (function() {
    // The miniplayer goes on playing while the page shows something else.
    if (!/^\\/(watch$|live\\/|(@|c\\/|channel\\/|user\\/)[^/]+\\/live\\/?$)/.test(location.pathname)) return '';
    const player = document.getElementById('movie_player');
    const video = player && player.querySelector('video');
    // Nothing loaded: a countdown to the broadcast, an error, or a page that
    // came up in the tray and never fetches the stream.
    if (!video || video.readyState < 1 || video.ended) return '';
    if (typeof player.getVideoData !== 'function' || player.getPlayerState() === 0) return '';
    const data = player.getVideoData();
    return (data && data.video_id) || '';
  })();
`;

// Whether the page in `contents` is on that video already. Always settles, and
// never rejects: a page that is loading, crashed, hung or has no such player
// reads as no.
async function pagePlaysVideo(contents, videoId, { timeoutMs = ANSWER_MS } = {}) {
  let timer = null;
  try {
    if (!videoId || contents.isDestroyed() || contents.isCrashed() || contents.isLoadingMainFrame()) return false;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, ''); });
    return await Promise.race([contents.executeJavaScript(PLAYING_VIDEO_SCRIPT), timeout]) === videoId;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { PLAYING_VIDEO_SCRIPT, pagePlaysVideo };
