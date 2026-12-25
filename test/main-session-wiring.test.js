// The account, re-sync and session-check code of main.js itself, played over
// simulated days (see main-session-lab.js): the app's 45-minute checks against
// the extension's 30-minute re-syncs, and Connect clicks through the real
// receiver and the extension's own request code. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createLab, googleCookies, kickCookies, twitchCookies, YT_LIVE, YT_DEAD, MIN, HOUR } = require('./main-session-lab');
const { makeStorage } = require('./extension-fakes');

const youtubeCheck = (main) => main.checkYouTubeSessionHealth();
const twitchCheck = (main) => main.checkTwitchSessionHealth();
const kickCheck = (main) => main.checkKickSessionHealth();
const titles = (lab) => lab.notes.map((n) => n.title);
const values = (jar) => jar.all().map((c) => `${c.domain} ${c.name}=${c.value}`).sort();
const token = (letter) => letter.repeat(30);
const EXPIRY = Date.UTC(2027, 0, 25) / 1000;

// ── Finding 23 and accounts#2: YouTube ──────────────────────────────────────

// YouTube's page deletes the youtube.com half of a session it refuses.
const refusingPage = (lab) => {
  for (const name of ['SID', 'HSID', 'SSID', 'SAPISID', '__Secure-1PSID']) lab.jar.drop(name, 'youtube.com');
  return YT_DEAD;
};

for (const stored of ['@me', 'YouTube User']) {
  test(`23: a dead YouTube session the extension keeps re-syncing expires once in 72 h (${stored})`, async () => {
    const lab = createLab({ accounts: { youtube: stored }, youtube: refusingPage });
    await lab.play({ hours: 72, platform: 'youtube', check: youtubeCheck, cookies: () => googleCookies('dead') });
    assert.equal(lab.main.config.accounts.youtube, undefined);
    assert.equal(lab.expired('youtube'), 1);
    assert.deepEqual(titles(lab), ['YouTube session expired']);
    assert.equal(lab.connects('youtube'), 0, 'never announced as connected again');
    assert.ok(lab.notes[0].at <= HOUR, `noticed after ${lab.notes[0].at / MIN} minutes`);
    // Nor does the next launch rebuild it from the cookies left in the jar.
    await lab.settle(lab.main.validateSavedSessions());
    assert.equal(lab.main.config.accounts.youtube, undefined);
    assert.equal(lab.connects('youtube'), 0);
  });
}

test('23: a session that dies between re-syncs and is revived by each of them never expires', async () => {
  // Google signs the app's copy out; the browser's cookies are good again.
  for (const phase of [2, 12, 22, 29]) {
    const lab = createLab({
      accounts: { youtube: '@me' },
      youtube: (l) => (l.lastSync !== null && l.clock.now - l.lastSync <= 10 * MIN ? YT_LIVE : YT_DEAD),
    });
    await lab.play({ hours: 72, platform: 'youtube', check: youtubeCheck, cookies: () => googleCookies('good'), syncFrom: phase * MIN });
    assert.equal(lab.expired('youtube'), 0, `re-syncs from minute ${phase}`);
    assert.deepEqual(lab.notes, []);
    assert.equal(lab.main.config.accounts.youtube, '@me');
  }
});

test('23: pages that never answer change nothing', async () => {
  // The placeholder has every re-sync load a page, the real name none.
  for (const stored of ['@me', 'YouTube User']) {
    const lab = createLab({ accounts: { youtube: stored }, youtube: () => null });
    await lab.play({ hours: 72, platform: 'youtube', check: youtubeCheck, cookies: () => googleCookies('any') });
    assert.equal(lab.main.config.accounts.youtube, stored);
    assert.deepEqual(lab.notes, []);
  }
});

test('23: a dead session with a failed page load now and then is still announced once', async () => {
  let load = 0;
  const lab = createLab({ accounts: { youtube: '@me' }, youtube: () => (load++ % 3 === 2 ? null : YT_DEAD) });
  await lab.play({ hours: 72, platform: 'youtube', check: youtubeCheck, cookies: () => googleCookies('dead') });
  assert.equal(lab.main.config.accounts.youtube, undefined);
  assert.equal(lab.expired('youtube'), 1);
  assert.equal(lab.connects('youtube'), 0);
});

test('23: verdicts that arrive after the re-sync answered count the same', async () => {
  // 12 s to load and 6 s to settle: past the 15 s a re-sync waits.
  const dead = createLab({ accounts: { youtube: 'YouTube User' }, youtube: () => YT_DEAD, loadMs: 12000 });
  await dead.play({ hours: 24, platform: 'youtube', check: async () => {}, cookies: () => googleCookies('dead') });
  assert.equal(dead.main.config.accounts.youtube, undefined);
  assert.equal(dead.expired('youtube'), 1);
  assert.equal(dead.connects('youtube'), 0);
  assert.equal(dead.main.autoSync.youtube.ok, false, 'Platform Logins shows the refusal, not the earlier success');

  const live = createLab({ accounts: { youtube: 'YouTube User' }, youtube: () => YT_LIVE, loadMs: 12000 });
  await live.play({ hours: 24, platform: 'youtube', check: youtubeCheck, cookies: () => googleCookies('good') });
  assert.equal(live.main.config.accounts.youtube, '@me');
  assert.equal(live.expired('youtube'), 0);
});

test('23: an ended YouTube account comes back by itself once the browser signs in again', async () => {
  let dead = true;
  const lab = createLab({ accounts: { youtube: '@me' }, youtube: () => (dead ? YT_DEAD : YT_LIVE) });
  const cookies = () => googleCookies(dead ? 'dead' : 'new');
  await lab.play({ hours: 6, platform: 'youtube', check: youtubeCheck, cookies });
  assert.equal(lab.main.config.accounts.youtube, undefined);
  dead = false;
  await lab.play({ hours: 6, platform: 'youtube', check: youtubeCheck, cookies });
  assert.equal(lab.main.config.accounts.youtube, '@me');
  assert.equal(lab.connects('youtube'), 1);
  assert.equal(lab.notes.length, 1);
  assert.equal(lab.main.config.youtubeExpiredFingerprint, undefined);
});

test('23: re-checking a re-sync does not rename a known account on one page load', async () => {
  let dead = true;
  const lab = createLab({ accounts: { youtube: '@me' }, youtube: () => (dead ? YT_DEAD : { ...YT_LIVE, name: 'Account menu', nameSource: 'avatar' }) });
  await lab.settle(youtubeCheck(lab.main));
  dead = false;
  await lab.clock.advance(20 * MIN);
  assert.equal((await lab.extension('youtube', googleCookies('good'), { auto: true })).success, true);
  assert.equal(lab.main.config.accounts.youtube, '@me');
});

// One launch: the look at the saved sessions 6 s in, the first check at 45 s,
// and the next one 45 minutes later.
const youtubeLaunch = async (lab, { checks = 1 } = {}) => {
  await lab.settle(lab.main.validateSavedSessions());
  for (let i = 0; i < checks; i++) {
    await lab.clock.advance(i ? 45 * MIN : 39 * 1000);
    await lab.settle(youtubeCheck(lab.main));
  }
};

test('a launch asks YouTube before it connects a session no account is stored for', async () => {
  // [the session in the jar, YouTube reachable at the first check, a marker]
  for (const [session, up, marker] of [['dead', true, true], ['dead', true, false], ['dead', false, true], ['new', true, false], ['new', true, true], ['new', false, false]]) {
    let online = up;
    const { page } = CLICKS.youtube;
    const lab = createLab({
      youtube: (l) => (online ? (session === 'dead' ? refusingPage(l) : page(l)) : null),
      config: marker ? { youtubeExpiredFingerprint: 'of-cookies-youtube-refused-before' } : {},
    });
    for (const c of googleCookies(session)) await lab.jar.set({ ...c, url: `https://${c.domain.slice(1)}` });
    const label = `${session}, YouTube ${up ? 'up' : 'down'}, ${marker ? 'a' : 'no'} marker`;
    await lab.settle(lab.main.validateSavedSessions());
    assert.equal(lab.main.config.accounts.youtube, undefined, `${label}: not as an unconfirmed "YouTube User"`);
    assert.equal(lab.connects('youtube'), 0, label);
    await lab.clock.advance(39 * 1000);
    await lab.settle(youtubeCheck(lab.main));
    const connected = session === 'new' && up ? '@me' : undefined;
    assert.equal(lab.main.config.accounts.youtube, connected, label);
    assert.equal(lab.connects('youtube'), connected ? 1 : 0, label);
    // Whatever kept YouTube from answering is over by the next check.
    const pages = lab.pages;
    online = true;
    await lab.clock.advance(45 * MIN);
    await lab.settle(youtubeCheck(lab.main));
    assert.equal(lab.main.config.accounts.youtube, session === 'new' ? '@me' : undefined, `${label}, 45 minutes later`);
    if (up && session === 'dead') assert.equal(lab.pages, pages, `${label}: asked once, not at every check`);
    assert.equal(!!lab.main.config.youtubeExpiredFingerprint, session === 'dead', `${label}: a refused session is remembered`);
    assert.deepEqual(titles(lab), [], label);
    assert.equal(lab.expired('youtube'), 0, label);
  }
});

