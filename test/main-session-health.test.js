// The rules that decide whether a platform session is over
// (main/session-health.js). How main.js applies them over days of re-syncs is
// tested in main-session-wiring. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  VERDICT_GAP_MS, JAR_SETTLE_MS, LAUNCH_NOTICE_GAP_MS, createExpiryJudge, resyncOutcome, kickSessionState, readSettled,
  lookAtTwitchSession, mayAnnounceAtLaunch,
} = require('../main/session-health');

const MIN = 60 * 1000;
function judgeAt(start = 1e12) {
  const time = { now: start };
  return { time, judge: createExpiryJudge({ now: () => time.now }) };
}

test('two signed-out verdicts end an account, and only when they are far enough apart to be two', () => {
  const { time, judge } = judgeAt();
  assert.equal(judge.suspect, false);
  assert.equal(judge.signedOut(), false);
  assert.equal(judge.suspect, true);
  time.now += VERDICT_GAP_MS - 1;
  assert.equal(judge.signedOut(), false, 'the same outage, asked again');
  time.now += 1;
  assert.equal(judge.signedOut(), true, 'measured from the first verdict, not the repeat');
  assert.equal(judge.suspect, false, 'starts over after an expiry');
  assert.equal(judge.signedOut(), false);
});

test('a signed-in answer, or a sign-in by hand, clears the verdict', () => {
  const { time, judge } = judgeAt();
  assert.equal(judge.signedIn(), false, 'nothing to clear');
  judge.signedOut();
  assert.equal(judge.signedIn(), true);
  time.now += 45 * MIN;
  assert.equal(judge.signedOut(), false);
  judge.reset();
  time.now += 45 * MIN;
  assert.equal(judge.signedOut(), false);
});

test('two different sessions each refused once are not one session refused twice', () => {
  const { time, judge } = judgeAt();
  judge.signedOut({ key: 'tokenA' });
  time.now += 45 * MIN;
  assert.equal(judge.signedOut({ key: 'tokenB' }), false);
  time.now += 45 * MIN;
  assert.equal(judge.signedOut({ key: 'tokenB' }), true);
});

test('a token refused, then gone, is the same session twice', () => {
  const { time, judge } = judgeAt();
  judge.signedOut({ key: 'tokenA' });
  time.now += 45 * MIN;
  assert.equal(judge.signedOut({ key: '' }), true, "Twitch's page deletes a dead token itself");
});

test('a verdict something else already gave is the second sign', () => {
  const { judge } = judgeAt();
  assert.equal(judge.signedOut({ certain: true }), true);
  assert.equal(judge.suspect, false);
});

test('a clock set back between two verdicts starts the wait over instead of blocking it', () => {
  const { time, judge } = judgeAt();
  judge.signedOut();
  time.now -= 5 * 60 * MIN;
  assert.equal(judge.signedOut(), false);
  time.now += 45 * MIN;
  assert.equal(judge.signedOut(), true);
});

test('resyncOutcome: only a clear answer moves an account', () => {
  const { time, judge } = judgeAt();
  assert.equal(resyncOutcome({ state: 'unknown', stored: true, judge }), 'keep');
  assert.equal(resyncOutcome({ state: 'unknown', stored: false, judge }), 'keep', 'a first connect is not blocked by a slow page');
  assert.equal(resyncOutcome({ state: 'unknown', stored: false, expired: true, judge }), 'disconnected');
  assert.equal(resyncOutcome({ state: 'signed-out', stored: false, judge }), 'disconnected');
  assert.equal(judge.suspect, false, 'none of those counted against an account');

  assert.equal(resyncOutcome({ state: 'signed-out', stored: true, judge }), 'keep');
  time.now += 30 * MIN;
  assert.equal(resyncOutcome({ state: 'unknown', stored: true, judge }), 'keep');
  assert.equal(judge.suspect, true, 'an unknown neither clears nor counts');
  assert.equal(resyncOutcome({ state: 'signed-out', stored: true, judge }), 'expire');

  judge.signedOut();
  assert.equal(resyncOutcome({ state: 'live', stored: true, judge }), 'keep');
  assert.equal(judge.suspect, false);
  assert.equal(resyncOutcome({ state: 'live', stored: false, expired: true, judge }), 'keep', 'an accepted session connects again');
});

