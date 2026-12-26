// Gate tests for main/popout-watch.js (5-D1): a pop-out window whose player
// died is loaded again, with the dashboard's own rules and its own reload
// budget, and one the user paused or took somewhere else never is. The rules
// themselves are tested in renderer-playback-watch.test.js.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { streamPage, loadRules, watchPopout } = require('../main/popout-watch');
const { createPlaybackCredit } = require('../main/playback-credit');

const T0 = 1_780_000_000_000;
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const LOAD_MS = 20 * SEC;

let rules;
test.before(async () => { rules = await loadRules(); });

const sample = (video, extra = {}) => {
  const v = video && { t: 0, rs: 4, paused: false, ended: false, muted: false, ahead: 3, byHand: false, ...video };
  return {
    pageHidden: false, focused: false, idleMs: 0, movedByHand: false, videos: v ? [v] : [], main: v || null,
    player: 'playing', gate: false, prompt: false, ytError: false, ...extra,
  };
};
const playing = since => sample({ t: 100 + since / SEC });
// Measured on Twitch after a network drop. It calls itself paused if it was.
const gate = (player = 'playing') => sample({ t: 0, rs: 0, paused: true, ahead: 0 }, { gate: true, player });

// The user's click on the player's own button, as the real pages answered it on
// 2026-12-25, and what is left of that player once its network has died.
const PAUSED = {
  twitch: sample({ t: 0, rs: 1, paused: true, ahead: 0, byHand: true }, { player: 'paused' }),
  kick: sample({ t: 0, rs: 1, paused: true, ahead: 0, byHand: true }, { player: null }),
  youtube: sample({ t: 46817.42, paused: true, ahead: 12, byHand: true }, { player: 'paused' }),
};
const PAUSED_THEN_DEAD = {
  twitch: sample({ t: 0, rs: 0, paused: true, ahead: 0, byHand: true }, { gate: true, player: 'paused' }),
  kick: sample({ t: 0, rs: 0, paused: true, ahead: 0, byHand: true }, { player: null }),
  youtube: sample({ t: 46817.42, rs: 1, paused: true, ahead: 0, byHand: true }, { player: null, ytError: true }),
};
// The same Kick pop-out in an outage nobody touched it in: dry, then dead.
const KICK_DRY = sample({ t: 38.5, rs: 2, paused: true, ahead: 0.04 }, { player: null });
const KICK_DEAD = sample({ t: 0, rs: 0, paused: true, ahead: 0 }, { player: null });

const CHANNEL = {
  twitch: 'https://www.twitch.tv/chan',
  kick: 'https://kick.com/chan',
  youtube: 'https://www.youtube.com/@chan/live',
};

