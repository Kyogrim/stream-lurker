// Tests for main/live-status.js: the live-status.json file other programs on
// this PC read after each scan, and how main.js writes it.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  LIVE_STATUS_FILE, LIVE_STATUS_VERSION, RENAME_RETRY_MS, text, isoOrEmpty, channelKey, toLiveEntry, buildLiveStatus,
  createLiveStatusWriter,
} = require('../main/live-status');

const REPO = path.resolve(__dirname, '..');
const mainJs = fs.readFileSync(path.join(REPO, 'main.js'), 'utf8').replace(/\r\n/g, '\n');

const live = (platform, username, extra = {}) => ({ platform, username, isLive: true, ...extra });
const failed = (platform, username) => ({ platform, username, isLive: false, error: 'Status 403' });
const names = (status) => status.live.map(e => `${e.platform}:${e.username}`);
const monitored = (...keys) => keys.map(k => ({ platform: k.split(':')[0], username: k.split(':')[1] }));

test('the file says what it is, when the scan finished and how often scans start', () => {
  const s = buildLiveStatus({ results: [], streamers: [], scannedAt: Date.UTC(2026, 9, 19, 14, 3, 11), intervalMs: 180000 });
  assert.deepEqual(s, {
    app: 'stream-lurker',
    version: LIVE_STATUS_VERSION,
    scannedAt: '2026-10-19T14:03:11.000Z',
    scanIntervalSeconds: 180,
    unchecked: [],
    live: [],
  });
  assert.equal(LIVE_STATUS_FILE, 'live-status.json');
  for (const intervalMs of [NaN, -60000, 0, undefined]) {
    assert.equal(buildLiveStatus({ results: [], intervalMs }).scanIntervalSeconds, 0, String(intervalMs));
  }
});

test('only monitored channels that are live, in the order the user ranked them', () => {
  const s = buildLiveStatus({
    results: [
      live('kick', 'zeta'),
      live('twitch', 'Bravo'),
      { platform: 'twitch', username: 'offline', isLive: false },
      live('youtube', '@Removed'),     // deleted from the list while the scan ran
      live('twitch', 'alpha'),
    ],
    streamers: [
      { platform: 'twitch', username: ' ALPHA ' },
      { platform: 'Twitch', username: 'bravo' },
      { platform: 'twitch', username: 'offline' },
      { platform: 'kick', username: 'zeta' },
      { platform: 'twitch', username: 'alpha' }, // a duplicate keeps its first place
    ],
    scannedAt: 0,
    intervalMs: 60000,
  });
  assert.deepEqual(names(s), ['twitch:alpha', 'twitch:Bravo', 'kick:zeta']);
});

test('each channel once, however it was typed (case, and a YouTube @)', () => {
  assert.equal(channelKey('YouTube', '@Kyo'), channelKey('youtube', 'kyo'));
  assert.notEqual(channelKey('twitch', '@kyo'), channelKey('twitch', 'kyo'), 'only YouTube handles take an @');
  const s = buildLiveStatus({
    results: [live('youtube', 'kyo', { title: 'second' }), live('youtube', '@kyo', { title: 'first' }), live('twitch', 'A'), live('twitch', 'a')],
    streamers: monitored('youtube:@kyo', 'youtube:kyo', 'twitch:a', 'twitch:A'),
    scannedAt: 0,
    intervalMs: 1,
  });
  // Both spellings are one channel, checked twice: the first answer is kept.
  assert.deepEqual(names(s), ['youtube:kyo', 'twitch:A']);
  assert.equal(s.live[0].title, 'second');
});

test('isLive must be exactly true', () => {
  for (const isLive of ['true', 1, {}, undefined]) {
    assert.equal(toLiveEntry({ platform: 'twitch', username: 'a', isLive }), null, String(isLive));
  }
});