test('a dead YouTube session is announced once, however many launches and failed page loads follow', async () => {
  let online = true;
  const lab = createLab({ accounts: { youtube: '@me' }, youtube: (l) => (online ? refusingPage(l) : null) });
  const sync = () => lab.extension('youtube', googleCookies('dead'), { auto: true });
  await lab.play({ hours: 5, platform: 'youtube', check: youtubeCheck, cookies: () => googleCookies('dead') });
  assert.deepEqual(titles(lab), ['YouTube session expired']);
  // Refused, YouTube's page has deleted half of the session; a re-sync it does
  // not answer writes that half again. So no two launches find the same
  // cookies, and none of them the ones the expiry marker is about.
  for (let day = 1; day <= 5; day++) {
    online = false;
    await sync();
    for (let launch = 1; launch <= 2; launch++) {
      online = true;
      await lab.clock.advance(3 * HOUR);
      await youtubeLaunch(lab, { checks: 2 });
      assert.equal(lab.main.config.accounts.youtube, undefined, `day ${day}, launch ${launch}`);
    }
  }
  assert.deepEqual(titles(lab), ['YouTube session expired']);
  assert.equal(lab.connects('youtube'), 0);
});

test('a launch in the middle of a re-sync, and one after a Connect the app was closed in, connect no dead YouTube session', async () => {
  const lab = createLab({ youtube: refusingPage });
  const sync = lab.extension('youtube', googleCookies('dead'), { auto: true });
  await lab.clock.advance(3000);
  await lab.settle(lab.main.validateSavedSessions());
  assert.equal((await sync).success, false);
  await youtubeLaunch(lab, { checks: 2 });
  assert.deepEqual([lab.main.config.accounts.youtube, lab.connects('youtube'), titles(lab)], [undefined, 0, []]);

  // The user signed out, then clicked Connect with a session that turned out
  // dead; the app was closed before YouTube answered. A sign-out is not undone.
  const closed = createLab({ youtube: refusingPage, config: { signedOutPlatforms: { youtube: 1798156800000 } } });
  for (const c of googleCookies('dead')) await closed.jar.set({ ...c, url: `https://${c.domain.slice(1)}` });
  await youtubeLaunch(closed, { checks: 2 });
  assert.deepEqual([closed.main.config.accounts.youtube, closed.connects('youtube'), titles(closed)], [undefined, 0, []]);
});

test('a re-sync cut short by a refused Connect does not make YouTube forget that it ended the account', async () => {
  let online = true;
  const lab = createLab({ accounts: { youtube: '@me' }, youtube: (l) => (online ? refusingPage(l) : null) });
  await lab.play({ hours: 2, platform: 'youtube', check: youtubeCheck, cookies: () => googleCookies('dead') });
  assert.deepEqual(titles(lab), ['YouTube session expired']);
  const sync = lab.extension('youtube', googleCookies('dead'), { auto: true });
  await lab.clock.advance(3000);
  assert.equal((await lab.extension('youtube', googleCookies('dead'))).success, false);
  assert.equal((await sync).code, 'SUPERSEDED');
  online = false;
  assert.equal((await lab.extension('youtube', googleCookies('dead'), { auto: true })).success, false);
  assert.deepEqual([lab.main.config.accounts.youtube, lab.connects('youtube')], [undefined, 0]);
  // A sign-in in the browser ends the matter, once YouTube confirms it.
  const late = createLab({ youtube: CLICKS.youtube.page, loadMs: 12000, config: { youtubeExpiredFingerprint: 'x' } });
  await late.extension('youtube', googleCookies('new'), { auto: true });
  assert.equal(late.main.config.youtubeExpiredFingerprint, 'x', 'not before YouTube has answered');
  await late.clock.advance(MIN);
  assert.deepEqual([late.main.config.accounts.youtube, late.main.config.youtubeExpiredFingerprint], ['@me', undefined]);
});

test('a stored YouTube account goes through a launch untouched, with or without a network', async () => {
  for (const online of [true, false]) {
    const lab = createLab({ accounts: { youtube: '@me' }, youtube: (l) => (online ? CLICKS.youtube.page(l) : null) });
    const before = await withYouTube(lab);
    await youtubeLaunch(lab, { checks: 4 });
    assert.equal(lab.main.config.accounts.youtube, '@me');
    assert.deepEqual([lab.connects('youtube'), lab.expired('youtube'), titles(lab), lab.main.config.youtubeExpiredFingerprint], [0, 0, [], undefined]);
    assert.deepEqual(values(lab.jar), before);
  }
});

test('a YouTube sign-out while a launch is still asking about the found session is not undone', async () => {
  const lab = createLab({ youtube: CLICKS.youtube.page });
  await withYouTube(lab);
  await lab.settle(lab.main.validateSavedSessions());
  const check = youtubeCheck(lab.main);
  await lab.clock.advance(3000);
  assert.equal((await lab.invoke('logout-platform', { platform: 'youtube' })).success, true);
  await lab.settle(check);
  await lab.settle(youtubeCheck(lab.main));
  assert.deepEqual([lab.main.config.accounts.youtube, lab.connects('youtube'), values(lab.jar)], [undefined, 0, []]);
});

// ── Finding 24 and accounts#1: Twitch and Kick ──────────────────────────────

const twitchLab = (answer, accounts = { twitch: 'alice' }) => {
  const lab = createLab({ accounts, twitch: answer });
  return lab.jar.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: token('a'), domain: '.twitch.tv' }).then(() => lab);
};

test('24: a revoked Twitch token ends the account once, on the second refusal, and keeps the cookie', async () => {
  const lab = await twitchLab(() => ({ status: 401 }));
  assert.equal(await lab.settle(twitchCheck(lab.main)), 'suspect');
  assert.equal(lab.main.config.accounts.twitch, 'alice', 'one refusal is only a warning');
  await lab.play({ hours: 24, platform: 'twitch', check: twitchCheck });
  assert.equal(lab.main.config.accounts.twitch, undefined);
  assert.equal(lab.expired('twitch'), 1);
  assert.deepEqual(titles(lab), ['Twitch session expired']);
  assert.equal(lab.jar.all().length, 1, 'cookies are left alone');
  assert.ok(!lab.log.join('\n').includes(token('a')), 'the token is never logged');
});

test('24: nothing but a repeated 401 ends a Twitch account', async () => {
  let n = 0;
  const cases = {
    'a 401 now and then': () => (n++ % 2 ? { status: 200, login: 'alice' } : { status: 401 }),
    403: () => ({ status: 403 }),
    429: () => ({ status: 429 }),
    500: () => ({ status: 500 }),
    offline: () => ({ status: 0 }),
    '200 without a user': () => ({ status: 200, login: '' }),
  };
  for (const [name, answer] of Object.entries(cases)) {
    const lab = await twitchLab(answer);
    await lab.play({ hours: 24, platform: 'twitch', check: twitchCheck });
    assert.ok(lab.twitchAsked >= 32, `${name}: asked ${lab.twitchAsked} times`);
    assert.equal(lab.main.config.accounts.twitch, 'alice', name);
    assert.deepEqual(lab.notes, [], name);
  }
});

