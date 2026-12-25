// The live-status file: who is live as of the last scan, for other programs
// on this PC (a stream overlay, a Stream Deck button, a companion app).
// Tested in test/main-live-status.test.js.
//
// %APPDATA%/stream-lurker/live-status.json (Electron's userData), replaced
// whole after every scan: written to live-status.json.tmp, then renamed over
// the old one, so a reader sees the previous list or the new one, never half
// of one. (The write is not flushed to disk, to keep scans cheap; after a
// power cut the file can come back empty or zeroed, so a reader treats a file
// it can't parse as "no information".) A file watcher sees each update as a
// rename, not a change. Nothing here opens a port or reads the file back, and
// nothing in it is more than the dashboard already shows.
//
// Format, version 1:
//   {
//     "app": "stream-lurker",
//     "version": 1,
//     "scannedAt": "2026-10-19T14:03:11.000Z",
//     "scanIntervalSeconds": 180,
//     "unchecked": [{ "platform": "kick", "username": "someone" }],
//     "live": [
//       { "platform": "twitch", "username": "shroud", "url": "https://www.twitch.tv/shroud",
//         "title": "...", "category": "...", "viewers": 18234,
//         "liveSince": "2026-10-19T12:00:00.000Z", "videoId": "",
//         "unconfirmed": false, "confirmedAt": "2026-10-19T14:03:11.000Z" }
//     ]
//   }
//
// - `live` holds the monitored channels that are live, in the order of the
//   monitored list (the user's priority), each channel once.
// - `confirmedAt`: when a scan last saw the channel live. `unconfirmed:
//   true`: this scan could not check it (a network error, the platform
//   refusing the request), so the entry is the last confirmed one. A failed
//   check is not the stream ending, but a carried entry is dropped once its
//   confirmation is older than twice the interval plus a minute (the limit
//   the app's watch-time credit uses, stream-liveness.js staleAfterMs), or
//   the clock has gone back past it. A scan slowed far beyond the interval
//   can therefore leave a live channel out for one scan. One real answer for
//   the channel in the same scan (it can be listed under two spellings)
//   always wins over a carried entry.
// - `unchecked`: monitored channels this scan could not check and has no
//   carried entry for (not seen live since the app started, or confirmed
//   too long ago), those added while it ran, and those of a platform
//   switched off in the settings, which are not asked at all and never
//   carried. They may or may not be live: a list where everything failed
//   (right after the PC wakes, before the network is back) is not "nobody is
//   live". Each is { platform, username }, in list order.
// - `url` is the channel's page. Use it rather than a link made from the
//   name: a Kick channel's address can differ from its name
//   (UnderGames_Kick is at kick.com/undergames-kick).
// - Every username has passed the same rules the app applies when a channel
//   is added (channelNameProblem), checked whole. A YouTube name may or may
//   not have its leading @. A stored name that fails the rules (one saved by
//   an old version) is left out and logged once.
// - `title` and `category` are the platform's text, capped in length and
//   otherwise untouched: escape them before putting them in HTML.
// - `liveSince` is ISO 8601 in UTC, or "" when the platform gave no usable
//   time. `videoId` is on every entry: the live video's id on YouTube when the
//   scan found one, otherwise "".
// - Read it whole and close it. On Windows a file that is open cannot be
//   replaced; the writer retries for about a second, then skips that update
//   (logged once) and writes the next scan's.
// - When it is current: `scannedAt` is when the scan finished. Scans start
//   every `scanIntervalSeconds` and take a while (longer with a long list: a
//   stalled YouTube check can take 30 s, three at a time), so treat a list
//   older than twice the interval plus five minutes as stale (the app was
//   closed, the PC slept, or scanning stopped). The file stays behind when
//   the app quits, and is not written while the settings file could not be
//   read (that session scans an empty list, which says nothing about who is
//   live).

const fs = require('fs');
const path = require('path');
const { channelNameProblem } = require('./config-boundary');
const { streamerPlatform, streamerName } = require('./config-sanitize');
const { staleAfterMs } = require('./stream-liveness');

const LIVE_STATUS_FILE = 'live-status.json';
const LIVE_STATUS_VERSION = 1;
const MAX_TITLE = 300;
const MAX_CATEGORY = 100;
const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
// A rename refused because a reader has the file open (Windows) is retried
// after these delays, then given up until the next scan.
const RENAME_RETRY_MS = [100, 250, 600];
const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);

