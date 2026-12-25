// main.js's own scan and calendar sync, run whole in the lab of
// main-session-lab.js: what changes while the requests are out, what the
// dashboard is sent, and what happens to a pop-out on a new broadcast. The
// rules themselves are tested in main-scan-planner and main-schedule-sync.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createLab, MIN, PROFILE } = require('./main-session-lab');
const { deferred } = require('./main-auth-fakes');
const popoutWatch = require(path.join(process.env.SL_LAB_ROOT || path.join(__dirname, '..'), 'main', 'popout-watch'));

const [VIDEO_A, VIDEO_B] = ['AAAAAAAAAAA', 'BBBBBBBBBBB'];

const kickAnswer = (name, slug) => ({
  user: { username: name }, slug,
  livestream: { session_title: 'on air', viewer_count: 7, categories: [{ name: 'Chat' }], created_at: '2026-12-24 22:00:00' },
});
const youtubeAnswer = (id) => `<link rel="canonical" href="https://www.youtube.com/watch?v=${id}">`
  + `<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"${id}","title":"show"},"x":{"isLiveNow":true}};</script>`;

// A main.js with a dashboard up and running. `answers` maps the start of a URL
// to a body (text or JSON), a status, or a function that returns either.
function scanLab({ answers, config, ...rest }) {
  const lab = createLab({
    ...rest,
    config,
    fetch: async (url) => {
      const at = Object.keys(answers).find((prefix) => url.toLowerCase().startsWith(prefix.toLowerCase()));
      const answer = at === undefined ? 404 : await (typeof answers[at] === 'function' ? answers[at]() : answers[at]);
      if (typeof answer === 'number') return new Response('', { status: answer });
      return new Response(typeof answer === 'string' ? answer : JSON.stringify(answer), { status: 200 });
    },
  });
  lab.main.dashboardHealth.loaded();
  lab.scan = () => lab.settle(lab.main.doScan());
  lab.open = (...keys) => lab.invoke('update-active-tabs', keys);
  lab.sent = (channel) => lab.events.filter((e) => e.channel === channel);
  lab.openKeys = () => [...lab.main.activeWindows.keys()];
  // What the dashboard is shown, by key, as the last scan left it.
  lab.statuses = async () => Object.fromEntries((await lab.invoke('get-statuses')).map((s) => [`${s.platform}:${s.username.toLowerCase()}`, s]));
  return lab;
}

const KICK = 'https://kick.com/api/v1/channels/';
const YOUTUBE = 'https://www.youtube.com/@chan/live';
const ONE_EACH = { autoOpen: true, streamers: [{ platform: 'kick', username: 'kk' }, { platform: 'youtube', username: '@chan' }] };

test('scan#4, config#1: a platform switched off while a scan runs is neither announced nor opened', async () => {
  for (const how of ['save-config', 'a config import']) {
    const youtube = deferred();
    const lab = scanLab({ config: ONE_EACH, answers: { [`${KICK}kk`]: kickAnswer('kk', 'kk'), [YOUTUBE]: () => youtube.promise } });
    const scan = lab.main.doScan();
    await lab.clock.flush();
    if (how === 'save-config') await lab.invoke('save-config', { ...lab.main.config, kickEnabled: false });
    else lab.main.config = { ...lab.main.config, kickEnabled: false };
    youtube.resolve(youtubeAnswer(VIDEO_A));
    await lab.settle(scan);
    assert.deepEqual(lab.notes.map((n) => n.title), ['@chan is LIVE!'], how);
    assert.deepEqual(lab.openKeys(), ['youtube:@chan'], how);
    // Switched on again while it is still live: now it is announced and opened.
    lab.main.config.kickEnabled = true;
    await lab.scan();
    assert.deepEqual(lab.notes.map((n) => n.title), ['@chan is LIVE!', 'kk is LIVE!'], how);
    assert.deepEqual(lab.openKeys(), ['youtube:@chan', 'kick:kk'], how);
  }
});

