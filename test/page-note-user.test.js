// What the user did in a platform page (noteUserScript in src/inject.js): a pause
// by hand against everything else that leaves a player standing still, and a page
// they went to against one YouTube went on to by itself. Every state of a <video>
// below was read in the real app on 2026-12-25 (Twitch, Kick and YouTube, signed
// out), at the moment its 'pause' event came.
// Run: node --test test/page-note-user.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makePage } = require('./page-fake-dom');

let inject;
test.before(async () => { inject = await import('../src/inject.js'); });

// `store` is the tab's sessionStorage, which the next page of the same site gets.
function page(host, { store = new Map(), hidden = false } = {}) {
  const p = makePage({ host, pathname: '/someone' });
  const listeners = {};
  const navigate = [];
  p.ctx.performance = { timeOrigin: 42 };
  p.ctx.navigator = { userActivation: { isActive: false } };
  const session = {};
  p.ctx.navigator.mediaSession = { setActionHandler(type, fn) { assert.equal(this, p.ctx.navigator.mediaSession); session[type] = fn; } };
  p.ctx.navigation = { addEventListener: (type, fn) => { if (type === 'navigate') navigate.push(fn); } };
  p.ctx.sessionStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: k => { store.delete(k); },
  };
  p.doc.visibilityState = hidden ? 'hidden' : 'visible';
  p.doc.hasFocus = () => true;
  // Media events do not bubble: only a capturing listener hears them there.
  p.doc.addEventListener = (type, fn, how) => { if (how === true || how?.capture) (listeners[type] ||= []).push(fn); };
  const fire = (type, target, extra = {}) => { for (const fn of listeners[type] || []) fn({ type, target, isTrusted: true, ...extra }); };
  const v = p.doc.body.appendChild(p.doc.el('video', { id: 'video-player' }));
  const set = ({ t = 0, rs = 4, paused = false, ahead = 0, ranges = ahead ? [[0, t + ahead]] : [], ended = false }) => Object.assign(v, {
    currentTime: t, readyState: rs, paused, ended, muted: false,
    buffered: { length: ranges.length, start: i => ranges[i][0], end: i => ranges[i][1] },
  });
  set({ t: 71, ahead: 2 });
  return Object.assign(p, {
    v, store, listeners, navigate, fire, session,
    // A real click or key: Chromium counts it for 5 s.
    click() { p.ctx.navigator.userActivation.isActive = true; fire('pointerdown', v); },
    later() { p.ctx.navigator.userActivation.isActive = false; },
    pause(state) { set({ paused: true, ...state }); fire('pause', v); },
    play(state) { set({ t: 0, rs: 1, ...state, paused: false }); fire('play', v); },
    hide(yes = true) { p.doc.visibilityState = yes ? 'hidden' : 'visible'; fire('visibilitychange', p.doc); },
    // The player drops its media, as it does after a pause and when it gives up.
    empty() { set({ t: 0, rs: 0, paused: true }); fire('emptied', v); },
    go(url, { type = 'push', sameDocument = true } = {}) { for (const fn of navigate) fn({ navigationType: type, destination: { url, sameDocument } }); },
    probe: () => JSON.parse(JSON.stringify(p.run(inject.playbackProbeScript))),
    byHand: () => p.probe().main.byHand,
  });
}
const noted = (host, options) => { const p = page(host, options); p.run(inject.noteUserScript); return p; };

test('4-D1/D2: a pause within seconds of a click is the user\'s, in every state the sites leave it in', () => {
  const measured = [
    ['www.twitch.tv', 'outside an ad', { t: 0, rs: 1 }],
    ['www.twitch.tv', 'in an ad', { t: 46.31, rs: 4, ahead: 3.92 }],
    ['kick.com', 'at the live edge', { t: 0, rs: 1 }],
    ['kick.com', 'after an earlier pause, behind live', { t: 5764.78, rs: 4, ranges: [[5748.9, 5750.74], [5753.92, 5800.65]] }],
    ['www.youtube.com', 'a live stream', { t: 46817.42, rs: 4, ahead: 12 }],
  ];
  for (const [host, what, state] of measured) {
    const p = noted(host);
    assert.equal(p.byHand(), null, 'nothing known before it stopped');
    p.click();
    p.pause(state);
    p.later();
    assert.equal(p.byHand(), true, `${host} ${what}`);
    // It drops its media later on, and is still the user's pause.
    Object.assign(p.v, { currentTime: 0, readyState: 0 });
    assert.equal(p.byHand(), true);
    p.click();
    p.play();
    assert.equal(p.byHand(), false, 'until they start it again');
  }
});