// A pop-out on the mock clock. `page(ms since it loaded, how many loads)` is
// what the probe finds in it.
function popout(t, { platform = 'twitch', openedOn = CHANNEL[platform], theirs, username = 'Chan', page = playing, load = 'ok' } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  const p = { page, load, url: openedOn, online: true, reports: [], logs: [], loads: [], probes: 0, minimized: false };
  let doc = 1;
  let loadedAt = T0;
  let loading = false;
  let crashed = false;
  let destroyed = false;
  const contents = new EventEmitter();
  const alive = () => assert.equal(destroyed, false, 'the window is not used once it is gone');
  const start = (kind, url) => {
    alive();
    p.loads.push([Date.now() - T0, kind, url]);
    loading = true;
    crashed = false;
    p.url = url;
    if (p.load === 'silent') return;
    setTimeout(() => {
      if (destroyed) return;
      loading = false;
      if (p.load === 'ok') { p.newDocument(); } else p.failLoad();
    }, LOAD_MS);
  };
  Object.assign(contents, {
    getURL: () => { alive(); return p.url; },
    isCrashed: () => { alive(); return crashed; },
    isLoadingMainFrame: () => { alive(); return loading; },
    isAudioMuted: () => false,
    reload: () => start('reload', p.url),
    loadURL: (url) => { start('load', url); return Promise.resolve(); },
    executeJavaScript: (code) => {
      alive();
      assert.equal(code, rules.playbackProbeScript, 'nothing is run in it but the probe');
      p.probes += 1;
      const s = p.page(Date.now() - loadedAt, doc);
      return s === 'hung' ? new Promise(() => {}) : Promise.resolve(s && { ...s, doc });
    },
  });
  p.scripts = [];
  contents.mainFrame = { executeJavaScript: (...args) => { alive(); p.scripts.push(args); return p.chat(); } };
  const win = new EventEmitter();
  Object.assign(win, { webContents: contents, isDestroyed: () => destroyed, isMinimized: () => p.minimized, isVisible: () => !p.minimized });
  Object.assign(p, {
    newDocument() { doc += 1; loadedAt = Date.now(); contents.emit('did-navigate', {}, p.url); },
    domReady() { contents.emit('dom-ready', {}); },
    failLoad() { contents.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', p.url, true); },
    crash() { crashed = true; contents.emit('render-process-gone', {}, { reason: 'crashed' }); },
    close() { destroyed = true; win.emit('closed'); },
    states: () => [...new Set(p.reports)],
    async run(ms) {
      for (let at = 0; at < ms; at += SEC) {
        t.mock.timers.tick(SEC);
        await new Promise(setImmediate);
      }
    },
  });
  p.watch = watchPopout(win, {
    platform,
    username,
    openedOn,
    theirs,
    channelUrl: () => CHANNEL[platform],
    rules,
    isOnline: () => p.online,
    report: (state) => { p.reports.push(state); p.onReport?.(state); },
    log: (line) => p.logs.push(line),
    timers: {
      setTimeout: (...a) => setTimeout(...a), clearTimeout: id => clearTimeout(id),
      setInterval: (fn, ms) => { p.every = ms; return setInterval(fn, ms); }, clearInterval: id => clearInterval(id),
    },
  });
  return p;
}

test('streamPage: which stream an address is, and nothing more', () => {
  const same = [
    ['https://www.twitch.tv/chan', 'https://twitch.tv/Chan/?referrer=raid#x'],
    ['https://www.youtube.com/watch?v=abc', 'https://www.youtube.com/watch?v=abc&t=5s'],
    ['https://www.youtube.com/@chan/live', 'https://www.youtube.com/@Chan/live'],
  ];
  for (const [a, b] of same) assert.equal(streamPage(a), streamPage(b), b);
  assert.notEqual(streamPage('https://www.youtube.com/watch?v=abc'), streamPage('https://www.youtube.com/watch?v=def'));
  assert.notEqual(streamPage('https://www.twitch.tv/chan'), streamPage('https://www.twitch.tv/chan/videos'));
  for (const bad of ['', null, undefined, 'about:blank', 'http://www.twitch.tv/chan', 'chrome-error://chromewebdata/']) assert.equal(streamPage(bad), null);
});

test('5-D1: a player that a network drop killed is loaded again, once, and said to play again', async (t) => {
  const p = popout(t, { page: (since, doc) => (doc === 1 && since > MIN ? gate() : playing(since)) });
  await p.run(5 * MIN);
  assert.equal(p.loads.length, 1);
  assert.equal(p.loads[0][1], 'reload');
  assert.ok(p.loads[0][0] <= 2 * MIN, `after ${p.loads[0][0]}`);
  assert.deepEqual(p.logs, [
    '[Pop-out] Chan (TWITCH): the player stopped with an error. Loading it again.',
    '[Pop-out] Chan (TWITCH) is playing again.',
  ]);
  assert.ok(p.states().includes('error'));
  assert.equal(p.reports.at(-1), 'playing');
});

test('5-D1: a healthy pop-out is never touched, on any platform, minimized or not', async (t) => {
  for (const platform of Object.keys(CHANNEL)) {
    const p = popout(t, { platform });
    await p.run(HOUR);
    p.minimized = true;
    await p.run(HOUR);
    assert.deepEqual([p.loads, p.logs, p.states()], [[], [], ['starting', 'playing']], platform);
    p.close();
    t.mock.timers.reset();
  }
});

test('5-D1: a stream that never comes back keeps to the reload budget for hours, and stops earning', async (t) => {
  const p = popout(t, { page: () => gate() });
  const credit = createPlaybackCredit();
  let credited = 0;
  p.onReport = state => credit.report([{ key: 'k', state }], Date.now(), () => true, 'popout');
  for (let m = 0; m < 6 * 60; m++) {
    await p.run(MIN);
    if (credit.credit('k', Date.now()).credit) credited += 1;
  }
  // At once, +2 min, +10 min, then every 30 min.
  assert.ok(p.loads.length >= 12 && p.loads.length <= 14, `${p.loads.length} loads in 6 h`);
  assert.ok(credited <= 5, `${credited} minutes credited`);
});

test('5-D1: a pop-out the user paused stays paused, even when its player dies later', async (t) => {
  for (const platform of Object.keys(CHANNEL)) {
    const p = popout(t, { platform, page: since => (since < MIN ? playing(since) : since < 30 * MIN ? PAUSED[platform] : PAUSED_THEN_DEAD[platform]) });
    await p.run(15 * MIN);
    p.minimized = true;
    await p.run(3 * HOUR);
    assert.deepEqual(p.loads, [], platform);
    assert.equal(p.reports.at(-1), 'user-paused', platform);
    // The next broadcast is loaded into it, or the user starts it again, and
    // then it dies: that one is brought back.
    if (platform === 'youtube') p.newDocument();
    const from = Date.now();
    p.page = () => (Date.now() - from < 2 * MIN ? playing(Date.now() - T0) : gate());
    await p.run(5 * MIN);
    assert.equal(p.loads.length >= 1, true, `${platform}: watched again`);
    p.close();
    t.mock.timers.reset();
  }
});

test('5-D1, 4-D2: paused before the first look is paused as well, whatever the pause left of the player', async (t) => {
  for (const platform of Object.keys(CHANNEL)) {
    const p = popout(t, { platform, page: () => PAUSED[platform] });
    await p.run(3 * HOUR);
    assert.deepEqual([p.loads, p.states()], [[], ['user-paused']], platform);
    p.close();
    t.mock.timers.reset();
  }
});

test('4-D2: a pause in the middle of a Twitch ad holds when its player dies later and falls back to 0', async (t) => {
  // Measured: the ad keeps its time while paused. Back at 0 it looks like movement.
  const inAd = sample({ t: 46.31, paused: true, ahead: 3.92, byHand: true }, { player: 'paused' });
  const p = popout(t, { page: since => (since < MIN ? playing(since) : since < 6 * MIN ? inAd : PAUSED_THEN_DEAD.twitch) });
  await p.run(HOUR);
  assert.deepEqual([p.loads, p.reports.at(-1)], [[], 'user-paused']);
});

test('4-D1: a Kick pop-out that ran dry in an outage is not the user\'s pause, and comes back', async (t) => {
  // Measured: silent from 09:30:04, dry at :10, its media gone at :53.
  const p = popout(t, {
    platform: 'kick', page: (since, doc) => (doc > 1 || since < MIN ? playing(since) : since < MIN + 43 * SEC ? KICK_DRY : KICK_DEAD),
  });
  await p.run(5 * MIN);
  assert.deepEqual(p.loads.map(l => l[1]), ['reload']);
  assert.ok(p.loads[0][0] <= MIN + 100 * SEC, `after ${p.loads[0][0]}`);
  assert.ok(!p.states().includes('user-paused'));
  assert.deepEqual([p.reports.at(-1), p.logs.at(-1)], ['playing', '[Pop-out] Chan (KICK) is playing again.']);
  p.close();
  t.mock.timers.reset();
  // One that stays dry is loaded again as well, after 2 minutes.
  const q = popout(t, { platform: 'kick', page: (since, doc) => (doc > 1 || since < MIN ? playing(since) : KICK_DRY) });
  await q.run(6 * MIN);
  assert.equal(q.loads.length, 1);
  assert.equal(q.reports.at(-1), 'playing');
});

test('4-D1: one the user paused and started again is watched again, even if it never gets to play', async (t) => {
  for (const [platform, stuck] of [
    ['kick', sample({ t: 0, rs: 0, ahead: 0 }, { player: null })],
    ['twitch', gate()],
  ]) {
    let at = 0;
    const p = popout(t, { platform, page: (since, doc) => (doc > 1 || since < MIN ? playing(since) : at ? stuck : PAUSED[platform]) });
    await p.run(20 * MIN);
    assert.deepEqual([p.loads, p.reports.at(-1)], [[], 'user-paused']);
    at = Date.now(); // their click on Play, with the network gone meanwhile
    await p.run(5 * MIN);
    assert.equal(p.loads.length, 1, platform);
    assert.equal(p.reports.at(-1), 'playing');
    p.close();
    t.mock.timers.reset();
  }
});

test('4-D1: Play clicked in a silent outage: Twitch tries for a minute before it drops its media, and comes back', async (t) => {
  // Measured: Play at 13:07:08, its button saying 'playing' from then on, its
  // media gone at 13:08:10, too late for the page to tie that to the click.
  const trying = sample({ t: 0, rs: 1, paused: true, ahead: 0, byHand: true }, { player: 'playing' });
  let at = null;
  const p = popout(t, {
    page: (since, doc) => {
      if (doc > 1 || since < MIN) return playing(since);
      if (!at) return PAUSED.twitch;
      return Date.now() - at < 62 * SEC ? trying : PAUSED_THEN_DEAD.twitch;
    },
  });
  await p.run(10 * MIN);
  assert.deepEqual([p.loads, p.reports.at(-1)], [[], 'user-paused']);
  at = Date.now();
  await p.run(4 * MIN);
  assert.equal(p.loads.length, 1);
  assert.equal(p.reports.at(-1), 'playing');
});

test('4-D5: the pause ends with the page it was made on', async (t) => {
  // Paused, then a new page that never plays, or never even gets a player.
  for (const [next, state] of [[gate('paused'), 'error'], [sample(null, { player: null }), 'stalled']]) {
    const p = popout(t, { page: (since, doc) => (doc === 1 ? (since < MIN ? playing(since) : PAUSED.twitch) : next) });
    await p.run(10 * MIN);
    assert.deepEqual([p.loads, p.reports.at(-1)], [[], 'user-paused']);
    p.newDocument();
    await p.run(2.5 * MIN);
    assert.equal(p.loads.length, 1, state);
    assert.equal(p.reports.at(-1), state);
    p.close();
    t.mock.timers.reset();
  }
});

test('5-D2: looked at as often as a cell in the grid', async (t) => {
  const p = popout(t);
  assert.equal(p.every, rules.PLAYBACK_POLL_MS);
  await p.run(10 * rules.PLAYBACK_POLL_MS);
  assert.equal(p.probes, 10);
});

test('1-D1: whose page it is, when the channel starts a new broadcast', async (t) => {
  const LIVE = CHANNEL.youtube;
  const other = 'https://www.youtube.com/watch?v=USERSCHOICE';
  const ended = sample({ t: 160, ended: true, paused: true }, { player: 'ended' });
  const cases = [
    // [what, address, answer, movedByHand, theirs]
    ['on the old broadcast, never touched', LIVE, null, false, false],
    // A click on its volume moves nothing.
    ['on the old broadcast, clicked in', LIVE, null, false, false],
    ['the old broadcast has ended', LIVE, ended, false, false],
    ['paused', LIVE, PAUSED.youtube, false, true],
    ['another video they picked', other, null, true, true],
    ['their settings', 'https://www.youtube.com/account', sample(null), true, true],
    ['a sign-in', 'https://accounts.google.com/v3/signin', null, false, true],
    ['a video YouTube went on to', other, null, false, false],
    ['a consent question', 'https://consent.youtube.com/m?continue=x', sample(null), false, false],
    ['the same on Google', 'https://consent.google.com/m?continue=x', null, false, false],
  ];
  for (const [what, url, answer, movedByHand, theirs] of cases) {
    // Right away, and after the looks of half an hour.
    for (const wait of [0, 30 * MIN]) {
      const p = popout(t, { platform: 'youtube' });
      await p.run(MIN);
      p.url = url;
      p.page = since => ({ ...(answer || playing(since)), movedByHand });
      await p.run(wait);
      assert.equal(await p.watch.isUsers(), theirs, `${what}, after ${wait / MIN} min`);
      p.close();
      t.mock.timers.reset();
    }
  }
});

test('1-D1: opened on a video the user had picked in the cell, it is theirs until the channel is back', async (t) => {
  const picked = 'https://www.youtube.com/watch?v=USERSCHOICE';
  const p = popout(t, { platform: 'youtube', theirs: true, page: () => gate() });
  p.url = picked;
  assert.equal(await p.watch.isUsers(), true);
  await p.run(30 * MIN);
  assert.equal(await p.watch.isUsers(), true);
  assert.deepEqual([p.loads, p.reports], [[], []], 'left alone, like any page they went to');
  p.url = CHANNEL.youtube;
  p.page = playing;
  await p.run(MIN);
  assert.equal(await p.watch.isUsers(), false);
  assert.equal(p.reports.at(-1), 'playing');
});

test('1-D1: a video the user picked stays theirs when YouTube goes on to the next, until the channel is back', async (t) => {
  const p = popout(t, { platform: 'youtube' });
  await p.run(MIN);
  p.url = 'https://www.youtube.com/watch?v=USERSCHOICE';
  p.page = since => ({ ...playing(since), movedByHand: true });
  await p.run(MIN);
  p.url = 'https://www.youtube.com/watch?v=nextUpNext1';
  p.page = since => playing(since);
  await p.run(HOUR);
  assert.equal(await p.watch.isUsers(), true);
  p.url = CHANNEL.youtube;
  assert.equal(await p.watch.isUsers(), false);
  p.url = 'https://www.youtube.com/watch?v=nextUpNext2';
  await p.run(HOUR);
  assert.equal(await p.watch.isUsers(), false, 'from there it went on by itself');
  // Paused, and not started again: theirs, however long ago that was. A page
  // that gives no answer goes by what is known.
  p.url = CHANNEL.youtube;
  p.page = () => PAUSED.youtube;
  await p.run(HOUR);
  p.page = () => 'hung';
  await p.run(MIN);
  assert.equal(await p.watch.isUsers(), true);
  p.close();
  assert.equal(await p.watch.isUsers(), false);
});

test('5-D1: a pop-out the user took somewhere else is left there, and says nothing about the stream', async (t) => {
  const elsewhere = [
    ['twitch', 'https://www.twitch.tv/directory'],
    ['twitch', 'https://www.twitch.tv/raided'],
    ['twitch', 'https://www.twitch.tv/login'],
    ['twitch', 'https://id.twitch.tv/oauth2/authorize'],
    ['youtube', 'https://www.youtube.com/watch?v=another'],
    ['youtube', 'https://consent.youtube.com/m?continue=x'],
    ['kick', 'https://kick.com/browse'],
  ];
  for (const [platform, url] of elsewhere) {
    const p = popout(t, { platform, page: since => (since < MIN ? playing(since) : sample(null)) });
    await p.run(MIN);
    p.url = url;
    p.reports.length = 0;
    await p.run(HOUR);
    p.failLoad();
    p.crash();
    await p.run(HOUR);
    assert.deepEqual([p.loads, p.reports, p.logs], [[], [], []], url);
    p.close();
    t.mock.timers.reset();
  }
});

test('5-D1: opened on a video or after a raid, that is the page it is kept on', async (t) => {
  for (const [platform, openedOn] of [['youtube', 'https://www.youtube.com/watch?v=abc'], ['twitch', 'https://www.twitch.tv/raided']]) {
    const p = popout(t, { platform, openedOn, page: (since, doc) => (doc === 1 && since > MIN ? sample({ t: 160, rs: 1, ahead: 0 }) : playing(since)) });
    await p.run(5 * MIN);
    assert.deepEqual(p.loads.map(l => l.slice(1)), [['reload', openedOn]]);
    p.close();
    t.mock.timers.reset();
  }
});

test('1-D3: opened on the address made from a Kick name, which is a 404, it goes to the one a check has given since', async (t) => {
  // CHANNEL.kick is what the scan knows by now. Kick's 404 page has no video.
  const guess = 'https://kick.com/chan_';
  const p = popout(t, { platform: 'kick', username: 'Chan_', openedOn: guess, page: (since, doc) => (doc === 1 ? sample(null, { player: null }) : playing(since)) });
  await p.run(20 * MIN);
  assert.deepEqual(p.loads.map(l => l.slice(1)), [['load', CHANNEL.kick]]);
  assert.equal(p.reports.at(-1), 'playing');
  p.close();
  t.mock.timers.reset();
  // It played there: that is its page.
  const q = popout(t, { platform: 'kick', username: 'Chan_', openedOn: guess, page: (since, doc) => (doc === 1 && since > MIN ? KICK_DEAD : playing(since)) });
  await q.run(20 * MIN);
  assert.deepEqual(q.loads.map(l => l.slice(1)), [['reload', guess]]);
});

test('a finished broadcast goes back to the channel, where the next one will be', async (t) => {
  const p = popout(t, { platform: 'youtube', openedOn: 'https://www.youtube.com/watch?v=abc', page: (since, doc) => (doc === 1 && since > MIN ? sample({ t: 160, ended: true }, { player: 'ended' }) : playing(since)) });
  await p.run(5 * MIN);
  assert.deepEqual(p.loads.map(l => l.slice(1)), [['load', CHANNEL.youtube]]);
  assert.equal(p.reports.at(-1), 'playing');
});

test('offline, nothing is loaded; back online, one load goes out', async (t) => {
  const p = popout(t, { page: (since, doc) => (doc === 1 && since > MIN ? gate() : playing(since)) });
  await p.run(MIN);
  p.online = false;
  await p.run(HOUR);
  assert.deepEqual(p.loads, []);
  p.online = true;
  await p.run(3 * MIN);
  assert.equal(p.loads.length, 1);
  assert.equal(p.reports.at(-1), 'playing');
});

test('a page that will not load is tried for as long as it takes, and is no evidence of playing', async (t) => {
  const p = popout(t, { load: 'fails' });
  await p.run(MIN);
  p.failLoad(); // a scan loaded the next broadcast into it during an outage
  await p.run(20 * MIN);
  const at = p.loads.map(l => l[0] - MIN);
  assert.deepEqual(at.slice(0, 3), [5 * SEC, 55 * SEC, 195 * SEC], 'after 5 s, 30 s and 2 min');
  assert.ok(at.length >= 9 && at.length <= 11, `${at.length} in 20 min`);
  assert.deepEqual([p.reports.at(-1), p.logs.length], ['error', 1]);
  p.load = 'ok';
  await p.run(5 * MIN);
  const tried = p.loads.length;
  await p.run(HOUR);
  assert.equal(p.loads.length, tried);
  assert.deepEqual([p.reports.at(-1), p.logs.at(-1)], ['playing', '[Pop-out] Chan (TWITCH) is playing again.']);
});

test('a load that never answers either way is followed up', async (t) => {
  const p = popout(t, { load: 'silent' });
  await p.run(MIN);
  p.crash();
  await p.run(5 * SEC);
  assert.equal(p.loads.length, 1);
  p.load = 'ok';
  await p.run(2 * MIN);
  assert.equal(p.loads.length, 2, 'a minute later, and after its wait');
  await p.run(MIN);
  assert.equal(p.reports.at(-1), 'playing');
});

test('a page that keeps crashing gets three loads, and the window stays the user\'s to close', async (t) => {
  const p = popout(t);
  await p.run(MIN);
  p.crash();
  for (let i = 0; i < 6; i++) {
    const before = p.loads.length;
    await p.run(150 * SEC);
    if (p.loads.length > before) p.crash();
  }
  assert.equal(p.loads.length, 3);
  const again = ['[Pop-out] Chan (TWITCH): page process crashed. Loading it again until it works.', '[Pop-out] Chan (TWITCH) is playing again.'];
  // (The third crash comes before a look has seen it play.)
  assert.deepEqual(p.logs, [...again, ...again, again[0],
    '[Pop-out] Chan (TWITCH): page process crashed. Loading it again did not help; close the window and open it again.']);
  assert.equal(p.reports.at(-1), 'error');
});

test('a page that does not answer is asked once, until there is a new one', async (t) => {
  const p = popout(t, { page: () => 'hung' });
  await p.run(HOUR);
  assert.deepEqual([p.probes, p.loads, p.reports], [1, [], []]);
  p.page = playing;
  p.newDocument();
  await p.run(MIN);
  assert.equal(p.reports.at(-1), 'playing');
});

test('nothing runs once the window is closed, a pending retry and a pending look included', async (t) => {
  const p = popout(t);
  await p.run(MIN);
  p.crash();
  p.close();
  const probes = p.probes;
  await p.run(10 * MIN);
  assert.deepEqual([p.probes, p.loads], [probes, []]);

  t.mock.timers.reset();
  const q = popout(t);
  const look = q.watch.look();
  q.close();
  await look;
  assert.deepEqual([q.probes, q.reports], [1, []]);
});

test('the live chat is looked at on every page of a pop-out, and the log says what became of it', async (t) => {
  const p = popout(t, { platform: 'youtube' });
  const said = async (answer) => {
    p.logs.length = 0;
    p.chat = answer;
    const before = p.scripts.length;
    p.newDocument();
    assert.equal(p.scripts.length, before, 'not before the page is there');
    p.domReady();
    await new Promise(setImmediate);
    return p.logs;
  };
  assert.match((await said(async () => 'closed')).join(), /^\[Pop-out\] Chan \(YOUTUBE\): closed YouTube's live chat, .*"Live chat" under the video brings it back\.$/);
  assert.match((await said(async () => 'stuck')).join(), /^\[Pop-out\] Chan \(YOUTUBE\): YouTube's live chat is wider than the video and did not close\./);
  assert.deepEqual(await said(async () => ''), []);
  // The page went on, or the window is gone: Electron rejects, or throws at once.
  assert.deepEqual(await said(async () => { throw new Error('navigated'); }), []);
  assert.deepEqual(await said(() => { throw new Error('Object has been destroyed'); }), []);
  // Nothing else: a second argument could make it look like the user's own click.
  assert.deepEqual(p.scripts, Array(5).fill([rules.closeWideChatScript]));
  assert.deepEqual(p.loads, [], 'and nothing is loaded again for it');
});
