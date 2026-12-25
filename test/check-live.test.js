// Gate tests for the parts of scripts/check-live.mjs that need no app: which
// channels it tries, the profile it starts the app on, and how it reads the
// samples. The check itself is run by a person: npm run check:live.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
let c;
test.before(async () => { c = await import('../scripts/check-live.mjs'); });

// n samples 5 s apart; over is one sample's fields, or (index) => fields.
function samples(n, over = {}) {
  return Array.from({ length: n }, (_, i) => ({
    at: 1_000_000 + i * 5000, time: 100 + i * 5, height: 160, ad: false, theater: true, note: '',
    ...(typeof over === 'function' ? over(i) : over),
  }));
}
const result = (over = {}) => ({ platform: 'youtube', username: '@x', samples: samples(20), ...over });

test('channels: defaults for every platform, and a named one replaces only its own list', () => {
  assert.deepEqual(c.channelsFrom([]), c.DEFAULT_CHANNELS);
  const got = c.channelsFrom(['kick:Some_One', 'YouTube:@a.b-c', 'youtube:@d']);
  assert.deepEqual(got.kick, ['Some_One']);
  assert.deepEqual(got.youtube, ['@a.b-c', '@d']);
  assert.deepEqual(got.twitch, c.DEFAULT_CHANNELS.twitch);
  for (const bad of ['kick', 'rumble:x', 'kick:', 'https://kick.com/x', '--help']) assert.throws(() => c.channelsFrom([bad]), /is not platform:channel/, bad);
});

test('the profile never registers a startup entry, never notifies and never opens streams on its own', () => {
  const cfg = c.profileConfig(c.channelsFrom([]));
  assert.equal(cfg.launchOnStartup, false);
  assert.equal(cfg.notificationsEnabled, false);
  assert.equal(cfg.autoOpen, false);
  assert.equal(cfg.defaultQuality, '160p');
  assert.ok(cfg.streamers.some(s => s.platform === 'kick' && s.username === c.DEFAULT_CHANNELS.kick[0]));
});

test('a cell that played past 90 s, at the setting, in theater, passes', () => {
  const r = c.judge(samples(20));
  assert.equal(r.ok, true);
  assert.equal(r.longest, 95);
  assert.equal(c.judge(samples(18)).playing, false, '85 s is not enough');
  // YouTube has no 160p: 144p. A 180p rendition is inside the app's own margin.
  assert.equal(c.judge(samples(20, { height: 144 })).ok, true);
});

test('finding 12: a YouTube player that stops after 55 s fails, also when reloads add up to 90 s', () => {
  const dead = c.judge(samples(60, i => (i > 11 ? { time: 155, note: 'ump.spsrejectfailure' } : {})));
  assert.equal(dead.playing, false);
  assert.equal(dead.longest, 55);
  const reloaded = c.judge(samples(60, i => ({ time: 100 + (i % 12) * 5 })));
  assert.equal(reloaded.playing, false);
  assert.equal(reloaded.longest, 55);
});

test('ads neither count as playing nor set the height, and do not break a run', () => {
  const allAds = c.judge(samples(60, { ad: true, height: 1080 }));
  assert.equal(allAds.playing, false);
  assert.equal(allAds.longest, 0);
  const midroll = c.judge(samples(32, i => (i >= 10 && i < 16 ? { ad: true, time: i, height: 1080 } : {})));
  assert.equal(midroll.ok, true);
  assert.equal(midroll.height, 160);
});

test('findings 2 and 17: a height over the setting and theater left off each fail', () => {
  const high = c.judge(samples(20, { height: 720 }));
  assert.equal(high.playing, true);
  assert.equal(high.ok, false);
  assert.equal(c.judge(samples(20, { height: 720 }), 'source').ok, true, 'source has no cap');
  assert.equal(c.judge(samples(20, { theater: false })).ok, false);
  assert.equal(c.judge([]).ok, false, 'no sample at all');
});

test('one line per platform: what was reached, and what is wrong', () => {
  assert.equal(c.resultLine(result(), []), 'ok    YouTube  @x: playing, 160p for the 160p setting, theater on');
  assert.equal(c.resultLine(result({ samples: samples(20, { height: 720, theater: false, note: 'no quality option fits 160p' }) }), []),
    'FAIL  YouTube  @x: playing, 720p for the 160p setting: TOO HIGH, theater OFF, no quality option fits 160p');
  assert.match(c.resultLine(result({ samples: samples(3) }), []), /^FAIL  YouTube  @x: NOT PLAYING \(longest run 10 s\)/);
  assert.equal(c.resultLine(result({ platform: 'kick', username: null, samples: [] }), ['a', 'b']), '----  Kick     no live channel found (tried a, b)');
});

test('exit code: 1 for a failure, 2 when a platform could not be tried, 0 when all three work', () => {
  const none = result({ username: null, samples: [] });
  const bad = result({ samples: samples(3) });
  assert.equal(c.exitCode([result(), result(), result()]), 0);
  assert.equal(c.exitCode([result(), none]), 2);
  assert.equal(c.exitCode([none, bad]), 1, 'a failure outranks a missing channel');
});

test('the in-app half refuses any profile but the one made for the run, before main.js loads', () => {
  const src = fs.readFileSync(path.join(REPO, 'scripts', 'check-live.app.js'), 'utf8').replace(/\r\n/g, '\n');
  const guard = src.indexOf("path.join(app.getPath('userData'), '.check-live')");
  assert.ok(guard > 0 && guard < src.indexOf('process.exit(3)'));
  // Only the refusal may come before anything that touches the app.
  assert.ok(src.indexOf('process.exit(3)') < src.indexOf('appendSwitch('));
  const runner = fs.readFileSync(path.join(REPO, 'scripts', 'check-live.mjs'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(runner, /const profile = fs\.mkdtempSync\(/, 'a new folder every time');
  assert.match(runner, /'-r', path\.join\(REPO, 'scripts', 'check-live\.app\.js'\), REPO, `--user-data-dir=\$\{profile\}`/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8').replace(/\r\n/g, '\n')).scripts['check:live'], 'node scripts/check-live.mjs');
});

test('the in-app half waits for the dashboard itself, not for the first app:// page', () => {
  // On a new profile, which every run has, migrateFileOriginStorage opens a
  // hidden page of the same origin first. The run picked that one, and died
  // with it.
  const src = fs.readFileSync(path.join(REPO, 'scripts', 'check-live.app.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /w\.getURL\(\) === DASHBOARD_URL/);
  assert.doesNotMatch(src, /startsWith\('app:/);
});