test('names must pass the app\'s own rules, checked whole; a live one that fails is reported', () => {
  const rejected = [
    live('twitch', 'a'.repeat(26)),            // one over Twitch's limit: never cut to a different channel
    live('twitch', 'https://twitch.tv/x'),
    live('twitch', '<img src=x onerror=1>'),
    live('kick', '../../etc'),
    live('youtube', '@na me'),
    live('twitch', ''),
    live('twitch', 42),
    live('constructor', 'a'),
    live('__proto__', 'a'),
    live('mixer', 'a'),
    live(undefined, 'a'),
  ];
  const dropped = [];
  for (const r of rejected) assert.equal(toLiveEntry(r, (p, u) => dropped.push([p, u])), null, JSON.stringify(r));
  assert.equal(dropped.length, rejected.length);
  assert.deepEqual(dropped[0], ['twitch', 'a'.repeat(26)]);

  assert.equal(toLiveEntry(live('twitch', 'a'.repeat(25))).username, 'a'.repeat(25));
  assert.equal(toLiveEntry(live(' TWITCH ', '  shroud ')).platform, 'twitch');
  assert.equal(toLiveEntry(live('twitch', '  shroud ')).username, 'shroud');
  assert.equal(toLiveEntry(live('youtube', '@Café.Tv')).username, '@Café.Tv');
  assert.equal(toLiveEntry(live('rumble', 'some.one')).platform, 'rumble');
});

test('text is capped without splitting an emoji; numbers are whole', () => {
  const e = toLiveEntry(live('twitch', 'a', { title: 't'.repeat(400), category: 'c'.repeat(150), viewerCount: '1234.9' }));
  assert.equal(e.title.length, 300);
  assert.equal(e.category.length, 100);
  assert.equal(e.viewers, 1234);

  // 299 + a two-unit emoji: cutting at 300 would leave half of it.
  const cut = text(`${'x'.repeat(299)}\u{1F600}`, 300);
  assert.equal(cut, 'x'.repeat(299));
  assert.equal(text(`${'x'.repeat(298)}\u{1F600}`, 300), `${'x'.repeat(298)}\u{1F600}`, 'a whole emoji stays');
  const json = JSON.stringify(toLiveEntry(live('twitch', 'a', { title: `${'x'.repeat(299)}\u{1F600}` })));
  assert.doesNotMatch(json, /\\ud83d/i, 'no lone surrogate reaches the file');

  const odd = toLiveEntry(live('twitch', 'a', { title: { html: 1 }, category: 7, viewerCount: -5, liveSince: 'soon' }));
  assert.deepEqual(odd, { platform: 'twitch', username: 'a', url: 'https://www.twitch.tv/a', title: '', category: '', viewers: 0, liveSince: '', videoId: '', unconfirmed: false });
  assert.equal(buildLiveStatus({ results: [live('twitch', 'a')], streamers: monitored('twitch:a'), scannedAt: 5000, intervalMs: 1 }).live[0].confirmedAt,
    '1970-01-01T00:00:05.000Z', 'the file adds when it was confirmed');
  assert.equal(toLiveEntry(live('twitch', 'a', { viewerCount: Infinity })).viewers, 0);
  assert.equal(toLiveEntry(live('twitch', 'a', { viewerCount: NaN })).viewers, 0);
});

test('liveSince is UTC: zoned ISO as given, Kick\'s zoneless time as UTC, anything else empty', () => {
  assert.equal(isoOrEmpty('2026-10-19T12:00:00Z'), '2026-10-19T12:00:00.000Z');
  assert.equal(isoOrEmpty('2026-10-19T14:00:00+02:00'), '2026-10-19T12:00:00.000Z');
  assert.equal(isoOrEmpty('2026-10-19T09:00:17.000000Z'), '2026-10-19T09:00:17.000Z', 'Kick v2 microseconds');
  assert.equal(isoOrEmpty('2026-10-19 09:00:17'), '2026-10-19T09:00:17.000Z', 'Kick v1: no zone means UTC');
  assert.equal(isoOrEmpty('2026-10-19T09:00'), '2026-10-19T09:00:00.000Z');
  for (const junk of ['1', 'soon', '2026', 'Mon Oct 19 2026', '2026-10-19', '2026-13-45 99:99:99', '', 5, null]) {
    assert.equal(isoOrEmpty(junk), '', String(junk));
  }
});

test('Kick\'s zoneless time does not move with the PC\'s time zone', () => {
  const script = `const { isoOrEmpty } = require(${JSON.stringify(path.join(REPO, 'main', 'live-status.js'))});
    process.stdout.write(isoOrEmpty('2026-10-19 09:00:17') + ' ' + new Date(2026, 0, 1).getTimezoneOffset());`;
  for (const TZ of ['Asia/Tokyo', 'America/New_York', 'Europe/Berlin']) {
    const [iso, offset] = execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TZ }, encoding: 'utf8' }).split(' ');
    assert.notEqual(offset, '0', `${TZ} really is in effect`);
    assert.equal(iso, '2026-10-19T09:00:17.000Z', TZ);
  }
});