test('24: a re-sync Twitch accepts wipes out an earlier refusal of the same token', async () => {
  let answer = { status: 200, login: 'alice' };
  const lab = createLab({ twitch: () => answer });
  assert.equal((await lab.extension('twitch', twitchCookies(token('a')))).success, true);
  answer = { status: 401 };
  assert.equal(await lab.settle(twitchCheck(lab.main)), 'suspect');
  await lab.clock.advance(30 * MIN);
  answer = { status: 200, login: 'alice' };
  assert.equal((await lab.extension('twitch', twitchCookies(token('a')), { auto: true })).success, true);
  // One refusal before Twitch's yes and one after are not two in a row.
  await lab.clock.advance(15 * MIN);
  answer = { status: 401 };
  assert.equal(await lab.settle(twitchCheck(lab.main)), 'suspect');
  assert.deepEqual([lab.main.config.accounts.twitch, lab.expired('twitch'), titles(lab)], ['alice', 0, []]);
  // Two in a row still are.
  await lab.clock.advance(45 * MIN);
  assert.equal(await lab.settle(twitchCheck(lab.main)), 'expired');
  assert.deepEqual(titles(lab), ['Twitch session expired']);
});

test('24: two different Twitch tokens refused once each do not end the account', async () => {
  const lab = await twitchLab(() => ({ status: 401 }));
  await lab.settle(twitchCheck(lab.main));
  await lab.jar.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: token('b'), domain: '.twitch.tv' });
  await lab.clock.advance(45 * MIN);
  assert.equal(await lab.settle(twitchCheck(lab.main)), 'suspect');
  assert.equal(lab.main.config.accounts.twitch, 'alice');
});

test('24: a re-sync landing while Twitch is asked, or while it writes, is not an expiry', async () => {
  let asked = null;
  const lab = createLab({ accounts: { twitch: 'alice' }, twitch: (t) => (t === token('a') ? asked() : { status: 200, login: 'alice' }) });
  await lab.jar.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: token('a'), domain: '.twitch.tv' });
  asked = async () => {
    await lab.jar.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: token('b'), domain: '.twitch.tv' });
    return { status: 401 };
  };
  assert.equal(await lab.settle(lab.main.checkTwitchSessionHealth({ reason: 'login-page' })), 'unknown');
  // Between the old cookie's removal and the new one's write.
  lab.jar.drop('auth-token', 'twitch.tv');
  const check = lab.main.checkTwitchSessionHealth();
  await lab.clock.advance(1000);
  await lab.jar.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: token('b'), domain: '.twitch.tv' });
  assert.equal(await lab.settle(check), 'live');
  assert.equal(lab.main.config.accounts.twitch, 'alice');
});

test('24: a check corrects the Twitch name when another account is signed in', async () => {
  const lab = await twitchLab(() => ({ status: 200, login: 'bob' }));
  assert.equal(await lab.settle(twitchCheck(lab.main)), 'live');
  assert.equal(lab.main.config.accounts.twitch, 'bob');
  assert.equal(lab.connects('twitch'), 1);
});

test('24: a disabled platform is not checked, and notifications can be off', async () => {
  const off = createLab({ accounts: { twitch: 'alice' }, twitch: () => ({ status: 401 }), config: { twitchEnabled: false } });
  await off.play({ hours: 6, platform: 'twitch', check: twitchCheck });
  assert.equal(off.main.config.accounts.twitch, 'alice');
  const quiet = createLab({ accounts: { twitch: 'alice' }, config: { notificationsEnabled: false } });
  await quiet.play({ hours: 6, platform: 'twitch', check: twitchCheck });
  assert.equal(quiet.expired('twitch'), 1);
  assert.deepEqual(quiet.notes, []);
});

test('22: the dashboard reporting a cell on the login page is what starts that check', async () => {
  const lab = await twitchLab(() => ({ status: 401 }));
  await lab.invoke('report-playback', [{ key: 'twitch:chan', state: 'login' }]);
  await lab.clock.advance(MIN);
  assert.equal(lab.twitchAsked, 0, 'not an open cell');
  await lab.invoke('update-active-tabs', ['twitch:chan']);
  await lab.invoke('report-playback', [{ key: 'twitch:chan', state: 'playing' }]);
  await lab.clock.advance(MIN);
  assert.equal(lab.twitchAsked, 0);
  // The dashboard repeats itself every 15 s for as long as the cell sits there.
  for (let i = 0; i < 8; i++) {
    await lab.invoke('report-playback', [{ key: 'twitch:chan', state: 'login' }]);
    await lab.clock.advance(15 * 1000);
  }
  assert.deepEqual([lab.twitchAsked, lab.expired('twitch')], [1, 1]);
  assert.deepEqual(titles(lab), ['Twitch session expired']);
});

test('22: a cell stuck on the Twitch login page has a dead session ended at once, at most one check per 10 minutes', async () => {
  // The page deletes a dead token itself, so there may be no cookie left.
  for (const cookieLeft of [true, false]) {
    const lab = await twitchLab(() => ({ status: 401 }));
    if (!cookieLeft) lab.jar.drop('auth-token', 'twitch.tv');
    assert.equal(await lab.settle(lab.main.checkTwitchSessionHealth({ reason: 'login-page' })), 'expired');
    assert.equal(lab.main.config.accounts.twitch, undefined);
    assert.deepEqual(titles(lab), ['Twitch session expired']);
    assert.equal(await lab.settle(lab.main.checkTwitchSessionHealth({ reason: 'login-page' })), 'skipped');
  }
  const live = await twitchLab(() => ({ status: 200, login: 'alice' }));
  assert.equal(await live.settle(live.main.checkTwitchSessionHealth({ reason: 'login-page' })), 'live');
  assert.equal(await live.settle(live.main.checkTwitchSessionHealth({ reason: 'login-page' })), 'skipped');
  assert.equal(live.twitchAsked, 1);
  await live.clock.advance(10 * MIN);
  assert.equal(await live.settle(live.main.checkTwitchSessionHealth({ reason: 'login-page' })), 'live');
  assert.equal(live.twitchAsked, 2);
  const offline = await twitchLab(() => ({ status: 0 }));
  assert.equal(await offline.settle(offline.main.checkTwitchSessionHealth({ reason: 'login-page' })), 'unknown');
  assert.equal(offline.main.config.accounts.twitch, 'alice');
});

test('accounts#1: launching with a dead Twitch token connects nothing, and clears a placeholder', async () => {
  const none = await twitchLab(() => ({ status: 401 }), {});
  await none.settle(none.main.validateSavedSessions());
  assert.equal(none.main.config.accounts.twitch, undefined);
  assert.equal(none.connects('twitch'), 0);
  assert.deepEqual(none.notes, []);

  const placeholder = await twitchLab(() => ({ status: 401 }), { twitch: 'Twitch User' });
  await placeholder.settle(placeholder.main.validateSavedSessions());
  assert.equal(placeholder.main.config.accounts.twitch, undefined);
  assert.equal(placeholder.expired('twitch'), 1);
  assert.deepEqual(titles(placeholder), ['Twitch session expired'], 'it was shown as connected, so its end is told');
});

test('accounts#1: launching before the network is up connects a Twitch token once Twitch confirms it', async () => {
  let online = false;
  const lab = await twitchLab(() => (online ? { status: 200, login: 'alice' } : { status: 0 }), {});
  await lab.settle(lab.main.validateSavedSessions());
  assert.equal(lab.main.config.accounts.twitch, undefined, 'not as an unconfirmed "Twitch User"');
  assert.equal(await lab.settle(twitchCheck(lab.main)), 'unknown');
  online = true;
  assert.equal(await lab.settle(twitchCheck(lab.main)), 'live');
  assert.equal(lab.main.config.accounts.twitch, 'alice');
  assert.equal(lab.connects('twitch'), 1);

  // An account already named keeps its name through the same launch.
  const named = await twitchLab(() => ({ status: 0 }), { twitch: 'Twitch User' });
  await named.settle(named.main.validateSavedSessions());
  assert.equal(named.main.config.accounts.twitch, 'Twitch User');
});

