// Scripts injected via webview.executeJavaScript inside the platform pages.
// They run in the guest context, not the renderer — keep them as plain strings
// or string-producing functions.

// ---------------------------------------------------------------------------
// Page-side helpers. Each is serialized into the page script with toString(),
// so the guest runs exactly the code test/page-*.test.js exercises. Keep them
// self-contained: no imports, no module-level names, nothing captured.
// ---------------------------------------------------------------------------

// "1080p60 (Source)" -> { height: 1080, fps: 60 }. Anchored at the start so
// YouTube's "Auto (720p)" and a parent row like "Quality 1080p" never parse.
export function parseRendition(label) {
  const m = /^(\d{3,4})p(\d{2,3})?/i.exec(String(label == null ? '' : label).trim());
  return m ? { height: parseInt(m[1], 10), fps: m[2] ? parseInt(m[2], 10) : 0 } : null;
}

// Index of the menu row to click for a quality setting, or -1.
// 'source' takes a row that names itself Source/Original, else the highest
// rendition (labels are localized, "(Quelle)", "(Fuente)", so the ranking is
// what makes it work everywhere). A 'NNNp' cap takes the best rendition at or
// under it, else the lowest offered, so a source-only channel still resolves.
// Auto rows never parse. Premium rows are skipped: for accounts without
// Premium they open an upsell instead of switching quality.
export function pickRendition(labels, quality) {
  const want = String(quality == null ? '' : quality).trim().toLowerCase();
  let named = -1;
  const rows = [];
  for (let i = 0; i < labels.length; i++) {
    const text = String(labels[i] == null ? '' : labels[i]).trim();
    if (!text || /premium/i.test(text)) continue;
    if (named < 0 && /\b(source|original)\b/i.test(text) && !/^auto/i.test(text)) named = i;
    const r = parseRendition(text);
    if (r) rows.push({ i: i, h: r.height, f: r.fps });
  }
  if (want === 'source') {
    if (named >= 0) return named;
    let top = null;
    for (const r of rows) if (!top || r.h > top.h || (r.h === top.h && r.f > top.f)) top = r;
    return top ? top.i : -1;
  }
  const cap = parseInt(want, 10);
  if (!(cap > 0)) return -1;
  let under = null;
  let lowest = null;
  for (const r of rows) {
    if (r.h <= cap && (!under || r.h > under.h || (r.h === under.h && r.f > under.f))) under = r;
    if (!lowest || r.h < lowest.h || (r.h === lowest.h && r.f < lowest.f)) lowest = r;
  }
  return under ? under.i : (lowest ? lowest.i : -1);
}

// The "Quality" row of a player settings menu, in the UI languages the
// platforms ship. Words for "quality" only: resolutions or "Auto" would also
// match the rendition rows.
export function isQualityLabel(text) {
  return /quality|calidad|qualité|qualità|qualität|qualidade|kvalit|kwaliteit|kalite|jakość|laatu|minőség|calitate|качество|якість|ποιότητα|品質|画質|画质|畫質|质量|품질|화질|คุณภาพ|chất lượng|kualitas|الجودة/i
    .test(String(text == null ? '' : text));
}

// Per-channel attempt budget for the menu-driven quality pickers (Twitch,
// Kick). st is the previous state or null; obs is { key, quality, now,
// videoHeight, decoding, menuStuck }. Keyed on the pathname, not the document:
// raids and in-page channel switches keep the document, and a document-wide
// latch would skip the next channel. Once a channel resolves or gives up,
// videoHeight is ignored: ads and stream restarts report other heights and must
// not restart the menu loop. decoding false means the video produced no frame
// since the last tick, so videoHeight says nothing about a pick just made.
// menuStuck true means the settings menu cannot open now, so a try would only
// burn budget. Returns { st, action: idle|attempt|resolved|gaveup, log }.
export function qualityStep(st, obs) {
  // Wait before attempt 2, 3, ...: four quick tries, then minutes apart so a
  // long pre-roll ad cannot use up the whole budget, then give up (~18 min).
  const RETRY_MS = [15000, 15000, 15000, 120000, 300000, 600000];
  const MAX_ATTEMPTS = RETRY_MS.length + 1;
  const VERIFY_MS = 20000;
  if (!st || st.key !== obs.key || st.quality !== obs.quality) {
    st = { key: obs.key, quality: obs.quality, attempts: 0, lastAt: 0, pending: null,
      resolved: false, gaveUp: false, failLogged: false, lastFail: '' };
  } else {
    st = Object.assign({}, st);
  }
  if (st.resolved || st.gaveUp) return { st: st, action: 'idle', log: '' };
  // Nothing decoded yet (offline page, mature-content gate): the menu has no
  // real renditions to pick from, so an attempt now would only burn budget.
  if (!(obs.videoHeight > 0)) return { st: st, action: 'idle', log: '' };
  let log = '';
  if (st.pending) {
    const p = st.pending;
    if (p.height == null || obs.videoHeight <= p.height * 1.25) {
      st.pending = null;
      st.resolved = true;
      return { st: st, action: 'resolved', log: 'Quality set to ' + p.label + ' on ' + st.key + '.' };
    }
    // A cell nobody is looking at stops decoding and keeps reporting the old
    // height: the wait for the new one starts when frames come in again.
    if (obs.decoding === false) {
      st.pending = Object.assign({}, p, { at: obs.now });
      return { st: st, action: 'idle', log: '' };
    }
    if (obs.now - p.at < VERIFY_MS) return { st: st, action: 'idle', log: '' };
    st.pending = null;
    st.lastFail = 'the player stayed at ' + obs.videoHeight + 'p after picking ' + p.label;
    if (!st.failLogged) {
      st.failLogged = true;
      log = 'Could not confirm ' + st.quality + ' on ' + st.key + ' (' + st.lastFail + '); will retry a few times.';
    }
  }
  if (st.attempts >= MAX_ATTEMPTS) {
    st.gaveUp = true;
    return { st: st, action: 'gaveup',
      log: 'Giving up on ' + st.quality + ' for ' + st.key + ' after ' + st.attempts + ' attempts (' + (st.lastFail || 'no reason recorded') + ').' };
  }
  if (st.attempts > 0 && obs.now - st.lastAt < RETRY_MS[st.attempts - 1]) return { st: st, action: 'idle', log: log };
  if (obs.menuStuck) return { st: st, action: 'idle', log: log };
  st.attempts += 1;
  st.lastAt = obs.now;
  return { st: st, action: 'attempt', log: log };
}

// Folds one menu walk into the state from qualityStep. outcome is
// { picked: { label, height, checked } } or { fail: 'reason' }.
export function qualityRecord(st, outcome, now) {
  st = Object.assign({}, st);
  const picked = outcome && outcome.picked;
  if (picked) {
    // Already the selected row: nothing to switch and nothing to wait for.
    if (picked.checked) {
      st.pending = null;
      st.resolved = true;
      return { st: st, log: 'Quality set to ' + picked.label + ' on ' + st.key + '.' };
    }
    st.pending = { label: picked.label, height: picked.height == null ? null : picked.height, at: now };
    return { st: st, log: '' };
  }
  st.lastFail = (outcome && outcome.fail) || 'unknown error';
  if (st.failLogged) return { st: st, log: '' };
  st.failLogged = true;
  return { st: st, log: 'Could not set ' + st.quality + ' on ' + st.key + ' (' + st.lastFail + '); will retry a few times.' };
}

