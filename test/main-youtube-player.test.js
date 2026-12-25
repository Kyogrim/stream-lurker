// Gate tests for main/youtube-player.js: which video an open YouTube page is
// on, asked before a new broadcast is loaded over it. The script runs against
// a page with the few parts it reads, in the states measured in the app.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { PLAYING_VIDEO_SCRIPT, pagePlaysVideo } = require('../main/youtube-player');

const VIDEO = 'BBBBBBBBBBB';

// What the script answers on such a page. `state` is YouTube's own number: 0
// ended, 1 playing, 2 paused, 3 buffering, -1 not started (or an ad).
function ask({ path = '/@chan/live', id = VIDEO, state = 1, video = {}, player = {} } = {}) {
  const el = video && { readyState: 4, ended: false, ...video };
  const moviePlayer = player && {
    querySelector: (sel) => (sel === 'video' ? el : null), getPlayerState: () => state, getVideoData: () => ({ video_id: id }), ...player,
  };
  return vm.runInNewContext(PLAYING_VIDEO_SCRIPT, {
    location: { pathname: path }, document: { getElementById: (name) => (name === 'movie_player' ? moviePlayer : null) },
  });
}

test('the dashboard asks its cells with the same script', async () => {
  const { playingVideoScript } = await import('../src/inject.js');
  assert.equal(playingVideoScript, PLAYING_VIDEO_SCRIPT);
});

test('scan#2: a page names the video its player is on', () => {
  for (const path of ['/@chan/live', '/@chan/live/', '/watch', `/live/${VIDEO}`, '/channel/UC123/live', '/c/chan/live', '/user/chan/live']) {
    assert.equal(ask({ path }), VIDEO, path);
  }
  assert.equal(ask({ state: 2 }), VIDEO, 'paused by the user');
  assert.equal(ask({ state: 3, video: { readyState: 1 } }), VIDEO, 'buffering, as after a change of quality');
  assert.equal(ask({ state: -1 }), VIDEO, 'an ad before the stream: the player names the stream all along');
});

test('scan#2: a page that is not playing its video names none, so it is loaded', () => {
  assert.equal(ask({ state: -1, video: { readyState: 0 } }), '', 'the countdown to a broadcast, or a page that never fetched it');
  assert.equal(ask({ state: 0 }), '', 'the player says it is over');
  assert.equal(ask({ video: { ended: true } }), '');
  // A miniplayer goes on under a page about something else.
  for (const path of ['/', '/@chan', '/@chan/videos', '/feed/subscriptions', '/results', '/watchlater', '/@chan/live/chat']) {
    assert.equal(ask({ path }), '', path);
  }
  assert.equal(ask({ player: null }), '', 'the consent page');
  assert.equal(ask({ video: null }), '');
  assert.equal(ask({ player: { getVideoData: undefined } }), '');
  assert.equal(ask({ player: { getVideoData: () => null } }), '');
  assert.equal(ask({ player: { getVideoData: () => ({}) } }), '');
});

function contents(answer, over = {}) {
  const c = {
    scripts: [], isDestroyed: () => false, isCrashed: () => false, isLoadingMainFrame: () => false,
    executeJavaScript: (code) => { c.scripts.push(code); return typeof answer === 'function' ? answer() : Promise.resolve(answer); },
    ...over,
  };
  return c;
}

test('scan#2: only the same video is a yes', async () => {
  const page = contents(VIDEO);
  assert.equal(await pagePlaysVideo(page, VIDEO), true);
  assert.deepEqual(page.scripts, [PLAYING_VIDEO_SCRIPT]);
  assert.equal(await pagePlaysVideo(contents('AAAAAAAAAAA'), VIDEO), false);
  assert.equal(await pagePlaysVideo(contents(''), VIDEO), false);
  assert.equal(await pagePlaysVideo(contents(undefined), undefined), false, 'nothing to compare with');
  assert.equal(await pagePlaysVideo(contents(''), ''), false);
});

test('scan#2: a page that cannot answer is a no, in time and without a rejection', async () => {
  for (const state of ['isDestroyed', 'isCrashed', 'isLoadingMainFrame']) {
    const page = contents(VIDEO, { [state]: () => true });
    assert.equal(await pagePlaysVideo(page, VIDEO), false, state);
    assert.deepEqual(page.scripts, [], `${state}: such a page may never answer`);
  }
  assert.equal(await pagePlaysVideo(contents(() => Promise.reject(new Error('navigated'))), VIDEO), false);
  assert.equal(await pagePlaysVideo(contents(() => { throw new Error('Object has been destroyed'); }), VIDEO), false);
  // Hung: given up on. An answer or a failure after that goes nowhere.
  let settle;
  const hung = contents(() => new Promise((resolve, reject) => { settle = reject; }));
  assert.equal(await pagePlaysVideo(hung, VIDEO, { timeoutMs: 20 }), false);
  settle(new Error('late'));
  await new Promise((r) => setImmediate(r));
});
