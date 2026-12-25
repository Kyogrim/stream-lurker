// What the app reads from a player and what it does to one: the playback probe
// and the start script (findings 1 and 16, cells#2), what keeps a muted player
// going in the tray (8-D2) and Ghost Mode's two scripts (cells#2, ui#4), run on
// the fake page with each platform's own markup, as measured in the app.
// Run: node --test test/page-playback-probe.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makePage } = require('./page-fake-dom');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const BOX = { left: 0, top: 0, width: 400, height: 300 };

let inject;
test.before(async () => { inject = await import('../src/inject.js'); });

function page(host, { hidden = false } = {}) {
  const p = makePage({ host, pathname: '/someone' });
  p.ctx.performance = { timeOrigin: 42 };
  p.doc.visibilityState = hidden ? 'hidden' : 'visible';
  p.doc.hasFocus = () => false;
  // A JSON round trip, as executeJavaScript's answer makes one.
  p.probe = () => JSON.parse(JSON.stringify(p.run(inject.playbackProbeScript)));
  return p;
}

function video(p, parent, props = {}, attrs = {}) {
  const v = parent.appendChild(p.doc.el('video', attrs, '', BOX));
  const { ranges = [], ...rest } = props;
  Object.assign(v, {
    currentTime: 0, readyState: 4, paused: false, ended: false, muted: false,
    buffered: { length: ranges.length, start: i => ranges[i][0], end: i => ranges[i][1] },
    plays: 0,
    play() { this.plays += 1; this.paused = false; return Promise.resolve(); },
  }, rest);
  return v;
}

test('Twitch: the player\'s own video, its state and what is buffered ahead', () => {
  const p = page('www.twitch.tv');
  video(p, p.doc.body, { currentTime: 3 }); // a preview card before the player
  const player = p.doc.body.appendChild(p.doc.el('div', { 'data-a-target': 'video-player' }));
  video(p, player, { currentTime: 46.2, paused: true, ranges: [[0, 10], [40, 46.25]] });
  player.appendChild(p.doc.el('button', { 'data-a-target': 'player-play-pause-button', 'data-a-player-state': 'playing' }));
  const s = p.probe();
  assert.equal(s.doc, 42);
  assert.deepEqual(s.videos.map(v => v.t), [3, 46.2]);
  assert.equal(s.main.t, 46.2);
  assert.ok(Math.abs(s.main.ahead - 0.05) < 1e-9, String(s.main.ahead));
  assert.deepEqual([s.main.rs, s.main.paused, s.main.ended, s.player], [4, true, false, 'playing']);
  assert.deepEqual([s.gate, s.prompt, s.ytError, s.pageHidden], [false, false, false, false]);
});

test('Twitch: the error screen and the classification prompt, each only while on screen', () => {
  for (const [target, field] of [['player-overlay-content-gate', 'gate'], ['content-classification-gate-overlay', 'prompt']]) {
    const p = page('www.twitch.tv');
    video(p, p.doc.body, { readyState: 0, paused: true });
    assert.equal(p.probe()[field], false);
    const el = p.doc.body.appendChild(p.doc.el('div', { 'data-a-target': target }, '', BOX));
    assert.equal(p.probe()[field], true, target);
    el.style.display = 'none';
    assert.equal(p.probe()[field], false, `${target} kept in the page, hidden`);
  }
});

test('Kick: #video-player among its ad elements, and the mature prompt', () => {
  const p = page('kick.com');
  video(p, p.doc.body, { readyState: 0, paused: true, muted: true });
  video(p, p.doc.body, { currentTime: 124.6, ranges: [[100, 128]] }, { id: 'video-player' });
  let s = p.probe();
  assert.equal(s.videos.length, 2);
  assert.equal(s.main.t, 124.6);
  assert.equal(s.player, null, 'Kick says nothing about its state');
  assert.equal(s.prompt, false);
  const btn = p.doc.body.appendChild(p.doc.el('button', { 'data-testid': 'mature' }, 'Start watching', BOX));
  assert.equal(p.probe().prompt, true);
  btn.rect = null;
  assert.equal(p.probe().prompt, false, 'in the page but not shown');
  assert.equal(btn.counts.click || 0, 0);
});

