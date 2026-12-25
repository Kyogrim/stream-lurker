// Gate tests for main/update-error.js: what the settings panel and the activity
// log say when the updater fails. The errors are built by the updater's own
// classes, so a change in their shape shows up here. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createHttpError, HttpError, newError } = require('builder-util-runtime');
const { describeUpdateError, updateErrorLogLine } = require('../main/update-error');

const mainJs = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');

const FEED = 'https://github.com/Kyogrim/stream-lurker/releases.atom';
const headers = {
  server: 'github.com', 'content-type': 'text/html',
  'set-cookie': ['_gh_sess=SECRET-SESSION; path=/; secure; HttpOnly', '_octo=GH1.1.SECRET; domain=github.com', 'logged_in=no; path=/'],
};
// What httpExecutor.js throws for a 404 and for everything else.
const http = (statusCode, statusMessage = '') => createHttpError({ statusCode, statusMessage, headers },
  statusCode === 404
    ? `method: GET url: ${FEED}\n\nPlease double check that your authentication token is correct. Due to security reasons, actual status maybe not reported, but 404.\n`
    : `method: GET url: ${FEED}`);
const wrap = (inner, text, code) => newError(`${text}: ${inner.stack || inner.message}`, code);

function check(err, expected) {
  const said = describeUpdateError(err);
  assert.match(said, expected);
  for (const line of [said, updateErrorLogLine(err)]) {
    assert.ok(line.length > 0 && line.length <= 200, `${line.length} characters: ${line}`);
    assert.doesNotMatch(line, /[\r\n]/);
    assert.doesNotMatch(line, /set-cookie|Headers|SECRET|authentication token|    at /i, line);
  }
  return said;
}

test('the raw errors carry headers and cookies (so the checks below mean something)', () => {
  assert.ok(http(404) instanceof HttpError);
  for (const e of [http(404), http(429), wrap(http(404), 'Cannot find latest.yml', 'X')]) {
    assert.match(e.message, /Headers: [\s\S]*set-cookie[\s\S]*SECRET/);
  }
});

test('audit-56: a 404 says what happened and never that the app is up to date', () => {
  const errors = [
    http(404),
    wrap(http(404), `Cannot find latest.yml in the latest release artifacts (${FEED})`, 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'),
    // Wrapped twice, the way a normal check without prereleases fails.
    wrap(wrap(http(404), 'Unable to find latest version on GitHub, please ensure a production release exists', 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'),
      'Cannot parse releases feed', 'ERR_UPDATER_INVALID_RELEASE_FEED'),
  ];
  for (const e of errors) {
    const said = check(e, /^GitHub has no update files this app can read right now \(error 404\)\./);
    assert.match(said, /may still be a newer version/);
    assert.doesNotMatch(said, /up to date|latest version/i);
  }
  check(newError('No published versions on GitHub', 'ERR_UPDATER_NO_PUBLISHED_VERSIONS'), /^GitHub has no update files this app can read right now\./);
});

test('audit-56: rate limits and outages, thrown bare or wrapped by the updater', () => {
  for (const status of [403, 429]) {
    check(http(status), new RegExp(`^GitHub is turning update requests away for now \\(error ${status}\\)`));
  }
  check(new Error('Cannot download "https://release-assets.githubusercontent.com/x.exe?sig=SECRET&se=1", status 403: Forbidden'), /turning update requests away/);
  for (const status of [500, 502, 503]) {
    check(http(status, 'Oops'), new RegExp(`^GitHub is not available right now \\(error ${status}\\)`));
    check(wrap(http(status), 'Unable to find latest version on GitHub', 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'), new RegExp(`not available right now \\(error ${status}\\)`));
  }
});

test('audit-56: connection failures name the network, not GitHub\'s files', () => {
  check(new Error('net::ERR_INTERNET_DISCONNECTED'), /^The connection to GitHub failed \(ERR_INTERNET_DISCONNECTED\)\. Check your internet connection/);
  check(wrap(new Error('net::ERR_NAME_NOT_RESOLVED'), 'Unable to find latest version on GitHub', 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'), /ERR_NAME_NOT_RESOLVED/);
  check(new Error('net::ERR_CERT_AUTHORITY_INVALID'), /secure connection to GitHub could not be verified \(ERR_CERT_AUTHORITY_INVALID\)/);
  check(new Error('Request timed out'), /did not answer in time/);
  check(new Error('Request has been aborted by the server'), /did not answer in time/);
});

test('audit-56: everything else keeps the updater\'s own first line', () => {
  const hash = 'q'.repeat(86) + '==';
  check(newError(`sha512 checksum mismatch, expected ${hash}, got ${hash}`, 'ERR_CHECKSUM_MISMATCH'), /^sha512 checksum mismatch, expected q/);
  check(newError('New version 0.16.0 is not signed by the application owner: publisherNames: X\nraw info: {...}', 'ERR_UPDATER_INVALID_SIGNATURE'), /^New version 0\.16\.0 is not signed by the application owner/);
  check(new Error('\n  EPERM: operation not permitted, rename \'a\' -> \'b\'\n    at x'), /^EPERM: operation not permitted/);
  check(new Error('Cannot parse blockmap "https://x.example/a.blockmap?sig=SECRET", error: SyntaxError'), /^Cannot parse blockmap "https:\/\/x\.example\/a\.blockmap", error: SyntaxError$/);
  check('a plain string', /^a plain string$/);
  for (const nothing of [undefined, null, new Error(''), {}]) {
    assert.ok(describeUpdateError(nothing).length > 0, String(nothing));
    assert.ok(updateErrorLogLine(nothing).length > 0);
  }
  assert.equal(updateErrorLogLine(http(404)), 'HTTP_ERROR_404: 404', 'the log says which failure it was');
  const enoent = Object.assign(new Error('ENOENT: no such file or directory, open \'x\''), { code: 'ENOENT' });
  assert.equal(updateErrorLogLine(enoent), enoent.message, 'said once');
});

test('audit-56: main.js sends no raw updater error to the dashboard or the log', () => {
  const updater = mainJs.slice(mainJs.indexOf('autoUpdater.autoDownload = false;'), mainJs.indexOf("ipcMain.handle('get-app-version'"));
  assert.ok(updater.length > 500);
  const onError = updater.slice(updater.indexOf("autoUpdater.on('error'"), updater.indexOf("autoUpdater.on('download-progress'"));
  assert.match(onError, /addLog\(`\[Updater\] Error: \$\{updateErrorLogLine\(err\)\}`\);/);
  assert.match(onError, /message: describeUpdateError\(err\)/);
  for (const channel of ['check-for-updates', 'download-update']) {
    const start = updater.indexOf(`ipcMain.handle('${channel}'`);
    assert.match(updater.slice(start, updater.indexOf('\n});', start)), /catch \(err\) \{\s*return \{ ok: false, error: describeUpdateError\(err\) \};/, channel);
  }
  assert.doesNotMatch(updater, /err\.message|String\(err\)/);
});
