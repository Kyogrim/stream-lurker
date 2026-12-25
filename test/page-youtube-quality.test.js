// Runs the real YouTube branch of qualityAndTheaterScript (src/inject.js)
// against a fake YouTube player (F87: Source used to select Auto).
// Run: node --test test/page-youtube-quality.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { makePage } = require('./page-fake-dom');

let qualityAndTheaterScript, setQualityScript, autoQualityScript;
test.before(async () => { ({ qualityAndTheaterScript, setQualityScript, autoQualityScript } = await import('../src/inject.js')); });

const REAL_MENU = ['1080p Premium', '1080p60 HD', '720p60', '480p', '360p', '240p', '144p', 'Auto (720p)'];

// theater is what the page's own layout says when it loads; deadTheater is a
// button whose click changes nothing; unhydrated leaves out ytd-watch-flexy,
// which YouTube adds only once the cell is painted (hydrate() adds it).
function youtubePage({ options = REAL_MENU, theater = false, deadTheater = false, unhydrated = false } = {}) {
  const page = makePage({ host: 'www.youtube.com', pathname: '/@someone/live' });
  const { doc } = page;
  const player = doc.body.appendChild(doc.el('div', { class: 'html5-video-player' }, '', { left: 0, top: 0, width: 1280, height: 720 }));
  const cog = player.appendChild(doc.el('button', { class: 'ytp-button ytp-settings-button' }, '', { left: 1200, top: 680, width: 40, height: 40 }));
  const menu = player.appendChild(doc.el('div', { class: 'ytp-popup ytp-settings-menu' }, '', { left: 900, top: 200, width: 300, height: 400 }));
  menu.style.display = 'none';
  let current = 'Auto (720p)';
  let opens = 0;
  const showMain = () => {
    menu.textContent = '';
    // An ad's menu, as read on a live page: subtitles, and nothing to pick.
    if (player.matches('.ad-showing')) { menu.appendChild(doc.el('div', { class: 'ytp-menuitem' }, 'Subtitles/CCEnglish (auto-generated)')); return; }
    menu.appendChild(doc.el('div', { class: 'ytp-menuitem' }, 'Playback speedNormal'));
    const q = menu.appendChild(doc.el('div', { class: 'ytp-menuitem' }, 'Quality' + current));
    q.addEventListener('click', () => {
      menu.textContent = '';
      for (const label of options) {
        const row = menu.appendChild(doc.el('div', { class: 'ytp-menuitem' }, label));
        row.addEventListener('click', () => { current = label; });
      }
    });
  };
  cog.addEventListener('click', () => {
    if (menu.style.display === 'none') { opens++; showMain(); menu.style.display = ''; } else { menu.style.display = 'none'; }
  });
  // As on the live page since the title moved to data-tooltip-title.
  const size = player.appendChild(doc.el('button', { class: 'ytp-size-button ytp-button', title: '', 'data-tooltip-title': 'Theater mode (t)' }, '', { left: 1100, top: 680, width: 40, height: 40 }));
  const flexy = doc.el('ytd-watch-flexy');
  if (theater) flexy.setAttribute('theater', '');
  size.addEventListener('click', () => {
    if (deadTheater) return;
    if (flexy.hasAttribute('theater')) flexy.removeAttribute('theater'); else flexy.setAttribute('theater', '');
  });
  if (!unhydrated) doc.body.appendChild(flexy);
  return {
    ...page, flexy,
    get theaterOn() { return flexy.hasAttribute('theater'); },
    get theaterClicks() { return size.counts.click || 0; },
    hydrate() { doc.body.appendChild(flexy); },
    get selected() { return current; },
    get opens() { return opens; },
    select(label) { current = label; },
    ad(on) { player.setAttribute('class', on ? 'html5-video-player ad-showing' : 'html5-video-player'); },
    get menuOpen() { return menu.style.display !== 'none'; },
    start(q) { page.run(qualityAndTheaterScript(q)); },
  };
}

test('Source selects the top real rendition, not Auto and not Premium (F87)', async () => {
  const p = youtubePage();
  p.start('source');
  await p.clock.advance(10_000);
  assert.equal(p.selected, '1080p60 HD');
  assert.equal(p.menuOpen, false);
  assert.equal(JSON.parse(p.store.get('yt-player-quality')).data, 'highres');
});

test('3-D1: the settings menu stays shut while an ad runs, and the pick comes right after it', async () => {
  const p = youtubePage();
  p.ad(true);
  p.start('160p');
  for (let s = 0; s < 45; s += 0.5) {
    await p.clock.advance(500);
    assert.deepEqual([p.menuOpen, p.opens], [false, 0], `${s} s into the ad`);
  }
  p.ad(false);
  await p.clock.advance(5_000);
  assert.deepEqual([p.selected, p.menuOpen, p.opens], ['144p', false, 1], 'within 5 s of the ad');
  // An ad in the middle of the stream changes nothing about it.
  p.ad(true);
  await p.clock.advance(30_000);
  p.ad(false);
  await p.clock.advance(30_000);
  assert.deepEqual([p.selected, p.opens], ['144p', 1]);
  // One that starts while the menu is open does not leave it there.
  const q = youtubePage();
  q.start('160p');
  await q.clock.advance(3_000);
  assert.equal(q.menuOpen, true);
  q.ad(true);
  await q.clock.advance(10_000);
  assert.equal(q.menuOpen, false);
});