test('YouTube: the player\'s state, a paused ad, the error screen', () => {
  const p = page('www.youtube.com');
  const mp = p.doc.body.appendChild(p.doc.el('div', { id: 'movie_player', class: 'html5-video-player playing-mode' }, '', BOX));
  mp.classList = { contains: c => mp.className.split(/\s+/).includes(c) };
  video(p, mp, { currentTime: 23.9, ranges: [[0, 59.5]] });
  for (const [code, name] of [[0, 'ended'], [1, 'playing'], [2, 'paused'], [3, 'buffering'], [5, null]]) {
    mp.getPlayerState = () => code;
    assert.equal(p.probe().player, name, String(code));
  }
  // Measured: -1 for the whole ad, whether it runs or the user paused it.
  mp.getPlayerState = () => -1;
  mp.setAttribute('class', 'html5-video-player ad-showing playing-mode');
  assert.equal(p.probe().player, null);
  mp.setAttribute('class', 'html5-video-player ad-showing paused-mode');
  assert.equal(p.probe().player, 'paused');
  assert.equal(p.probe().ytError, false);
  mp.appendChild(p.doc.el('div', { class: 'ytp-error' }, '', BOX));
  assert.equal(p.probe().ytError, true);
});

test('a page with no player at all still answers', () => {
  const s = page('www.twitch.tv', { hidden: true }).probe();
  assert.deepEqual([s.videos, s.main, s.player, s.pageHidden], [[], null, null, true]);
});

test('the probe changes nothing and clicks nothing', () => {
  const p = page('kick.com');
  const v = video(p, p.doc.body, { paused: true, muted: true }, { id: 'video-player' });
  const btn = p.doc.body.appendChild(p.doc.el('button', { 'data-testid': 'mature' }, '', BOX));
  const before = JSON.stringify([v.paused, v.muted, v.currentTime, v.style]);
  p.probe();
  assert.equal(JSON.stringify([v.paused, v.muted, v.currentTime, v.style]), before);
  assert.deepEqual([v.plays, btn.counts], [0, {}]);
});

test('cells#2: the start script unmutes and starts a stuck player, and leaves a running one alone', () => {
  const p = page('kick.com');
  const other = video(p, p.doc.body, { paused: true, muted: true });
  const v = video(p, p.doc.body, { paused: true, muted: true }, { id: 'video-player' });
  p.run(inject.startPlaybackScript);
  assert.deepEqual([v.muted, v.plays, other.plays], [false, 1, 0]);
  v.muted = true;
  p.run(inject.startPlaybackScript);
  assert.deepEqual([v.muted, v.plays], [true, 1], 'already playing');
  page('kick.com').run(inject.startPlaybackScript); // no player: nothing thrown
});

// A <video> under Chromium's rule for pages nobody can see, as measured on
// Electron 44: one that was never heard while it played is paused, any other
// plays on. Being heard takes a volume above 0, for however short a moment.
function chromiumVideo(p, { muted = true, volume = 1, attrs = {} } = {}) {
  const v = video(p, p.doc.body, { paused: true }, attrs);
  const own = { muted, volume, heard: false };
  v.loudest = 0; // the most that ever came out of it
  const listen = () => {
    if (v.paused || own.muted) return;
    v.loudest = Math.max(v.loudest, own.volume);
    if (own.volume > 0) own.heard = true;
  };
  for (const key of ['muted', 'volume']) {
    Object.defineProperty(v, key, { get: () => own[key], set: (value) => { own[key] = value; listen(); } });
  }
  v.hidePage = () => { if (own.muted && !own.heard) v.paused = true; };
  return v;
}
// The page's 'playing' event, as a listener on the document gets it.
function mediaEvents(p) {
  const listeners = [];
  p.doc.addEventListener = (type, fn, capture) => listeners.push([type, fn, capture]);
  return {
    listeners,
    start(v) {
      v.paused = false;
      // Media events do not bubble: only a capturing listener hears them there.
      for (const [type, fn, capture] of listeners) if (type === 'playing' && capture === true) fn({ type, target: v });
    },
  };
}

test('8-D2: a player muted on its own page plays on in the tray, with its mute and volume as they were', () => {
  // Without it, the fake does what the app did.
  const before = chromiumVideo(page('kick.com'));
  before.paused = false;
  before.hidePage();
  assert.equal(before.paused, true);

  // Kick and Twitch turn the volume to 0 along with the mute.
  for (const volume of [0, 0.5, 1]) {
    const p = page('kick.com');
    const media = mediaEvents(p);
    const v = chromiumVideo(p, { volume, attrs: { id: 'video-player' } });
    p.run(inject.keepMutedPlayingScript);
    assert.equal(p.probe().main.kept, false, 'nothing to do before it plays');
    media.start(v);
    assert.deepEqual([v.muted, v.volume, v.paused, v.plays], [true, volume, false, 0]);
    assert.ok(v.loudest > 0 && v.loudest < 0.001, `nobody hears ${v.loudest}`);
    assert.equal(p.probe().main.kept, true);
    v.hidePage();
    assert.equal(v.paused, false, `volume ${volume}`);
  }
});