// The theater button (Kick, and Twitch's button path). Click only while
// theater is off (Kick's selector also matches "Exit theater mode"), latch
// once a later tick shows the click changed something on the button (label,
// pressed state, icon), and stop after a few clicks, so a renamed label or an
// unrecognised locale cannot keep the page toggling every tick. sig must not
// carry layout: a relayout alone would read as a click that worked.
// obs is { found, on, sig }.
export function theaterStep(st, obs) {
  const MAX_CLICKS = 5;
  st = st ? Object.assign({}, st) : { clicks: 0, sig: null, done: false };
  if (st.done || !obs.found) return { st: st, action: 'idle' };
  if (obs.on || (st.sig !== null && obs.sig !== st.sig)) {
    st.done = true;
    return { st: st, action: 'latched' };
  }
  if (st.clicks >= MAX_CLICKS) {
    st.done = true;
    return { st: st, action: 'gaveup' };
  }
  st.clicks += 1;
  st.sig = obs.sig;
  return { st: st, action: 'click' };
}

// Twitch with no theatre button to click falls back to the Alt+T hotkey. One
// synthetic press per document: on a page whose theatre detection is broken, a
// second one would only switch theatre back off. After that, ask the renderer
// for a native press (src/theater-key.js). It presses at most once per page,
// and only while the cell is on screen and the user is not typing, so a cell
// nobody is looking at has to keep asking or it never gets its press. Hence a
// slower cadence after the first few asks instead of a cutoff. A native Alt+T
// reaching the page ends all of this (the page script latches on it).
// obs is { video, now }. Returns { st, synthetic, request }.
export function altTStep(st, obs) {
  const FAST_ASKS = 5;
  const SLOW_ASK_MS = 30000;
  st = st ? Object.assign({}, st) : { pressed: false, asks: 0, nextAt: 0 };
  // Hotkeys bind with the player: a press before it has a video is wasted.
  if (!obs.video) return { st: st, synthetic: false, request: false };
  if (!st.pressed) {
    st.pressed = true;
    // No ask on this tick: the next one first checks whether the press worked.
    return { st: st, synthetic: true, request: false };
  }
  if (obs.now < st.nextAt) return { st: st, synthetic: false, request: false };
  st.asks += 1;
  st.nextAt = st.asks < FAST_ASKS ? 0 : obs.now + SLOW_ASK_MS;
  return { st: st, synthetic: false, request: true };
}

// A synthetic click that behaves like one real click: pointer and mouse
// down/up at the element's centre, then exactly one click. The old version
// also called el.click() afterwards, so every toggle (theater, the settings
// cog) fired twice and cancelled itself out. Retarget only to a real control:
// class-name guesses like [class*="pointer"] hit Tailwind's cursor-pointer and
// pointer-events-none and moved clicks off an option onto its list wrapper.
// Events bubble, so a handler on a plain ancestor still sees the click.
export function directClick(el) {
  if (!el) return;
  if (el.closest) {
    const control = el.closest('button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="option"], a[href]');
    if (control) el = control;
  }
  let clicked = false;
  try {
    const r = el.getBoundingClientRect();
    const at = { view: window, bubbles: true, cancelable: true, composed: true, button: 0,
      clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
    const ptr = Object.assign({ pointerId: 1, isPrimary: true, pointerType: 'mouse' }, at);
    el.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ buttons: 1 }, ptr)));
    el.dispatchEvent(new MouseEvent('mousedown', Object.assign({ buttons: 1 }, at)));
    el.dispatchEvent(new PointerEvent('pointerup', ptr));
    el.dispatchEvent(new MouseEvent('mouseup', at));
    el.dispatchEvent(new MouseEvent('click', at));
    clicked = true;
  } catch (e) {
    if (!clicked) { try { el.click(); } catch (err) {} }
  }
}

// The page script keeps two switches on window, which these set from outside:
// __quality, the default quality, read on every tick, so a new one reaches a
// stream that is already open (a changed value starts the pick over, the same
// one does nothing); and __autoQualityDisabled, the cell's own button.
export function setQualityScript(quality) {
  return `window.__quality = ${JSON.stringify(quality)};`;
}

// On starts the pick over by itself: the page sees the switch every 3 s, so an
// off and on between two ticks would leave the quality the user had picked.
export function autoQualityScript(on) {
  return on
    ? 'window.__qualityState = null; window.__qualitySet = null; window.__autoQualityDisabled = false;'
    : 'window.__autoQualityDisabled = true;';
}

