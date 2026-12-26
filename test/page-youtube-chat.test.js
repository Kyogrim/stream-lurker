// The live chat in a small YouTube pop-out (closeWideChatScript in
// src/inject.js). In theater, which the grid switches on for every YouTube page,
// the chat is 402 px wide in any window. The sizes, the times and what the page
// does with its chat from one video to the next were measured on live YouTube
// pages in the real app on 2026-12-25.
// Run: node --test test/page-youtube-chat.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makePage } = require('./page-fake-dom');

let inject;
test.before(async () => { inject = await import('../src/inject.js'); });

// Window width -> [player, chat] in theater with the chat open.
const THEATER = { 420: [3, 402], 640: [207, 402], 800: [383, 402], 820: [403, 402], 1000: [583, 402], 1200: [783, 402] };
const SEC = 1000;

// A live page in a pop-out. The chat comes 1 s after the page and its X 1.4 s
// after that. `store` is the window's sessionStorage, which outlives the page.
// `presses` names every button the app pressed.
function page({ sizes = THEATER[640], under = false, store = new Map(), chat = true, collapsed = false, closes = () => true, takes = 5, chatAt = SEC, xAfter = 1400, host = 'www.youtube.com' } = {}) {
  const p = makePage({ host, pathname: '/@chan/live' });
  p.ctx.navigator = { userActivation: { isActive: false } };
  // noteUserScript, which main puts in every pop-out, notes the time of each click.
  p.ctx.__userClickedAt = undefined;
  p.ctx.sessionStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: k => { store.delete(k); } };
  Object.assign(p, { store, presses: [], sizes, under, scrolled: 0, did: 'waiting' });
  const button = (parent, name) => {
    const b = parent.appendChild(parent.ownerDocument.el('button', { 'aria-label': name }, '', { left: 0, top: 0, width: 40, height: 40 }));
    b.click = () => {
      p.presses.push(name);
      // It tells the page to open or close the chat, whichever it is not.
      if (name === 'Close' && closes(p.presses.length)) p.ctx.setTimeout(() => (p.isOpen() ? p.close() : p.open()), takes);
    };
    return b;
  };
  const flexy = p.doc.body.appendChild(p.doc.el('ytd-watch-flexy', { 'video-id': 'FIRST', theater: '' }));
  const player = flexy.appendChild(p.doc.el('div', { id: 'movie_player' }));
  p.flexy = flexy;
  // Beside the player, the chat stays where it is while the page scrolls.
  const place = () => {
    const open = p.chat?.isConnected && !p.chat.hasAttribute('collapsed');
    const [video, side] = p.ctx.document.fullscreenElement ? [1396, 524] : p.sizes;
    player.rect = p.away ? null : { left: open && p.rtl ? side : 0, top: 56 - p.scrolled, width: open ? video : 609, height: 240 };
    if (p.chat) p.chat.rect = open && !p.away ? { left: p.under ? 16 : p.rtl ? 0 : video, top: p.under ? 320 - p.scrolled : 56, width: side, height: 265 } : null;
  };
  place();
  button(player, 'Play');
  flexy.appendChild(p.doc.el('iframe', { id: 'ad' })).contentDocument = null;
  button(p.doc.body.appendChild(p.doc.el('yt-mealbar-promo-renderer')), 'Reactivate now');
  // Loads the chat's own page: its header first has no X, then has one among others.
  const load = () => {
    const inner = makePage({ host, pathname: '/live_chat' }).doc;
    p.chat.children.find(c => c.tagName === 'IFRAME').contentDocument = inner;
    p.ctx.setTimeout(() => {
      for (const [name, id] of [['Top fans', 'viewer-leaderboard-entry-point'], ['More options', 'live-chat-header-context-menu'], ['Close', 'close-button'], ['Chat actions', 'menu']]) {
        button(inner.body.appendChild(inner.el('div', { id })), name);
      }
    }, xAfter);
  };
  Object.assign(p, {
    close() { p.chat.setAttribute('collapsed', ''); p.chat.children.find(c => c.tagName === 'IFRAME').contentDocument = makePage({ host }).doc; place(); },
    open() { p.chat.removeAttribute('collapsed'); place(); load(); },
    resize(to, under = false) { Object.assign(p, { sizes: to, under }); place(); },
    fullscreen(yes) { p.doc.fullscreenElement = yes ? flexy : null; place(); },
    scroll(to) { p.scrolled = to; place(); },
    // YouTube's home page: what was on the watch page is there without a box.
    goAway(yes) { p.away = yes; place(); },
    // YouTube makes a new one after its miniplayer and its home page.
    newChat(open = true) {
      if (p.chat) p.chat.remove();
      p.chat = p.doc.el('ytd-live-chat-frame', { id: 'chat', collapsed: '' });
      p.chat.appendChild(p.doc.el('iframe', { id: 'chatframe' }));
      p.chat.children[0].contentDocument = makePage({ host }).doc;
      flexy.appendChild(p.chat);
      button(p.chat, 'Show chat');
      if (open) p.open();
    },
    // The next video in the same document; its chat opens or closes with it.
    goTo(id, { open = true } = {}) { flexy.setAttribute('video-id', id); if (open) p.open(); else p.close(); },
    // A real click or key: Chromium counts it for 5 s.
    act() {
      p.ctx.navigator.userActivation.isActive = true;
      p.ctx.__userClickedAt = p.clock.now;
      p.ctx.setTimeout(() => { p.ctx.navigator.userActivation.isActive = false; }, 5 * SEC);
    },
    isOpen: () => !p.chat.hasAttribute('collapsed'),
    closed: () => p.presses.length,
    run2: () => p.run(inject.closeWideChatScript),
    after: (sec) => p.clock.advance(sec * SEC),
  });
  if (chat) p.ctx.setTimeout(() => p.newChat(!collapsed), chatAt);
  Promise.resolve(p.run2()).then(v => { p.did = v; });
  return p;
}
// One whose first chat the app has closed.
async function closedOnce(options) {
  const p = page(options);
  await p.after(5);
  assert.deepEqual([p.did, p.presses, p.isOpen()], ['closed', ['Close'], false]);
  return p;
}