test('4-D1: a player that stopped without the user is not paused by hand', () => {
  const measured = [
    ['Twitch ran dry', { t: 43.95, rs: 2, ahead: 0.02 }],
    ['Kick ran dry', { t: 38.5, rs: 2, ahead: 0.04 }],
    ['Kick ran dry, behind live', { t: 5400.75, rs: 4, ahead: 0.05 }],
  ];
  for (const [what, state] of measured) {
    const p = noted('kick.com');
    p.pause(state);
    assert.equal(p.byHand(), false, what);
    // Not even when they had clicked its volume a moment before.
    p.play({ t: 71, rs: 4 });
    p.click();
    p.pause(state);
    assert.equal(p.byHand(), false, `${what}, just after a click`);
  }
  // A quality switch empties the player just as a pause does (measured: 0.15 s
  // on Kick, 0.41 s on Twitch).
  const p = noted('kick.com');
  p.pause({ t: 0, rs: 1 });
  assert.equal(p.byHand(), false);
  p.click();
  p.pause({ t: 0, rs: 1 });
  p.play();
  assert.equal(p.byHand(), false, 'picked by the user, and it went on');
  p.click();
  p.pause({ t: 0, rs: 1, paused: false });
  assert.equal(p.byHand(), false, 'going again before the event came');
  p.pause({ t: 15.04, rs: 4, ended: true });
  assert.equal(p.byHand(), false, 'an ad that is over, with its Skip button just clicked');
});

test('4-D4: Chromium stopping a page out of sight is not the user, whatever they clicked before it went', () => {
  const p = noted('kick.com', { hidden: true });
  p.click();
  p.pause({ t: 0, rs: 1 });
  assert.equal(p.byHand(), false);
});

test('a media key pauses a page in the tray as well, and that is the user', async () => {
  // Measured on Twitch: the key counts as an act in the page, out of sight or not.
  const p = noted('www.twitch.tv');
  p.hide();
  await p.clock.advance(4_000);
  p.click();
  p.pause({ t: 0, rs: 1 });
  assert.equal(p.byHand(), false, 'this soon it can be the click from before it went');
  p.later();
  p.play();
  await p.clock.advance(20_000);
  p.click();
  p.pause({ t: 0, rs: 1 });
  assert.equal(p.byHand(), true);
  // Each time it goes out of sight anew.
  p.play();
  p.hide(false);
  await p.clock.advance(60_000);
  p.click();
  p.hide();
  p.pause({ t: 0, rs: 1 });
  assert.equal(p.byHand(), false);
  // Chromium stops the page before it says that it is hidden.
  const early = noted('kick.com');
  early.click();
  early.doc.visibilityState = 'hidden';
  early.pause({ t: 0, rs: 1 });
  assert.equal(early.byHand(), false);
});

test('Play on a media key in the tray ends the pause, although neither site starts there', async () => {
  // Measured on Twitch: 'play', and 'pause' a millisecond later. On Kick: nothing.
  const start = {
    'www.twitch.tv': p => { p.click(); p.play(); p.pause({ t: 0, rs: 1 }); },
    'kick.com': p => { p.click(); p.session.play({ action: 'play' }); },
  };
  for (const [host, play] of Object.entries(start)) {
    const p = noted(host);
    const calls = [];
    const set = type => p.ctx.navigator.mediaSession.setActionHandler(type, function (d) { calls.push([type, this === p.v, d?.action]); });
    ['play', 'pause'].forEach(set);
    const paused = async () => {
      p.play();
      p.hide();
      await p.clock.advance(20_000);
      p.click();
      p.pause({ t: 0, rs: 1 });
      p.later();
      await p.clock.advance(30_000);
      assert.deepEqual([p.byHand(), p.probe().playAsked], [true, false], host);
    };
    await paused();
    play(p);
    p.later();
    assert.deepEqual([p.byHand(), p.probe().playAsked], [false, false], `${host}: it may yet start`);
    await p.clock.advance(4_000);
    assert.deepEqual([p.byHand(), p.probe().playAsked], [false, true], host);
    p.v.paused = false;
    assert.equal(p.probe().playAsked, false, 'it did');
    p.v.paused = true;
    // The window is opened, and closed again: what they do there is what counts.
    p.hide(false);
    assert.equal(p.probe().playAsked, false);
    p.hide();
    await p.clock.advance(10_000);
    assert.equal(p.probe().playAsked, false, host);
    // Paused again later on: theirs once more.
    p.hide(false);
    await paused();
    play(p);
    await p.clock.advance(4_000);
    p.click();
    p.play();
    await p.clock.advance(2_000);
    p.pause({ t: 0, rs: 1 });
    await p.clock.advance(4_000);
    assert.deepEqual([p.byHand(), p.probe().playAsked], [true, false], host);
    // The page's own handlers get what they would have got.
    if (host === 'kick.com') assert.deepEqual(calls, [['play', false, 'play'], ['play', false, 'play']]);
  }
});