test('kickSessionState: a name from the API is signed in, a deleted token is signed out, the rest is unknown', () => {
  assert.equal(kickSessionState({ name: 'me', source: 'api' }, true), 'live');
  assert.equal(kickSessionState({ name: 'me', source: 'api' }, false), 'live');
  assert.equal(kickSessionState(null, false), 'signed-out');
  assert.equal(kickSessionState({ name: 'featured', source: 'page' }, false), 'signed-out');
  assert.equal(kickSessionState(null, true), 'unknown', 'a missing XSRF header answers the same way');
});

test('readSettled looks once more, after the time an import needs to write', async () => {
  const waits = [];
  const values = ['', 'written meanwhile'];
  assert.equal(await readSettled(async () => values.shift(), async (ms) => { waits.push(ms); }), 'written meanwhile');
  assert.deepEqual(waits, [JAR_SETTLE_MS]);
  assert.equal(await readSettled(async () => 'there', async () => assert.fail('no wait when found')), 'there');
});

test('mayAnnounceAtLaunch: once a week per platform, and damage or a clock set back never silences it', () => {
  const now = 1e12;
  const week = 7 * 24 * 60 * MIN;
  assert.equal(LAUNCH_NOTICE_GAP_MS, week);
  assert.equal(mayAnnounceAtLaunch(undefined, 'kick', now), true, 'an older config');
  assert.equal(mayAnnounceAtLaunch({ kick: now }, 'kick', now), false);
  assert.equal(mayAnnounceAtLaunch({ kick: now - week + 1 }, 'kick', now), false);
  assert.equal(mayAnnounceAtLaunch({ kick: now - week }, 'kick', now), true);
  assert.equal(mayAnnounceAtLaunch({ kick: now }, 'twitch', now), true, 'each platform for itself');
  assert.equal(mayAnnounceAtLaunch({ kick: now + 1 }, 'kick', now), true, 'told in the future');
  for (const damaged of [null, 'x', 7, [], { kick: null }, { kick: '1' }, { kick: NaN }]) {
    assert.equal(mayAnnounceAtLaunch(damaged, 'kick', now), true, JSON.stringify(damaged));
  }
});

test('lookAtTwitchSession: only a 401 or a missing cookie is a no', async () => {
  const look = (tokens, answer) => {
    const reads = [...tokens];
    return lookAtTwitchSession({
      readToken: async () => (reads.length > 1 ? reads.shift() : reads[0]), askTwitch: async () => answer, pause: async () => {},
    });
  };
  assert.deepEqual(await look(['t'], { reason: 'ok', login: 'alice', status: 200 }), { state: 'live', login: 'alice' });
  assert.equal((await look([''], null)).state, 'signed-out');
  const refused = await look(['t'], { reason: 'rejected', login: '', status: 401 });
  assert.equal(refused.state, 'signed-out');
  assert.equal(refused.key, 't');
  assert.equal(refused.why.includes('t\''), false);
  assert.equal((await look(['t', ''], { reason: 'rejected', login: '', status: 401 })).state, 'signed-out', 'deleted by a page while Twitch was asked');
  assert.equal((await look(['t', 'new'], { reason: 'rejected', login: '', status: 401 })).state, 'unknown', 'a re-sync replaced it');
  for (const answer of [
    { reason: 'rejected', login: '', status: 403 },
    { reason: 'rejected', login: '', status: 200 },
    { reason: 'network', login: '', status: 429 },
    { reason: 'network', login: '', status: 503 },
    { reason: 'network', login: '', status: 0 },
    { reason: 'unexpected', login: '', status: 418 },
  ]) assert.equal((await look(['t'], answer)).state, 'unknown', JSON.stringify(answer));
});