test('scan#3: an open cell that left the list keeps its status and address; a channel without a cell does not come back', async () => {
  const answers = {
    [`${KICK}foo_bar`]: 404,
    [`${KICK}foo-bar`]: kickAnswer('Foo_Bar', 'foo-bar'),
    [`${KICK}other`]: kickAnswer('other', 'other'),
    [`${KICK}stays`]: { user: { username: 'stays' }, livestream: null },
  };
  const lab = scanLab({ answers, config: { autoOpen: false, streamers: ['Foo_Bar', 'other', 'stays'].map((username) => ({ platform: 'kick', username })) } });
  await lab.scan();
  await lab.open('kick:foo_bar');
  assert.equal(lab.notes.length, 2);

  // Both live ones leave the list, one of them while the scan runs.
  await lab.invoke('delete-streamer', { platform: 'kick', username: 'Foo_Bar' });
  const scan = lab.main.doScan();
  lab.main.config.streamers = lab.main.config.streamers.filter((s) => s.username !== 'other');
  await lab.settle(scan);
  const statuses = await lab.statuses();
  assert.deepEqual(Object.keys(statuses).sort(), ['kick:foo_bar', 'kick:stays']);
  assert.equal(statuses['kick:foo_bar'].resolvedUrl, 'https://kick.com/foo-bar');
  assert.equal(statuses['kick:foo_bar'].viewerCount, 7);
  const update = lab.sent('status-update').at(-1);
  assert.deepEqual([update[0].username, update[1].username, update[2]], ['stays', 'foo_bar', undefined], 'the same results are pushed');

  // Main itself counts and announces the list only.
  assert.equal(lab.log.filter((l) => /Scan complete/.test(l)).at(-1).split('] ').at(-1), 'Scan complete. Found 0 live streamers.');
  assert.equal(lab.notes.length, 2);

  // Once its cell is closed it is gone.
  await lab.open();
  await lab.scan();
  assert.deepEqual(Object.keys(await lab.statuses()), ['kick:stays']);
});

// A pop-out window as far as the scan uses it.
function popout(answer, page = {}) {
  const win = {
    loads: [], asked: 0, closed: false, isDestroyed: () => win.closed,
    loadURL: async (url) => { win.loads.push(url); },
    webContents: {
      isDestroyed: () => win.closed, isCrashed: () => false, isLoadingMainFrame: () => false,
      executeJavaScript: () => { win.asked++; return typeof answer === 'function' ? answer() : Promise.resolve(answer); },
      ...page,
    },
  };
  return win;
}

test('a scan writes who is live for other programs: the list as it is now, and nothing about a platform that is off', async () => {
  const file = path.join(PROFILE, 'live-status.json');
  const read = () => {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual([s.scannedAt, s.scanIntervalSeconds], [new Date(Date.UTC(2026, 11, 25) + lab.clock.now).toISOString(), 180]);
    return { live: s.live.map((e) => [e.platform, e.username, e.liveSince]), unchecked: s.unchecked.map((c) => c.username), entries: s.live };
  };
  const youtube = deferred();
  const answers = {
    [`${KICK}kk`]: kickAnswer('kk', 'kk'), [`${KICK}left`]: kickAnswer('left', 'left'), [YOUTUBE]: youtubeAnswer(VIDEO_A),
  };
  const lab = scanLab({ config: { ...ONE_EACH, streamers: [...ONE_EACH.streamers, { platform: 'kick', username: 'left' }] }, answers });
  await lab.scan();
  const first = read();
  assert.deepEqual(first.live, [['kick', 'kk', '2026-12-24T22:00:00.000Z'], ['youtube', '@chan', ''], ['kick', 'left', '2026-12-24T22:00:00.000Z']]);
  assert.deepEqual(first.unchecked, []);
  // A check that fails carries the last answer.
  answers[`${KICK}kk`] = 500;
  await lab.clock.advance(3 * MIN);
  await lab.scan();
  assert.deepEqual(read().entries.map((e) => [e.username, e.unconfirmed]), [['kk', true], ['@chan', false], ['left', false]]);
  assert.equal(read().entries[0].confirmedAt, first.entries[0].confirmedAt);
  // At another address than its name, and a channel added while the scan ran.
  answers[`${KICK}kk`] = 404;
  answers[`${KICK}under_score`] = 404;
  answers[`${KICK}under-score`] = kickAnswer('Under_Score', 'under-score');
  lab.main.config = { ...lab.main.config, streamers: [{ platform: 'kick', username: 'Under_Score' }] };
  const running = lab.main.doScan();
  lab.main.config = { ...lab.main.config, streamers: [...lab.main.config.streamers, { platform: 'twitch', username: 'added' }] };
  await lab.settle(running);
  assert.deepEqual(read().entries.map((e) => [e.username, e.url]), [['Under_Score', 'https://kick.com/under-score']]);
  assert.deepEqual(read().unchecked, ['added']);
  answers[`${KICK}kk`] = kickAnswer('kk', 'kk');
  // Still open in the grid, so still scanned, but not on the list any more.
  lab.open('kick:left');
  lab.main.config = { ...lab.main.config, streamers: ONE_EACH.streamers };
  await lab.scan();
  assert.deepEqual(read().live.map((e) => e[1]), ['kk', '@chan']);
  // Switched off while a scan runs, and from then on.
  answers[YOUTUBE] = () => youtube.promise;
  const scan = lab.main.doScan();
  await lab.clock.flush();
  lab.main.config = { ...lab.main.config, kickEnabled: false };
  youtube.resolve(youtubeAnswer(VIDEO_A));
  await lab.settle(scan);
  assert.deepEqual([read().live.map((e) => e[1]), read().unchecked], [['@chan'], ['kk']]);
  await lab.scan();
  assert.deepEqual([read().live.map((e) => e[1]), read().unchecked], [['@chan'], ['kk']]);
});