test('24: a Kick account whose session_token is gone twice in a row ends once; gone once, it stays', async () => {
  const gone = createLab({ accounts: { kick: 'me' } });
  await gone.play({ hours: 24, platform: 'kick', check: kickCheck });
  assert.equal(gone.main.config.accounts.kick, undefined);
  assert.equal(gone.expired('kick'), 1);
  assert.deepEqual(titles(gone), ['Kick session expired']);

  const back = createLab({ accounts: { kick: 'me' } });
  await back.settle(kickCheck(back.main));
  await back.jar.set({ url: 'https://kick.com', name: 'session_token', value: 't', domain: '.kick.com' });
  await back.clock.advance(45 * MIN);
  await back.settle(kickCheck(back.main));
  back.jar.drop('session_token', 'kick.com');
  await back.clock.advance(45 * MIN);
  await back.settle(kickCheck(back.main));
  assert.equal(back.main.config.accounts.kick, 'me');
  assert.deepEqual(back.notes, []);
});

// Kick's own page: names the user, or deletes a token its API refuses.
const kickPage = (accepts) => (lab) => {
  const cookie = lab.jar.all().find((c) => c.name === 'session_token');
  if (cookie && accepts(cookie.value)) return { name: 'me', source: 'api' };
  lab.jar.drop('session_token', 'kick.com');
  return { name: null, source: null, tried: [] };
};

test('24: a dead Kick session the browser keeps re-syncing ends once, and does not come back as "Kick User"', async () => {
  const lab = createLab({ accounts: { kick: 'me' }, kick: kickPage(() => false) });
  const visit = (l) => { l.jar.drop('session_token', 'kick.com'); }; // a Kick cell opened just before
  await lab.play({ hours: 72, platform: 'kick', check: kickCheck, cookies: () => kickCookies('dead'), onTick: (l, kind) => { if (kind === 'check') visit(l); } });
  assert.equal(lab.main.config.accounts.kick, undefined);
  assert.equal(lab.expired('kick'), 1);
  assert.equal(lab.connects('kick'), 0);
  assert.deepEqual(titles(lab), ['Kick session expired']);

  const live = createLab({ accounts: { kick: 'me' }, kick: kickPage(() => true) });
  await live.play({ hours: 72, platform: 'kick', check: kickCheck, cookies: () => kickCookies('good') });
  assert.equal(live.main.config.accounts.kick, 'me');
  assert.deepEqual(live.notes, []);
});

// ── Finding 25: Connect in the extension ────────────────────────────────────

async function withYouTube(lab) {
  for (const c of googleCookies('old')) await lab.jar.set({ ...c, url: `https://${c.domain.slice(1)}` });
  return values(lab.jar);
}

test('25: Connect YouTube with a session YouTube refuses twice says so and puts the old one back', async () => {
  const lab = createLab({ accounts: { youtube: '@me' }, youtube: () => YT_DEAD });
  const before = await withYouTube(lab);
  const answer = await lab.extension('youtube', googleCookies('dead'));
  assert.equal(answer.success, false);
  assert.match(answer.error, /signed out inside Stream Lurker\. Nothing was changed: your previous YouTube session was put back as it was\./);
  assert.match(answer.error, /click Connect YouTube again\.$/);
  assert.equal(lab.pages, 2, 'asked twice before refusing');
  assert.equal(lab.main.config.accounts.youtube, '@me');
  assert.deepEqual(values(lab.jar), before);
  assert.equal(lab.connects('youtube'), 0);

  const fresh = createLab({ youtube: () => YT_DEAD });
  const none = await fresh.extension('youtube', googleCookies('dead'));
  assert.equal(none.success, false);
  assert.match(none.error, /Nothing was changed\. Open youtube\.com/);
  assert.deepEqual(values(fresh.jar), []);
  assert.equal(fresh.main.config.accounts.youtube, undefined);
});

test('25: one odd page load does not refuse a Connect; no answer connects, unconfirmed', async () => {
  let loads = 0;
  const lab = createLab({
    youtube: (l) => (loads++ && l.jar.all().some((c) => c.name === '__Secure-1PSID' && c.domain === '.youtube.com') ? YT_LIVE : refusingPage(l)),
  });
  const second = await lab.extension('youtube', googleCookies('new'));
  assert.deepEqual([second.success, second.username, second.verified], [true, '@me', true]);

  const slow = createLab({ youtube: () => null });
  const answer = await slow.extension('youtube', googleCookies('new'));
  assert.equal(answer.success, true);
  assert.equal(answer.verified, false);
  assert.equal(slow.main.config.accounts.youtube, 'YouTube User');
});

test('25: re-syncs are held off while a Connect click waits, so the restored jar is the old one', async () => {
  const lab = createLab({ accounts: { youtube: '@me' }, youtube: () => YT_DEAD });
  const before = await withYouTube(lab);
  const click = lab.extension('youtube', googleCookies('dead'));
  await lab.clock.advance(3000);
  const sync = await lab.extension('youtube', googleCookies('sync'), { auto: true });
  assert.equal(sync.success, false);
  assert.equal((await click).success, false);
  assert.deepEqual(values(lab.jar), before);
  // And they work again afterwards.
  assert.equal((await lab.extension('youtube', googleCookies('sync'), { auto: true })).success, true);
});

test('25: a check that falls inside a refused Connect does not judge the account by its cookies', async () => {
  for (const [platform, check, account] of [['youtube', youtubeCheck, '@me'], ['kick', kickCheck, 'me']]) {
    const lab = createLab({ accounts: { [platform]: account }, youtube: () => YT_DEAD, kick: kickPage((t) => t === 'old') });
    if (platform === 'youtube') await withYouTube(lab);
    // One verdict is already pending from before the browser re-synced.
    await lab.settle(check(lab.main));
    for (const c of kickCookies('old')) await lab.jar.set({ ...c, url: 'https://kick.com' });
    await lab.clock.advance(20 * MIN);
    const click = lab.extension(platform, platform === 'youtube' ? googleCookies('dead') : kickCookies('dead'));
    await lab.clock.advance(2500);
    await lab.settle(check(lab.main));
    assert.equal((await click).success, false);
    assert.equal(lab.main.config.accounts[platform], account, platform);
    assert.equal(lab.expired(platform), 0);
  }
});

test('25: Connect Kick with a session Kick deletes says so and puts the old one back', async () => {
  const lab = createLab({ accounts: { kick: 'me' }, kick: kickPage((t) => t === 'old') });
  for (const c of kickCookies('old')) await lab.jar.set({ ...c, url: 'https://kick.com' });
  const before = values(lab.jar);
  const answer = await lab.extension('kick', kickCookies('dead'));
  assert.equal(answer.success, false);
  assert.match(answer.error, /^Kick did not accept this session\. Nothing was changed: .* Sign in again on kick\.com, then click Connect Kick\.$/);
  assert.equal(lab.main.config.accounts.kick, 'me');
  assert.deepEqual(values(lab.jar), before);
});

test('25: Connect Kick connects unconfirmed when Kick names nobody but keeps the session', async () => {
  const lab = createLab({ kick: () => ({ name: null, source: null, tried: [] }) });
  const answer = await lab.extension('kick', kickCookies('odd'));
  assert.equal(answer.success, true);
  assert.equal(answer.username, 'Kick User');
  assert.equal(answer.verified, false);

  const live = createLab({ kick: kickPage(() => true) });
  const named = await live.extension('kick', kickCookies('good'));
  assert.equal(named.username, 'me');
  assert.equal(named.verified, true);
});

test('25: Connect Twitch is unchanged: refused before anything is written', async () => {
  const lab = await twitchLab((t) => (t === token('b') ? { status: 401 } : { status: 200, login: 'alice' }));
  const before = values(lab.jar);
  assert.equal((await lab.extension('twitch', twitchCookies(token('b')))).success, false);
  assert.deepEqual(values(lab.jar), before);
  assert.equal((await lab.extension('twitch', twitchCookies(token('c')))).success, true);
});

// ── One sign-in by hand at a time, and a Sign Out in the middle of one ──────

