// Runs the real Kick branch of qualityAndTheaterScript (src/inject.js)
// against a fake Kick player, on fake time (F44, F45, F87).
// Run: node --test test/page-kick-quality.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { makePage } = require('./page-fake-dom');

let qualityAndTheaterScript, setQualityScript, autoQualityScript;
test.before(async () => { ({ qualityAndTheaterScript, setQualityScript, autoQualityScript } = await import('../src/inject.js')); });

// A Kick player: settings cog opening a bottom-right menu of rendition rows,
// and a theater button. Options model the page:
//   options       rendition row labels, in menu order
//   toggleOn      the DOM event the cog and theater button react to ('click'
//                 like a plain onClick, 'pointerdown' like a Radix trigger)
//   closeOnSelect the page closes the menu itself after a pick
//   theater       'off' | 'on' | 'dead' (a button whose click does nothing)
//   cog           false for a player with no findable settings button
//   furniture     the cog sits in an always-visible bottom control bar that
//                 says "Autoplay", which the script once took for the menu
//   closeAfter    ms after opening, the page closes the menu on its own
// Escape on the document closes the menu, as Radix-style menus do. Each
// Escape's target is recorded in stats.escapeTargets ('document', 'menu',
// or 'other').
function kickPage({
  pathname = '/streamer',
  options = ['Auto', '1080p60', '720p60', '480p30', '360p30', '160p30'],
  selected = 'Auto',
  toggleOn = 'click',
  closeOnSelect = false,
  theater = 'off',
  cog: hasCog = true,
  furniture = false,
  closeAfter = 0,
  height = 1080,
} = {}) {
  const page = makePage({ host: 'kick.com', pathname });
  const { doc } = page;
  const stats = { cogToggles: 0, opens: 0, theaterToggles: 0, picks: 0, escapes: 0, escapeTargets: [] };
  const container = doc.body.appendChild(doc.el('div', { id: 'video-player' }, '', { left: 0, top: 0, width: 1280, height: 720 }));
  const holder = container.appendChild(doc.el('div', { class: 'video-holder' }));
  const video = holder.appendChild(doc.el('video', {}, '', { left: 0, top: 0, width: 1280, height: 720 }));
  video.videoHeight = height;
  video.paused = false;
  video.play = () => {};
  let menu = null;
  let current = selected;

  const closeMenu = () => { if (menu) menu.remove(); menu = null; };
  doc.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    stats.escapes++;
    stats.escapeTargets.push(ev.target === doc ? 'document' : (menu && menu.contains(ev.target) ? 'menu' : 'other'));
    closeMenu();
  });
  const bar = furniture
    ? container.appendChild(doc.el('div', { class: 'controls-bar' }, 'Autoplay', { left: 0, top: 680, width: 1280, height: 40 }))
    : container;
  const cog = hasCog
    ? bar.appendChild(doc.el('button', { 'aria-label': 'Settings' }, '', { left: 1200, top: 680, width: 32, height: 32 }))
    : null;
  if (cog) {
    cog.addEventListener(toggleOn, () => {
      stats.cogToggles++;
      if (menu) { closeMenu(); return; }
      stats.opens++;
      const m = menu = container.appendChild(doc.el('div', { role: 'menu', class: 'z-50 rounded' }, '', { left: 1000, top: 400, width: 250, height: 280 }));
      if (closeAfter) page.clock.setTimeout(() => { if (menu === m) closeMenu(); }, closeAfter);
      options.forEach((label, i) => {
        const row = menu.appendChild(doc.el('div', { role: 'menuitemradio', 'aria-checked': String(label === current) }, '', { left: 1000, top: 400 + i * 40, width: 250, height: 40 }));
        row.appendChild(doc.el('span', { class: 'pointer-events-none' }, label, { left: 1010, top: 405 + i * 40, width: 80, height: 30 }));
        row.addEventListener('click', () => {
          stats.picks++;
          current = label;
          const m = /^(\d{3,4})p/.exec(label);
          if (m) video.videoHeight = Number(m[1]);
          if (closeOnSelect) closeMenu();
        });
      });
    });
  }

  // Bottom-left: findSettingsCog's last fallback takes any small control near
  // the bottom-right corner as the cog, which would make this the "cog".
  const tbtn = container.appendChild(doc.el('button', { 'aria-label': theater === 'on' ? 'Exit theater mode' : 'Theater mode' }, '', { left: 20, top: 680, width: 32, height: 32 }));
  const icon = tbtn.appendChild(doc.el('path', { d: theater === 'on' ? 'M1' : 'M0' }));
  tbtn.addEventListener(toggleOn, () => {
    stats.theaterToggles++;
    if (theater === 'dead') return;
    const on = tbtn.getAttribute('aria-label') === 'Exit theater mode';
    tbtn.setAttribute('aria-label', on ? 'Theater mode' : 'Exit theater mode');
    icon.setAttribute('d', on ? 'M0' : 'M1');
  });

  return {
    ...page, stats, video, tbtn,
    get menuOpen() { return !!menu && menu.isConnected; },
    get selected() { return current; },
    get theaterOn() { return tbtn.getAttribute('aria-label') === 'Exit theater mode'; },
    start(quality = '160p') { page.run(qualityAndTheaterScript(quality)); },
  };
}