test('Play in the tray, and Twitch does not stop itself: its button still says paused', async () => {
  // Measured in six of nine: 'play' and no 'pause', going at 0 with nothing buffered.
  const p = noted('www.twitch.tv');
  const button = p.doc.body.appendChild(p.doc.el('button', { 'data-a-target': 'player-play-pause-button', 'data-a-player-state': 'playing' }));
  const says = state => button.setAttribute('data-a-player-state', state);
  const pauseAndPlay = async () => {
    p.play();
    says('playing');
    await p.clock.advance(20_000);
    p.click();
    p.pause({ t: 0, rs: 1 });
    says('paused');
    p.later();
    await p.clock.advance(30_000);
    assert.deepEqual([p.byHand(), p.probe().playAsked], [true, false]);
    p.click();
    p.play({ t: 0, rs: 1 });
    p.later();
    await p.clock.advance(4_000);
  };
  p.hide();
  await pauseAndPlay();
  assert.deepEqual([p.v.paused, p.byHand(), p.probe().playAsked], [false, false, true]);
  says('playing');
  assert.equal(p.probe().playAsked, false, 'it runs after all');
  says('paused');
  // Windows shows it as playing, so the same key is a pause now.
  p.click();
  p.pause({ t: 0, rs: 1 });
  p.later();
  await p.clock.advance(4_000);
  assert.deepEqual([p.byHand(), p.probe().playAsked], [true, false]);
  // Started there and playing: a stop of its own later on was not asked for.
  await pauseAndPlay();
  says('playing');
  await p.clock.advance(60_000);
  p.pause({ t: 80, rs: 4 });
  says('paused');
  await p.clock.advance(4_000);
  assert.deepEqual([p.byHand(), p.probe().playAsked], [false, false]);
});

test('Kick: Pause after Play in the tray, before the stream is back, is what counts', async () => {
  const p = noted('kick.com');
  const calls = [];
  for (const type of ['play', 'pause']) p.ctx.navigator.mediaSession.setActionHandler(type, d => calls.push([type, d.action]));
  const press = (action) => { p.click(); p.session[action]({ action }); p.later(); };
  p.play();
  p.hide();
  await p.clock.advance(20_000);
  press('pause');
  assert.equal(p.byHand(), false, 'the player says that itself');
  p.click();
  p.pause({ t: 0, rs: 1 });
  p.later();
  await p.clock.advance(20_000);
  press('play');
  await p.clock.advance(4_000);
  assert.deepEqual([p.byHand(), p.probe().playAsked], [false, true]);
  press('pause');
  await p.clock.advance(4_000);
  assert.deepEqual([p.byHand(), p.probe().playAsked], [true, false]);
  press('play');
  await p.clock.advance(4_000);
  assert.deepEqual([p.byHand(), p.probe().playAsked], [false, true], 'and Play again after it');
  assert.deepEqual(calls.map(c => c[0]), ['pause', 'play', 'pause', 'play']);
  assert.ok(calls.every(([type, action]) => type === action));
  // One that stood still by itself, and they press Pause: off is what they want.
  p.play();
  p.later();
  await p.clock.advance(20_000);
  p.pause({ t: 38.5, rs: 2 });
  assert.equal(p.byHand(), false);
  press('pause');
  assert.equal(p.byHand(), true);
  // Playing: a video that goes on is not marked by the key, only by its own event.
  p.v.paused = false;
  press('pause');
  assert.equal(p.byHand(), false);
});

test('a player that starts and stops by itself in the tray was not asked to play', async () => {
  // Chromium does that to a muted one. And a click from just before it went is none.
  const p = noted('www.twitch.tv', { hidden: true });
  await p.clock.advance(20_000);
  p.play();
  p.pause({ t: 0, rs: 1 });
  await p.clock.advance(4_000);
  assert.deepEqual([p.byHand(), p.probe().playAsked], [false, false]);
  p.hide(false);
  p.click();
  p.hide();
  p.play();
  p.pause({ t: 0, rs: 1 });
  await p.clock.advance(4_000);
  assert.equal(p.probe().playAsked, false);
});

test('only Kick has its media handlers wrapped, and one taken away stays away', () => {
  for (const host of ['www.twitch.tv', 'www.youtube.com', 'notkick.com']) {
    const p = noted(host);
    const fn = () => {};
    p.ctx.navigator.mediaSession.setActionHandler('play', fn);
    assert.equal(p.session.play, fn, host);
  }
  const kick = noted('kick.com');
  const stop = () => {};
  for (const type of ['play', 'pause']) {
    kick.ctx.navigator.mediaSession.setActionHandler(type, () => {});
    kick.ctx.navigator.mediaSession.setActionHandler(type, null);
  }
  kick.ctx.navigator.mediaSession.setActionHandler('stop', stop);
  assert.deepEqual([kick.session.play, kick.session.pause, kick.session.stop], [null, null, stop]);
});