test('scan#1/#2: a pop-out follows its channel to a new broadcast, unless it plays it already', async () => {
  let id = VIDEO_A;
  const answers = { [YOUTUBE]: () => youtubeAnswer(id) };
  const run = async (win, during = () => {}) => {
    id = VIDEO_A;
    const lab = scanLab({ answers, config: { autoOpen: false, streamers: [{ platform: 'youtube', username: '@Chan' }] } });
    await lab.open('youtube:@chan');
    lab.main.popoutWindows.set('youtube:@chan', win);
    await lab.scan();
    assert.equal(win.asked + win.loads.length, 0, 'same broadcast');
    id = VIDEO_B;
    await lab.scan();
    during(lab);
    await lab.clock.advance(6000);
    return lab;
  };
  const behind = popout(VIDEO_A);
  const lab = await run(behind);
  assert.deepEqual(behind.loads, [YOUTUBE]);
  const refresh = lab.sent('refresh-stream-tab');
  assert.deepEqual(refresh.map((e) => [e.platform, e.username, e.videoId]), [['youtube', '@Chan', VIDEO_B]], 'the cell is told which video');

  const there = popout(VIDEO_B);
  await run(there);
  assert.deepEqual([there.asked, there.loads], [1, []], 'already on it');

  // No answer: a hung page, one that is loading, a dead one.
  const hung = popout(() => new Promise(() => {}));
  await run(hung);
  assert.deepEqual(hung.loads, [YOUTUBE]);
  for (const page of [{ isLoadingMainFrame: () => true }, { isCrashed: () => true }, { executeJavaScript: () => Promise.reject(new Error('gone')) }]) {
    const win = popout(VIDEO_B, page);
    await run(win);
    assert.deepEqual(win.loads, [YOUTUBE], Object.keys(page)[0]);
  }

  // Closed, or closed and opened again, while it was being asked.
  const closed = popout(() => new Promise(() => {}));
  await run(closed, () => { closed.closed = true; });
  assert.deepEqual(closed.loads, []);
  const replaced = popout(() => new Promise(() => {}));
  const next = popout(VIDEO_B);
  await run(replaced, (l) => l.main.popoutWindows.set('youtube:@chan', next));
  assert.deepEqual([replaced.loads, next.loads], [[], []]);
});

