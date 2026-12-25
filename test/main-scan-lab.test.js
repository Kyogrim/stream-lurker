// main.js's own scan and calendar sync, run whole in the lab of
// main-session-lab.js: what changes while the requests are out, what the
// dashboard is sent, and what happens to a pop-out on a new broadcast. The
// rules themselves are tested in main-scan-planner and main-schedule-sync.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLab, MIN } = require('./main-session-lab');
const { deferred } = require('./main-auth-fakes');

const [VIDEO_A, VIDEO_B] = ['AAAAAAAAAAA', 'BBBBBBBBBBB'];

const kickAnswer = (name, slug) => ({
  user: { username: name }, slug,
  livestream: { session_title: 'on air', viewer_count: 7, categories: [{ name: 'Chat' }], created_at: '2026-12-24 22:00:00' },
});
const youtubeAnswer = (id) => `<link rel="canonical" href="https://www.youtube.com/watch?v=${id}">`
  + `<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"${id}","title":"show"},"x":{"isLiveNow":true}};</script>`;

// A main.js with a dashboard up and running. `answers` maps the start of a URL
// to a body (text or JSON), a status, or a function that returns either.
function scanLab({ answers, config }) {
  const lab = createLab({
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