test('videoId is a whole YouTube video id or empty, and only on YouTube', () => {
  assert.equal(toLiveEntry(live('youtube', '@x', { sessionId: 'dQw4w9WgXcQ' })).videoId, 'dQw4w9WgXcQ');
  for (const sessionId of ['dQw4w9WgXc', 'dQw4w9WgXcQx', 'xdQw4w9WgXcQ', 'dQw4w9WgX/Q', '', undefined, 7]) {
    assert.equal(toLiveEntry(live('youtube', '@x', { sessionId })).videoId, '', String(sessionId));
  }
  assert.equal(toLiveEntry(live('twitch', 'x', { sessionId: 'dQw4w9WgXcQ' })).videoId, '');
});

test('a failed check keeps the last known entry, marked unconfirmed; it never ends a stream by itself', () => {
  const streamers = monitored('twitch:a', 'kick:b', 'twitch:never');
  const prev = buildLiveStatus({ results: [live('twitch', 'a', { title: 'before' }), live('kick', 'b')], streamers, scannedAt: 0, intervalMs: 1 });
  const previous = new Map(prev.live.map(e => [channelKey(e.platform, e.username), e]));

  const s = buildLiveStatus({
    results: [failed('twitch', 'a'), { platform: 'kick', username: 'b', isLive: false }, failed('twitch', 'never')],
    streamers, scannedAt: 1, intervalMs: 1, previous,
  });
  assert.deepEqual(s.live, [{ ...prev.live[0], unconfirmed: true }], 'b went offline; never was never seen live');
  assert.equal(s.live[0].confirmedAt, prev.live[0].confirmedAt, 'still the time it was last confirmed');
  assert.equal(s.live[0].title, 'before');
  assert.equal(prev.live[0].unconfirmed, false);
});

test('a carried entry stops standing for a live stream twice the interval plus a minute after it was confirmed', () => {
  const streamers = monitored('twitch:a');
  const interval = 180000;
  const t0 = Date.UTC(2026, 9, 19, 14, 0, 0);
  let previous = new Map();
  const scan = (results, at) => {
    const s = buildLiveStatus({ results, streamers, scannedAt: at, intervalMs: interval, previous });
    previous = new Map(s.live.map(e => [channelKey(e.platform, e.username), e]));
    return s;
  };
  assert.equal(scan([live('twitch', 'a')], t0).live[0].confirmedAt, new Date(t0).toISOString());
  const carried = scan([failed('twitch', 'a')], t0 + interval);
  assert.deepEqual(carried.live.map(e => [e.unconfirmed, e.confirmedAt]), [[true, new Date(t0).toISOString()]]);
  assert.equal(scan([failed('twitch', 'a')], t0 + 2 * interval + 60000).live.length, 1, 'right at the limit');
  assert.deepEqual(scan([failed('twitch', 'a')], t0 + 2 * interval + 60001).live, [], 'past it');
  // A whole night of failed checks stays empty.
  for (let i = 4; i < 500; i++) assert.deepEqual(scan([failed('twitch', 'a')], t0 + i * interval).live, []);
});

test('failed checks with nothing to carry are listed as unchecked, so "all failed" is not "nobody live"', () => {
  const streamers = monitored('twitch:b', 'twitch:a', 'kick:c', 'twitch:on');
  // Right after the PC wakes: every check fails, the last confirmations are hours old.
  const old = buildLiveStatus({ results: [live('twitch', 'a')], streamers, scannedAt: 0, intervalMs: 180000 });
  const previous = new Map(old.live.map(e => [channelKey(e.platform, e.username), e]));
  const s = buildLiveStatus({
    results: [failed('twitch', 'a'), failed('kick', 'c'), failed('twitch', 'B'), failed('twitch', 'removed'), live('twitch', 'on'),
      failed('twitch', 'bad name')],
    streamers: [...streamers, { platform: 'twitch', username: 'bad name' }], scannedAt: 6 * 3600_000, intervalMs: 180000, previous,
  });
  assert.deepEqual(names(s), ['twitch:on']);
  assert.deepEqual(s.unchecked, [
    { platform: 'twitch', username: 'B' }, { platform: 'twitch', username: 'a' }, { platform: 'kick', username: 'c' },
  ], 'in list order; a channel no longer listed, or with a name the app refuses, is not mentioned');
  // A carried entry is not unchecked.
  const carried = buildLiveStatus({ results: [failed('twitch', 'a')], streamers: monitored('twitch:a'), scannedAt: 60000, intervalMs: 180000, previous });
  assert.deepEqual([names(carried), carried.unchecked], [['twitch:a'], []]);
});