test('160p: one click opens the menu, 160p30 is picked, one click closes it (F44, F45)', async () => {
  const p = kickPage();
  p.start('160p');
  await p.clock.advance(5000);
  assert.equal(p.selected, '160p30');
  assert.equal(p.menuOpen, false);
  assert.equal(p.stats.cogToggles, 2, 'directClick used to fire two clicks per call');
  await p.clock.advance(3000);
  assert.deepEqual(p.logText('[Kick Quality]'), ['[Kick Quality] Quality set to 160p30 on /streamer.']);
});

test('once resolved, ten minutes of 1080p ads never reopen the menu (F44)', async () => {
  const p = kickPage();
  p.start('160p');
  await p.clock.advance(10_000);
  const toggles = p.stats.cogToggles;
  p.video.videoHeight = 1080;
  await p.clock.advance(10 * 60_000);
  assert.equal(p.stats.cogToggles, toggles);
  assert.equal(p.logText('[Kick Quality]').length, 1);
});

test('Radix-style triggers that toggle on pointerdown also toggle exactly once per call', async () => {
  const p = kickPage({ toggleOn: 'pointerdown' });
  p.start('160p');
  await p.clock.advance(10_000);
  assert.equal(p.stats.cogToggles, 2);
  assert.equal(p.menuOpen, false);
  assert.equal(p.theaterOn, true);
});

test('Source picks the top rendition, not the Auto row listed first (F87)', async () => {
  const p = kickPage();
  p.start('source');
  await p.clock.advance(10_000);
  assert.equal(p.selected, '1080p60');
  assert.equal(p.stats.opens, 1);
});

test('no rendition under the cap: the lowest one is taken and the loop ends (F44)', async () => {
  const p = kickPage({ options: ['Auto', '1080p60'] });
  p.start('160p');
  await p.clock.advance(10 * 60_000);
  assert.equal(p.selected, '1080p60');
  assert.equal(p.stats.opens, 1);
});

test('a menu the page closed itself is not toggled back open (F44)', async () => {
  const p = kickPage({ closeOnSelect: true });
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.selected, '160p30');
  assert.equal(p.stats.cogToggles, 1);
  assert.equal(p.menuOpen, false);
});

test('a menu with no renditions: bounded tries, menu closed each time, two log lines (F44)', async () => {
  const p = kickPage({ options: ['Auto'] });
  p.start('160p');
  await p.clock.advance(60 * 60_000);
  // The old loop opened it every 15 s and wrote 3-4 console lines each time.
  assert.equal(p.stats.opens, 7);
  assert.equal(p.menuOpen, false);
  const lines = p.logText('[Kick Quality]');
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /Could not set 160p on \/streamer \(no quality option fits 160p\)/);
  assert.match(lines[1], /Giving up on 160p for \/streamer after 7 attempts/);
});

test('a control bar that says "Autoplay" is not the menu: the one the click opened is (F44)', async () => {
  const p = kickPage({ furniture: true });
  p.start('160p');
  await p.clock.advance(60 * 60_000);
  assert.equal(p.selected, '160p30');
  assert.equal(p.stats.opens, 1);
  assert.equal(p.stats.cogToggles, 2);
  assert.equal(p.stats.escapes, 0);
  assert.equal(p.menuOpen, false);
});

test('a control bar and a menu the page already closed: no toggle and no blind Escape', async () => {
  // Nothing concrete is left to close: the bar is furniture and the menu is
  // gone. An Escape at the document here lands on the page's own hotkeys.
  const p = kickPage({ furniture: true, options: ['Auto'], closeAfter: 200 });
  p.start('160p');
  await p.clock.advance(60 * 60_000);
  assert.equal(p.stats.opens, 7);
  assert.equal(p.stats.cogToggles, 7, 'only the opening clicks');
  assert.deepEqual(p.stats.escapeTargets, []);
  assert.equal(p.menuOpen, false);
});