// A main.js whose dashboard has popped out @Chan's stream: the whole way from the
// button to main/popout-watch.js. `page` is { url, sample }: where its window is
// and what the page in it answers the probe with.
async function popoutLab(page, opened = { url: YOUTUBE }) {
  const rules = await popoutWatch.loadRules();
  const video = { id: VIDEO_A };
  const wins = [];
  class PopoutWindow extends EventEmitter {
    constructor() {
      super();
      Object.assign(this, { loads: [], gone: false });
      this.webContents = Object.assign(new EventEmitter(), {
        setUserAgent() {}, isDestroyed: () => this.gone, isCrashed: () => false, isLoadingMainFrame: () => false, isAudioMuted: () => false,
        getURL: () => page.url,
        executeJavaScript: async (code) => (code === rules.playbackProbeScript ? page.sample : VIDEO_A),
      });
      wins.push(this);
    }
    setMenuBarVisibility() {}
    isDestroyed() { return this.gone; }
    async loadURL(to) { this.loads.push(to); }
    close() { this.gone = true; this.emit('closed'); }
  }
  const noTimers = { setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {} };
  const lab = scanLab({
    answers: { [YOUTUBE]: () => youtubeAnswer(video.id) }, config: { autoOpen: false, streamers: [{ platform: 'youtube', username: '@Chan' }] },
    electron: () => ({ BrowserWindow: PopoutWindow }),
    // The rules are ES modules, which the lab cannot import.
    modules: { './main/popout-watch': {
      ...popoutWatch, loadRules: async () => rules,
      watchPopout: (win, options) => popoutWatch.watchPopout(win, { ...options, timers: noTimers }),
    } },
  });
  await lab.open('youtube:@chan');
  await lab.invoke('popout-stream', { platform: 'youtube', username: '@Chan', ...opened });
  return { lab, video, win: wins[0] };
}
const popoutSample = (video, extra) => {
  const v = { t: 100, rs: 4, paused: false, ended: false, muted: false, ahead: 3, byHand: false, ...video };
  return { doc: 1, pageHidden: false, focused: false, idleMs: 0, movedByHand: false, videos: [v], main: v, player: 'playing', gate: false, prompt: false, ytError: false, ...extra };
};

test('1-D1: a new broadcast is not loaded over a pop-out the user paused or took elsewhere, and is over any other', async () => {
  const other = 'https://www.youtube.com/watch?v=USERSCHOICE';
  const cases = [
    ['never touched', YOUTUBE, popoutSample(), 1],
    ['gone on to another video by itself', other, popoutSample(), 1],
    ['taken to another video', other, popoutSample({}, { movedByHand: true }), 0],
    ['paused', YOUTUBE, popoutSample({ paused: true, byHand: true }, { player: 'paused' }), 0],
  ];
  for (const [what, url, sample, loads] of cases) {
    const page = { url: YOUTUBE, sample: popoutSample() };
    const { lab, video, win } = await popoutLab(page);
    await lab.scan();
    Object.assign(page, { url, sample });
    win.loads.length = 0;
    video.id = VIDEO_B;
    await lab.scan();
    await lab.clock.advance(6000);
    assert.deepEqual(win.loads, Array(loads).fill(YOUTUBE), what);
    assert.equal(lab.log.some((l) => /@Chan \(YOUTUBE\) was paused or taken to another page/.test(l)), !loads, what);
  }
});

test('1-D1: popped out from a cell on a video the user had picked, that video stays too', async () => {
  const other = 'https://www.youtube.com/watch?v=USERSCHOICE';
  for (const [what, opened, loads] of [
    ['their video', { url: other, theirs: true }, []],
    // YouTube went on to it by itself.
    ['not theirs', { url: other, theirs: false }, [YOUTUBE]],
    // Nothing the dashboard says makes the channel's own page anybody's.
    ['the channel', { url: YOUTUBE, theirs: true }, [YOUTUBE]],
    ['no page of a platform', { url: 'https://example.com/', theirs: true }, [YOUTUBE]],
  ]) {
    const page = { url: opened.url === other ? other : YOUTUBE, sample: popoutSample() };
    const { lab, video, win } = await popoutLab(page, opened);
    assert.deepEqual(win.loads, [page.url], what);
    await lab.scan();
    win.loads.length = 0;
    video.id = VIDEO_B;
    await lab.scan();
    await lab.clock.advance(6000);
    assert.deepEqual(win.loads, loads, what);
  }
});

test('5-D3: main tells a dashboard that was loaded again which streams are popped out', async () => {
  const { lab, win } = await popoutLab({ url: YOUTUBE, sample: popoutSample() });
  assert.deepEqual([...await lab.invoke('get-popped-out-streams')], ['youtube:@chan']);
  win.close();
  assert.deepEqual([...await lab.invoke('get-popped-out-streams')], []);
  assert.deepEqual(lab.sent('stream-popout-closed').map((e) => e.username), ['@Chan']);
});

