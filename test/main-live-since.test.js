// Gate tests for main/live-since.js: a platform's broadcast start as ISO 8601
// in UTC, whatever the PC's time zone, and a start it cannot read still
// keying the broadcast as before. The time-zone cases run the parse in a
// child process started with TZ set, as the app starts on a PC in that zone.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { execFile } = require('child_process');
const { isoOrEmpty, startFields } = require('../main/live-since');
const { sessionKeyFor } = require('../main/scan-planner');

const MODULE = path.join(__dirname, '..', 'main', 'live-since.js');
const MIN = 60 * 1000;

// What Kick's v1 channel API returns as livestream.created_at, and what its
// v2 API returns for the same broadcast.
const KICK_V1 = '2026-10-19 09:00:17';
const KICK_V2 = '2026-10-19T09:00:17.000000Z';
const KICK_UTC = '2026-10-19T09:00:17.000Z';
const KICK_MS = Date.UTC(2026, 9, 19, 9, 0, 17);

test('Kick: the zoneless v1 time is UTC, the same moment v2 gives', () => {
  assert.equal(isoOrEmpty(KICK_V1), KICK_UTC);
  assert.equal(isoOrEmpty(KICK_V2), KICK_UTC);
  assert.equal(isoOrEmpty('2026-10-19T09:00:17'), KICK_UTC, 'T without a zone is UTC too');
  assert.equal(isoOrEmpty('2026-10-19 09:00'), '2026-10-19T09:00:00.000Z', 'seconds are optional');
});

test('zoned times keep their moment: Twitch, YouTube, and any offset', () => {
  assert.equal(isoOrEmpty('2026-09-27T07:00:00Z'), '2026-09-27T07:00:00.000Z');
  assert.equal(isoOrEmpty('2026-09-27T06:00:04+00:00'), '2026-09-27T06:00:04.000Z');
  for (const v of ['2026-10-19T18:00:17+09:00', '2026-10-19T18:00:17+0900', '2026-10-19T18:00:17+09',
    '2026-10-19T04:00:17-05:00', '2026-10-19T14:45:17+05:45', '2026-10-19 09:00:17Z', '2026-10-19t09:00:17z',
    '2026-10-19T09:00:17-00:00', '2026-10-19 09:00:17+00']) {
    assert.equal(isoOrEmpty(v), KICK_UTC, v);
  }
  assert.equal(isoOrEmpty('2026-10-19T02:00:00+09:00'), '2026-10-18T17:00:00.000Z', 'an offset can move the date');
});

test('fractions are cut to milliseconds, never rounded up a second', () => {
  assert.equal(isoOrEmpty('2026-10-19 09:00:17.5'), '2026-10-19T09:00:17.500Z');
  assert.equal(isoOrEmpty('2026-10-19 09:00:17,5Z'), '2026-10-19T09:00:17.500Z', 'ISO 8601 allows a comma');
  assert.equal(isoOrEmpty('2026-10-19 09:00:17.123456'), '2026-10-19T09:00:17.123Z');
  assert.equal(isoOrEmpty('2026-10-19 09:00:17.123456+00'), '2026-10-19T09:00:17.123Z');
  assert.equal(isoOrEmpty('2026-10-19T09:00:59.9999999Z'), '2026-10-19T09:00:59.999Z');
});

test('its own output, surrounding whitespace and early years read back unchanged', () => {
  for (const v of [KICK_V1, KICK_V2, '2026-10-19T18:00:17+09:00']) {
    assert.equal(isoOrEmpty(isoOrEmpty(v)), isoOrEmpty(v), v);
  }
  assert.equal(isoOrEmpty(`  ${KICK_V1}\n`), KICK_UTC);
  assert.equal(isoOrEmpty('2024-02-29 12:00:00'), '2024-02-29T12:00:00.000Z', 'a real leap day');
  // Date.UTC would read year 50 as 1950.
  assert.equal(isoOrEmpty('0050-06-01 00:00:00'), '0050-06-01T00:00:00.000Z');
});