test('a menu the page closed itself gets neither a toggle nor an Escape', async () => {
  const p = kickPage({ closeOnSelect: true });
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.stats.cogToggles, 1);
  assert.equal(p.stats.escapes, 0);
});

test('no settings cog: the video is clicked once per channel, not every 15 s (F44)', async () => {
  const p = kickPage({ cog: false });
  p.start('160p');
  await p.clock.advance(60 * 60_000);
  assert.equal(p.video.counts.click, 1);
  const lines = p.logText('[Kick Quality]');
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[1], /Giving up on 160p for \/streamer after 7 attempts \(settings button not found\)/);
});

test('theater off: clicked once, confirmed, latched (F45)', async () => {
  const p = kickPage();
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.theaterOn, true);
  assert.equal(p.stats.theaterToggles, 1);
});

test('theater already on ("Exit theater mode"): never clicked (F45)', async () => {
  const p = kickPage({ theater: 'on' });
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.theaterOn, true);
  assert.equal(p.stats.theaterToggles, 0);
});

test('a theater button that does nothing is tried five times, then left alone (F45)', async () => {
  const p = kickPage({ theater: 'dead' });
  p.start('160p');
  await p.clock.advance(10 * 60_000);
  assert.equal(p.stats.theaterToggles, 5);
  assert.equal(p.logText('[Kick Theater]').length, 1);
});

test('a grid relayout right after a theater click that did nothing is not taken as confirmation', async () => {
  const p = kickPage({ theater: 'dead' });
  p.start('160p');
  await p.clock.advance(3000);
  assert.equal(p.stats.theaterToggles, 1);
  // Another cell auto-opens and the grid shrinks this one before the next tick.
  p.video.rect = { left: 0, top: 0, width: 640, height: 360 };
  await p.clock.advance(10 * 60_000);
  assert.equal(p.stats.theaterToggles, 5, 'still retried: only the button can confirm a click');
  assert.match(p.logText('[Kick Theater]')[0] || '', /did not respond after 5 clicks/);
});

// ------------------------------------------------ the page as of 2026-12-25