export function qualityAndTheaterScript(quality) {
  return `
    (function() {
      ${setQualityScript(quality)}

      const parseRendition = ${parseRendition.toString()};
      const pickRendition = ${pickRendition.toString()};
      const isQualityLabel = ${isQualityLabel.toString()};
      const qualityStep = ${qualityStep.toString()};
      const qualityRecord = ${qualityRecord.toString()};
      const theaterStep = ${theaterStep.toString()};
      const altTStep = ${altTStep.toString()};
      const directClick = ${directClick.toString()};

      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      // Poll instead of a flat delay: on a slow frame a fixed 100ms read the
      // menu before it rendered and counted that as a failed attempt.
      const waitFor = async (fn, timeoutMs) => {
        const until = Date.now() + timeoutMs;
        for (;;) {
          const v = fn();
          if (v) return v;
          if (Date.now() >= until) return null;
          await sleep(100);
        }
      };

      const isShown = (node) => {
        if (!node || !node.isConnected) return false;
        if (node.getAttribute && node.getAttribute('data-state') === 'closed') return false;
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      // Menu-role elements on screen. Snapshotted before the cog click, the
      // ones that show up after it are concrete nodes that click opened.
      const shownMenus = () =>
        Array.from(document.querySelectorAll('[role="menu"], [role="dialog"], [role="listbox"]')).filter(isShown);

      // Close a settings menu this script opened, and only while it is still
      // open: a blind toggle on the cog reopens a menu the page already shut.
      // node is a concrete element seen inside the menu, never a re-run of a
      // loose text heuristic, which can match ordinary text near the cog; the
      // element the cog names in aria-controls stands in when there is none.
      // With neither that nor aria-expanded there is no telling whether a
      // menu is open, so nothing is sent. Escape, for a toggle that did not
      // take, goes only into that concrete menu element: at the document with
      // no menu open to take it, it reaches the page's own hotkeys (on Twitch
      // it may leave theatre mode, which is latched and never put back).
      // Returns false only when it had nothing to aim at and did nothing, so a
      // caller holding other evidence of the menu can still close it.
      const closeMenu = async (cog, node, click) => {
        const attr = (name) => (cog && cog.getAttribute ? cog.getAttribute(name) : null);
        if (!node || !node.isConnected) {
          const id = (attr('aria-controls') || '').trim().split(/\\s+/)[0];
          const named = id ? document.getElementById(id) : null;
          if (named && named.isConnected) node = named;
        }
        const exp = attr('aria-expanded');
        if (exp !== 'true' && exp !== 'false' && !node) return false;
        const open = () => {
          const e = attr('aria-expanded');
          if (e === 'true') return true;
          if (e === 'false') return false;
          return isShown(node);
        };
        if (!open()) return true;
        click(cog);
        await sleep(300);
        if (!open() || !node || !node.isConnected) return true;
        ['keydown', 'keyup'].forEach(type => node.dispatchEvent(new KeyboardEvent(type, {
          key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true
        })));
        return true;
      };

      // Whether the video produced a frame since the last tick (see
      // qualityStep). A player that swapped its <video> counts from the next one.
      const decodedSinceLastTick = (video) => {
        if (!video || !video.getVideoPlaybackQuality) return true;
        const last = window.__qualityFrames;
        const total = video.getVideoPlaybackQuality().totalVideoFrames;
        window.__qualityFrames = { video: video, total: total };
        return !!last && last.video === video && total > last.total;
      };

      // One attempt budget per channel for Twitch and Kick: resolve once, or
      // give up after a few failed rounds, instead of reopening the settings
      // menu every 15s for the life of the cell. Logs only on state changes.
      const runQuality = async (tag, walk, menuStuck) => {
        if (window.__autoQualityDisabled) {
          // Re-enabling auto quality later should cap again from scratch.
          window.__qualityState = null;
          return;
        }
        if (window.__qualityBusy) return;
        const video = document.querySelector('video');
        const step = qualityStep(window.__qualityState, {
          key: window.location.pathname, quality: window.__quality, now: Date.now(),
          videoHeight: video ? video.videoHeight : 0,
          decoding: decodedSinceLastTick(video), menuStuck: !!menuStuck
        });
        window.__qualityState = step.st;
        if (step.log) console.log('[' + tag + '] ' + step.log);
        if (step.action !== 'attempt') return;
        window.__qualityBusy = true;
        let outcome;
        try {
          outcome = await walk(step.st, video);
        } catch (e) {
          console.error('[' + tag + '] Error in quality setting loop: ' + e.message);
          outcome = { fail: 'error: ' + e.message };
        } finally {
          window.__qualityBusy = false;
        }
        // Auto quality was switched off mid-walk and the state reset: drop it.
        if (window.__qualityState !== step.st) return;
        const rec = qualityRecord(window.__qualityState, outcome, Date.now());
        window.__qualityState = rec.st;
        if (rec.log) console.log('[' + tag + '] ' + rec.log);
      };

      const isChatElement = (el) => {
        let ancestor = el;
        while (ancestor && ancestor !== document.body) {
          const cls = ancestor.className || '';
          const id = ancestor.id || '';
          const clsStr = typeof cls === 'string' ? cls : (cls.baseVal || '');
          const idStr = typeof id === 'string' ? id : '';

          const isLayout = clsStr.toLowerCase().includes('layout') ||
                           clsStr.toLowerCase().includes('page') ||
                           clsStr.toLowerCase().includes('enabled') ||
                           clsStr.toLowerCase().includes('active') ||
                           clsStr.toLowerCase().includes('wrapper') ||
                           clsStr.toLowerCase().includes('screen');

          if (!isLayout && (
            clsStr.toLowerCase().includes('chat-room') ||
            clsStr.toLowerCase().includes('chat-container') ||
            clsStr.toLowerCase().includes('chat-messages') ||
            clsStr.toLowerCase().includes('chat-input') ||
            clsStr.toLowerCase().includes('chat-list') ||
            clsStr.toLowerCase().includes('chat-line') ||
            clsStr.toLowerCase().includes('message') ||
            idStr.toLowerCase().includes('chat-room') ||
            idStr.toLowerCase().includes('chat-container') ||
            idStr.toLowerCase().includes('chat-messages') ||
            idStr.toLowerCase().includes('message') ||
            (clsStr.toLowerCase() === 'chat' || idStr.toLowerCase() === 'chat')
          )) {
            return true;
          }
          ancestor = ancestor.parentElement;
        }
        return false;
      };

      if (window.location.host.includes('twitch.tv')) {
        // The data-a-target hook is locale-independent; the text match is only
        // a fallback. Filtering on English/French text made every other UI
        // language flash the menu forever without ever capping quality.
        const findTwitchQualityRow = () =>
          document.querySelector('[data-a-target="player-settings-menu-item-quality"]') ||
          Array.from(document.querySelectorAll('.player-menu__item, [role="menuitem"]'))
            .find(el => isQualityLabel(el.textContent)) || null;

        const readTwitchOptions = () => {
          let rows = Array.from(document.querySelectorAll('[data-a-target="player-settings-submenu-quality-option"]'));
          if (!rows.length) rows = Array.from(document.querySelectorAll('.tw-radio__label, .player-menu__item, [data-a-target="player-settings-menu-item"]'));
          return rows.map(el => {
            const input = el.control || el.querySelector('input[type="radio"]');
            return {
              el: el,
              label: (el.textContent || '').trim(),
              target: el.tagName === 'LABEL' ? el : (el.querySelector('label') || input || el),
              checked: !!(input && input.checked) || el.getAttribute('aria-checked') === 'true'
            };
          });
        };

        const twitchMenuNode = (cog) => {
          const menu = document.querySelector('[data-a-target="player-settings-menu"]');
          if (menu) return menu;
          const root = cog.closest('[data-a-target="video-player"], .video-player');
          return root ? root.querySelector('[role="menu"]') : null;
        };

        const twitchQualityWalk = async (st) => {
          const quality = st.quality;
          const cog = document.querySelector('[data-a-target="player-settings-button"]');
          if (!cog) return { fail: 'settings button not found' };
          const before = shownMenus();
          // What the player holds before the click: the last evidence of a
          // menu that no hook, row or aria attribute points at.
          const player = cog.closest('[data-a-target="video-player"], .video-player');
          const inPlayer = player ? new Set(player.querySelectorAll('*')) : null;
          cog.click();
          let seen = null;
          try {
            const row = await waitFor(findTwitchQualityRow, 3000);
            if (!row) return { fail: 'Quality row not found in the settings menu' };
            seen = row;
            row.click();
            // Wait for real rendition rows: until the submenu renders, the
            // fallback selectors still see the parent menu's items.
            const opts = await waitFor(() => {
              const o = readTwitchOptions();
              return o.some(x => parseRendition(x.label)) ? o : null;
            }, 3000);
            if (!opts) return { fail: 'the quality submenu listed no renditions' };
            seen = opts[0].el;
            const idx = pickRendition(opts.map(o => o.label), quality);
            if (idx < 0) return { fail: 'no rendition fits ' + quality };
            const o = opts[idx];
            if (!o.checked) o.target.click();
            const r = parseRendition(o.label);
            return { picked: { label: o.label, height: quality === 'source' || !r ? null : r.height, checked: o.checked } };
          } finally {
            await sleep(150);
            const menuNode = twitchMenuNode(cog);
            // Neither hook matched: a menu-role element the cog click brought
            // up is the only concrete node left to close.
            const fresh = shownMenus().filter(n => before.indexOf(n) < 0);
            const aimed = await closeMenu(cog, [seen, menuNode].find(isShown) || menuNode || seen || fresh[fresh.length - 1] || null, el => el.click());
            // Nothing to aim at. Left open, the menu turned each later
            // attempt's click into a close, and an odd attempt count stranded
            // it for good. Nodes the click added to the player that are still
            // on screen stand in for it: one click closes it. None left means
            // the page shut it itself, where a click would reopen it. The
            // cog's own subtree is not evidence (an icon that re-renders on
            // click), and no Escape: these nodes are a guess.
            if (!aimed && inPlayer && player.isConnected && cog.isConnected &&
                Array.from(player.querySelectorAll('*')).some(n => !inPlayer.has(n) && !cog.contains(n) && isShown(n))) {
              cog.click();
            }
          }
        };

        // A native Alt+T, the renderer's answer to "Need Alt+T" or the user's
        // own press, leaves theatre mode where the hotkey put it: stop here, as
        // the renderer does after its one press. Synthetic events, this
        // script's included, are never trusted and do not count.
        window.addEventListener('keydown', (e) => {
          if (e.isTrusted && e.altKey && (e.keyCode === 84 || e.code === 'KeyT' || String(e.key).toLowerCase() === 't')) {
            window.__twitchTheaterLatched = true;
          }
        }, true);

        setInterval(() => {
          try {
            // Auto-theater runs only until we observe theater mode active once.
            // After that the user can exit theater freely without us forcing
            // it back on, so they can scroll down to the streamer's page.
            if (!window.__twitchTheaterLatched) {
              const playerContainer = document.querySelector('.video-player__container, [data-a-target="video-player"]');
              const btn = document.querySelector('[data-a-target="player-theatre-mode-button"]') ||
                          document.querySelector('button[aria-label*="Theatre Mode"]') ||
                          document.querySelector('button[aria-label*="Theater Mode"]');

              const isTheater = !!(
                // Locale-independent hooks on the current Twitch layout (the
                // older ones below no longer match anything).
                document.querySelector('.persistent-player--theatre') ||
                document.querySelector('.channel-page__video-player--theatre-mode') ||
                document.querySelector('.video-player--theatre') ||
                document.querySelector('.tw-html--theatre') ||
                document.querySelector('[data-a-target="player-theatre-mode-button"][aria-checked="true"]') ||
                document.querySelector('.video-player--theatre-mode') ||
                document.querySelector('html.tw-html--theatre') ||
                (btn && (
                  (btn.getAttribute('aria-label') || '').toLowerCase().includes('normal') ||
                  (btn.getAttribute('aria-label') || '').toLowerCase().includes('exit') ||
                  (btn.getAttribute('aria-label') || '').toLowerCase().includes('quitter') ||
                  (btn.getAttribute('aria-label') || '').toLowerCase().includes('çık') ||
                  (btn.getAttribute('aria-label') || '').toLowerCase().includes('beenden')
                ))
              );

              if (isTheater) {
                window.__twitchTheaterLatched = true;
              } else if (btn) {
                // directClick now really toggles (it used to click twice), so
                // confirm the click took and cap the tries: in a locale whose
                // "exit" label is not listed above, isTheater stays false and
                // an unchecked click would flip theatre every 3s for days.
                // The button's own state only: the player's width also moves
                // whenever the grid relays out (another cell opening), which
                // confirmed clicks that did nothing.
                const ticon = btn.querySelector('path');
                const tstep = theaterStep(window.__twitchTheaterState, {
                  found: true,
                  on: false,
                  sig: [btn.getAttribute('aria-label'), btn.getAttribute('aria-checked'), ticon ? ticon.getAttribute('d') : ''].join('|')
                });
                window.__twitchTheaterState = tstep.st;
                if (tstep.action === 'click') directClick(btn);
                else if (tstep.action !== 'idle') window.__twitchTheaterLatched = true;
              } else {
                if (playerContainer) {
                  playerContainer.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
                  playerContainer.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
                  playerContainer.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
                }

                const video = document.querySelector('video');
                const astep = altTStep(window.__twitchAltTState, { video: !!video, now: Date.now() });
                window.__twitchAltTState = astep.st;
                if (astep.synthetic) {
                  // Dispatched once. It bubbles through the player, document
                  // and window; dispatching the same object to all three as
                  // well made one press toggle theatre up to three times.
                  video.dispatchEvent(new KeyboardEvent('keydown', {
                    key: 't', code: 'KeyT', keyCode: 84, which: 84,
                    altKey: true, bubbles: true, cancelable: true
                  }));
                }
                if (astep.request) console.log("[Twitch Theater] Need Alt+T");
              }
            }

            // Not during an ad: a pick swaps the video under it, and often the
            // player then stands still at 0, saying it plays, until the watch
            // loads the page again minutes later.
            const inAd = !!document.querySelector('[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]');
            runQuality('Twitch Quality', twitchQualityWalk, inAd);
          } catch(e){}
        }, 3000);
      } else if (window.location.host.includes('kick.com')) {
        // Kick takes a closed menu out of the page when its closing animation
        // ends, and will not open it again before that. In a cell that is not
        // being painted (app in the tray, another tab in front) the animation
        // never runs, so our own last menu is still there, closed. A new default
        // quality is saved with the Settings tab in front, so it has to get past
        // that: the page is sent the event the animation would have ended with,
        // and the menu is gone by the next tick. Until it is, no try is spent.
        const kickMenuStuck = () => {
          const menu = window.__kickMenuNode;
          if (!menu || !menu.isConnected || menu.getAttribute('data-state') !== 'closed') return false;
          menu.dispatchEvent(new AnimationEvent('animationend', {
            animationName: getComputedStyle(menu).animationName, bubbles: true
          }));
          return true;
        };

        // Kick puts the player's controls in the page when the mouse moves over
        // it, and takes them out again after 3 s. Resolves to the player's box.
        const showControls = async (player) => {
          const playerContainer = player.parentElement.closest('[id*="player"], [class*="player"], [class*="Player"]') || player.parentElement;
          const rect = playerContainer.getBoundingClientRect();
          const centerX = Math.round(rect.left + rect.width / 2) || 100;
          const centerY = Math.round(rect.top + rect.height / 2) || 100;
          ['mouseenter', 'mouseover', 'mousemove'].forEach(type => {
            const ev = new MouseEvent(type, { view: window, bubbles: true, cancelable: true, clientX: centerX, clientY: centerY });
            playerContainer.dispatchEvent(ev);
            player.dispatchEvent(ev);
          });
          await sleep(100);
          return playerContainer;
        };

        const findTheaterButton = () => document.querySelector('button[data-testid="video-player-theatre-mode"], button[aria-label*="theater" i], button[title*="theater" i], button[aria-label*="theatre" i], button[title*="theatre" i]');

        // Ticks that may bring the controls up to look for the theater button. A
        // player that has none would otherwise hold them over the stream for good.
        const MAX_THEATER_LOOKS = 20;

        setInterval(async () => {
          try {
            const tstate = window.__kickTheaterState;
            // Not during a quality attempt: a click beside its menu closes it.
            if ((!tstate || !tstate.done) && !window.__qualityBusy) {
              // The page's own state: the button reads the same on and off.
              const inTheater = !!document.querySelector('[data-theatre="true"]');
              let tbtn = findTheaterButton();
              const video = document.querySelector('video');
              if (!tbtn && !inTheater && video && video.videoHeight > 0 && (window.__kickTheaterLooks || 0) < MAX_THEATER_LOOKS) {
                window.__kickTheaterLooks = (window.__kickTheaterLooks || 0) + 1;
                await showControls(video);
                tbtn = findTheaterButton();
              }
              const tlabel = tbtn ? ((tbtn.getAttribute('aria-label') || '') + ' ' + (tbtn.getAttribute('title') || '')).toLowerCase() : '';
              const ticon = tbtn ? tbtn.querySelector('path') : null;
              const tstep = theaterStep(tstate, {
                found: !!tbtn || inTheater,
                on: inTheater || !!tbtn && (tbtn.getAttribute('aria-pressed') === 'true' || /exit|leave|normal|default|close|quit|disable/.test(tlabel)),
                // What a real toggle changes on the button: label, pressed
                // state, icon. Not the video's width: the grid relays out
                // whenever another cell opens, and that confirmed clicks that
                // did nothing.
                sig: tbtn ? [tlabel, tbtn.getAttribute('aria-pressed'), ticon ? ticon.getAttribute('d') : ''].join('|') : ''
              });
              window.__kickTheaterState = tstep.st;
              if (tstep.action === 'click') directClick(tbtn);
              else if (tstep.action === 'gaveup') console.log('[Kick Theater] Theater button did not respond after ' + tstep.st.clicks + ' clicks; leaving the layout alone.');
            }
          } catch(e){}

          runQuality('Kick Quality', async (st, player) => {
            const targetQuality = st.quality;
            const playerContainer = await showControls(player);

            const findSettingsCog = () => {
              if (!playerContainer) return null;

              const selectors = [
                'button[aria-label="Settings"]', 'button[title="Settings"]',
                'button[aria-label="Ayarlar"]', 'button[title="Ayarlar"]',
                '[aria-label*="Settings"]', '[aria-label*="settings"]',
                '[class*="settings-button"]', '[id*="settings"]',
                'button.vjs-settings-control', 'button.vjs-menu-button'
              ];
              for (const sel of selectors) {
                const el = playerContainer.querySelector(sel);
                if (el && !isChatElement(el)) return el;
              }

              const svgs = Array.from(playerContainer.querySelectorAll('svg'));
              for (const svg of svgs) {
                if (isChatElement(svg)) continue;
                const html = svg.outerHTML.toLowerCase();
                if (html.includes('settings') || html.includes('gear') || html.includes('cog') || html.includes('setup') ||
                    html.includes('m25.7') || html.includes('m12 ') || html.includes('m19.4') ||
                    svg.className.toString().toLowerCase().includes('settings') ||
                    svg.className.toString().toLowerCase().includes('gear')) {
                  let ancestor = svg.parentElement;
                  while (ancestor && ancestor !== playerContainer) {
                    const tag = ancestor.tagName.toLowerCase();
                    const role = ancestor.getAttribute('role');
                    if (tag === 'button' || role === 'button' || ancestor.onclick ||
                        ancestor.className.toString().includes('button') ||
                        ancestor.className.toString().includes('btn') ||
                        ancestor.className.toString().includes('settings') ||
                        ancestor.className.toString().includes('control') ||
                        ancestor.className.toString().includes('clickable')) {
                      return ancestor;
                    }
                    ancestor = ancestor.parentElement;
                  }
                  return svg;
                }
              }

              const allButtons = Array.from(playerContainer.querySelectorAll('button, [role="button"], [class*="button"], [class*="btn"], [class*="settings"], [class*="Settings"]'));
              for (const b of allButtons) {
                if (isChatElement(b)) continue;
                const label = (b.getAttribute('aria-label') || '').toLowerCase();
                const title = (b.getAttribute('title') || '').toLowerCase();
                const cls = typeof b.className === 'string' ? b.className.toLowerCase() : '';
                if (label.includes('settings') || title.includes('settings') || cls.includes('settings') ||
                    label.includes('ayarlar') || title.includes('ayarlar') || cls.includes('ayarlar')) {
                  return b;
                }
              }

              const playerRect = player.getBoundingClientRect();
              if (playerRect.width > 0 && playerRect.height > 0) {
                const playerRight = playerRect.right;
                const playerBottom = playerRect.bottom;

                const candidates = Array.from(playerContainer.querySelectorAll('button, [role="button"], svg, [class*="button"], [class*="icon"], [class*="control"]'));
                let bestCand = null;
                let minDistance = Infinity;

                candidates.forEach(cand => {
                  if (isChatElement(cand)) return;
                  const rect = cand.getBoundingClientRect();
                  if (rect.width === 0 || rect.height === 0 || rect.width > 120 || rect.height > 120) return;

                  const dx = playerRight - (rect.left + rect.width / 2);
                  const dy = playerBottom - (rect.top + rect.height / 2);

                  if (dx >= -20 && dy >= -20 && dx < playerRect.width * 0.35 && dy < playerRect.height * 0.25) {
                    const dist = Math.sqrt(dx * dx + dy * dy);
                    if (dist < minDistance) { minDistance = dist; bestCand = cand; }
                  }
                });

                if (bestCand) {
                  let btnElement = bestCand;
                  while (btnElement && btnElement !== playerContainer) {
                    const tag = btnElement.tagName.toLowerCase();
                    const role = btnElement.getAttribute('role');
                    if (tag === 'button' || role === 'button' ||
                        btnElement.className.toString().includes('button') ||
                        btnElement.className.toString().includes('btn') ||
                        btnElement.className.toString().includes('clickable')) {
                      return btnElement;
                    }
                    btnElement = btnElement.parentElement;
                  }
                  return bestCand;
                }
              }

              return null;
            };

            let cog = findSettingsCog();
            // Clicking the player can pause it or fire player shortcuts, so only
            // the first attempt on a channel uses it to reveal the controls.
            if (!cog && st.attempts === 1) {
              const wasPaused = player.paused;
              if (playerContainer) directClick(playerContainer);
              directClick(player);
              if (!wasPaused && player.paused) {
                try { player.play(); } catch(e) {}
              }
              await new Promise(r => setTimeout(r, 400));
              cog = findSettingsCog();
            }

            if (!cog) return { fail: 'settings button not found' };

            // Only the menu this cog opened: the element it names in
            // aria-controls, or a menu-role element the click brought up. Never
            // page text (the channel info under the player holds "auto", "160").
            const before = shownMenus();
            const ownMenu = () => {
              const id = (cog.getAttribute('aria-controls') || '').trim().split(/\\s+/)[0];
              const named = id ? document.getElementById(id) : null;
              if (isShown(named)) return named;
              const fresh = shownMenus().filter(n => n.getAttribute('role') === 'menu' && before.indexOf(n) < 0);
              return fresh[fresh.length - 1] || null;
            };
            // Rows that are a rendition and nothing else: "1080p60 / Login
            // required" opens the login dialog over the stream when clicked.
            const renditionRows = (menu) => Array.from(menu.querySelectorAll('[role="menuitemradio"]'))
              .map(el => ({ el: el, label: el.textContent.trim() }))
              .filter(r => /^\\d{3,4}p(\\d{2,3})?(\\s*\\((source|original)\\))?$/i.test(r.label));
            let seen = null;
            directClick(cog);
            try {
              seen = await waitFor(ownMenu, 3000);
              if (!seen) return { fail: 'the settings menu did not open' };
              let rows = renditionRows(seen);
              if (!rows.length) {
                // The rows are one level down, and replace the menu's content in
                // place. Looked up once: the sub-view's "Back" row says Quality too.
                const entry = Array.from(seen.querySelectorAll('[role="menuitem"]')).find(el => isQualityLabel(el.textContent));
                if (entry) {
                  directClick(entry);
                  rows = await waitFor(() => {
                    const m = ownMenu();
                    if (m) seen = m;
                    const r = m ? renditionRows(m) : [];
                    return r.length ? r : null;
                  }, 3000) || [];
                }
              }
              const idx = pickRendition(rows.map(r => r.label), targetQuality);
              if (idx < 0) return { fail: 'no quality option fits ' + targetQuality };
              const row = rows[idx];
              const r = parseRendition(row.label);
              const checked = row.el.getAttribute('aria-checked') === 'true' || row.el.getAttribute('data-state') === 'checked';
              if (!checked) directClick(row.el);
              return { picked: { label: row.label, height: targetQuality === 'source' || !r ? null : r.height, checked: checked } };
            } finally {
              await new Promise(r => setTimeout(r, 250));
              await closeMenu(cog, seen, directClick);
              if (seen) window.__kickMenuNode = seen;
            }
          }, kickMenuStuck());
        }, 3000);
      } else if (window.location.host.includes('youtube.com')) {
        setInterval(() => {
          try {
            if (!window.__youtubeTheaterSet) {
              const tbtn = document.querySelector('.ytp-size-button');
              // The page state, not the button's label. ytd-watch-flexy exists only
              // once the page has hydrated, which waits until the cell is painted;
              // seen on two ticks, so a saved theater preference has been applied.
              const flexy = document.querySelector('ytd-watch-flexy');
              window.__ytFlexyTicks = flexy ? (window.__ytFlexyTicks || 0) + 1 : 0;
              const on = !!flexy && flexy.hasAttribute('theater');
              const tstep = theaterStep(window.__ytTheaterState, { found: !!tbtn && window.__ytFlexyTicks >= 2, on: on, sig: 'off' });
              window.__ytTheaterState = tstep.st;
              if (tstep.action === 'click') tbtn.click();
              else if (tstep.action !== 'idle') window.__youtubeTheaterSet = true;
            }

            if (window.__autoQualityDisabled) {
              // As runQuality does: re-enabled later, it caps again.
              window.__qualitySet = null;
              return;
            }
            const quality = window.__quality;

            try {
              const ytQuality = quality === '160p' ? 'tiny' : (quality === '360p' ? 'small' : (quality === '480p' ? 'large' : (quality === 'source' ? 'highres' : 'hd1080')));
              localStorage.setItem('yt-player-quality', JSON.stringify({
                creation: Date.now(),
                data: ytQuality,
                expiration: Date.now() + 31536000000
              }));
            } catch(e){}

            const cog = document.querySelector('.ytp-settings-button');
            if (!cog) return;
            if (window.__qualitySet === quality) return;
            // An ad's menu has no quality to pick, so it only stood open over the
            // video, again and again. The first tick after the ad does it.
            if (cog.closest('.ad-showing')) return;

            // One attempt at a time. Without this the 3s tick could reopen the
            // settings menu while a previous attempt was still walking it.
            const nowTs = Date.now();
            if (window.__ytQualityBusy) return;
            if (window.__ytQualityAttemptAt && nowTs - window.__ytQualityAttemptAt < 8000) return;
            window.__ytQualityAttemptAt = nowTs;
            window.__ytQualityBusy = true;

            const settingsOpen = function() {
              const m = document.querySelector('.ytp-settings-menu, .ytp-popup.ytp-settings-menu');
              return !!m && m.style.display !== 'none';
            };
            const finish = function(closeIt) {
              window.__ytQualityBusy = false;
              // Never strand the menu open — that was the visible symptom when
              // the option lookup failed partway through.
              if (closeIt && settingsOpen()) cog.click();
            };
            // A real quality row starts with the resolution ("144p", "1080p60",
            // "Auto (720p)"). The parent menu's row reads "Quality1080p", so
            // anchoring at the start keeps us out of the wrong menu.
            const isQualityOption = function(el) {
              return /^(\\d{3,4}p|auto)/i.test((el.textContent || '').trim());
            };

            cog.click();

            // Poll for the settings panel, then for the quality submenu. The old
            // code used a flat 150ms timeout, so on a slow frame it read the
            // parent menu, matched nothing, and clicked the LAST item — opening
            // an unrelated submenu and leaving it open, while still marking the
            // quality as set so it never retried.
            let menuTries = 0;
            const openQuality = setInterval(() => {
              if (++menuTries > 20) { clearInterval(openQuality); finish(true); return; }
              const items = Array.from(document.querySelectorAll('.ytp-menuitem'));
              if (!items.length) return;
              const qualityItem = items.find(el => {
                const txt = (el.textContent || '').toLowerCase();
                return /quality|calidad|qualité|qualität|qualidade|qualità|качество|质量|品質|품질/i.test(txt);
              });
              if (!qualityItem) return;
              clearInterval(openQuality);
              qualityItem.click();

              let optTries = 0;
              const pickOption = setInterval(() => {
                if (++optTries > 20) { clearInterval(pickOption); finish(true); return; }
                const options = Array.from(document.querySelectorAll('.ytp-menuitem')).filter(isQualityOption);
                if (!options.length) return;
                clearInterval(pickOption);

                // Rank the rows the stream actually offers (see pickRendition).
                // Source used to map to Auto, which in a scaled-down webview
                // adapts below the best rendition; 160p lands on 144p, and a
                // missing target falls back to the best rendition under it.
                const idx = pickRendition(options.map(el => (el.textContent || '').trim()), quality);
                let target = idx >= 0 ? options[idx] : null;
                // Auto only when no row carries a resolution at all.
                if (!target && quality === 'source') {
                  target = options.find(el => /auto|自动|自動/i.test(el.textContent || '')) || null;
                }
                if (!target) { finish(true); return; }

                // Long menus scroll, and 144p sits below the fold — make sure
                // the row is realised and in view before clicking it.
                try { target.scrollIntoView({ block: 'nearest' }); } catch (e) {}
                target.click();
                window.__qualitySet = quality;
                console.log('[YT Quality] Selected ' + (target.textContent || '').trim());
                setTimeout(() => finish(true), 300);
              }, 150);
            }, 150);
          } catch(e){}
        }, 3000);
      }
    })();
  `;
}

