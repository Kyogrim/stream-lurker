// Whether an open cell's minutes count, going by what its player is doing.
// Tested in test/main-playback-credit.test.js.
//
// Why: scans only say the channel is live (see stream-liveness.js). A cell
// sitting on an error screen, on Twitch's login page or behind an age prompt
// went on earning a minute per minute for as long as the channel was up, and
// the history, leaderboard and streaks counted hours nobody was playing.
//
// A popped-out stream has two copies, the cell in the grid and its window, and
// the platform counts the viewer for either: it earns while one of them plays.
//
// Losing real minutes is the worse mistake, so credit stops only on evidence:
// the dashboard has to have reported a dead player without a break for three
// minutes, and the last report has to be recent. No report, an old one or a
// state that proves nothing all credit. The first three minutes stay credited.

// What the dashboard can report (PLAYBACK_STATES in src/playback-watch.js; the
// test keeps the two lists equal).
const PLAYBACK_STATES = ['starting', 'login', 'playing', 'prompt', 'error', 'blocked', 'user-paused', 'held', 'stalled', 'ended'];
const NOT_PLAYING = new Set(['login', 'error', 'stalled', 'prompt']);
const PAUSE_AFTER_MS = 3 * 60 * 1000;
// Reports come every 13 s; a copy that stopped sending them says nothing.
const FRESH_MS = 90 * 1000;

function createPlaybackCredit() {
  // key -> { paused, copies: Map(copy -> { state, since, at }) }
  // since: when the current unbroken run of not-playing reports began.
  const entries = new Map();

  return {
    // One round of reports: [{ key, state }], from the dashboard about its cells
    // or, as the 'popout' copy, from popout-watch.js. Only for streams that are
    // open, and only states from the list. Returns the ones taken.
    report(reports, now, isOpen, copy = 'cell') {
      const taken = [];
      for (const r of Array.isArray(reports) ? reports : []) {
        if (!r || typeof r.key !== 'string' || !PLAYBACK_STATES.includes(r.state) || !isOpen(r.key)) continue;
        const entry = entries.get(r.key) || { paused: false, copies: new Map() };
        const e = entry.copies.get(copy);
        const unbroken = e && e.since !== null && now - e.at <= FRESH_MS;
        const since = NOT_PLAYING.has(r.state) ? (unbroken ? e.since : now) : null;
        entry.copies.set(copy, { state: r.state, since, at: now });
        entries.set(r.key, entry);
        taken.push({ key: r.key, state: r.state });
      }
      return taken;
    },

    // Whether this minute of an open cell counts. `transition` is 'paused' or
    // 'resumed' on the minute the answer changes, for the log.
    credit(key, now) {
      const entry = entries.get(key);
      if (!entry) return { credit: true, transition: null, state: undefined };
      const copies = [...entry.copies.values()];
      const fresh = copies.filter(e => now - e.at <= FRESH_MS);
      const alive = fresh.find(e => e.since === null || now - e.since < PAUSE_AFTER_MS);
      const credit = !fresh.length || !!alive;
      let transition = null;
      if (!credit && !entry.paused) transition = 'paused';
      else if (credit && entry.paused) transition = 'resumed';
      entry.paused = !credit;
      return { credit, transition, state: (alive || fresh[0] || copies[0] || {}).state };
    },

    // The stream was closed, or (with `copy`) only that copy of it.
    forget(key, copy) {
      if (copy === undefined) entries.delete(key);
      else entries.get(key)?.copies.delete(copy);
    },
  };
}

module.exports = { PLAYBACK_STATES, NOT_PLAYING, PAUSE_AFTER_MS, FRESH_MS, createPlaybackCredit };