const CLICKS = {
  youtube: { account: '@me', cookies: googleCookies, page: (l) => (l.jar.all().some((c) => c.name === '__Secure-1PSID' && /-(old|new)$/.test(c.value)) ? YT_LIVE : YT_DEAD) },
  kick: { account: 'me', cookies: kickCookies, page: kickPage((t) => t === 'old' || t === 'new') },
  twitch: { account: 'alice', cookies: (v) => twitchCookies(`${v}${'x'.repeat(30 - v.length)}`) },
};
const PLATFORMS = Object.keys(CLICKS);
const NAMES = { youtube: 'YouTube', kick: 'Kick', twitch: 'Twitch' };
// The platform's two answers: "old" and "new" are live sessions, "dead" is not.
// Twitch takes 4 s to answer, about as long as the pages of the other two.
const clickLab = async (platform, { signedIn = true } = {}) => {
  const { account, cookies, page } = CLICKS[platform];
  const lab = createLab({
    accounts: signedIn ? { [platform]: account } : {},
    [platform]: page,
    ...(platform === 'twitch' && {
      twitch: async (t, l) => {
        await new Promise((r) => l.clock.setTimeout(r, 4000));
        return t.startsWith('dead') ? { status: 401 } : { status: 200, login: 'alice' };
      },
    }),
  });
  if (signedIn) for (const c of cookies('old')) await lab.jar.set({ ...c, url: `https://${c.domain.slice(1)}` });
  return lab;
};
const signedOutOf = (lab, platform) => !!(lab.main.config.signedOutPlatforms || {})[platform];

for (const platform of PLATFORMS) {
  const { account, cookies } = CLICKS[platform];

  test(`Connect ${NAMES[platform]} clicked twice: the second waits its turn, and the old session survives two dead ones`, async () => {
    // Before, during and between the page loads of the first click.
    for (const gap of [0, 1000, 3000, 5000, 9000, 14000]) {
      const lab = await clickLab(platform);
      const before = values(lab.jar);
      const answers = [lab.extension(platform, cookies('dead'))];
      await lab.clock.advance(gap);
      if (platform !== 'youtube' && gap > 3000) continue; // the first one is over by then
      answers.push(lab.extension(platform, cookies('dead')));
      const [first, second] = await Promise.all(answers);
      assert.deepEqual([first.success, second.success], [false, false], `${gap} ms`);
      // A 200 with an error: every version of the popup shows its words.
      assert.equal(second.httpStatus, 200);
      assert.equal(second.error, `Stream Lurker is still checking the ${NAMES[platform]} sign-in you sent a moment ago. Wait a minute, then try again.`);
      assert.deepEqual(values(lab.jar), before, `${gap} ms: the working session is still there`);
      assert.equal(lab.main.config.accounts[platform], account);
      // The turn passes on: the next click is checked again.
      const third = await lab.extension(platform, cookies('new'));
      assert.equal(third.success, true, third.error);
    }
  });

  test(`Connect ${NAMES[platform]} clicked twice: neither a dead nor a good second one touches the first`, async () => {
    for (const [first, second] of [['new', 'dead'], ['dead', 'new']]) {
      const lab = await clickLab(platform, { signedIn: false });
      const one = lab.extension(platform, cookies(first));
      await lab.clock.advance(2500);
      const two = await lab.extension(platform, cookies(second));
      assert.equal(two.success, false);
      assert.equal((await one).success, first === 'new');
      if (first === 'new') {
        assert.ok(values(lab.jar).length > 0 && !/dead/.test(values(lab.jar).join()), 'the good session alone is in the jar');
        assert.equal(lab.main.config.accounts[platform], account);
      } else {
        assert.deepEqual(values(lab.jar), [], 'and never deleted from under a card that says connected');
        assert.equal(lab.main.config.accounts[platform], undefined);
        assert.equal((await lab.extension(platform, cookies('new'))).success, true);
      }
    }
  });

  test(`Sign Out during a Connect ${NAMES[platform]}: the user stays signed out, now and after a restart`, async () => {
    for (const [session, signedIn] of [['new', true], ['dead', true], ['new', false]]) {
      for (const after of [0, 500, 2000, 3500, 9000, 12000]) {
        const lab = await clickLab(platform, { signedIn });
        const click = lab.extension(platform, cookies(session));
        await lab.clock.advance(after);
        if (platform !== 'youtube' && after > 3500) continue; // over by then
        const label = `${session} session, signed ${signedIn ? 'in' : 'out'} before, Sign Out after ${after} ms`;
        const connected = lab.connects(platform);
        await lab.invoke('logout-platform', { platform });
        const answer = await click;
        assert.deepEqual(values(lab.jar), [], label);
        assert.equal(lab.main.config.accounts[platform], undefined, label);
        if (!connected) {
          assert.equal(answer.success, false, label);
          assert.match(answer.error, platform === 'twitch' && session === 'dead' ? /^Twitch did not accept that session\.$/
            : new RegExp(`^You signed out of ${NAMES[platform]} in Stream Lurker while this sign-in was still being checked`), label);
        }
        assert.ok(signedOutOf(lab, platform), `${label}: re-sync stays off`);
        assert.equal((await lab.extension(platform, cookies('new'), { auto: true })).code, 'SIGNED_OUT', label);
        const logins = lab.connects(platform);
        await lab.settle(lab.main.validateSavedSessions());
        await lab.settle(youtubeCheck(lab.main));
        await lab.settle(kickCheck(lab.main));
        await lab.settle(twitchCheck(lab.main));
        assert.equal(lab.main.config.accounts[platform], undefined, `${label}: nothing to rebuild it from`);
        assert.equal(lab.connects(platform), logins, label);
        assert.deepEqual(lab.notes, [], label);
      }
    }
  });

  test(`Sign Out and Connect ${NAMES[platform]} again while a re-sync still runs: its clean-up spares the new session`, async () => {
    for (const between of [0, 1000, 2500]) {
      const lab = await clickLab(platform, { signedIn: false });
      const sync = lab.extension(platform, cookies('old'), { auto: true });
      await lab.clock.advance(2500);
      const out = lab.invoke('logout-platform', { platform });
      await lab.clock.advance(between);
      const click = await lab.extension(platform, cookies('new'));
      await Promise.all([sync, out]);
      assert.equal(click.success, true, click.error);
      const jar = values(lab.jar).join('\n');
      assert.match(jar, /new/, `${between} ms: the session just connected is in the jar`);
      assert.doesNotMatch(jar, /old/);
      assert.equal(lab.main.config.accounts[platform], account);
      assert.equal(signedOutOf(lab, platform), false);
    }
  });
}

// Pastes, because the extension's own request gives up after two minutes of
// real time; a Connect click takes the same turns.
for (const [platform, channel, pasted] of [
  ['youtube', 'set-google-cookies', JSON.stringify(googleCookies('dead'))],
  ['twitch', 'set-twitch-token', token('b')],
]) {
  test(`a ${NAMES[platform]} sign-in whose cookie store stops answering does not keep the next one out for good`, async () => {
    const lab = await clickLab(platform);
    const release = lab.jar.hang();
    // Never awaited: these answers may not come.
    const answers = [];
    const paste = (i) => { lab.call(channel, pasted).then((r) => { answers[i] = r; }); };
    paste(0);
    await lab.clock.advance(MIN);
    paste(1);
    await lab.clock.advance(1000);
    assert.match(answers[1] ? answers[1].error : 'no answer', /is still checking the/);
    await lab.clock.advance(3 * MIN);
    assert.equal(answers[0], undefined, 'still not answered');
    assert.ok(lab.log.some((l) => /never finished; another one can be tried now/.test(l)));
    release();
    await lab.clock.advance(1000);
    assert.equal(answers[0].success, false);
    assert.match(answers[0].error, /took too long, so Stream Lurker gave up on it\. Try again\.$/);
    const again = await lab.extension(platform, CLICKS[platform].cookies('new'));
    assert.equal(again.success, true, again.error);
    assert.equal(lab.main.config.accounts[platform], CLICKS[platform].account);
  });
}

test('a paste and a Connect click take turns too, and one platform never waits for another', async () => {
  const lab = await clickLab('youtube');
  const before = values(lab.jar);
  const paste = lab.invoke('set-google-cookies', JSON.stringify(googleCookies('dead')));
  await lab.clock.advance(2500);
  assert.match((await lab.extension('youtube', googleCookies('dead'))).error, /still checking the YouTube sign-in/);
  const other = await lab.extension('twitch', twitchCookies(token('b')));
  assert.equal(other.success, true);
  assert.equal((await paste).success, false);
  assert.deepEqual(values(lab.jar).filter((c) => !/twitch/.test(c)), before);
});