// Kick's signed-out player as measured on the live site:
// - The controls are in the page only for 3 s after the mouse moves over the
//   player, or while the menu is open.
// - The cog names its menu in aria-controls, only while it is open. The first
//   view is "Quality" with the current value beside it, plus "Ambient mode".
//   Clicking Quality refills the same menu node with a Back row (which also
//   says Quality) and the renditions; the top one asks for a login.
// - A closed menu leaves the page when its closing animation ends, which takes
//   a painted page, and the cog does nothing while it is still there. It goes by
//   the animationend event, and takes one from a script as well.
// - The theater button reads the same on and off; [data-theatre] has the state.
// Options:
//   painted     false for a cell nobody is looking at
//   decoding    false: no new frames, and videoHeight keeps its old value
//   failFirst   the first menu opens without a Quality row
//   theaterBtn  false for a player that has none
//   deafMenu    the closed menu ignores an animationend event from a script
function liveKickPage({ painted = true, decoding = true, failFirst = false, theaterBtn = true, deafMenu = false, height = 720 } = {}) {
  const page = makePage({ host: 'kick.com', pathname: '/streamer' });
  const { doc, clock } = page;
  const stats = { opens: 0, moves: 0, theaterClicks: 0, logins: 0, backs: 0, infoClicks: 0, picks: [] };
  const main = doc.body.appendChild(doc.el('div', { 'data-theatre': 'false' }));
  const player = main.appendChild(doc.el('div', { id: 'injected-embedded-channel-player' }, '', { left: 276, top: 86, width: 648, height: 365 }));
  const holder = player.appendChild(doc.el('div'));
  const video = holder.appendChild(doc.el('video', {}, '', { left: 276, top: 86, width: 648, height: 365 }));
  video.paused = false;
  video.play = () => {};
  let frames = 0;
  let shownHeight = height;
  let setHeight = height;
  clock.setInterval(() => { if (decoding) { frames += 30; shownHeight = setHeight; } }, 1000);
  Object.defineProperty(video, 'videoHeight', { get: () => shownHeight });
  video.getVideoPlaybackQuality = () => ({ totalVideoFrames: frames });

  // Finding 14: this block sits below the player and matches "auto" and "160".
  const info = main.appendChild(doc.el('div', {}, '160.4K followers | Grand Theft Auto', { left: 0, top: 722, width: 940, height: 138 }));
  info.appendChild(doc.el('button', {}, 'Follow', { left: 10, top: 730, width: 80, height: 30 }));
  info.addEventListener('click', () => { stats.infoClicks++; });

  let controls = null;
  let hideAt = 0;
  let menu = null;
  let current = 'Auto';
  const row = (role, label, extra = {}) => {
    const el = menu.appendChild(doc.el('div', { role, ...extra }, '', { left: 700, top: 200, width: 200, height: 30 }));
    el.appendChild(doc.el('span', {}, label, { left: 700, top: 200, width: 80, height: 30 }));
    return el;
  };
  const showRenditions = () => {
    menu.textContent = '';
    row('menuitem', 'Back Quality').addEventListener('click', () => { stats.backs++; });
    for (const label of ['Auto', '1080p60', '720p60', '480p', '360p', '160p']) {
      const el = row('menuitemradio', label, { 'aria-checked': String(label === current) });
      if (label === '1080p60') el.appendChild(doc.el('div', {}, 'Login required', { left: 790, top: 200, width: 90, height: 30 }));
      el.addEventListener('click', () => {
        if (label === '1080p60') { stats.logins++; return; }
        stats.picks.push(label);
        current = label;
        setHeight = Number(/\d+/.exec(label)[0]);
      });
    }
  };
  const openMenu = (cog) => {
    stats.opens++;
    menu = player.appendChild(doc.el('div', { role: 'menu', id: 'kick-menu-1', 'data-state': 'open' }, '', { left: 700, top: 190, width: 200, height: 200 }));
    menu.style.animationName = 'slideDownAndFade';
    menu.addEventListener('animationend', (ev) => {
      if (deafMenu || ev.animationName !== 'slideDownAndFade' || menu.getAttribute('data-state') !== 'closed') return;
      menu.remove();
      menu = null;
    });
    cog.setAttribute('aria-controls', 'kick-menu-1');
    cog.setAttribute('aria-expanded', 'true');
    if (!(failFirst && stats.opens === 1)) {
      const q = row('menuitem', 'Quality');
      q.appendChild(doc.el('span', {}, current, { left: 850, top: 200, width: 40, height: 30 }));
      q.addEventListener('click', showRenditions);
    }
    row('menuitemcheckbox', 'Ambient mode', { 'aria-checked': 'true' });
  };
  const closeMenu = (cog) => {
    menu.setAttribute('data-state', 'closed');
    cog.removeAttribute('aria-controls');
    cog.setAttribute('aria-expanded', 'false');
  };
  // The closing animation, and the controls going away.
  clock.setInterval(() => {
    if (menu && menu.getAttribute('data-state') === 'closed' && painted) { menu.remove(); menu = null; }
    if (controls && !menu && clock.now >= hideAt) { controls.remove(); controls = null; }
  }, 50);
  player.addEventListener('mousemove', () => {
    stats.moves++;
    hideAt = clock.now + 2900;
    if (controls) return;
    controls = player.appendChild(doc.el('div', {}, '', { left: 276, top: 410, width: 648, height: 40 }));
    if (theaterBtn) {
      const t = controls.appendChild(doc.el('button', { 'aria-label': 'Theatre mode (t)', 'data-testid': 'video-player-theatre-mode' }, '', { left: 800, top: 415, width: 32, height: 32 }));
      t.addEventListener('click', () => {
        stats.theaterClicks++;
        main.setAttribute('data-theatre', String(main.getAttribute('data-theatre') !== 'true'));
      });
    }
    const cog = controls.appendChild(doc.el('button', { 'aria-label': 'Settings', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, '', { left: 880, top: 415, width: 32, height: 32 }));
    cog.addEventListener('click', () => {
      if (!menu) openMenu(cog);
      else if (menu.getAttribute('data-state') === 'open') closeMenu(cog);
    });
  });
  return {
    ...page, stats, video, main,
    get selected() { return current; },
    get menuOpen() { return !!menu && menu.getAttribute('data-state') === 'open'; },
    get theaterOn() { return main.getAttribute('data-theatre') === 'true'; },
    get attempts() { return page.ctx.__qualityState ? page.ctx.__qualityState.attempts : 0; },
    paint() { painted = true; },
    setQuality(label) { current = label; setHeight = Number(/\d+/.exec(label)[0]); },
    decode() { decoding = true; },
    start(quality) { page.run(qualityAndTheaterScript(quality)); },
  };
}

test('findings 2, 13, 14: the live menu is walked into its Quality view and 160p is picked, in one open', async () => {
  const p = liveKickPage();
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.selected, '160p');
  assert.deepEqual(p.stats.picks, ['160p']);
  assert.equal(p.stats.opens, 1);
  assert.equal(p.menuOpen, false);
  assert.equal(p.stats.backs, 0, 'the Back row says Quality too');
  assert.equal(p.stats.infoClicks, 0, 'the channel info under the player is not the menu');
  assert.deepEqual(p.logText('[Kick Quality]'), ['[Kick Quality] Quality set to 160p on /streamer.']);
});

