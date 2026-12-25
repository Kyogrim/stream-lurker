// Static guards for how main.js wires the scan modules. The decisions are
// tested directly in the other main-* tests; these make sure main.js keeps
// routing through them, since main.js itself cannot load outside Electron.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const mainJs = fs.readFileSync(path.join(REPO, 'main.js'), 'utf8').replace(/\r\n/g, '\n');
const preloadJs = fs.readFileSync(path.join(REPO, 'preload.js'), 'utf8').replace(/\r\n/g, '\n');

// Source of a top-level function or handler: from its opening line to the
// next line that is exactly "}" or "});".
function block(startMarker) {
  const start = mainJs.indexOf(startMarker);
  assert.ok(start >= 0, `found ${startMarker}`);
  const end = mainJs.slice(start).search(/\n\}\)?;?\n/);
  assert.ok(end > 0, `end of ${startMarker}`);
  return mainJs.slice(start, start + end + 3);
}

test('F26: every scan request goes through the deadline helper', () => {
  const start = mainJs.indexOf('async function getTwitchToken(');
  const end = mainJs.indexOf('async function checkStreamersParallel(');
  assert.ok(start > 0 && end > start);
  const checkers = mainJs.slice(start, end);
  assert.doesNotMatch(checkers, /net\.fetch\(/, 'a bare net.fetch call has no timeout');
  for (const fn of ['getTwitchToken', 'checkTwitchStreamers', 'checkTwitchStreamersGQL', 'checkKickStreamer', 'checkYoutubeStreamer', 'checkRumbleStreamer']) {
    assert.match(block(`async function ${fn}(`), /fetchTextWithDeadline\(net\.fetch/, fn);
  }
});

test('F12: no checker uses the scan time as a stream start', () => {
  assert.doesNotMatch(mainJs, /liveSince:\s*[^,\n]*new Date\(\)\.toISOString\(\)/);
  assert.match(block('async function checkYoutubeStreamer('), /sessionId:\s*page\.sessionId/);
});

test('Kick start times reach the scan results as UTC ISO, never as Kick\'s zoneless text', () => {
  // The dashboard reads liveSince with new Date(), which takes Kick's
  // "2026-10-19 09:00:17" as local time (see live-since.js).
  assert.match(block('async function checkKickStreamer('), /return checkKickChannel\(username, \{/);
  const kick = fs.readFileSync(path.join(REPO, 'main/kick-scan.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(kick, /const \{ startFields \} = require\('\.\/live-since'\);/);
  assert.match(kick, /^\s*\.\.\.startFields\(ls\.created_at\),?$/m);
  // Read once: `|| ls.created_at` or a second field would carry the raw text back.
  assert.equal((kick.match(/created_at/g) || []).length, 1);
  // Every other start time main.js puts in a result is '' or YouTube's,
  // which youtube-live.js already gives as ISO in UTC.
  const sources = [...mainJs.matchAll(/\bliveSince:\s*([^,\n}]+)/g)].map(m => m[1].trim());
  assert.ok(sources.length > 10, 'found the checkers');
  for (const s of sources) assert.ok(s === "''" || s === 'page.liveSince', s);
});

test('G2.2: username derefs in the per-channel checkers are inside their try', () => {
  const body = block('async function checkYoutubeStreamer(');
  assert.ok(body.indexOf('try {') < body.indexOf('String(username)'));
  // Kick's is inside checkKickChannel's own try; the wrapper touches nothing.
  assert.doesNotMatch(block('async function checkKickStreamer('), /String\(username\)|username\./);
});

test('F25/F67: scans run single-flight; only the interval tick moves the countdown', () => {
  assert.match(mainJs, /const scanRunner = createSingleFlight\(doScan,/);
  assert.doesNotMatch(mainJs, /setInterval\(\s*performScan/);
  const doScan = block('async function doScan(');
  assert.doesNotMatch(doScan, /updateNextScanTime\(/, 'a scan finishing must not restart the countdown');
  assert.match(doScan, /applyScanResults\(results,/);
  const poller = block('function resetPoller(');
  assert.match(poller, /setInterval\(\(\) => \{\s*updateNextScanTime\(\);/);
  assert.match(poller, /scanIntervalMs\(config\)/);
  // User-initiated scans queue a fresh one; nothing calls doScan directly.
  assert.match(block("ipcMain.handle('force-scan'"), /await requestScan\(\)/);
  assert.match(mainJs, /label: 'Force Scan Now',\s*click: \(\) => \{\s*requestScan\(\);/);
  assert.match(block("ipcMain.handle('add-streamer'"), /setTimeout\(requestScan, 500\)/);
  assert.equal((mainJs.match(/\bdoScan\(/g) || []).length, 1, 'doScan is only declared, never called directly');
});

test('F66/G2.2: every config entry point is sanitized before it is used or saved', () => {
  const load = block('function loadConfig(');
  assert.ok(load.indexOf('config = { ...config, ...loaded };') < load.indexOf("sanitizeIncomingConfig(config, 'config.json')"));
  const save = block("ipcMain.handle('save-config'");
  // The dashboard's settings are merged over main's config as `next` (F18/F22).
  assert.ok(save.indexOf('sanitizeIncomingConfig(next') >= 0 && save.indexOf('sanitizeIncomingConfig(next') < save.indexOf('saveConfig(next)'));
  const imp = block("ipcMain.handle('import-config'");
  // The last save is the one that writes the imported config; an earlier one
  // flushes pending watch time into the pre-import snapshot (F11).
  const importSave = imp.indexOf('saveConfig();', imp.indexOf('config = imported.config;'));
  assert.ok(imp.indexOf('sanitizeIncomingConfig(config') >= 0 && imp.indexOf('sanitizeIncomingConfig(config') < importSave);
  assert.match(block('function sanitizeIncomingConfig('), /dropped-streamers-/);
});

test('r4-3: dropped streamer entries reach the activity log through the capped helper only', () => {
  const sanitize = block('function sanitizeIncomingConfig(');
  assert.match(sanitize, /for \(const line of droppedStreamerLines\(dropped, salvageFile\)\) addLog\(line\);/);
  assert.doesNotMatch(sanitize, /for \(const d of dropped\)/, 'no line per entry');
  assert.equal((sanitize.match(/addLog\(/g) || []).length, 4, 'the clamp lines, the salvage line or its failure, and the capped list');
  // The salvage file is only named once it was written.
  assert.ok(sanitize.indexOf("fs.writeFileSync(salvagePath") < sanitize.indexOf('salvageFile = path.basename(salvagePath);'));
});

test('G4.6: watch time is credited only when liveness allows, and sessions end at the last confirmation', () => {
  const ticker = block('function startWatchTimeTracking(');
  const gate = ticker.indexOf('streamLiveness.credit(key');
  assert.ok(gate > 0 && gate < ticker.indexOf('creditMinute(config.watchTime'));
  assert.ok(ticker.indexOf('if (!verdict.credit) continue;') < ticker.indexOf('updated = true'));
  assert.match(block('function finalizeSession('), /streamLiveness\.sessionEnd\(key/);
  assert.match(block('function spawnStreamContainer('), /streamLiveness\.start\(key/);
  const tabs = block("ipcMain.handle('update-active-tabs'");
  assert.match(tabs, /streamLiveness\.forget\(key\)/);
  assert.match(tabs, /if \(!activeWindows\.has\(t\)\) streamLiveness\.start\(t/);
});

test('findings 15 and 42: a live stream still has to be playing, and one call books the minute', () => {
  const ticker = block('function startWatchTimeTracking(');
  const order = [
    'if (!verdict.credit) continue;',
    'playbackCredit.credit(key, now)',
    'if (!player.credit) continue;',
    'creditMinute(config.watchTime, `${platform}:${username}`, now)',
    'sessionMinutes.set(key, sessionMinutes.get(key) + 1)',
    'updated = true',
  ].map(s => ticker.indexOf(s));
  assert.ok(order.every(i => i > 0), order.join());
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the session and daily minutes follow the same skip');
  // Lurk Stats' "Last Lurked" comes from creditMinute with the total.
  assert.doesNotMatch(ticker, /watchTime\.(streamers|platforms|streamerLastSeen)\[/);
  // A key starts and ends with a clean slate.
  assert.match(block('function spawnStreamContainer('), /playbackCredit\.forget\(key\)/);
  assert.match(block("ipcMain.handle('update-active-tabs'"), /playbackCredit\.forget\(key\)/);
  // The dashboard's word counts only for a cell main knows to be open.
  const report = block("ipcMain.handle('report-playback'");
  assert.match(report, /playbackCredit\.report\(reports, Date\.now\(\), \(key\) => activeWindows\.has\(key\)\)/);
  assert.match(report, /r\.state === 'login'\)\) checkTwitchSessionHealth\(\{ reason: 'login-page' \}\)/);
});

test('issue-2: a scan that throws counts as a finished scan that confirmed nothing', () => {
  // Staleness is measured against finished scans; one that throws before
  // applyScanResults would otherwise leave every open cell credited forever.
  const failed = block('const scanRunner = createSingleFlight(doScan,');
  assert.match(failed, /\(err\) => \{[\s\S]*streamLiveness\.scanFailed\(Date\.now\(\)\);/);
});

test('F65: the Helix token is keyed to the credentials and built with URLSearchParams', () => {
  const token = block('async function getTwitchToken(');
  assert.match(token, /twitchCredentialKey\(config\.twitchClientId, config\.twitchClientSecret\)/);
  assert.match(token, /new URLSearchParams\(/);
  assert.doesNotMatch(mainJs, /twitchTokenCache/);
});

test('G4.8: the last scan is kept and served to the dashboard', () => {
  const doScan = block('async function doScan(');
  assert.ok(doScan.indexOf('lastScanResults = shown;') > 0);
  assert.ok(doScan.indexOf('lastScanResults = shown;') < doScan.indexOf("send('status-update', shown)"));
  assert.match(block("ipcMain.handle('get-statuses'"), /return lastScanResults;/);
  assert.match(mainJs, /let lastScanResults = \[\];/);
  assert.match(preloadJs, /getStatuses:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('get-statuses'\)/);
});

test('6: the YouTube check sends the shared request and reports an unusable page as a failed check', () => {
  const check = block('async function checkYoutubeStreamer(');
  assert.match(check, /fetchTextWithDeadline\(net\.fetch, url, youtubePageRequest\(normalizedUserAgent\),/);
  // Into the catch below it, which logs the reason and returns it as `error`.
  const at = check.indexOf('if (page.error) throw new Error(page.error);');
  assert.ok(at > check.indexOf('parseYoutubeLivePage(response.text)') && at < check.indexOf('if (page.isLive)'));
  assert.match(check.slice(check.indexOf('} catch (err) {')), /error: err\.message/);
});

test('8: a scan can reload an open YouTube cell and its pop-out on the channel address', () => {
  const doScan = block('async function doScan(');
  assert.match(mainJs, /^const cellSessions = new Map\(\);$/m, 'kept between scans');
  assert.match(doScan, /^    cellSessions,$/m);
  const refresh = doScan.slice(doScan.indexOf('    refresh: ('), doScan.indexOf('    log: addLog,'));
  assert.match(refresh, /send\('refresh-stream-tab', \{ platform, username, videoId \}\)/);
  assert.match(refresh, /refreshPopout\(platform, username, videoId\);/);
  // Played out in main-scan-lab.test.js.
  const popout = block('async function refreshPopout(');
  assert.match(popout, /await popout\.loadURL\(streamWatchUrl\(platform, username\)\);/);
  assert.doesNotMatch(refresh + popout, /\.reload\(/, 'a reload would bring the finished video back');
  assert.match(preloadJs, /onRefreshStreamTab: \(callback\) => \{\s*safeOn\('refresh-stream-tab',/);
});

test('3/44, config#1, scan#3: a scan covers open streams that left the list, and shows what is on it or open now', () => {
  const doScan = block('async function doScan(');
  assert.match(doScan, /\['twitch', 'kick', 'youtube', 'rumble'\]\s*\.map\(p => scanTargets\(monitoredUsernames\(p\), activeWindows, p\)\)/);
  // The list is read after the last check answered, not when the scan began.
  const listed = doScan.indexOf('const listed = listedResults(results, config.streamers);');
  assert.ok(listed > doScan.lastIndexOf('await '), 'nothing is awaited after the list was read');
  const shown = doScan.indexOf('const shown = dashboardResults(results, config.streamers, activeWindows);');
  assert.ok(shown > listed);
  for (const use of ['listed.filter(r => r.isLive).length', 'logMissingLogins(listed,', 'lastScanResults = shown;', "send('status-update', shown)"]) {
    assert.ok(doScan.indexOf(use) > listed, use);
  }
  // The planner gets everything (it closes the cells), with the current modes.
  assert.match(doScan, /applyScanResults\(results, \{/);
  assert.match(doScan, /modeOf: getStreamerMode,/);
  assert.match(block('function getStreamerMode('), /return streamerMode\(config\.streamers, platform, username\);/);
});

test('9: logins Helix does not list are looked up by name', () => {
  assert.match(block('async function doScan('), /await markMissingLogins\(await checkTwitchStreamers\(twitchStreamers\), checkTwitchStreamersGQL\)/);
});

test('10: every Kick check shares one slug memory, and the pop-out fallback reads it', () => {
  assert.match(mainJs, /^const kickSlugs = createKickSlugs\(\);$/m);
  assert.match(block('async function checkKickStreamer('), /slugs: kickSlugs,/);
  assert.match(block('function streamWatchUrl('), /`https:\/\/kick\.com\/\$\{kickSlugs\.slugFor\(u\)\}`/);
});

test('63: results made up for a switched-off platform say so, and are not errors', () => {
  const doScan = block('async function doScan(');
  const branches = doScan.split('Platform disabled in settings. Skipping scan.').slice(1).map(b => b.slice(0, b.indexOf('})));')));
  assert.equal(branches.length, 4);
  for (const b of branches) {
    assert.match(b, /isLive: false,.*skipped: true$/m);
    assert.doesNotMatch(b, /error/);
  }
});