test('Sign Out during a paste YouTube refuses, or takes: nothing comes back', async () => {
  for (const session of ['dead', 'new']) {
    const lab = await clickLab('youtube');
    const paste = lab.invoke('set-google-cookies', JSON.stringify(googleCookies(session)));
    await lab.clock.advance(3000);
    await lab.invoke('logout-platform', { platform: 'youtube' });
    const answer = await paste;
    assert.equal(answer.success, false);
    assert.match(answer.error, /^You signed out of YouTube/);
    assert.deepEqual(values(lab.jar), []);
    assert.equal(lab.main.config.accounts.youtube, undefined);
    assert.equal(lab.main.config.signedOutPlatforms.youtube > 0, true, 'a Sign Out, not the milder in-app login');
  }
});

test('an open Kick sign-in window does not claim a Connect click\'s cookies, and closes once it worked', async () => {
  const lab = await clickLab('kick', { signedIn: false });
  const modal = lab.call('open-login-modal', { platform: 'kick' });
  await lab.clock.advance(2000);
  const refused = await lab.extension('kick', kickCookies('dead'));
  assert.equal(refused.success, false);
  assert.match(refused.error, /^Kick did not accept this session\. Nothing was changed\./);
  assert.equal(lab.connects('kick'), 0);

  const answer = await lab.extension('kick', kickCookies('new'));
  assert.deepEqual([answer.success, answer.username], [true, 'me']);
  assert.equal((await lab.settle(modal)).error, 'Modal closed');
  await lab.clock.advance(MIN);
  assert.equal(lab.connects('kick'), 1);
  assert.equal(signedOutOf(lab, 'kick'), false, 'the window did not turn re-sync off behind the click');
  assert.equal((await lab.extension('kick', kickCookies('new'), { auto: true })).success, true);
});

test('the Kick sign-in window still connects a sign-in made in it', async () => {
  const lab = await clickLab('kick', { signedIn: false });
  const modal = lab.call('open-login-modal', { platform: 'kick' });
  await lab.clock.advance(3000);
  for (const c of kickCookies('new')) await lab.jar.set({ ...c, url: 'https://kick.com' });
  assert.equal((await lab.settle(modal)).username, 'me');
  assert.equal(lab.connects('kick'), 1);
  assert.equal((await lab.extension('kick', kickCookies('old'), { auto: true })).code, 'SIGNED_OUT', 'F53: re-sync is off after it');
});

// The dashboard opens this window for Kick only; Twitch has a paste box. Both
// find a session that is there before the window as their first poll runs.
for (const platform of ['kick', 'twitch']) {
  test(`Re-authenticate on a ${NAMES[platform]} session that works leaves the extension's re-sync on`, async () => {
    const { account, cookies } = CLICKS[platform];
    const lab = await clickLab(platform, { signedIn: false });
    assert.equal((await lab.extension(platform, cookies('old'))).success, true);
    const answer = await lab.invoke('open-login-modal', { platform });
    assert.deepEqual([answer.success, answer.username], [true, account]);
    assert.equal(signedOutOf(lab, platform), false, 'nobody signed in in the window');
    const sync = await lab.extension(platform, cookies('old'), { auto: true });
    assert.deepEqual([sync.httpStatus, sync.success, sync.code], [200, true, '']);
    assert.equal(lab.main.config.accounts[platform], account);
  });
}

test('a re-sync that lands while the Kick window is open is not a sign-in made in it', async () => {
  const lab = await clickLab('kick', { signedIn: false });
  const modal = lab.call('open-login-modal', { platform: 'kick' });
  await lab.clock.advance(3000);
  assert.equal((await lab.extension('kick', kickCookies('new'), { auto: true })).success, true);
  assert.equal((await lab.settle(modal)).success, true);
  assert.equal(signedOutOf(lab, 'kick'), false);
  assert.equal((await lab.extension('kick', kickCookies('new'), { auto: true })).success, true);
});

test('Re-authenticate opened while a Connect Kick is being refused leaves the extension\'s re-sync on', async () => {
  const lab = await clickLab('kick');
  const click = lab.extension('kick', kickCookies('dead'));
  await lab.clock.advance(1500); // the dead one is in the jar, on trial
  assert.ok(values(lab.jar).includes('.kick.com session_token=dead'));
  const modal = lab.call('open-login-modal', { platform: 'kick' });
  assert.equal((await click).success, false);
  assert.equal((await lab.settle(modal)).success, true, 'on the session that was put back');
  assert.equal(signedOutOf(lab, 'kick'), false);
  assert.equal((await lab.extension('kick', kickCookies('old'), { auto: true })).httpStatus, 200);
});

test('a Connect that never ends in the app does not keep the platform out of re-syncs', async () => {
  // Chromium's network service crashes under one cookie call: that one is lost.
  const lab = await clickLab('youtube');
  const code = lab.main.config.extensionPairingCode;
  const ask = async (connectId) => (await lab.fetch('http://127.0.0.1:47100/import-result', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pairing-Code': code }, body: JSON.stringify({ connectId }),
  })).json();
  const { set } = lab.jar;
  let lost = false;
  lab.jar.set = (d) => { if (lost) return set(d); lost = true; return new Promise(() => {}); };
  const id = 'f'.repeat(32);
  lab.fetch('http://127.0.0.1:47100/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pairing-Code': code },
    body: JSON.stringify({ platform: 'youtube', cookies: googleCookies('new'), connectId: id }),
  }).catch(() => {});
  await lab.clock.advance(60 * 1000);
  assert.deepEqual(await ask(id), { state: 'running' });
  await lab.clock.advance(3 * 60 * 1000);
  assert.deepEqual(await ask(id), { state: 'unknown' });
  assert.equal((await lab.extension('youtube', googleCookies('old'), { auto: true })).httpStatus, 200);
});

test('a new sign-in in the Kick window turns re-sync off, also when a session was there before it', async () => {
  // Kick's page drops the dead session as the window opens; then the user signs in.
  const lab = await clickLab('kick');
  for (const c of kickCookies('dead')) await lab.jar.set({ ...c, url: 'https://kick.com' });
  const modal = lab.call('open-login-modal', { platform: 'kick' });
  await lab.clock.advance(4000);
  for (const c of kickCookies('new')) await lab.jar.set({ ...c, url: 'https://kick.com' });
  assert.equal((await lab.settle(modal)).success, true);
  assert.equal((await lab.extension('kick', kickCookies('old'), { auto: true })).code, 'SIGNED_OUT');
  assert.ok(values(lab.jar).includes('.kick.com session_token=new'), 'the session made in the app is kept');

  // Re-authenticate on it later finds the same session, and re-sync stays off.
  assert.equal((await lab.invoke('open-login-modal', { platform: 'kick' })).success, true);
  const sync = await lab.extension('kick', kickCookies('old'), { auto: true });
  assert.deepEqual([sync.httpStatus, sync.code], [409, 'SIGNED_OUT']);
  assert.ok(values(lab.jar).includes('.kick.com session_token=new'));
});

test('a re-sync held off by a Connect click is no failure, and an earlier failure is over once it worked', async () => {
  const lab = await clickLab('youtube', { signedIn: false });
  assert.equal((await lab.extension('youtube', googleCookies('dead'), { auto: true })).success, false);
  assert.equal(lab.main.autoSync.youtube.ok, false, 'a refused re-sync is still shown');
  const click = lab.extension('youtube', googleCookies('new'));
  await lab.clock.advance(3000);
  const sync = await lab.extension('youtube', googleCookies('new'), { auto: true });
  assert.deepEqual([sync.success, sync.httpStatus, sync.code], [false, 409, 'SUPERSEDED']);
  assert.match(sync.error, /^A YouTube sign-in made by hand came first, so this re-sync was skipped/);
  assert.equal((await click).success, true);
  assert.equal(lab.main.autoSync.youtube, undefined, 'nothing tells the user to click Connect');
  assert.equal((await lab.invoke('get-extension-info')).lastAutoSync, null);
  // The next one is recorded as before.
  assert.equal((await lab.extension('youtube', googleCookies('new'), { auto: true })).success, true);
  assert.equal(lab.main.autoSync.youtube.ok, true);
});