test('the chat is closed where it is wider than the player beside it, and only there', async () => {
  for (const [width, sizes] of Object.entries(THEATER)) {
    const p = page({ sizes });
    await p.after(5);
    assert.deepEqual([p.did, p.presses, p.isOpen()], Number(width) < 820 ? ['closed', ['Close'], false] : ['', [], true], `${width} px`);
  }
  // Without theater it stands under the player, and may be the wider one there
  // as well: in a narrow window YouTube keeps the player at 427 px or less.
  for (const sizes of [[609, 577], [320, 353]]) {
    const p = page({ sizes, under: true });
    await p.after(120);
    p.scroll(400);
    await p.after(5);
    assert.deepEqual([p.did, p.presses, p.isOpen()], ['waiting', [], true], `${sizes}`);
    // The user switches theater on.
    p.resize(THEATER[640]);
    await p.after(3);
    assert.deepEqual([p.did, p.presses, p.isOpen()], ['closed', ['Close'], false]);
  }
  // In a right-to-left language it stands on the left.
  const rtl = page();
  rtl.rtl = true;
  await rtl.after(5);
  assert.deepEqual([rtl.did, rtl.isOpen()], ['closed', false]);
  // Theater that comes on while the chat is still loading.
  const late = page({ sizes: [609, 577], under: true });
  await late.after(2);
  late.resize(THEATER[640]);
  await late.after(3);
  assert.deepEqual([late.did, late.isOpen()], ['closed', false]);
});

test('nothing but the chat\'s own X is ever pressed', async () => {
  const p = page({ closes: () => false });
  await p.after(120);
  assert.deepEqual([...new Set(p.presses)], ['Close']);
  // YouTube renamed it.
  const q = page();
  await q.after(1.6);
  const inner = q.chat.children[0].contentDocument;
  const find = inner.querySelector.bind(inner);
  inner.querySelector = sel => (sel.includes('#close-button') ? null : find(sel));
  await q.after(120);
  assert.deepEqual([q.did, q.presses], ['stuck', []]);
});

test('a slow page is waited for, and an X that did nothing is pressed again', async () => {
  const slow = page({ chatAt: 10 * 60 * SEC });
  await slow.after(10 * 60);
  assert.equal(slow.did, 'waiting');
  await slow.after(5);
  assert.deepEqual([slow.did, slow.closed()], ['closed', 1]);

  // Until the chat's own page is there, its frame may hold one that cannot be read.
  const shut = page();
  await shut.after(1.2);
  const [frame] = shut.chat.children;
  const { contentDocument } = frame;
  frame.contentDocument = null;
  await shut.after(2);
  frame.contentDocument = contentDocument;
  await shut.after(2);
  assert.equal(shut.did, 'closed');

  const deaf = page({ closes: n => n === 3 });
  await deaf.after(9);
  assert.deepEqual([deaf.did, deaf.closed()], ['closed', 3]);

  // But not while the page may still be about to do it.
  const busy = page({ takes: 1800 });
  await busy.after(30);
  assert.deepEqual([busy.did, busy.closed(), busy.isOpen()], ['closed', 1, false]);
});

