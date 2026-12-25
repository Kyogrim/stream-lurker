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
  const v = video && { t: 0, rs: 4, paused: false, ended: false, muted: false, ahead: 3, ...video };
  return { pageHidden: false, videos: v ? [v] : [], main: v || null, player: 'playing', gate: false, prompt: false, ytError: false, ...extra };
};
const playing = since => sample({ t: 100 + since / SEC });
// Measured on Twitch after a network drop. It calls itself paused if it was.
const gate = (player = 'playing') => sample({ t: 0, rs: 0, paused: true, ahead: 0 }, { gate: true, player });

const CHANNEL = {
  twitch: 'https://www.twitch.tv/chan',
  kick: 'https://kick.com/chan',
  youtube: 'https://www.youtube.com/@chan/live',
};

// A pop-out on the mock clock. `page(ms since it loaded, how many loads)` is
// what the probe finds in it.
function popout(t, { platform = 'twitch', openedOn = CHANNEL[platform], page = playing, load = 'ok' } = {}) {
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
  const win = new EventEmitter();
  Object.assign(win, { webContents: contents, isDestroyed: () => destroyed, isMinimized: () => p.minimized, isVisible: () => !p.minimized });
  Object.assign(p, {
    newDocument() { doc += 1; loadedAt = Date.now(); contents.emit('did-navigate', {}, p.url); },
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
    username: 'Chan',
    openedOn,
    channelUrl: () => CHANNEL[platform],
    rules,
    isOnline: () => p.online,
    report: (state) => { p.reports.push(state); p.onReport?.(state); },
    log: (line) => p.logs.push(line),
    timers: {
      setTimeout: (...a) => setTimeout(...a), clearTimeout: id => clearTimeout(id),
      setInterval: (...a) => setInterval(...a), clearInterval: id => clearInterval(id),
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
  for (const [platform, paused, dead] of [
    ['twitch', sample({ t: 9, paused: true }, { player: 'paused' }), gate('paused')],
    ['kick', sample({ t: 9, rs: 1, paused: true }, { player: null }), sample({ t: 0, rs: 0, paused: true, ahead: 0 }, { player: null })],
    ['youtube', sample({ t: 46801, paused: true }, { player: 'paused' }), sample({ t: 46801, rs: 1, paused: true }, { player: null, ytError: true })],
  ]) {
    const p = popout(t, { platform, page: since => (since < MIN ? playing(since) : since < 30 * MIN ? paused : dead) });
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

test('5-D1: paused within seconds of opening is paused as well', async (t) => {
  const p = popout(t, { page: () => sample({ t: 6, paused: true }, { player: 'paused' }) });
  await p.run(HOUR);
  assert.deepEqual([p.loads, p.states()], [[], ['user-paused']]);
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
