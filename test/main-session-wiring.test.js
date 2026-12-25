// The account, re-sync and session-check code of main.js itself, played over
// simulated days (see main-session-lab.js): the app's 45-minute checks against
// the extension's 30-minute re-syncs, and Connect clicks through the real
// receiver and the extension's own request code. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLab, googleCookies, kickCookies, twitchCookies, YT_LIVE, YT_DEAD, MIN, HOUR } = require('./main-session-lab');

const youtubeCheck = (main) => main.checkYouTubeSessionHealth();
const twitchCheck = (main) => main.checkTwitchSessionHealth();
const kickCheck = (main) => main.checkKickSessionHealth();
const titles = (lab) => lab.notes.map((n) => n.title);
const values = (jar) => jar.all().map((c) => `${c.domain} ${c.name}=${c.value}`).sort();
const token = (letter) => letter.repeat(30);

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
  assert.deepEqual(placeholder.notes, []);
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