test('160p still lands on 144p, and 480p on 480p', async () => {
  let p = youtubePage();
  p.start('160p');
  await p.clock.advance(10_000);
  assert.equal(p.selected, '144p');
  assert.equal(JSON.parse(p.store.get('yt-player-quality')).data, 'tiny');
  p = youtubePage();
  p.start('480p');
  await p.clock.advance(10_000);
  assert.equal(p.selected, '480p');
});

test('Source falls back to Auto only when no row carries a resolution', async () => {
  const p = youtubePage({ options: ['Auto'] });
  p.start('source');
  await p.clock.advance(10_000);
  assert.equal(p.selected, 'Auto');
});

test('a new default quality reaches a playing stream; the same one again does not touch it', async () => {
  const p = youtubePage({ theater: true });
  p.start('160p');
  await p.clock.advance(60_000);
  for (const [quality, picked, saved] of [['source', '1080p60 HD', 'highres'], ['360p', '360p', 'small'], ['160p', '144p', 'tiny']]) {
    p.run(setQualityScript(quality));
    await p.clock.advance(60_000);
    assert.equal(p.selected, picked, quality);
    assert.equal(JSON.parse(p.store.get('yt-player-quality')).data, saved);
  }
  assert.equal(p.opens, 4);
  p.select('480p'); // by hand
  p.run(setQualityScript('160p'));
  await p.clock.advance(60_000);
  assert.equal(p.selected, '480p');
  assert.equal(p.opens, 4);
});

test('a quality saved while the menu is being walked is picked right after it', async () => {
  const p = youtubePage({ theater: true });
  p.start('160p');
  await p.clock.advance(3100); // the settings menu is open, the row not clicked yet
  assert.equal(p.menuOpen, true);
  p.run(setQualityScript('source'));
  await p.clock.advance(30_000);
  assert.equal(p.selected, '1080p60 HD');
  assert.equal(p.menuOpen, false);
});

test('auto quality off leaves the stream alone, and on again caps it, at the quality saved meanwhile', async () => {
  const p = youtubePage({ theater: true });
  p.start('160p');
  await p.clock.advance(10_000);
  p.run(autoQualityScript(false));
  p.select('480p'); // by hand
  p.run(setQualityScript('360p'));
  await p.clock.advance(5 * 60_000);
  assert.equal(p.selected, '480p');
  assert.equal(p.opens, 1);
  p.run(autoQualityScript(true));
  await p.clock.advance(10_000);
  assert.equal(p.selected, '360p');
  // Off and on between two ticks, and with the quality the page already set.
  p.select('480p');
  p.run(autoQualityScript(false));
  p.run(autoQualityScript(true));
  await p.clock.advance(20_000);
  assert.equal(p.selected, '360p');
});

test('the page starts over by itself after a tick with auto quality off, as Twitch and Kick do', async () => {
  const p = youtubePage({ theater: true });
  p.start('160p');
  await p.clock.advance(10_000);
  p.ctx.__autoQualityDisabled = true;
  await p.clock.advance(6000);
  p.select('480p');
  p.ctx.__autoQualityDisabled = false;
  await p.clock.advance(20_000);
  assert.equal(p.selected, '144p');
});

// Finding 17: the button's title is empty now, so the old test on it never
// clicked, and the "done" flag was set anyway.
test('theater off: switched on with one click, whatever the button is called', async () => {
  const p = youtubePage();
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.theaterOn, true);
  assert.equal(p.theaterClicks, 1);
});

test('theater already on, from the saved preference: never clicked', async () => {
  const p = youtubePage({ theater: true });
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.theaterOn, true);
  assert.equal(p.theaterClicks, 0);
});

test('a saved preference applied just after the element appears is not clicked away', async () => {
  const p = youtubePage({ unhydrated: true });
  p.start('160p');
  await p.clock.advance(4000);
  p.hydrate();
  await p.clock.advance(3000); // seen once, still off
  p.flexy.setAttribute('theater', '');
  await p.clock.advance(60_000);
  assert.equal(p.theaterOn, true);
  assert.equal(p.theaterClicks, 0);
});

test('a cell painted for the first time after a minute still gets theater', async () => {
  const p = youtubePage({ unhydrated: true });
  p.start('160p');
  await p.clock.advance(60_000);
  assert.equal(p.theaterClicks, 0);
  p.hydrate();
  await p.clock.advance(10_000);
  assert.equal(p.theaterOn, true);
  assert.equal(p.theaterClicks, 1);
});

test('the user leaving theater is left alone', async () => {
  const p = youtubePage();
  p.start('160p');
  await p.clock.advance(20_000);
  p.flexy.removeAttribute('theater');
  await p.clock.advance(10 * 60_000);
  assert.equal(p.theaterOn, false);
  assert.equal(p.theaterClicks, 1);
});

test('a theater button that does nothing is tried five times at most', async () => {
  const p = youtubePage({ deadTheater: true });
  p.start('160p');
  await p.clock.advance(10 * 60_000);
  assert.equal(p.theaterClicks, 5);
});