test('anything that is not a real time is "", never a guess', () => {
  for (const v of [undefined, null, 0, KICK_MS, {}, [], true, '', '   ', 'not a date', 'soon', '1',
    '2026-10-19', '09:00:17', 'Mon Oct 19 2026 09:00:17 GMT', '2026-1-9 9:00', '2026-10-19  09:00:17',
    '2026-10-19T09:00:17.Z', '2026-10-19T09:00:17,Z', '2026-10-19T09:00:17 Z', '2026-10-19T09:00:17+9:00',
    '2026-10-19T09:00:17+090', '2026-10-19 09:00:17 UTC',
    // Out of range. Date.parse moves the first two and 24:00 forward (Feb 30
    // becomes Mar 2) and rejects the rest; Date's setters would move every
    // date and time here rather than refuse it.
    '2026-02-30 09:00:00', '2026-02-29 12:00:00', '2026-13-01 00:00:00', '2026-00-10 00:00:00',
    '2026-10-00 00:00:00', '2026-10-32 00:00:00', '2026-10-19 24:00:00', '2026-10-19 23:60:00',
    '2026-10-19 23:59:60', '2026-10-19 10:60:00', '2026-10-19 10:59:60', '2026-10-19 99:99:99',
    '2026-10-19T09:00:17+24:00', '2026-10-19T09:00:17+09:60',
    // An offset would push the year out of four digits.
    '0000-01-01T00:30:00+01:00', '9999-12-31T23:30:00-01:00']) {
    assert.equal(isoOrEmpty(v), '', JSON.stringify(v));
  }
});

test('startFields: a readable start is liveSince alone', () => {
  assert.deepEqual(startFields(KICK_V1), { liveSince: KICK_UTC });
  // Nothing sent: no start and no id, so the day is the key, as before.
  for (const v of [undefined, null, '', 0, false]) assert.deepEqual(startFields(v), { liveSince: '' }, String(v));
});

test('startFields: an unreadable start keeps the key its raw text gave, and only loses its uptime', () => {
  const kick = fields => ({ platform: 'kick', username: 'Someone', isLive: true, ...fields });
  for (const v of ['2026-10-19 09:00:17 UTC', '0000-00-00 00:00:00', 'soon', '   ', 1792400417000, { at: 1 }]) {
    const fields = startFields(v);
    assert.equal(fields.liveSince, '', String(v));
    // What main.js passed as liveSince before, keyed as sessionKeyFor keys it.
    assert.equal(sessionKeyFor(kick(fields), 0), sessionKeyFor(kick({ liveSince: v }), 0), String(v));
  }
  assert.deepEqual(startFields('2026-10-19 09:00:17 UTC'), { liveSince: '', sessionId: '2026-10-19 09:00:17' });
});

test('dedupe: a readable Kick start keys the broadcast by its UTC moment', () => {
  const kick = createdAt => ({ platform: 'kick', username: 'Someone', isLive: true, ...startFields(createdAt) });
  const key = sessionKeyFor(kick(KICK_V1), 0);
  assert.equal(key, 'kick:someone:2026-10-19T09:00:17');
  assert.equal(sessionKeyFor(kick('2026-10-19 09:00:17.987'), 0), key, 'the key ignores the fraction');
  // main.js reads only v1; a move to v2 would keep every key.
  assert.equal(sessionKeyFor(kick(KICK_V2), 0), key);
});

// Runs the parse in a fresh Node with TZ set. Each row also holds what the
// dashboard computes: new Date(liveSince).getTime() (src/multi-lurk.js), on
// the raw value as before the fix and on the normalized one main.js now sends.
const CHILD = `
const { isoOrEmpty } = require(process.argv[1]);
const cases = JSON.parse(process.argv[2]);
const ms = v => { const t = new Date(v).getTime(); return Number.isFinite(t) ? t : null; };
process.stdout.write(JSON.stringify({
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  offsetOct19: new Date(2026, 9, 19, 12).getTimezoneOffset(),
  rows: cases.map(v => ({ v, iso: isoOrEmpty(v), raw: ms(v), fixed: ms(isoOrEmpty(v)) })),
}));`;

function parseIn(tz, cases) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', CHILD, MODULE, JSON.stringify(cases)],
      { env: { ...process.env, TZ: tz }, timeout: 10000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`${tz}: ${err.message}\n${stderr}`));
        resolve(JSON.parse(stdout));
      });
  });
}