test('it gives up after a minute, for that video', async () => {
  let works = false;
  const p = page({ closes: () => works });
  await p.after(59);
  assert.equal(p.did, 'waiting');
  await p.after(3);
  assert.equal(p.did, 'stuck');
  const before = p.closed();
  await p.after(120);
  assert.equal(p.closed(), before);
  p.goTo('NEXT');
  await p.after(62);
  const then = p.closed();
  assert.ok(before > 25 && then - before > 25, 'as long for the next one');
  await p.after(120);
  assert.equal(p.closed(), then, 'and no longer');
  works = true;
  p.goTo('SECOND');
  await p.after(5);
  assert.deepEqual([p.closed(), p.isOpen()], [then + 1, false]);
});

test('a window made smaller later keeps its chat', async () => {
  const p = page({ sizes: THEATER[1200] });
  await p.after(5);
  p.resize(THEATER[640]);
  await p.after(120);
  assert.deepEqual([p.did, p.presses, p.isOpen()], ['', [], true]);
  // Room for 2 s is enough.
  const soon = page({ sizes: THEATER[1200] });
  await soon.after(3.2);
  soon.resize(THEATER[640]);
  await soon.after(120);
  assert.deepEqual([soon.did, soon.presses], ['', []]);
  // But this one was still loading, and the user still dragging.
  const q = page({ sizes: THEATER[1200], xAfter: 8000 });
  await q.after(2.2);
  for (const width of [640, 1000, 640]) {
    q.resize(THEATER[width]);
    await q.after(1.2);
  }
  assert.equal(q.did, 'waiting');
  await q.after(7);
  assert.deepEqual([q.did, q.isOpen()], ['closed', false]);
  // The next video starts afresh.
  q.resize(THEATER[1200]);
  q.goTo('SECOND');
  await q.after(1.2);
  q.goTo('THIRD');
  await q.after(1.2);
  q.resize(THEATER[640]);
  await q.after(10);
  assert.deepEqual([q.closed(), q.isOpen()], [2, false]);
});

test('a page without a player to look at says nothing', async () => {
  const p = page();
  await p.after(0.9);
  p.goAway(true);
  await p.after(60);
  assert.deepEqual([p.did, p.presses], ['waiting', []]);
  p.goAway(false);
  await p.after(2);
  assert.deepEqual([p.did, p.isOpen()], ['closed', false]);
  // Nor is a chat of theirs closed by going there and back.
  p.act();
  p.open();
  await p.after(2);
  for (const away of [true, false]) {
    p.goAway(away);
    await p.after(10);
    assert.deepEqual([p.closed(), p.isOpen(), p.store.size], [1, true, 1]);
  }
  // No player at all, for a while.
  const q = page();
  const [player] = q.flexy.children;
  player.remove();
  await q.after(60);
  assert.deepEqual([q.did, q.presses], ['waiting', []]);
  q.flexy.appendChild(player);
  await q.after(2);
  assert.equal(q.did, 'closed');
});

test('the room there is in fullscreen says nothing about the window', async () => {
  const p = page();
  p.fullscreen(true);
  await p.after(60);
  assert.deepEqual([p.did, p.presses], ['waiting', []]);
  p.fullscreen(false);
  await p.after(2);
  assert.deepEqual([p.did, p.isOpen()], ['closed', false]);
  // The next video comes up in it.
  p.fullscreen(true);
  p.goTo('SECOND');
  await p.after(60);
  assert.deepEqual([p.closed(), p.isOpen()], [1, true]);
  p.fullscreen(false);
  await p.after(2);
  assert.deepEqual([p.closed(), p.isOpen()], [2, false]);

  // The window is large a little before the page is told, and may be so after.
  const q = page();
  await q.after(2);
  q.resize([1396, 524]);
  await q.after(1.2);
  q.fullscreen(true);
  await q.after(30);
  q.fullscreen(false);
  await q.after(1.2);
  assert.deepEqual([q.did, q.presses], ['waiting', []]);
  q.resize(THEATER[640]);
  await q.after(2);
  assert.deepEqual([q.did, q.isOpen()], ['closed', false]);
});