// Cut to max UTF-16 units without leaving half an emoji behind: a lone
// surrogate makes strict JSON readers (.NET's, Rust's) refuse the file.
function text(value, max) {
  if (typeof value !== 'string') return '';
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

// Times arrive as ISO 8601 with a zone (Twitch, YouTube) or, from Kick's v1
// API, as "2026-10-19 09:00:17" with none, which is UTC: Date.parse would
// read that as local time and shift it by the PC's offset. Anything else
// ("1", "soon") is not a time Date.parse should guess at.
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const ZONELESS = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;
function isoOrEmpty(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  let t = NaN;
  if (ZONED_ISO.test(v)) {
    t = Date.parse(v);
  } else {
    const m = ZONELESS.exec(v);
    if (m) t = Date.parse(`${m[1]}T${m[2]}Z`);
  }
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

// One channel, however it was typed: platform and lowercased name, and a
// YouTube handle with or without its @ (the app lets both be added).
function channelKey(platform, username) {
  const p = String(platform || '').trim().toLowerCase();
  let u = String(username || '').trim().toLowerCase();
  if (p === 'youtube' && u.startsWith('@')) u = u.slice(1);
  return `${p}:${u}`;
}

// The channel's page. Kick's comes from the scan, which has found the address
// even where it is not the name (kick-scan.js); only ever a page on kick.com.
const KICK_PAGE = /^https:\/\/kick\.com\/[A-Za-z0-9_-]+$/;
function channelPage(platform, username, resolvedUrl) {
  const name = encodeURIComponent(username.replace(/^@/, '').toLowerCase());
  switch (platform) {
    case 'twitch': return `https://www.twitch.tv/${name}`;
    case 'kick': return typeof resolvedUrl === 'string' && KICK_PAGE.test(resolvedUrl) ? resolvedUrl : `https://kick.com/${name}`;
    case 'youtube': return `https://www.youtube.com/@${name}`;
    case 'rumble': return `https://rumble.com/c/${name}`;
    default: return '';
  }
}

// One scan result -> its entry in `live`, or null when it isn't live.
// onDropped(platform, username) hears about a live channel whose name fails
// the app's rules.
function toLiveEntry(result, onDropped = () => {}) {
  if (!result || typeof result !== 'object' || result.isLive !== true) return null;
  const platform = typeof result.platform === 'string' ? result.platform.trim().toLowerCase() : '';
  // Checked whole, never cut first: a cut name would be a different channel.
  const username = typeof result.username === 'string' ? result.username.trim() : '';
  if (channelNameProblem(platform, username) !== null) {
    onDropped(platform, username);
    return null;
  }
  const viewers = Number(result.viewerCount);
  return {
    platform,
    username,
    url: channelPage(platform, username, result.resolvedUrl),
    title: text(result.title, MAX_TITLE),
    category: text(result.category, MAX_CATEGORY),
    viewers: Number.isFinite(viewers) && viewers > 0 ? Math.floor(viewers) : 0,
    liveSince: isoOrEmpty(result.liveSince),
    videoId: platform === 'youtube' && typeof result.sessionId === 'string' && YOUTUBE_VIDEO_ID.test(result.sessionId)
      ? result.sessionId : '',
    unconfirmed: false,
  };
}

function failedCheck(result) {
  return !!result && typeof result === 'object' && typeof result.error === 'string' && result.error !== '';
}

// A platform switched off in the settings: the scan answers "offline" for its
// channels without asking (`skipped`), which is no answer about them. One
// switched off while the scan ran counts too: `isOff(platform)` goes by the
// settings as they are now.
function notAsked(result, isOff) {
  return result.skipped === true || isOff(String(result.platform || '').trim().toLowerCase()) === true;
}

// The file's contents. `streamers` is config.streamers (order and
// membership); `previous` maps channelKey -> entry from the last file, for
// channels this scan could not check.
function buildLiveStatus({ results, streamers, scannedAt, intervalMs, previous = new Map(), onDropped, isOff = () => false }) {
  const at = Number.isFinite(scannedAt) ? scannedAt : Date.now();
  const atIso = new Date(at).toISOString();
  const rank = new Map();
  (Array.isArray(streamers) ? streamers : []).forEach((s, i) => {
    const key = channelKey(streamerPlatform(s), streamerName(s));
    if (!rank.has(key)) rank.set(key, i);
  });
  const picked = new Map();     // channelKey -> { entry, r }
  const answered = new Set();   // channels this scan checked, live or not
  const unanswered = [];        // channels a failed or skipped check covered, or none
  for (const result of Array.isArray(results) ? results : []) {
    if (!result || typeof result !== 'object') continue;
    if (notAsked(result, isOff) || failedCheck(result)) { unanswered.push({ key: channelKey(result.platform, result.username), result }); continue; }
    answered.add(channelKey(result.platform, result.username));
    const entry = toLiveEntry(result, onDropped);
    if (!entry) continue;
    const key = channelKey(entry.platform, entry.username);
    const r = rank.get(key);
    // Only monitored channels (a result for one removed mid-scan is not
    // shown), each once: the first answer for it.
    if (r === undefined || picked.has(key)) continue;
    picked.set(key, { entry: { ...entry, confirmedAt: atIso }, r });
  }
  // The list can have changed while the scan ran (a channel added, a backup
  // imported): one the scan knew nothing of is no more offline than one it could
  // not reach. Those it did reach are passed over below.
  for (const s of Array.isArray(streamers) ? streamers : []) {
    const result = { platform: streamerPlatform(s), username: streamerName(s) };
    unanswered.push({ key: channelKey(result.platform, result.username), result });
  }
  // Then the channels no check reached: their last confirmed entry, until
  // that is too old to stand for a stream that is still on (or the clock
  // went back past it). Without a valid interval nothing is carried, and
  // nothing is for a platform the user has just switched off.
  const limitMs = Number.isFinite(intervalMs) && intervalMs > 0 ? staleAfterMs(intervalMs) : 0;
  const unchecked = new Map();   // channelKey -> { result, r }
  for (const { key, result } of unanswered) {
    const r = rank.get(key);
    if (r === undefined || answered.has(key) || picked.has(key) || unchecked.has(key)) continue;
    const prev = previous.get(key);
    const confirmed = prev ? Date.parse(prev.confirmedAt) : NaN;
    const age = at - confirmed;
    if (limitMs && !notAsked(result, isOff) && Number.isFinite(age) && age >= 0 && age <= limitMs) {
      picked.set(key, { entry: { ...prev, unconfirmed: true }, r });
    } else {
      unchecked.set(key, { result, r });
    }
  }
  const live = [...picked.values()].sort((a, b) => a.r - b.r).map(x => x.entry);
  // Names held to the same rules as `live`.
  const uncheckedList = [...unchecked.values()].sort((a, b) => a.r - b.r)
    .map(({ result }) => ({
      platform: typeof result.platform === 'string' ? result.platform.trim().toLowerCase() : '',
      username: typeof result.username === 'string' ? result.username.trim() : '',
    }))
    .filter(c => channelNameProblem(c.platform, c.username) === null);
  const seconds = Number(intervalMs) / 1000;
  return {
    app: 'stream-lurker',
    version: LIVE_STATUS_VERSION,
    scannedAt: atIso,
    scanIntervalSeconds: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0,
    unchecked: uncheckedList,
    live,
  };
}

// Writes the file after a scan. publish() never throws: a full disk or a
// reader holding the file must not stop a scan. It returns true when the file
// was replaced at once. A rename refused because the file is open is retried
// a few times on timers (never blocking the scan); a newer publish cancels
// those. The first update that is finally given up is logged, then nothing
// until one works again, which is logged once too, so a file that stays
// locked for a day adds two lines, not one per scan. The log line names the
// error code, not the path (it holds the Windows user name).
function createLiveStatusWriter({
  filePath, fs: fsImpl = fs, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout,
  retryDelaysMs = RENAME_RETRY_MS,
}) {
  const tmp = `${filePath}.tmp`;
  const name = path.basename(filePath);
  let failing = false;
  let retry = null;
  let previous = new Map();
  const warned = new Set();

  const gaveUp = (e) => {
    try { fsImpl.unlinkSync(tmp); } catch (e2) { /* never written */ }
    if (!failing) {
      failing = true;
      log(`[Live status] Could not update ${name} (${(e && e.code) || 'error'}). Trying again after every scan.`);
    }
  };
  const worked = () => {
    if (failing) {
      failing = false;
      log(`[Live status] ${name} is being updated again.`);
    }
  };
  const rename = (attempt) => {
    try {
      fsImpl.renameSync(tmp, filePath);
    } catch (e) {
      if (RETRYABLE.has(e && e.code) && attempt < retryDelaysMs.length) {
        retry = setTimer(() => { retry = null; rename(attempt + 1); }, retryDelaysMs[attempt]);
      } else {
        gaveUp(e);
      }
      return false;
    }
    worked();
    return true;
  };
  const onDropped = (platform, username) => {
    const key = channelKey(platform, username);
    if (warned.has(key)) return;
    warned.add(key);
    log(`[Live status] ${platform || 'unknown platform'} channel "${username}" is live but its name is not one the app accepts any more, so ${name} leaves it out. Remove it under Streamers and add the channel again by its correct name.`);
  };
  // A .tmp left by a quit in the middle of a retry would otherwise wait for
  // the next scan.
  try { fsImpl.unlinkSync(tmp); } catch (e) { /* none */ }

  return {
    publish(input) {
      if (retry) { clearTimer(retry); retry = null; }
      try {
        const status = buildLiveStatus({ ...input, previous, onDropped });
        previous = new Map(status.live.map(e => [channelKey(e.platform, e.username), e]));
        fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
        fsImpl.writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`, 'utf8');
      } catch (e) {
        gaveUp(e);
        return false;
      }
      return rename(0);
    },
  };
}

module.exports = {
  LIVE_STATUS_FILE,
  LIVE_STATUS_VERSION,
  RENAME_RETRY_MS,
  text,
  isoOrEmpty,
  channelKey,
  toLiveEntry,
  buildLiveStatus,
  createLiveStatusWriter,
};