test('a session put back after a refused Connect is exactly what it was, session-only cookies included', async () => {
  const everything = (lab) => lab.jar.all().sort((a, b) => (a.domain + a.name < b.domain + b.name ? -1 : 1));
  for (const platform of ['youtube', 'kick']) {
    const lab = await clickLab(platform);
    const url = `https://${platform}.com`;
    // Everything clickLab wrote ends with the run; these two last.
    await lab.jar.set({ url, name: 'keeps', value: '1', domain: `.${platform}.com`, path: '/', secure: true, httpOnly: false, sameSite: 'lax', expirationDate: EXPIRY });
    await lab.jar.set({ url, name: 'host-only', value: '1', path: '/', secure: true, httpOnly: true, sameSite: 'strict' });
    for (const c of lab.jar.all()) await lab.jar.set({ ...c, sameSite: c.sameSite || 'unspecified', httpOnly: !!c.httpOnly, url: `https://${c.domain.replace(/^\./, '')}`, domain: c.hostOnly ? undefined : c.domain, hostOnly: undefined, session: undefined });
    const before = everything(lab);
    assert.ok(before.some((c) => c.session) && before.some((c) => !c.session));
    assert.equal((await lab.extension(platform, CLICKS[platform].cookies('dead'))).success, false);
    assert.deepEqual(everything(lab), before, platform);
    // What an import brings itself is kept for a year, so it outlives a restart.
    assert.equal((await lab.extension(platform, CLICKS[platform].cookies('new'))).success, true);
    assert.ok(lab.jar.all().filter((c) => /new/.test(c.value)).every((c) => !c.session && c.expirationDate > EXPIRY), platform);
  }
});

test('a refused Connect and a Sign Out reach the cookies of subdomains too', async () => {
  // Host-only, as Google sets them; the extension sends them along.
  const own = (v) => [
    { name: 'LSID', value: `LSID-${v}`, domain: 'accounts.google.com', path: '/', secure: true, httpOnly: true, hostOnly: true },
    { name: '__Host-GAPS', value: `GAPS-${v}`, domain: 'accounts.google.com', path: '/', secure: true, httpOnly: true, hostOnly: true },
    { name: 'pref', value: `pref-${v}`, domain: 'www.youtube.com', path: '/', secure: true, hostOnly: true },
  ];
  const lab = await clickLab('youtube');
  for (const { domain, hostOnly, ...c } of own('old')) await lab.jar.set({ ...c, url: `https://${domain}` });
  const before = values(lab.jar);
  assert.ok(before.includes('accounts.google.com LSID=LSID-old'));
  assert.equal((await lab.extension('youtube', [...googleCookies('dead'), ...own('dead')])).success, false);
  assert.deepEqual(values(lab.jar), before);
  await lab.jar.set({ url: 'https://www.twitch.tv', name: 'other', value: 'site', path: '/', secure: true });
  await lab.invoke('logout-platform', { platform: 'youtube' });
  assert.deepEqual(values(lab.jar), ['www.twitch.tv other=site'], 'and only that platform\'s');
  await lab.invoke('logout-platform', { platform: 'twitch' });
  assert.deepEqual(values(lab.jar), []);
});

// ── A Connect in the extension whose popup closes before the answer ─────────

// The real extension code and the real app: the click is sent, its popup is
// gone, and the worker's minute and half-hour come round. auto: what it pushed.
async function closedPopup(lab, platform, cookies, { connected = [] } = {}) {
  const SL = require(path.join(process.env.SL_LAB_ROOT || path.join(__dirname, '..'), 'extension', 'connector.js'));
  const storage = makeStorage({ pairingCode: lab.main.config.extensionPairingCode, connectedPlatforms: connected });
  const now = () => Date.UTC(2026, 11, 25) + lab.clock.now;
  const auto = [];
  const deps = {
    storage, now, crypto: globalThis.crypto, findOptions: { ports: [47100] },
    cookies: { getAll: async ({ domain }) => cookies.filter((c) => c.domain === `.${domain}`) },
    fetch: (url, init) => { if (init.body && JSON.parse(init.body).auto) auto.push(JSON.parse(init.body).platform); return lab.fetch(url, init); },
  };
  const connectId = await SL.startConnect(deps, platform);
  SL.postImport({ ...deps, port: 47100, code: storage.data.pairingCode, platform, cookies, connectId, timeoutMs: 20000 });
  return { storage, auto, ask: () => lab.settle(SL.settleConnects(deps)), pass: () => lab.settle(SL.runResync({ ...deps, importTimeoutMs: 20000 })) };
}

for (const platform of ['youtube', 'kick']) {
  const { account, cookies } = CLICKS[platform];
  test(`Connect ${NAMES[platform]} whose popup closed: a refused session is never pushed over the one the app kept`, async () => {
    const lab = await clickLab(platform);
    const before = values(lab.jar);
    const { storage, auto, ask, pass } = await closedPopup(lab, platform, cookies('dead'));
    await pass(); // half an hour is up in the middle of it
    await lab.clock.advance(MIN);
    assert.deepEqual(await ask(), []);
    for (let i = 0; i < 4; i++) { await lab.clock.advance(30 * MIN); await pass(); }
    assert.deepEqual([auto, storage.data.connectedPlatforms], [[], []]);
    assert.match(storage.data.lastResyncResults[platform].message, /put back as it was/);
    assert.deepEqual(values(lab.jar), before);
    assert.equal(lab.main.config.accounts[platform], account);
  });

  test(`Connect ${NAMES[platform]} whose popup closed: a session the app took is kept fresh, also after a Sign Out before it`, async () => {
    const lab = await clickLab(platform);
    assert.equal((await lab.invoke('logout-platform', { platform })).success, true);
    const { storage, auto, ask, pass } = await closedPopup(lab, platform, cookies('new'), { connected: [platform] });
    await pass();
    assert.deepEqual(storage.data.connectedPlatforms, [platform], 'the sign-out is not the last word any more');
    await lab.clock.advance(MIN);
    assert.deepEqual(await ask(), []);
    await pass();
    assert.deepEqual([auto, storage.data.connectedPlatforms, storage.data.lastResyncResults[platform].kind], [[platform], [platform], 'ok']);
    assert.equal(lab.main.config.accounts[platform], account);
  });
}

// ── Kick, when its page does not load ───────────────────────────────────────

test('24: a dead Kick session is not connected again each time Kick\'s page fails to load', async () => {
  for (const [every, stored] of [[3, 'me'], [5, 'me'], [10, 'me'], [3, undefined]]) {
    let load = 0;
    const page = kickPage(() => false);
    const lab = createLab({ accounts: stored ? { kick: stored } : {}, kick: (l) => (++load % every === 0 ? null : page(l)) });
    await lab.play({ hours: 72, platform: 'kick', check: kickCheck, cookies: () => kickCookies('dead') });
    const label = `one page in ${every}, ${stored || 'no account'}`;
    assert.ok(load > 20, `${label}: ${load} pages`);
    assert.equal(lab.main.config.accounts.kick, undefined, label);
    assert.equal(lab.connects('kick'), 0, label);
    assert.deepEqual(titles(lab), stored ? ['Kick session expired'] : [], label);
  }
});

test('24: a re-sync Kick does not answer says so, and the next one that it does connects', async () => {
  let up = false;
  const lab = createLab({ kick: (l) => (up ? kickPage(() => true)(l) : null) });
  const answer = await lab.extension('kick', kickCookies('new'), { auto: true });
  assert.equal(answer.success, false);
  assert.match(answer.error, /^Kick did not confirm this session just now, so Kick stays disconnected\. The next automatic sync tries again\.$/);
  assert.equal(lab.main.config.accounts.kick, undefined);
  up = true;
  assert.equal((await lab.extension('kick', kickCookies('new'), { auto: true })).success, true);
  assert.equal(lab.main.config.accounts.kick, 'me');
  // A stored account outlives any number of pages that do not load.
  up = false;
  await lab.play({ hours: 24, platform: 'kick', check: kickCheck, cookies: () => kickCookies('new') });
  assert.equal(lab.main.config.accounts.kick, 'me');
  assert.deepEqual(lab.notes, []);
});