test('scrolling down to read the title while the page loads changes nothing', async () => {
  for (const by of [100, 245, 900]) {
    const p = page();
    await p.after(1.5);
    p.scroll(by);
    await p.after(4);
    assert.deepEqual([p.did, p.isOpen()], ['closed', false], `${by} px`);
  }
});

test('a chat the user opens again stays open, also when the app loads the page again', async () => {
  const p = await closedOnce();
  p.act();
  p.open();
  await p.after(120);
  assert.deepEqual([p.closed(), p.isOpen()], [1, true]);
  // On the next video too: they want it.
  p.act();
  p.goTo('SECOND');
  await p.after(120);
  assert.deepEqual([p.closed(), p.isOpen()], [1, true]);

  const again = page({ store: p.store });
  await again.after(120);
  assert.deepEqual([again.did, again.presses, again.isOpen()], ['', [], true]);
  // A recording whose chat starts out closed is not them closing it.
  again.goTo('RECORDING', { open: false });
  await again.after(3);
  again.goTo('THIRD');
  await again.after(60);
  assert.deepEqual([again.presses, again.isOpen()], [[], true]);

  // Another window starts afresh.
  await closedOnce();
});

test('a chat the user opened and closed again is not kept open for them', async () => {
  const look = async () => {
    const p = await closedOnce();
    p.act();
    p.open();
    await p.after(120);
    p.close();
    await p.after(2);
    assert.deepEqual([p.closed(), p.store.size], [1, 0]);
    return p;
  };
  const p = await look();
  p.goTo('SECOND');
  await p.after(5);
  assert.deepEqual([p.closed(), p.isOpen()], [2, false], 'on the next video');
  const { store } = await look();
  await closedOnce({ store });
  // Also when it was open from the start of a page the app had loaded again.
  const q = page({ store: new Map([['__chatReopened', '1']]) });
  await q.after(5);
  q.close();
  await q.after(2);
  assert.deepEqual([q.presses, q.store.size], [[], 0]);
  q.act();
  q.open();
  await q.after(60);
  assert.deepEqual([q.presses, q.store.size, q.isOpen()], [[], 1, true], 'and theirs again');
});

test('one YouTube opens again by itself is not the user\'s, and is closed once per video at most', async () => {
  const p = await closedOnce();
  p.act();
  await p.after(10);
  p.open();
  await p.after(60);
  p.act();
  await p.after(60);
  assert.deepEqual([p.closed(), p.isOpen(), p.store.size], [1, true, 0], 'whatever they click later, or did long before');
  p.close();
  await p.after(2);
  p.act();
  p.open();
  await p.after(2);
  assert.equal(p.store.size, 1, 'the next one is theirs');
});

test('one the user opens again right after the X was pressed stays, too', async () => {
  for (const after of [0.55, 0.8, 1, 1.3, 1.7, 2.5]) {
    const p = page();
    while (!p.closed()) await p.after(0.1);
    await p.after(after);
    p.act();
    p.open();
    await p.after(10);
    assert.deepEqual([p.closed(), p.isOpen(), p.store.size], [1, true, 1], `${after} s`);
  }
  // Opened and closed again at once is not a wish to keep it.
  for (const after of [0.55, 0.8, 1.3]) {
    const q = await closedOnce();
    q.act();
    q.open();
    await q.after(after);
    q.act();
    q.close();
    await q.after(5);
    assert.deepEqual([q.closed(), q.isOpen(), q.store.size], [1, false, 0], `${after} s`);
  }
  // The next video picked just after the X, whose chat is not theirs. It opens a
  // moment before the page has that video's id.
  for (let opens = 0.3; opens < 1.3; opens += 0.05) {
    const p = page();
    while (!p.closed()) await p.after(0.1);
    await p.after(0.52);
    p.act();
    await p.after(opens);
    p.open();
    await p.after(0.1);
    p.flexy.setAttribute('video-id', 'SECOND');
    await p.after(10);
    assert.deepEqual([p.closed(), p.isOpen(), p.store.size], [2, false, 0], `${opens} s`);
  }
});

test('one YouTube opens again right after the X was pressed is closed for good', async () => {
  for (const after of [0.2, 0.45, 0.6, 0.9, 1.2]) {
    const p = page();
    // A click on the player before that says nothing about the chat.
    await p.after(1.8);
    p.act();
    while (!p.closed()) await p.after(0.1);
    await p.after(after);
    p.open();
    await p.after(10);
    assert.deepEqual([p.closed(), p.isOpen(), p.store.size], [2, false, 0], `${after} s`);
  }
  // It is not fought over for ever.
  const p = page();
  const { close } = p;
  p.close = () => { close(); p.ctx.setTimeout(p.open, 600); };
  await p.after(3 * 60);
  assert.equal(p.did, 'stuck');
  const { length } = p.presses;
  await p.after(10 * 60);
  assert.deepEqual([p.closed(), p.isOpen()], [length, true]);
});