test('a platform switched off is unchecked, not offline, and its last entry is not carried', () => {
  // What the scan gives for every channel of a platform that is off.
  const skipped = (platform, username) => ({
    platform, username, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', skipped: true,
  });
  const streamers = monitored('kick:b', 'twitch:a', 'kick:c');
  const prev = buildLiveStatus({ results: [live('twitch', 'a'), live('kick', 'b')], streamers, scannedAt: 0, intervalMs: 180000 });
  const previous = new Map(prev.live.map(e => [channelKey(e.platform, e.username), e]));
  const s = buildLiveStatus({
    results: [live('twitch', 'a'), skipped('kick', 'b'), skipped('kick', 'c')], streamers, scannedAt: 60000, intervalMs: 180000, previous,
  });
  assert.deepEqual(names(s), ['twitch:a'], 'b was live a minute ago, but nobody is asking any more');
  assert.deepEqual(s.unchecked, [{ platform: 'kick', username: 'b' }, { platform: 'kick', username: 'c' }]);
});

test('url is the channel\'s page: Kick\'s as the scan found it, and never one off kick.com', () => {
  const page = (platform, username, resolvedUrl) => {
    const s = buildLiveStatus({
      results: [{ platform, username, isLive: true, resolvedUrl }], streamers: [{ platform, username }], scannedAt: Date.now(), intervalMs: 60000,
    });
    return s.live[0].url;
  };
  assert.equal(page('kick', 'UnderGames_Kick', 'https://kick.com/undergames-kick'), 'https://kick.com/undergames-kick');
  for (const odd of [undefined, '', 'javascript:alert(1)', 'https://evil.example/kick.com', 'https://kick.com/a/b', 'https://kick.com/a"><b']) {
    assert.equal(page('kick', 'Some_One', odd), 'https://kick.com/some_one', String(odd));
  }
  assert.equal(page('twitch', 'Shroud', 'https://kick.com/other'), 'https://www.twitch.tv/shroud');
  assert.equal(page('youtube', '@Chan.Nel'), 'https://www.youtube.com/@chan.nel');
  assert.equal(page('youtube', 'channel'), 'https://www.youtube.com/@channel');
});

test('a channel the scan knew nothing of is unchecked, not left out as if it were offline', () => {
  const streamers = [{ platform: 'twitch', username: 'here' }, { platform: 'kick', username: 'added' }, { platform: 'youtube', username: '@off' }];
  const results = [{ platform: 'twitch', username: 'here', isLive: false }, { platform: 'youtube', username: 'off', isLive: false }];
  const s = buildLiveStatus({ results, streamers, scannedAt: Date.now(), intervalMs: 60000 });
  assert.deepEqual([s.live, s.unchecked], [[], [{ platform: 'kick', username: 'added' }]]);
  const none = buildLiveStatus({ results: [], streamers, scannedAt: Date.now(), intervalMs: 60000 });
  assert.deepEqual(none.unchecked.map(c => c.username), ['here', 'added', '@off']);
});

test('a platform switched off while the scan ran is unchecked too, whatever the scan found', () => {
  const streamers = [{ platform: 'kick', username: 'kk' }, { platform: 'twitch', username: 'tt' }];
  const live = (platform, username) => ({ platform, username, isLive: true, title: 'on air', viewerCount: 1, category: '', liveSince: '' });
  const at = Date.parse('2026-12-25T12:00:00Z');
  const run = (isOff) => {
    const s = buildLiveStatus({ results: [live('kick', 'kk'), live('twitch', 'tt')], streamers, scannedAt: at, intervalMs: 60000, isOff });
    return [s.live.map(e => e.username), s.unchecked];
  };
  assert.deepEqual(run(p => p === 'kick'), [['tt'], [{ platform: 'kick', username: 'kk' }]]);
  assert.deepEqual(run(undefined), [['kk', 'tt'], []]);
});