// Ghost Mode hides the picture and nothing else. The sound is already off (the
// webContents of a ghosted cell is muted, see applyAudio in multi-lurk.js), and
// these must not touch v.muted: Chromium does not start a muted video in a page
// nobody can see, so a ghosted cell that reloaded sat paused at 0 until it was
// un-ghosted, and one already playing slipped behind live. Setting it back also
// unmuted a player the user had muted on the page.
export const ghostSuspendScript = `
  (function() {
    const v = document.querySelector('video');
    if (v) {
      v.style.visibility = 'hidden';
      v.style.pointerEvents = 'none';
      console.log('[Ghost Mode] Picture hidden to save CPU; the stream keeps running.');
    }
  })();
`;

export const ghostResumeScript = `
  (function() {
    const v = document.querySelector('video');
    if (v) {
      v.style.visibility = 'visible';
      v.style.pointerEvents = 'auto';
      console.log('[Ghost Mode] Picture shown again.');
    }
  })();
`;

// What the player is doing right now, for watchPlayback in playback-watch.js.
// Reads only: it clicks nothing and changes nothing, so it can run in every
// cell every few seconds. The attributes are the platforms' own test hooks.
// One that is renamed reads as "not there", which leaves the cell to the slow
// rules (currentTime did not move) instead of breaking anything.
export const playbackProbeScript = `
  (function() {
    // A prompt or an error the page keeps around hidden is not on screen.
    const shown = function(sel) {
      return Array.from(document.querySelectorAll(sel)).some(el => el.getClientRects().length > 0);
    };
    const ahead = function(v) {
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.1 && v.buffered.end(i) >= v.currentTime) return v.buffered.end(i) - v.currentTime;
      }
      return 0;
    };
    const read = function(v) {
      return { t: v.currentTime, rs: v.readyState, paused: v.paused, ended: v.ended, muted: v.muted, kept: v.__keptPlaying === true, ahead: ahead(v),
        byHand: v.__pausedByHand === undefined ? null : v.__pausedByHand };
    };
    const videos = Array.from(document.querySelectorAll('video'));
    // Kick keeps three more <video> elements around for ads.
    const main = document.querySelector('#video-player, [data-a-target="video-player"] video, #movie_player video') || videos[0];
    // The player's own word for its state: a player that froze still says
    // 'playing', one the user paused says 'paused'.
    let player = null;
    const twitchButton = document.querySelector('[data-a-target="player-play-pause-button"]');
    const yt = document.getElementById('movie_player');
    if (twitchButton) player = twitchButton.getAttribute('data-a-player-state');
    else if (yt && typeof yt.getPlayerState === 'function') {
      player = { 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering' }[yt.getPlayerState()] || null;
      // -1 for as long as an ad runs, paused or not; the class still knows.
      if (!player && yt.classList.contains('ad-showing') && yt.classList.contains('paused-mode')) player = 'paused';
    }
    return {
      doc: performance.timeOrigin,
      pageHidden: document.visibilityState === 'hidden',
      // The page says so itself: while the focus is in a <webview>, the page
      // around it has none (document.hasFocus() is false there).
      focused: document.hasFocus(),
      idleMs: window.__userActedAt ? Date.now() - window.__userActedAt : null,
      movedByHand: window.__movedByHand === true,
      // They pressed Play on a page in the tray, and it did not start. Twitch's
      // video can count as going all the same, with nothing to play (measured in
      // six of nine); its button still says 'paused' then.
      playAsked: document.visibilityState === 'hidden' && !!main && (main.paused || player === 'paused') && !!window.__playAskedAt && Date.now() - window.__playAskedAt > 3000,
      videos: videos.map(read),
      main: main ? read(main) : null,
      player: player,
      gate: shown('[data-a-target="player-overlay-content-gate"]'),
      prompt: shown('[data-testid="mature"]') || shown('[data-a-target="content-classification-gate-overlay"]'),
      ytError: shown('.ytp-error'),
    };
  })();
`;