test('4-D1/D2: every cell and pop-out notes the user\'s clicks from dom-ready on, not from when it has stopped loading', async () => {
  const rules = await popoutWatch.loadRules();
  const listeners = {};
  createLab({
    electron: ({ app }) => ({ app: Object.assign(app, { on: (name, fn) => { listeners[name] = fn; } }) }),
    modules: { './main/popout-watch': { ...popoutWatch, loadRules: async () => rules } },
  });
  const page = (type, url, frame = {}) => {
    const ran = [];
    const contents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {}, setAudioMuted() {}, setZoomLevel() {}, getType: () => type, getURL: () => url, isDestroyed: () => false,
      // Electron's own, which waits for did-stop-loading: 10 s and more on these
      // sites (measured), and Twitch plays after 3.5 s.
      executeJavaScript: () => new Promise(() => {}),
      mainFrame: { executeJavaScript: async (code) => { ran.push(code); }, ...frame },
    });
    listeners['web-contents-created']({}, contents);
    contents.emit('dom-ready', {});
    return { contents, ran };
  };
  const flush = () => new Promise(setImmediate);
  const cells = ['https://www.twitch.tv/a', 'https://kick.com/a', YOUTUBE].map((url) => page('webview', url));
  // Not where somebody signs in, nor in the app's own page.
  const others = [page('webview', 'https://accounts.google.com/v3/signin'), page('window', 'https://www.twitch.tv/login'), page('window', 'app://bundle/index.html')];
  // A page that goes away meanwhile.
  page('webview', 'https://kick.com/gone', { executeJavaScript: () => { throw new Error('Render frame was disposed before WebFrameMain could be accessed'); } });
  page('webview', 'https://kick.com/going', { executeJavaScript: async () => { throw new Error('gone'); } });
  await flush();
  assert.deepEqual(cells.map((c) => c.ran), cells.map(() => [rules.noteUserScript]));
  assert.deepEqual(others.map((c) => c.ran), [[], [], []]);
  cells[0].contents.emit('dom-ready', {});
  await flush();
  assert.equal(cells[0].ran.length, 2, 'and in the page after it');
});

test('scan#1: a pop-out and its cell go back to the channel\'s permanent stream after a show', async () => {
  let id = VIDEO_A;
  const lab = scanLab({ answers: { [YOUTUBE]: () => youtubeAnswer(id) }, config: { autoOpen: false, streamers: [{ platform: 'youtube', username: '@chan' }] } });
  await lab.open('youtube:@chan');
  const win = popout('');
  lab.main.popoutWindows.set('youtube:@chan', win);
  for (id of [VIDEO_A, VIDEO_B, VIDEO_B, VIDEO_A, VIDEO_A, VIDEO_A]) {
    await lab.scan();
    await lab.clock.advance(3 * MIN);
  }
  assert.deepEqual(win.loads, [YOUTUBE, YOUTUBE]);
  assert.deepEqual(lab.sent('refresh-stream-tab').map((e) => e.videoId), [VIDEO_B, VIDEO_A]);
});

test('config#2: a calendar sync that a backup import overtakes keeps the imported calendar', async () => {
  const soon = new Date(Date.UTC(2026, 11, 26, 18)).toISOString(); // tomorrow, on the lab's clock
  const event = (streamer, title) => ({ id: title, streamer, platform: 'twitch', title, startAt: soon, endAt: null, day: 6, time: '18:00', type: 'auto' });
  const gate = deferred();
  const lab = scanLab({
    config: { streamers: [{ platform: 'twitch', username: 'oldchan' }], syncedCalendarEvents: [event('oldchan', 'OLD')] },
    answers: { 'https://gql.twitch.tv/': async () => {
      await gate.promise;
      return [{ data: { user: { channel: { schedule: { segments: [{ id: 's1', startAt: soon, endAt: null, title: 'OLD FROM SYNC' }] } } } } }];
    } },
  });
  const sync = lab.invoke('sync-platform-schedules');
  await lab.clock.flush();
  // As import-config does: another list, with its own calendar.
  lab.main.config = { ...lab.main.config, streamers: [{ platform: 'twitch', username: 'newchan' }], syncedCalendarEvents: [event('newchan', 'NEW')] };
  gate.resolve();
  const result = await sync;
  // Array.from: these arrays belong to the lab's own context.
  assert.deepEqual(Array.from(result.events, (e) => e.title), ['NEW'], 'what the page shows');
  assert.deepEqual(Array.from(lab.main.config.syncedCalendarEvents, (e) => `${e.streamer}:${e.title}`), ['newchan:NEW'], 'what is stored');
});