test('24: a launch asks Kick before it connects a session no account is stored for', async () => {
  for (const [session, up, connected] of [['dead', true, undefined], ['new', true, 'me'], ['new', false, undefined]]) {
    let online = up;
    const page = kickPage((t) => t === 'new');
    const lab = createLab({ kick: (l) => (online ? page(l) : null) });
    for (const c of kickCookies(session)) await lab.jar.set({ ...c, url: 'https://kick.com' });
    await lab.settle(lab.main.validateSavedSessions());
    assert.equal(lab.main.config.accounts.kick, undefined, 'not as an unconfirmed "Kick User"');
    await lab.settle(kickCheck(lab.main));
    assert.equal(lab.main.config.accounts.kick, connected, `${session}, Kick ${up ? 'up' : 'down'}`);
    assert.equal(lab.connects('kick'), connected ? 1 : 0);
    assert.deepEqual(lab.notes, []);
    const pages = lab.pages;
    online = true;
    await lab.settle(kickCheck(lab.main));
    assert.equal(lab.main.config.accounts.kick, session === 'new' ? 'me' : undefined);
    if (up) assert.equal(lab.pages, pages, 'asked once, not at every check');
  }
});

// ── An account whose sign-in cookie is gone when the app starts ─────────────

for (const platform of PLATFORMS) {
  test(`a ${NAMES[platform]} account whose cookie is gone at launch ends, and the user is told once`, async () => {
    const { account, cookies } = CLICKS[platform];
    const launch = (lab) => lab.settle(lab.main.validateSavedSessions());
    const lose = (lab) => { for (const c of lab.jar.all()) lab.jar.drop(c.name, c.domain.slice(1)); };
    const lab = await clickLab(platform);
    await launch(lab);
    assert.equal(lab.main.config.accounts[platform], account);
    assert.deepEqual(lab.notes, []);

    lose(lab);
    await launch(lab);
    assert.equal(lab.main.config.accounts[platform], undefined);
    assert.equal(lab.expired(platform), 1);
    assert.deepEqual(titles(lab), [`${NAMES[platform]} session expired`]);
    await launch(lab);
    assert.equal(lab.notes.length, 1, 'signed out by then: nothing to tell');

    // Lost at every exit and brought back by the extension after every start.
    for (let day = 1; day <= 6; day++) {
      assert.equal((await lab.extension(platform, cookies('new'), { auto: true })).success, true);
      await lab.clock.advance(23 * HOUR);
      lose(lab);
      await launch(lab);
      assert.equal(lab.main.config.accounts[platform], undefined);
    }
    assert.equal(lab.expired(platform), 7);
    assert.equal(lab.notes.length, 1, 'not on every start');
    assert.equal((await lab.extension(platform, cookies('new'), { auto: true })).success, true);
    await lab.clock.advance(48 * HOUR);
    lose(lab);
    await launch(lab);
    assert.equal(lab.notes.length, 2, 'a week later it is news again');

    // Signed in by hand since: this is another session that ended.
    assert.equal((await lab.extension(platform, cookies('new'))).success, true);
    lose(lab);
    await launch(lab);
    assert.equal(lab.notes.length, 3);
  });

  test(`a ${NAMES[platform]} account is not announced at launch when there is nothing to tell`, async () => {
    const { account } = CLICKS[platform];
    const cases = {
      'no account, a fresh install': { accounts: {} },
      'notifications off': { accounts: { [platform]: account }, config: { notificationsEnabled: false } },
      'the platform switched off': { accounts: { [platform]: account }, config: { [`${platform}Enabled`]: false } },
    };
    for (const [label, options] of Object.entries(cases)) {
      const lab = createLab(options);
      await lab.settle(lab.main.validateSavedSessions());
      assert.deepEqual(lab.notes, [], label);
      assert.equal(lab.main.config.launchExpiryToldAt, undefined, `${label}: nothing was told`);
    }
    // A damaged mark counts as never told.
    for (const launchExpiryToldAt of ['yes', 7, null, { [platform]: 'soon' }]) {
      const lab = createLab({ accounts: { [platform]: account }, config: { launchExpiryToldAt } });
      await lab.settle(lab.main.validateSavedSessions());
      assert.equal(lab.notes.length, 1, JSON.stringify(launchExpiryToldAt));
      assert.equal(typeof lab.main.config.launchExpiryToldAt[platform], 'number');
    }
  });

  test(`a ${NAMES[platform]} cookie that a re-sync is replacing at launch is not a missing one`, async () => {
    const { account, cookies } = CLICKS[platform];
    const lab = createLab({ accounts: { [platform]: account }, [platform]: CLICKS[platform].page || (() => ({ status: 200, login: 'alice' })) });
    const check = lab.main.validateSavedSessions();
    await lab.clock.advance(2000);
    for (const c of cookies('new')) await lab.jar.set({ ...c, url: `https://${c.domain.slice(1)}` });
    await lab.settle(check);
    assert.equal(lab.main.config.accounts[platform], account);
    assert.deepEqual(lab.notes, []);
  });
}

// Up to 0.14 the app listed "Kick User" as an account for anyone whose Kick
// cells had set Kick's visitor cookie. dashboardStorageMigrated is what a start
// of 0.15 or later leaves in config.json, before the saved sessions are looked
// at: loadDashboard runs first.
test('the first launch after v0.14 clears a Kick account that never was one without announcing an expiry', async () => {
  for (let [label, saved, told, restarted] of [
    ['v0.14, never signed in', { accounts: { kick: 'Kick User' } }, []],
    ['the same, quit within seconds and started again', { accounts: { kick: 'Kick User' } }, [], true],
    ['v0.14, a named account, started twice', { accounts: { kick: 'me' } }, ['Kick session expired'], true],
    ['v0.14, a named account', { accounts: { kick: 'me' } }, ['Kick session expired']],
    ['v0.15, a sign-in whose name was never found', { accounts: { kick: 'Kick User' }, dashboardStorageMigrated: true }, ['Kick session expired']],
  ]) {
    const store = require('../main/config-store');
    let disk = '';
    const lab = createLab({
      kick: kickPage(() => false),
      expose: ['loadConfig'],
      modules: { './main/config-store': { ...store, loadConfigFromDisk: () => ({ status: 'loaded', data: saved }), saveConfigFile: (file, json) => { disk = json; return {}; } } },
    });
    lab.main.loadConfig();
    lab.main.config.dashboardStorageMigrated = true;
    // The first start may be over before it has looked at the account.
    if (restarted) { saved = JSON.parse(JSON.stringify(lab.main.config)); lab.main.loadConfig(); }
    const [, visitor] = kickCookies('x');
    await lab.jar.set({ ...visitor, url: 'https://kick.com' });
    await lab.settle(lab.main.validateSavedSessions());
    assert.equal(lab.main.config.accounts.kick, undefined, label);
    assert.deepEqual(titles(lab), told, label);
    assert.equal(!!lab.main.config.launchExpiryToldAt, told.length > 0, `${label}: only a notice that was shown counts as one`);
    const log = lab.log.join('\n');
    assert.equal(/holds no Kick sign-in/.test(log), told.length === 0, label);
    assert.equal(/Session expired for KICK/.test(log), told.length > 0, label);
    assert.equal('kickFrom014' in lab.main.config, false, `${label}: asked once`);
    assert.doesNotMatch(disk, /kickFrom014/, `${label}: and that is on the disk`);
  }
});

test('a Kick account that works on the first launch after v0.14 is an ordinary one from then on', async () => {
  const store = require('../main/config-store');
  let saved = { accounts: {}, dashboardStorageMigrated: true, kickFrom014: true };
  const lab = createLab({
    kick: kickPage(() => true),
    expose: ['loadConfig'],
    modules: { './main/config-store': { ...store, loadConfigFromDisk: () => ({ status: 'loaded', data: saved }), saveConfigFile: () => ({}) } },
  });
  lab.main.loadConfig();
  assert.equal('kickFrom014' in lab.main.config, false, 'signed out before it was looked at');
  saved = { accounts: { kick: 'Kick User' } };
  lab.main.loadConfig();
  assert.equal(lab.main.config.kickFrom014, true);
  for (const c of kickCookies('live')) await lab.jar.set({ ...c, url: 'https://kick.com' });
  await lab.settle(lab.main.validateSavedSessions());
  assert.equal('kickFrom014' in lab.main.config, false);
  // Its real expiry, at a later launch, is one to hear about.
  lab.jar.drop('session_token', 'kick.com');
  await lab.settle(lab.main.validateSavedSessions());
  assert.deepEqual(titles(lab), ['Kick session expired']);
});