test('finding 13: Source signed out takes 720p60 and never opens the login dialog', async () => {
  const p = liveKickPage({ height: 480 });
  p.start('source');
  await p.clock.advance(60_000);
  assert.equal(p.selected, '720p60');
  assert.equal(p.stats.logins, 0);
  assert.equal(p.stats.opens, 1);
});

test('inject#1: no attempt is spent while a closed menu cannot leave the page, and the next one works', async () => {
  const p = liveKickPage({ painted: false, failFirst: true, deafMenu: true });
  p.start('160p');
  await p.clock.advance(60 * 60_000);
  assert.equal(p.attempts, 1, 'an hour in the background costs one attempt');
  assert.equal(p.stats.opens, 1);
  assert.equal(p.logText('Giving up').length, 0);
  p.paint();
  await p.clock.advance(10_000);
  assert.equal(p.attempts, 2);
  assert.equal(p.selected, '160p');
  await p.clock.advance(5000);
  assert.match(p.logText('[Kick Quality]').at(-1), /Quality set to 160p on \/streamer/);
});

test('a closed menu left behind in a background cell is let go, so the next attempt does not wait for the user', async () => {
  const p = liveKickPage({ painted: false, failFirst: true });
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.selected, '160p');
  assert.equal(p.attempts, 2);
  assert.equal(p.stats.opens, 2);
});

test('a new default quality reaches a playing stream, each time with one walk through the menu', async () => {
  // Saved with the Settings tab in front, so the cell is not painted either.
  for (const painted of [true, false]) {
    const p = liveKickPage({ painted });
    p.start('160p');
    await p.clock.advance(60_000);
    for (const [quality, picked] of [['source', '720p60'], ['360p', '360p'], ['160p', '160p']]) {
      p.run(setQualityScript(quality));
      await p.clock.advance(60_000);
      assert.equal(p.selected, picked, `${quality}, painted: ${painted}`);
    }
    assert.deepEqual(p.stats.picks, ['160p', '720p60', '360p', '160p']);
    assert.equal(p.stats.opens, 4);
    // The same quality again is no reason to touch the player.
    p.run(setQualityScript('160p'));
    await p.clock.advance(60_000);
    assert.equal(p.stats.opens, 4);
  }
});

test('auto quality off and on between two ticks caps a hand-picked stream again', async () => {
  const p = liveKickPage();
  p.start('160p');
  await p.clock.advance(60_000);
  p.setQuality('480p');
  p.run(autoQualityScript(false));
  p.run(autoQualityScript(true));
  await p.clock.advance(10_000);
  assert.equal(p.selected, '160p');
});

test('cells#3: a background cell that stopped decoding is not reported as a pick that failed', async () => {
  const p = liveKickPage({ decoding: false });
  p.start('160p');
  await p.clock.advance(10 * 60_000);
  assert.equal(p.video.videoHeight, 720, 'the stale height');
  assert.equal(p.stats.opens, 1, 'the menu is not walked a second time');
  assert.deepEqual(p.logText('[Kick Quality]'), []);
  p.decode();
  await p.clock.advance(10_000);
  assert.deepEqual(p.logText('[Kick Quality]'), ['[Kick Quality] Quality set to 160p on /streamer.']);
  assert.equal(p.stats.opens, 1);
});

test('theater comes on although the button is only in the page while the controls show', async () => {
  const p = liveKickPage();
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.theaterOn, true);
  assert.equal(p.stats.theaterClicks, 1);
  assert.equal(p.selected, '160p', 'both, in the same cell');
  // The user leaves theater mode: it stays off, and the controls are let go.
  p.main.setAttribute('data-theatre', 'false');
  const moves = p.stats.moves;
  await p.clock.advance(10 * 60_000);
  assert.equal(p.theaterOn, false);
  assert.equal(p.stats.moves, moves);
});

test('theater already on is left alone, although the button does not say so', async () => {
  const p = liveKickPage();
  p.main.setAttribute('data-theatre', 'true');
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.theaterOn, true);
  assert.equal(p.stats.theaterClicks, 0);
});

test('a player with no theater button does not have its controls held up for good', async () => {
  const p = liveKickPage({ theaterBtn: false });
  p.start('160p');
  await p.clock.advance(5 * 60_000);
  const moves = p.stats.moves;
  assert.ok(moves <= 2 * 21, String(moves));
  await p.clock.advance(60 * 60_000);
  assert.equal(p.stats.moves, moves);
});