// Uptime in minutes as cellMetaHTML in src/multi-lurk.js computes it.
const uptime = (now, started) => Math.max(0, Math.floor((now - started) / 60000));

for (const [tz, offset, rawUptime] of [
  // East of UTC, the raw parse put the start 9 hours early: 1h30m read 10h30m.
  ['Asia/Tokyo', -540, 630],
  // West of UTC, 4 hours late (EDT): no uptime shown for the first 4 hours.
  ['America/New_York', 240, 0],
]) {
  test(`TZ=${tz}: the dashboard shows Kick's real uptime`, async () => {
    const out = await parseIn(tz, [KICK_V1, KICK_V2]);
    // The child really ran in this zone: a TZ the runtime ignored would leave
    // it on the PC's own, and the asserts below would then say so less plainly.
    assert.equal(out.zone, tz);
    assert.equal(out.offsetOct19, offset);
    const [v1, v2] = out.rows;
    // The bug, reproduced in this zone: the raw text read as local time.
    assert.equal(v1.raw - KICK_MS, offset * MIN);
    // The fix: main.js sends the normalized time, which every zone reads alike.
    assert.equal(v1.iso, KICK_UTC);
    assert.equal(v1.fixed, KICK_MS);
    assert.equal(v2.iso, KICK_UTC);
    assert.equal(v2.fixed, KICK_MS);
    const now = KICK_MS + 90 * MIN;
    assert.equal(uptime(now, v1.raw), rawUptime);
    assert.equal(uptime(now, v1.fixed), 90);
  });
}

// isoOrEmpty never reads local time; this keeps it so. Zones whose offsets
// are not whole hours or reach the date line, at times half an hour after a
// 2026 clock change in one of them (Chicago, St John's, London, Lord Howe,
// Chatham), where a parse that used local time or local setters would go
// wrong, plus a year end and a leap day. Each zone is proved applied by its
// offset on 2026-10-19 (getTimezoneOffset, so east is negative), not its
// name: ICU still reports Asia/Kolkata as Asia/Calcutta.
const SWEEP_ZONES = [
  ['UTC', 0], ['Europe/London', -60], ['America/Chicago', 300], ['America/St_Johns', 150],
  ['Asia/Kolkata', -330], ['Asia/Kathmandu', -345], ['Australia/Lord_Howe', -660],
  ['Pacific/Chatham', -825], ['Pacific/Kiritimati', -840], ['Pacific/Pago_Pago', 660],
];
const SWEEP_CASES = [
  [KICK_V1, KICK_UTC],
  ['2026-03-08 08:30:00', '2026-03-08T08:30:00.000Z'],
  ['2026-11-01 07:30:00', '2026-11-01T07:30:00.000Z'],
  ['2026-11-01 05:00:00', '2026-11-01T05:00:00.000Z'],
  ['2026-03-29 01:30:00', '2026-03-29T01:30:00.000Z'],
  ['2026-10-25 01:30:00', '2026-10-25T01:30:00.000Z'],
  ['2026-10-03 16:00:00', '2026-10-03T16:00:00.000Z'],
  ['2026-09-26 14:30:00', '2026-09-26T14:30:00.000Z'],
  ['2026-12-31 23:59:59.999', '2026-12-31T23:59:59.999Z'],
  ['2028-02-29 00:00:00', '2028-02-29T00:00:00.000Z'],
];

test('every zone reads every Kick time as the same UTC moment', async () => {
  const runs = await Promise.all(SWEEP_ZONES.map(([tz]) => parseIn(tz, SWEEP_CASES.map(c => c[0]))));
  runs.forEach((out, i) => {
    const [tz, offset] = SWEEP_ZONES[i];
    assert.equal(out.offsetOct19, offset, tz);
    out.rows.forEach((row, j) => {
      const [input, expected] = SWEEP_CASES[j];
      assert.equal(row.iso, expected, `${tz} ${input}`);
      assert.equal(row.fixed, Date.parse(expected), `${tz} ${input}`);
    });
  });
});