test('a chat that was closed already is the user\'s to open', async () => {
  // Some recordings start out so.
  const p = page({ collapsed: true });
  await p.after(3);
  p.act();
  p.open();
  await p.after(120);
  assert.deepEqual([p.did, p.presses, p.isOpen(), p.store.size], ['', [], true, 1]);

  // The same one, gone to from a stream whose chat the app had closed.
  const q = await closedOnce();
  q.act();
  await q.after(0.3);
  q.goTo('RECORDING', { open: false });
  await q.after(3);
  q.act();
  q.open();
  await q.after(120);
  assert.deepEqual([q.closed(), q.isOpen(), q.store.size], [1, true, 1]);

  // They were quicker than the app.
  const r = page();
  await r.after(1.9);
  r.act();
  r.close();
  await r.after(3);
  assert.deepEqual([r.did, r.presses], ['waiting', []]);
});

test('every video in the same page has its own chat closed, and picking one is not taken for opening the chat', async () => {
  const p = await closedOnce();
  const next = async (id, how, options) => {
    if (how === 'picked') { p.act(); await p.after(0.4); }
    p.goTo(id, options);
    await p.after(5);
    assert.deepEqual([p.isOpen(), p.store.size], [false, 0], `${id} ${how}`);
  };
  await next('SECOND', 'picked');
  await next('THIRD', 'by itself');
  await next('NO CHAT', 'picked', { open: false });
  await next('THIRD', 'picked');
  assert.equal(p.closed(), 4);

  // Its chat opens a while after the video came up, within 5 s of the click.
  p.act();
  await p.after(0.4);
  p.goTo('SLOW', { open: false });
  await p.after(2);
  p.open();
  await p.after(5);
  assert.deepEqual([p.closed(), p.isOpen(), p.store.size], [5, false, 0]);
});

// Measured: the chat first, the id of its video 30 to 130 ms later. The app looks
// every 500 ms, so every moment it could look at is tried.
test('the chat of the next video is told apart also in the moment before the page has its id', async () => {
  for (let phase = 0; phase < 500; phase += 50) {
    const next = async (p, id, { open = true } = {}) => {
      p.act();
      await p.after(1 + phase / 1000);
      if (open) p.open(); else p.close();
      await p.after(0.12);
      p.flexy.setAttribute('video-id', id);
      await p.after(5);
    };
    const p = await closedOnce();
    await next(p, 'SECOND');
    assert.deepEqual([p.closed(), p.isOpen(), p.store.size], [2, false, 0], `${phase} ms`);
    // The user's wish outlives a recording that comes with its chat closed.
    p.act();
    p.open();
    await p.after(5);
    await next(p, 'RECORDING', { open: false });
    assert.equal(p.store.size, 1, `${phase} ms`);
    await next(p, 'THIRD');
    assert.deepEqual([p.closed(), p.isOpen()], [2, true], `${phase} ms`);
  }
});

test('a new chat for the same video, as after the miniplayer, is closed as well', async () => {
  const p = await closedOnce();
  p.act();
  p.newChat();
  await p.after(5);
  assert.deepEqual([p.closed(), p.isOpen(), p.store.size], [2, false, 0]);
});

test('only on YouTube, and once per page', async () => {
  const p = page({ host: 'www.twitch.tv' });
  await p.after(9);
  assert.deepEqual([p.did, p.presses, p.clock.pending()], ['', [], 0]);
  const twice = page();
  assert.equal(twice.run2(), '');
  await twice.after(5);
  assert.equal(twice.closed(), 1);
  // Storage a page may not use must not stop it.
  const q = page();
  q.ctx.sessionStorage.setItem = () => { throw new Error('denied'); };
  await q.after(5);
  q.act();
  q.open();
  await q.after(60);
  assert.deepEqual([q.closed(), q.isOpen()], [1, true]);
  const r = makePage({ host: 'www.youtube.com' });
  r.ctx.sessionStorage = { getItem() { throw new Error('denied'); } };
  assert.doesNotThrow(() => r.run(inject.closeWideChatScript));
});