test('8-D2: the video of an ad or a new player is kept too, one that was already playing as well, each once', () => {
  const p = page('www.twitch.tv');
  const media = mediaEvents(p);
  const running = chromiumVideo(p);
  running.paused = false;
  p.run(inject.keepMutedPlayingScript);
  assert.equal(running.__keptPlaying, true, 'the script came late');
  p.run(inject.keepMutedPlayingScript);
  assert.equal(media.listeners.length, 1, 'a second dom-ready adds no second listener');
  const ad = chromiumVideo(p);
  media.start(ad);
  let touched = 0;
  const { get } = Object.getOwnPropertyDescriptor(ad, 'muted');
  Object.defineProperty(ad, 'muted', { get, set() { touched += 1; } });
  media.start(ad); // after buffering, 'playing' fires again
  assert.deepEqual([ad.__keptPlaying, touched], [true, 0]);
});

test('8-D2: a player with its sound on, a paused one and anything else are not touched', () => {
  const p = page('kick.com');
  const media = mediaEvents(p);
  const loud = chromiumVideo(p, { muted: false, volume: 0.4 });
  const paused = chromiumVideo(p);
  p.run(inject.keepMutedPlayingScript);
  media.start(loud);
  assert.deepEqual([loud.muted, loud.volume, loud.loudest, loud.__keptPlaying], [false, 0.4, 0, undefined]);
  assert.deepEqual([paused.paused, paused.muted, paused.plays, paused.__keptPlaying], [true, true, 0, undefined]);
  media.start(p.doc.body.appendChild(p.doc.el('audio')));
  // Muted by the user later on: it has been heard by then.
  loud.volume = 0.4;
  loud.muted = true;
  loud.hidePage();
  assert.equal(loud.paused, false);
});

test('8-D2: where a page may have no sound without a click, the stream still goes on', () => {
  // Chromium's autoplay rule: unmuting pauses the video.
  const p = page('www.twitch.tv');
  const media = mediaEvents(p);
  const v = video(p, p.doc.body, { muted: true, volume: 1 });
  let muted = true;
  Object.defineProperty(v, 'muted', { get: () => muted, set(value) { muted = value; if (!value) v.paused = true; } });
  p.run(inject.keepMutedPlayingScript);
  assert.deepEqual([v.paused, v.muted, v.plays], [false, true, 1]);
  assert.equal(media.listeners.length, 1);
});

test('cells#2: ghosting hides the picture and never touches the player\'s own mute', () => {
  for (const muted of [true, false]) {
    const p = page('www.twitch.tv');
    const v = video(p, p.doc.body, { muted });
    p.run(inject.ghostSuspendScript);
    assert.deepEqual([v.muted, v.style.visibility], [muted, 'hidden']);
    p.run(inject.ghostResumeScript);
    assert.deepEqual([v.muted, v.style.visibility], [muted, 'visible']);
  }
});

test('finding 16: no injected script presses a content prompt', () => {
  // The answer is the user's to give. The probe may name the prompts; it is the
  // only place that does, and it has no click in it.
  const src = read('src/inject.js');
  for (const hook of ['mature', 'content-classification-gate', 'start-watching']) {
    const elsewhere = src.replace(inject.playbackProbeScript, '');
    assert.equal(elsewhere.includes(`"${hook}`), false, `${hook} outside the probe`);
  }
  assert.ok(src.includes(inject.playbackProbeScript), 'the probe is a plain constant');
  assert.doesNotMatch(inject.playbackProbeScript, /\.click\(|dispatchEvent|\.play\(|\.pause\(/);
});

test('finding 5: nothing on screen claims that Ghost Mode stops the decoding', () => {
  // It never did: the stream has to run for the platform to count the viewer.
  const files = ['index.html', 'style.css', 'renderer.js', ...fs.readdirSync(path.join(ROOT, 'src')).map(f => `src/${f}`)];
  for (const f of files) {
    assert.doesNotMatch(read(f), /suspends? (video )?decoding|decod(er|ing) suspen|video suspended|resume video decoding/i, f);
  }
  assert.match(read('style.css'), /content: '[^']*GHOST MODE \(picture off, stream still running\)';/);
});