test('without a valid interval nothing is carried; a clock gone back expires the carry', () => {
  const streamers = monitored('twitch:a');
  const t0 = Date.UTC(2026, 9, 19, 14, 0, 0);
  const prev = buildLiveStatus({ results: [live('twitch', 'a')], streamers, scannedAt: t0, intervalMs: 180000 });
  const previous = new Map(prev.live.map(e => [channelKey(e.platform, e.username), e]));
  for (const intervalMs of [0, NaN, -1, undefined]) {
    const s = buildLiveStatus({ results: [failed('twitch', 'a')], streamers, scannedAt: t0, intervalMs, previous });
    assert.deepEqual(s.live, [], String(intervalMs));
  }
  const back = buildLiveStatus({ results: [failed('twitch', 'a')], streamers, scannedAt: t0 - 86400_000, intervalMs: 180000, previous });
  assert.deepEqual([back.live, back.unchecked], [[], [{ platform: 'twitch', username: 'a' }]]);
});

test('a real answer for a channel beats a carried entry from the same scan', () => {
  // Listed twice (kyo and @kyo are one YouTube channel): one check fails, the other answers.
  const streamers = monitored('youtube:kyo', 'youtube:@kyo');
  const prev = buildLiveStatus({ results: [live('youtube', 'kyo', { title: 'old' })], streamers, scannedAt: 0, intervalMs: 180000 });
  const previous = new Map(prev.live.map(e => [channelKey(e.platform, e.username), e]));
  const fresh = buildLiveStatus({
    results: [failed('youtube', 'kyo'), live('youtube', '@kyo', { title: 'new' })], streamers, scannedAt: 1, intervalMs: 180000, previous,
  });
  assert.deepEqual(fresh.live.map(e => [e.title, e.unconfirmed]), [['new', false]]);
  const ended = buildLiveStatus({
    results: [failed('youtube', 'kyo'), { platform: 'youtube', username: '@kyo', isLive: false }], streamers, scannedAt: 1, intervalMs: 180000, previous,
  });
  assert.deepEqual(ended.live, [], 'an offline answer ends it');
});

test('odd scan results and streamer lists are skipped, not thrown on', () => {
  const s = buildLiveStatus({
    results: [null, 5, 'x', [], { error: 'x' }, live('twitch', 'ok')],
    streamers: [null, {}, { platform: 5, username: {} }, { platform: 'twitch', username: 7 }, { platform: 'twitch', username: 'ok' }],
    scannedAt: 0,
    intervalMs: 1000,
  });
  assert.deepEqual(names(s), ['twitch:ok']);
  assert.deepEqual(buildLiveStatus({ results: 'nope', streamers: 'nope', scannedAt: 0, intervalMs: 1 }).live, []);
});

// ── The writer ──────────────────────────────────────────────────────────────

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-live-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'sub', LIVE_STATUS_FILE);
}

// Records what the writer does to the file system. `calls` starts empty
// after the writer is created (it first clears a leftover .tmp).
function fakeFs(over = {}) {
  const calls = [];
  return {
    calls,
    reset() { calls.length = 0; },
    mkdirSync: () => {},
    writeFileSync: (p) => calls.push(['write', path.basename(p)]),
    renameSync: (from, to) => calls.push(['rename', path.basename(from), path.basename(to)]),
    unlinkSync: (p) => calls.push(['unlink', path.basename(p)]),
    ...over,
  };
}

function fakeTimers() {
  const pending = [];
  return {
    pending,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; pending.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    runNext() { const t = pending.find(x => !x.cleared && !x.ran); t.ran = true; t.fn(); return t.ms; },
  };
}

const input = (results = [], streamers = []) => ({ results, streamers, scannedAt: 0, intervalMs: 1 });

test('publish writes the file whole, replacing the last one, and leaves no .tmp behind', (t) => {
  const file = tempFile(t);
  const w = createLiveStatusWriter({ filePath: file });
  assert.equal(w.publish(input([live('twitch', 'a')], monitored('twitch:a'))), true);
  assert.deepEqual(names(JSON.parse(fs.readFileSync(file, 'utf8'))), ['twitch:a']);
  assert.equal(w.publish(input()), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).live, []);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [LIVE_STATUS_FILE]);
});

test('the file is only ever replaced by a rename, never written in place', () => {
  const f = fakeFs();
  const w = createLiveStatusWriter({ filePath: path.join('x', LIVE_STATUS_FILE), fs: f });
  assert.deepEqual(f.calls, [['unlink', 'live-status.json.tmp']], 'a leftover .tmp is cleared first');
  f.reset();
  w.publish(input());
  assert.deepEqual(f.calls, [['write', 'live-status.json.tmp'], ['rename', 'live-status.json.tmp', 'live-status.json']]);
});

