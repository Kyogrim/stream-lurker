// Turns an updater error into one line a person can act on. Tested in
// test/main-update-error.test.js.
//
// Why: electron-updater puts the whole HTTP exchange in err.message. A plain
// 404 filled the settings panel with 1,800 characters of response headers,
// GitHub's session cookies included, and told the user to check an
// authentication token this app does not have.

const MAX_LENGTH = 200;

function errorText(err) {
  if (err && typeof err.message === 'string') return err.message;
  return err === undefined || err === null ? '' : String(err);
}

// The first line, never the request, headers and stack under it. Release files
// are served from signed URLs, so a query string goes too.
function firstLine(err) {
  const line = errorText(err).split(/[\r\n]|\bHeaders:/).map(s => s.trim()).find(Boolean) || '';
  return line.replace(/(https?:\/\/[^\s"'?]*)\?[^\s"')]*/g, '$1');
}

function clip(text) {
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH - 1)}…` : text;
}

// The updater wraps most failures in an error of its own that keeps the HTTP
// status only in its text ("...: HttpError: 503", "status 403: Forbidden").
function httpStatus(err) {
  const own = Number(err && err.statusCode);
  if (own >= 100) return own;
  const m = /\bHttpError: (\d{3})\b|, status (\d{3})\b/.exec(errorText(err));
  return m ? Number(m[1] || m[2]) : 0;
}

const NOTHING_TO_READ = new Set([
  'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND', 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND', 'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
]);

// One sentence or two for the settings panel, which prefixes it with what
// failed ("Update check failed: ", "Download failed: ").
function describeUpdateError(err) {
  const net = /\bnet::(ERR_[A-Z0-9_]+)/.exec(errorText(err));
  if (net && net[1].startsWith('ERR_CERT_')) {
    return `The secure connection to GitHub could not be verified (${net[1]}). Antivirus or network filtering can cause this.`;
  }
  if (net) return `The connection to GitHub failed (${net[1]}). Check your internet connection and try again.`;
  if (/^Request (timed out|has been aborted)/.test(errorText(err))) {
    return 'GitHub did not answer in time. Check your internet connection and try again.';
  }

  const status = httpStatus(err);
  // Never "you are up to date": a 404 is also what a private repository or a
  // half-published release answers.
  if (status === 404 || (!status && NOTHING_TO_READ.has(err && err.code))) {
    return `GitHub has no update files this app can read right now${status ? ' (error 404)' : ''}. There may still be a newer version, so try again later.`;
  }
  if (status === 403 || status === 429) {
    return `GitHub is turning update requests away for now (error ${status}), usually because there were too many. Try again in a few minutes.`;
  }
  if (status >= 500) return `GitHub is not available right now (error ${status}). Try again later.`;

  // Anything else in the updater's own words: a failed checksum, signature or
  // disk write has to stay readable.
  return clip(firstLine(err)) || 'Unknown error.';
}

// For the activity log, which users paste into bug reports: the same first
// line, with the code that says which failure it was.
function updateErrorLogLine(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  const line = firstLine(err);
  // Node's own messages (ENOENT, EPERM) already start with the code.
  return clip(line.startsWith(code) ? line : `${code}: ${line}`) || 'Unknown error.';
}

module.exports = { describeUpdateError, updateErrorLogLine };