test('4-D1: Play clicked while the network is down ends the pause, although the player never gets to play', async () => {
  // Measured on Twitch and Kick: no 'play' event comes, and some 12 s later the
  // player drops its media.
  for (const host of ['www.twitch.tv', 'kick.com']) {
    const p = noted(host);
    p.click();
    await p.clock.advance(65);
    p.pause({ t: 0, rs: 1 });
    p.empty();
    assert.equal(p.byHand(), true, 'the pause drops the media itself');
    await p.clock.advance(75_000);
    p.empty();
    assert.equal(p.byHand(), true, 'and so does the network, later on');
    p.click();
    assert.equal(p.byHand(), true);
    await p.clock.advance(12_000);
    p.empty();
    assert.equal(p.byHand(), false, host);
  }
  // A click in a paused page is not Play for ever, and one by a script never is.
  const q = noted('www.twitch.tv');
  q.click();
  await q.clock.advance(65);
  q.pause({ t: 0, rs: 1 });
  await q.clock.advance(1_000);
  q.click();
  await q.clock.advance(31_000);
  q.fire('pointerdown', q.v, { isTrusted: false });
  q.empty();
  assert.equal(q.byHand(), true);
});

test('a second dom-ready adds nothing, and a page without these interfaces still gets an answer', () => {
  const p = noted('kick.com');
  p.run(inject.noteUserScript);
  assert.deepEqual([p.listeners.pause.length, p.navigate.length], [1, 1]);
  const bare = page('kick.com');
  delete bare.ctx.navigation;
  delete bare.ctx.navigator.userActivation;
  delete bare.ctx.navigator.mediaSession;
  delete bare.ctx.sessionStorage;
  bare.run(inject.noteUserScript);
  bare.pause({ t: 0, rs: 1 });
  assert.deepEqual([bare.byHand(), bare.probe().movedByHand], [false, false]);
  // Another element's event is none of its business.
  bare.fire('pause', bare.doc.el('audio'));
});

test('4-D3: the page says whether it has the focus, and how long ago the user did something in it', async () => {
  const p = page('www.twitch.tv');
  assert.deepEqual([p.probe().focused, p.probe().idleMs], [true, null], 'before the script');
  p.run(inject.noteUserScript);
  assert.equal(p.probe().idleMs, 0, 'opening the page counts');
  await p.clock.advance(60_000);
  assert.equal(p.probe().idleMs, 60_000);
  for (const type of ['pointerdown', 'keydown', 'wheel']) {
    p.fire(type, p.v);
    assert.equal(p.probe().idleMs, 0, type);
    await p.clock.advance(30_000);
    p.fire(type, p.v, { isTrusted: false });
    assert.equal(p.probe().idleMs, 30_000, `${type} made by a script`);
  }
  p.doc.hasFocus = () => false;
  assert.equal(p.probe().focused, false);
});

test('1-D1/D2: a page the user went to, and one YouTube went on to by itself', () => {
  const p = noted('www.youtube.com');
  assert.equal(p.probe().movedByHand, false);
  // A click on another video, as measured: the page tidies its own address
  // first, then goes, 28 ms after the click.
  p.click();
  p.go('https://www.youtube.com/@someone/live', { type: 'replace' });
  assert.equal(p.probe().movedByHand, false);
  p.go('https://www.youtube.com/watch?v=r8BdBfujseU');
  p.later();
  assert.equal(p.probe().movedByHand, true);
  p.go('https://www.youtube.com/watch?v=r8BdBfujseU&t=1', { type: 'replace' });
  assert.equal(p.probe().movedByHand, true, 'its address rewritten by the page');
  p.go('https://www.youtube.com/watch?v=nextUpNext1');
  assert.equal(p.probe().movedByHand, false, 'the next one is not their doing');

  // To a page that is loaded anew: the document knows it from the one before,
  // and the one after that does not.
  const store = new Map();
  const from = noted('www.youtube.com', { store });
  from.click();
  from.go('https://www.youtube.com/account', { sameDocument: false });
  assert.equal(noted('www.youtube.com', { store }).probe().movedByHand, true);
  assert.equal(noted('www.youtube.com', { store }).probe().movedByHand, false);
  from.later();
  from.go('https://www.youtube.com/watch?v=nextUpNext1', { sameDocument: false });
  assert.equal(noted('www.youtube.com', { store }).probe().movedByHand, false, 'by itself');
});