test('a failed write still updates what a later failed check carries', () => {
  let full = false;
  const written = [];
  const f = fakeFs({
    writeFileSync: (p, data) => { if (full) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); written.push(JSON.parse(data)); },
  });
  const w = createLiveStatusWriter({ filePath: path.join('x', LIVE_STATUS_FILE), fs: f });
  const streamers = monitored('twitch:a');
  const at = (n) => ({ streamers, scannedAt: n * 1000, intervalMs: 180000 });
  w.publish({ ...at(1), results: [live('twitch', 'a', { title: 'one' })] });
  full = true;
  w.publish({ ...at(2), results: [live('twitch', 'a', { title: 'two' })] });
  full = false;
  w.publish({ ...at(3), results: [failed('twitch', 'a')] });
  assert.deepEqual(written.at(-1).live.map(e => [e.title, e.unconfirmed]), [['two', true]]);
});

test('a .tmp left by a quit mid-retry is cleared when the writer starts', (t) => {
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, 'left over');
  createLiveStatusWriter({ filePath: file });
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test('scan to scan, a failed check carries a live channel; the next real answer settles it', (t) => {
  const file = tempFile(t);
  const w = createLiveStatusWriter({ filePath: file });
  const streamers = monitored('twitch:a');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).live;
  w.publish(input([live('twitch', 'a')], streamers));
  w.publish(input([failed('twitch', 'a')], streamers));
  assert.deepEqual(read().map(e => [e.username, e.unconfirmed]), [['a', true]]);
  w.publish(input([failed('twitch', 'a')], streamers));
  assert.deepEqual(read().map(e => [e.username, e.unconfirmed]), [['a', true]], 'still the last known entry');
  w.publish(input([{ platform: 'twitch', username: 'a', isLive: false }], streamers));
  assert.deepEqual(read(), []);
});

test('a file held open is retried on timers, without blocking or logging, and replaced once free', () => {
  let held = 2;
  const logs = [];
  const timers = fakeTimers();
  const f = fakeFs({
    renameSync: () => { if (held-- > 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); f.calls.push(['rename']); },
  });
  const w = createLiveStatusWriter({ filePath: path.join('x', LIVE_STATUS_FILE), fs: f, log: (m) => logs.push(m), ...timers });
  f.reset();
  assert.equal(w.publish(input()), false, 'not replaced yet');
  assert.equal(timers.runNext(), RENAME_RETRY_MS[0]);
  assert.equal(timers.runNext(), RENAME_RETRY_MS[1]);
  assert.ok(f.calls.some(c => c[0] === 'rename'), 'replaced on the second retry');
  assert.ok(!f.calls.some(c => c[0] === 'unlink'));
  assert.deepEqual(logs, []);
});

test('a file that stays locked: the .tmp is removed, one log line with the code, one when it works again', () => {
  let locked = true;
  const logs = [];
  const timers = fakeTimers();
  const f = fakeFs({
    renameSync: () => { if (locked) throw Object.assign(new Error('EPERM: C:\\Users\\someone\\x'), { code: 'EPERM' }); },
  });
  const w = createLiveStatusWriter({ filePath: path.join('x', LIVE_STATUS_FILE), fs: f, log: (m) => logs.push(m), ...timers });
  f.reset();
  for (let scan = 0; scan < 3; scan++) {
    assert.equal(w.publish(input()), false);
    for (let i = 0; i < RENAME_RETRY_MS.length; i++) timers.runNext();
  }
  assert.equal(f.calls.filter(c => c[0] === 'unlink').length, 3);
  assert.deepEqual(logs, ['[Live status] Could not update live-status.json (EPERM). Trying again after every scan.']);
  assert.ok(!logs[0].includes('someone'), 'no path, so no Windows user name, in the log');

  locked = false;
  assert.equal(w.publish(input()), true);
  assert.equal(w.publish(input()), true);
  assert.equal(logs.length, 2);
  assert.match(logs[1], /is being updated again/);
});

test('a newer scan cancels the retries of an older one', () => {
  const timers = fakeTimers();
  let held = true;
  const f = fakeFs({ renameSync: () => { if (held) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } });
  const w = createLiveStatusWriter({ filePath: path.join('x', LIVE_STATUS_FILE), fs: f, ...timers });
  w.publish(input());
  const first = timers.pending[0];
  held = false;
  assert.equal(w.publish(input()), true);
  assert.equal(first.cleared, true);
});