// Notes what the user does to the player and to the page, because neither can be
// asked afterwards. A pause by hand and a player that gave up in the middle of a
// quality switch look the same on Twitch and Kick: both sites drop the media, so
// the video stands paused at 0 (measured), and Kick's player does not say which
// it is. What tells them apart is the click. Chromium remembers one, or a key,
// for 5 s (navigator.userActivation.isActive), and a click made by a script or a
// pause by the page itself does not count.
//
// Main puts it in every cell and pop-out at dom-ready (noteUser in
// main/popout-watch.js), so a pause before the first look is known.
// The probe above hands it on as `byHand`, `movedByHand` and `idleMs`.
export const noteUserScript = `
  (function() {
    if (window.__userNoted) return;
    window.__userNoted = true;
    const byHand = function() { return !!navigator.userActivation && navigator.userActivation.isActive; };
    // Chromium stops a page as it goes out of sight, and a click from just
    // before that still counts then. One that counts later was a media key,
    // which works on a page in the tray as well.
    const hidden = function() { return document.visibilityState === 'hidden'; };
    let hiddenAt = hidden() ? Date.now() : 0;
    document.addEventListener('visibilitychange', function() {
      hiddenAt = hidden() ? Date.now() : 0;
      window.__playAskedAt = 0;
    }, true);
    const justHidden = function() { return hidden() && (!hiddenAt || Date.now() - hiddenAt <= 5000); };
    // Play on a media key while the page is in the tray: Twitch starts, with
    // nothing to play, and often stops itself again within a millisecond; Kick
    // does nothing at all until the page is seen (measured). That is no pause of
    // theirs, and the watch loads the stream again for them (playAsked above).
    window.__playAskedAt = 0;
    const playAsked = function() { window.__playAskedAt = hidden() && !justHidden() ? Date.now() : 0; };
    // Media events do not bubble; on the way down the document sees them all.
    document.addEventListener('pause', function(e) {
      const v = e.target;
      // One that is going again already only changed its quality.
      if (v.tagName !== 'VIDEO' || !v.paused) return;
      const stoppedItself = Date.now() - window.__playAskedAt < 1000;
      if (!stoppedItself) window.__playAskedAt = 0;
      // Whatever was clicked just before: a player at the very end of what it has
      // ran dry and stopped itself (one the user stops has seconds left, or has
      // dropped everything).
      const b = v.buffered;
      const dry = b.length > 0 && v.currentTime >= 0.5 && b.end(b.length - 1) - v.currentTime < 0.5;
      v.__pausedByHand = byHand() && !dry && !v.ended && !justHidden() && !stoppedItself;
      v.__pausedAt = Date.now();
    }, true);
    document.addEventListener('play', function(e) {
      if (e.target.tagName !== 'VIDEO') return;
      e.target.__pausedByHand = false;
      if (byHand()) playAsked();
    }, true);
    // Kick sends no event for that key, so its handler for it says when. Only
    // there: it takes the place of one of the browser's own functions. (Pause
    // pressed after it, before the stream is back, cannot be known: Chromium
    // keeps that key to itself while the player stands still.)
    const session = navigator.mediaSession;
    if (/(^|\\.)kick\\.com$/.test(location.hostname) && session && session.setActionHandler) {
      const set = session.setActionHandler;
      session.setActionHandler = function(type, fn) {
        return set.call(session, type, type !== 'play' || typeof fn !== 'function' ? fn : function(details) {
          document.querySelectorAll('video').forEach(function(v) { v.__pausedByHand = false; });
          playAsked();
          return fn.call(this, details);
        });
      };
    }
    // Play clicked while the network is down: both sites try for some 12 s and
    // drop the media again, without a 'play' event (measured). That one died; it
    // is not paused any more. The pause itself drops the media too, but its click
    // came before it.
    document.addEventListener('emptied', function(e) {
      const v = e.target;
      if (v.__pausedByHand && window.__userActedAt > v.__pausedAt && Date.now() - window.__userActedAt < 30000) v.__pausedByHand = false;
    }, true);

    // The focus alone says little: it stays in a page for hours after a click on
    // its volume. Opening the page counts as the first act.
    const act = function(e) {
      if (!e.isTrusted) return;
      window.__userActedAt = Date.now();
      if (e.type !== 'wheel') window.__userClickedAt = Date.now();
    };
    window.__userActedAt = Date.now();
    ['pointerdown', 'keydown', 'wheel'].forEach(function(type) {
      document.addEventListener(type, act, { capture: true, passive: true });
    });

    // Whether the user opened the page this tab is on, or YouTube went on to the
    // next video by itself. A page that is not opened in this document takes the
    // answer along.
    const KEY = '__movedByHand';
    try {
      window.__movedByHand = sessionStorage.getItem(KEY) === '1';
      sessionStorage.removeItem(KEY);
    } catch(e) {}
    if (!window.navigation) return;
    navigation.addEventListener('navigate', function(e) {
      // A page that rewrites its own address, or is loaded again, goes nowhere.
      if (e.navigationType === 'replace' || e.navigationType === 'reload') return;
      const hand = byHand();
      if (e.destination.sameDocument) window.__movedByHand = hand;
      else if (hand) try { sessionStorage.setItem(KEY, '1'); } catch(err) {}
    });
  })();
`;

