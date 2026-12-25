// The Chrome identity the embedded browser presents. Tested in
// test/main-ua-spoof.test.js.
//
// The version is floor(engine, MIN_CHROME_MAJOR): it can raise an engine
// that platform login gates consider too old, and never lowers one. A
// hard-coded number fell behind the real engine after the Electron upgrade
// (Chrome 152 claiming to be 137), and a UA or client hint older than the JS
// engine behind it is exactly the mismatch bot detection flags as "browser not
// supported".
//
// Three places must agree: (1) the UA string, (2) the Sec-CH-UA request
// headers, and (3) navigator.userAgentData in src/twitch-preload.js, which
// derives its version from the UA string. The UA keeps Chrome's reduced
// MAJOR.0.0.0 form; a full build number there would itself look non-Chrome.
//
// session.setUserAgent does not reach all of (1): a cross-site frame (an ad, an
// embedded check) and a page's shared and service workers read
// app.userAgentFallback instead, so main.js sets both. Without it they report
// the raw Electron string, app name and exact build included.
//
// YouTube cells and pop-outs are the exception: they say who they are. See
// cellUserAgent.
//
// Known limit: a cross-site frame inside one shows two identities. Its document
// is requested with the cell's UA, app token included, while its scripts and
// its own requests read app.userAgentFallback, which is plain Chrome. There is
// one fallback for the whole app, so the token cannot go in it without naming
// the app in Twitch's and Kick's frames too. Playback was not affected.

const MIN_CHROME_MAJOR = 137;

function spoofedChromeVersion(realChromeVersion, floor = MIN_CHROME_MAJOR) {
  const real = parseInt(realChromeVersion, 10);
  const major = String(Math.max(Number.isFinite(real) ? real : 0, floor));
  return { major, full: `${major}.0.0.0` };
}

// Electron's UA minus the app and Electron tokens, with the spoofed version.
function normalizeUserAgent(rawUA, fullVersion) {
  return String(rawUA || '')
    .replace(/stream-lurker\/\S+/i, '')
    .replace(/Electron\/\S+/i, '')
    .replace(/Chrome\/[\d.]+/i, `Chrome/${fullVersion}`)
    .replace(/\s+/g, ' ')
    .trim();
}

// The token a YouTube cell adds to its UA, and what applyClientHints looks for.
const APP_TOKEN = 'StreamLurker/';

// YouTube holds a browser that says it is plain Chrome to an integrity check
// that an embedded page does not pass: the player stopped 52-60 s in, every
// time ('ump.spsrejectfailure'), and kept playing with the app named in the UA.
function youtubeCellUserAgent(normalizedUA, appVersion) {
  return `${normalizedUA} ${APP_TOKEN}${appVersion}`;
}

// The Google hosts are the consent and sign-in pages a YouTube cell can sit on:
// a cell moved in the grid re-attaches from its last URL, and keeps the UA it
// attached with when it gets back to YouTube.
const YOUTUBE_CELL_HOST = /(^|\.)youtube(-nocookie)?\.com$|^(accounts|consent)\.google\.com$/i;

// The UA for a stream cell or pop-out that opens on `url`.
function cellUserAgent(url, normalizedUA, appVersion) {
  let host = '';
  try { host = new URL(String(url)).hostname; } catch (e) { /* not a YouTube page */ }
  return YOUTUBE_CELL_HOST.test(host) ? youtubeCellUserAgent(normalizedUA, appVersion) : normalizedUA;
}

function osPlatformName(platform) {
  return platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : 'Windows';
}

function setHeader(headers, name, value) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
  headers[name] = value;
}

function getHeader(headers, name) {
  const lower = name.toLowerCase();
  const key = Object.keys(headers).find(k => k.toLowerCase() === lower);
  return key === undefined ? undefined : headers[key];
}

function hasHeader(headers, name) {
  return getHeader(headers, name) !== undefined;
}

// Rewrites the client-hint headers of one request in place. The low-entropy
// three are always sent by Chromium. The full-version ones are only sent to a
// site that asked for them (Accept-CH), and would otherwise carry the real
// build and Chromium's own brand list; they are rewritten to the same brands,
// with the same full versions the preload's getHighEntropyValues reports.
// A request that names the app keeps Chromium's own hints: claiming to be
// Google Chrome next to that would be two identities in one request.
function applyClientHints(headers, { major, full, platform }) {
  if (String(getHeader(headers, 'user-agent') || '').includes(APP_TOKEN)) return headers;
  setHeader(headers, 'sec-ch-ua', `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not-A.Brand";v="99"`);
  setHeader(headers, 'sec-ch-ua-mobile', '?0');
  setHeader(headers, 'sec-ch-ua-platform', `"${osPlatformName(platform)}"`);
  if (hasHeader(headers, 'sec-ch-ua-full-version-list')) {
    setHeader(headers, 'sec-ch-ua-full-version-list', `"Chromium";v="${full}", "Google Chrome";v="${full}", "Not-A.Brand";v="99.0.0.0"`);
  }
  if (hasHeader(headers, 'sec-ch-ua-full-version')) {
    setHeader(headers, 'sec-ch-ua-full-version', `"${full}"`);
  }
  return headers;
}

module.exports = {
  MIN_CHROME_MAJOR,
  spoofedChromeVersion,
  normalizeUserAgent,
  youtubeCellUserAgent,
  cellUserAgent,
  osPlatformName,
  applyClientHints,
};