test('EACCES and EBUSY are a held file too; any other rename error is given up at once', () => {
  for (const code of ['EACCES', 'EBUSY']) {
    const timers = fakeTimers();
    const f = fakeFs({ renameSync: () => { throw Object.assign(new Error(code), { code }); } });
    createLiveStatusWriter({ filePath: path.join('x', LIVE_STATUS_FILE), fs: f, ...timers }).publish(input());
    assert.equal(timers.pending.length, 1, code);
  }
  const logs = [];
  const timers = fakeTimers();
  const f = fakeFs({ renameSync: () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } });
  const w = createLiveStatusWriter({ filePath: path.join('x', LIVE_STATUS_FILE), fs: f, log: (m) => logs.push(m), ...timers });
  f.reset();
  assert.equal(w.publish(input()), false);
  assert.equal(timers.pending.length, 0);
  assert.deepEqual(f.calls.filter(c => c[0] === 'unlink'), [['unlink', 'live-status.json.tmp']]);
  assert.match(logs[0], /\(ENOENT\)/);
});

test('errors other than a held file are not retried', () => {
  const logs = [];
  const timers = fakeTimers();
  const w = createLiveStatusWriter({
    filePath: path.join('x', LIVE_STATUS_FILE),
    fs: fakeFs({ writeFileSync: () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } }),
    log: (m) => logs.push(m),
    ...timers,
  });
  assert.equal(w.publish(input()), false);
  assert.equal(timers.pending.length, 0);
  assert.match(logs[0], /\(ENOSPC\)/);
});

test('a live channel whose stored name fails the rules is logged once, not every scan', () => {
  const logs = [];
  const w = createLiveStatusWriter({ filePath: path.join('x', LIVE_STATUS_FILE), fs: fakeFs(), log: (m) => logs.push(m) });
  const bad = { platform: 'twitch', username: 'has space' };
  for (let i = 0; i < 3; i++) w.publish(input([live('twitch', 'has space')], [bad]));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /twitch channel "has space" is live but its name is not one the app accepts/);
  assert.match(logs[0], /add the channel again by its correct name/);
});

test('publish never throws, even on input that throws while it is read', (t) => {
  const logs = [];
  const file = tempFile(t);
  const w = createLiveStatusWriter({ filePath: file, log: (m) => logs.push(m) });
  const hostile = { platform: 'twitch', username: 'a', get isLive() { throw new Error('boom'); } };
  assert.equal(w.publish({ results: [hostile], streamers: monitored('twitch:a'), scannedAt: 0, intervalMs: 1 }), false);
  const hostileList = { get streamers() { throw new Error('boom'); }, results: [] };
  assert.equal(w.publish(hostileList), false);
  assert.equal(logs.length, 1);
  assert.equal(fs.existsSync(file), false, 'nothing half-built reaches the file');
  // No input at all is just an empty list.
  assert.equal(w.publish(undefined), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).live, []);
});

// main.js cannot load outside Electron, so its wiring is checked as text.
test('main.js writes the file to userData after every scan, before the dashboard update, never while config is locked', () => {
  assert.match(mainJs, /const \{ LIVE_STATUS_FILE, createLiveStatusWriter \} = require\('\.\/main\/live-status'\);/);
  assert.match(mainJs, /createLiveStatusWriter\(\{\s*filePath: path\.join\(app\.getPath\('userData'\), LIVE_STATUS_FILE\),/);

  const start = mainJs.indexOf('async function doScan(');
  const end = mainJs.slice(start).search(/\n\}\n/);
  const doScan = mainJs.slice(start, start + end);
  const guard = doScan.search(/if \(!configWriteLocked\) \{\n    liveStatusWriter\.publish\(\{\s*results, streamers: config\.streamers,/);
  const recorded = doScan.indexOf('lastScanResults = shown;');
  const told = doScan.indexOf("send('status-update', shown)");
  assert.ok(recorded > 0 && guard > recorded, 'after the scan is recorded');
  assert.ok(told > 0 && guard < told, 'before the dashboard hears of it');
  assert.equal((mainJs.match(/liveStatusWriter\.publish\(/g) || []).length, 1, 'written from the scan only');
});