// Keeps a stream whose player is muted on its own page playing in the tray.
// Chromium stops a video that has been muted from its start as soon as its page
// goes out of sight, and Kick's and Twitch's players then drop the stream and
// cannot be started from out there: such a cell stood still until the watch
// loaded it again, minutes later. One that has had sound, for however short a
// moment, plays on (measured on both).
//
// So every muted video gets that moment as it starts to play: before the window
// can go anywhere, and again for the ones an ad break or a new player brings.
// The mute is back before the page hears of it (volumechange is sent later), so
// the user's own mute stays as it was. At a volume nobody can hear, because the
// speaker button may be on; not at 0, which Chromium does not count.
export const keepMutedPlayingScript = `
  (function() {
    if (window.__mutedKeeper) return;
    window.__mutedKeeper = true;
    const keep = function(v) {
      if (v.tagName !== 'VIDEO' || !v.muted || v.paused || v.__keptPlaying) return;
      const volume = v.volume;
      v.volume = 0.0001;
      v.muted = false;
      v.muted = true;
      v.volume = volume;
      v.__keptPlaying = true;
      // Where a page needs a click before it may have sound, that stops it.
      if (v.paused) { const going = v.play(); if (going) going.catch(function() {}); }
    };
    // Media events do not bubble; on the way down the document sees them all.
    document.addEventListener('playing', function(e) { keep(e.target); }, true);
    document.querySelectorAll('video').forEach(keep);
  })();
`;

// Gives a small YouTube pop-out its picture back. The grid switches theater on,
// YouTube keeps that choice for all its pages, and in theater the live chat
// stands beside the video, 402 px wide in any window: at the size a pop-out
// opens at, the video was 207x116 (measured). So where the chat beside the
// player is wider than it, the chat's own X is pressed; that made it 427x240.
//
// Once per video, and never against the user: the "Live chat" card under the
// video opens the chat again, and this window then keeps it until they close
// it. That is remembered for when the app loads the page again, because YouTube
// opens most pages with their chat. Main runs this in pop-outs only
// (main/popout-watch.js).
//
// Gives a promise of what came of it first: 'closed', 'stuck' (it would not
// close) or '' (there is room for both, or the user wants the chat). Until one
// of them is so, it stays open.
export const closeWideChatScript = `
  (function() {
    if (window.__wideChatWatched || !/(^|\\.)youtube\\.com$/.test(location.hostname)) return '';
    window.__wideChatWatched = true;
    const KEY = '__chatReopened';
    let theirs = false;
    try { theirs = sessionStorage.getItem(KEY) === '1'; } catch(e) {}
    const keep = function(yes) {
      theirs = yes;
      try { if (yes) sessionStorage.setItem(KEY, '1'); else sessionStorage.removeItem(KEY); } catch(e) {}
    };
    // noteUserScript has the time of their last click or key.
    const clickedAfter = function(at) { return navigator.userActivation.isActive && window.__userClickedAt > at; };

    return new Promise(function(report) {
      // What was on the page at the last look. YouTube shows the next video in
      // the same document, and after its miniplayer or its home page the same
      // video comes with a new chat.
      let video, chat, since;
      let was, turned, byHand;
      let pressed, settled, tries, pressAt, roomy;
      setInterval(function() {
        const page = document.querySelector('ytd-watch-flexy');
        const id = page && page.getAttribute('video-id');
        const now = document.querySelector('ytd-live-chat-frame');
        if (id !== video || now !== chat) {
          video = id; chat = now; since = Date.now();
          was = ''; turned = 0;
          pressed = settled = false; tries = pressAt = roomy = 0;
        }
        if (!chat) return;
        const is = chat.hasAttribute('collapsed') ? 'closed' : 'open';
        if (was && is !== was) {
          // It has to stand for a second. The chat of the next video opens or
          // closes some 0.1 s before the page has that video's id, and coming
          // from its home page YouTube often undoes the X within 0.6 s (measured).
          if (!turned) {
            turned = Date.now();
            // Not the click that picked this video, which came before it.
            byHand = clickedAfter(since);
          }
          if (Date.now() - turned < 1000) return;
          // The app never closes one of theirs, so that was the user.
          if (is === 'closed') keep(false);
          else if (byHand) keep(true);
          // By YouTube. Closed once, it is left alone.
          else settled = pressed;
        } else if (turned && is === 'open' && clickedAfter(turned)) {
          // Closed for less than that, and they opened it again. That has to stand
          // as well: their click may have been on the next video.
          was = 'closed'; turned = Date.now(); byHand = true;
          return;
        }
        was = is; turned = 0;
        if (is === 'closed') {
          if (pressed) report('closed');
          return;
        }
        if (theirs) report('');
        const player = document.getElementById('movie_player');
        const c = chat.getBoundingClientRect();
        if (theirs || settled || !c.width || !player) return;
        // Fullscreen has room for both, and says nothing about the window itself.
        if (document.fullscreenElement) { roomy = 0; return; }
        const p = player.getBoundingClientRect();
        // Without theater it stands under the player and takes nothing from it.
        // By the sides, because the page scrolls the player away and not the chat.
        if (c.left < p.right - 1 && p.left < c.right - 1) return;
        if (c.width > p.width) {
          roomy = 0;
          // It comes some 1.5 s after the chat (measured).
          const frame = chat.querySelector('iframe');
          const x = frame && frame.contentDocument && frame.contentDocument.querySelector('#close-button button');
          // Again after 2 s if that did nothing. Not sooner: it reaches the page
          // as a message to open or close the chat, whichever it is not.
          if (x && tries >= pressAt) { pressed = true; pressAt = tries + 4; x.click(); }
          tries += 1;
          if (tries === 120) { settled = true; report('stuck'); }
        } else {
          // A window made smaller later is the user's doing. For 2 s, because on
          // its way into fullscreen it is large before the page is told why.
          roomy += 1;
          if (roomy === 4) { settled = true; report(''); }
        }
      }, 500);
    });
  })();
`;

// The id of the video a YouTube page's own player has and is not done with, else
// ''. Asked before a new broadcast is loaded into a cell (refreshStreamTab in
// multi-lurk.js). main/youtube-player.js asks pop-outs with the same script, and
// a test holds the two together.
export const playingVideoScript = `
  (function() {
    // The miniplayer goes on playing while the page shows something else.
    if (!/^\\/(watch$|live\\/|(@|c\\/|channel\\/|user\\/)[^/]+\\/live\\/?$)/.test(location.pathname)) return '';
    const player = document.getElementById('movie_player');
    const video = player && player.querySelector('video');
    // Nothing loaded: a countdown to the broadcast, an error, or a page that
    // came up in the tray and never fetches the stream.
    if (!video || video.readyState < 1 || video.ended) return '';
    if (typeof player.getVideoData !== 'function' || player.getPlayerState() === 0) return '';
    const data = player.getVideoData();
    return (data && data.video_id) || '';
  })();
`;

// Starts a player Chromium refused to start because it is muted and out of
// sight. Only ever run while the app itself silences the cell.
export const startPlaybackScript = `
  (function() {
    const v = document.querySelector('#video-player, [data-a-target="video-player"] video, #movie_player video') || document.querySelector('video');
    if (!v || !v.paused) return;
    v.muted = false;
    const started = v.play();
    if (started) started.catch(function() {});
  })();
`;

// Clicks the channel-points chest if one is waiting and evaluates to true when
// it did, so the poller can log the claim itself (the guest console never
// reached the activity log). Only ever the chest's own button: a selector list
// returns the first match in document order, and the generic secondary-button
// class it used to include clicked whatever button came first on the page.
// The class hook is locale-independent; the aria-label fallback is English
// only, so it is restricted to buttons.
export function autoClaimPointsScript() {
  return `
    (function() {
      try {
        const scope = document.querySelector('.community-points-summary, [data-test-selector="community-points-summary"]') || document;
        const icon = scope.querySelector('.claimable-bonus__icon');
        const btn = (icon && icon.closest('button')) || scope.querySelector('button[aria-label="Claim Bonus"]');
        if (btn && !btn.disabled) {
          btn.click();
          return true;
        }
      } catch(e) {}
      return false;
    })();
  `;
}
