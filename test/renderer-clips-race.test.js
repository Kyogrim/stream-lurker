// F92: a slower, older clips fetch must never paint over a newer one.
// Audit 74: a check that failed is never shown as "no clips found". Runs the
// real src/clips.js on the fake DOM from renderer-fake-dom.js with a fetch the
// test releases by hand.
// Run: node --test test/renderer-clips-race.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');
const { createDocument } = require('./renderer-fake-dom.js');

const ROOT = path.join(__dirname, '..');
const load = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const flush = () => new Promise(resolve => setImmediate(resolve));

// One document for the file: appendLogMessage caches its console element.
const doc = createDocument();
const consoleEl = doc.add('div', 'console-logs');
const grid = doc.add('div', 'trending-clips-grid');
doc.add('div', 'saved-clips-list');
const refresh = doc.add('button', 'refresh-clips-btn');
const filter = doc.add('select', 'clips-filter-select');
filter.value = 'trending';
globalThis.document = doc;
globalThis.window = { api: {} };
globalThis.localStorage = { getItem: () => null, setItem: () => {} };

const logs = () => consoleEl.children.map(c => c.textContent);
const shown = () => grid.children.map(c => c.querySelector('.clip-title')?.textContent ?? c.textContent.trim());

// Requests wait until the test answers them. Each records its login, filter
// period and signal. honourAbort makes a request reject when its signal fires,
// as the real fetch does.
let pending = [];
let honourAbort = false;
globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
  const body = JSON.parse(opts.body)[0];
  const req = {
    login: body.variables.login,
    period: /period: (\w+)/.exec(body.query)[1],
    signal: opts.signal,
    answer: (titles) => resolve({ json: async () => [{ data: { user: { clips: { edges: titles.map((title, i) => ({ node: { id: `${req.period}-${title}`, title, viewCount: 100 - i, createdAt: new Date(2026, 0, 1 + i).toISOString() } })) } } } }] }),
    respond: (response) => resolve(response),
    fail: (err) => reject(err),
  };
  if (honourAbort) opts.signal?.addEventListener('abort', () => reject(opts.signal.reason));
  pending.push(req);
});
const take = login => {
  const i = pending.findIndex(r => r.login === login);
  assert.ok(i >= 0, `no pending request for ${login}`);
  return pending.splice(i, 1)[0];
};

let state;
test.before(async () => {
  ({ state } = await load('src/state.js'));
  const clips = await load('src/clips.js');
  // The startup fetch is a 1 s timer; the tests drive every run themselves.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = () => 0;
  try { clips.initClipsManager(); } finally { globalThis.setTimeout = realSetTimeout; }
});

function reset(streamers = ['a', 'b']) {
  pending = [];
  honourAbort = false;
  consoleEl.children = [];
  filter.value = 'trending';
  state.currentConfig = { streamers: streamers.map(username => ({ platform: 'twitch', username })) };
}

// A regression here tends to leave a run awaiting a request nobody answers.
const T = { timeout: 5000 };

test('F92: a slow trending run finishing after a latest run leaves the latest clips up', T, async () => {
  reset();
  const first = refresh.dispatch('click');          // startup / refresh: trending
  const oldA = take('a');
  assert.equal(oldA.period, 'LAST_WEEK');

  filter.value = 'latest';
  const second = filter.dispatch('change');         // user switches to latest
  assert.equal(oldA.signal.aborted, true, 'the older run was aborted');
  take('a').answer(['new-a']);
  await flush();
  take('b').answer(['new-b']);
  await second;
  assert.deepEqual(shown().sort(), ['new-a', 'new-b']);

  // The old request finally answers, as if abort were ignored.
  oldA.answer(['OLD-a']);
  await first;
  await flush();
  assert.deepEqual(shown().sort(), ['new-a', 'new-b']);
  assert.deepEqual(pending.map(r => r.login), [], 'the stale run stopped before its next request');
  assert.deepEqual(logs().filter(l => /\[Clips\]/.test(l)), ['[Clips] Loaded 2 latest clips.']);
});

test('F92: aborting the older run logs nothing and paints nothing', T, async () => {
  reset();
  honourAbort = true;
  const first = refresh.dispatch('click');
  const oldA = take('a');
  filter.value = 'popular';
  const second = filter.dispatch('change');
  await first;                                      // rejected by its abort
  assert.equal(oldA.signal.aborted, true);
  take('a').answer(['p-a']);
  await flush();
  take('b').answer(['p-b']);
  await second;
  assert.deepEqual(shown(), ['p-a', 'p-b']);
  assert.deepEqual(logs(), ['[Clips] Loaded 2 popular clips.'], 'no "Failed to fetch" line per streamer');
});

test('F92: a stale run cannot overwrite the "no streamers" message', T, async () => {
  reset();
  const first = refresh.dispatch('click');
  const oldA = take('a');
  state.currentConfig = { streamers: [] };          // user removed them meanwhile
  await refresh.dispatch('click');
  assert.match(grid.textContent, /No Twitch streamers monitored/);
  oldA.answer(['OLD']);
  await first;
  await flush();
  assert.match(grid.textContent, /No Twitch streamers monitored/);
});

test('F92: a stale run cannot overwrite the newer run\'s "Fetching" or empty state', T, async () => {
  reset(['a']);
  const first = refresh.dispatch('click');
  const oldA = take('a');
  filter.value = 'latest';
  const second = refresh.dispatch('click');
  assert.match(grid.textContent, /Fetching latest clips/);
  oldA.answer(['OLD']);
  await first;
  await flush();
  assert.match(grid.textContent, /Fetching latest clips/);
  take('a').answer([]);
  await second;
  assert.match(grid.textContent, /No latest clips found/);
});

test('F92: the current run still reports its own failures, and requests carry a timeout', T, async (t) => {
  reset();
  const timeouts = [];
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { timeouts.push(ms); return realTimeout.call(AbortSignal, ms); };
  t.after(() => { AbortSignal.timeout = realTimeout; });

  const run = refresh.dispatch('click');
  const a = take('a');
  assert.ok(a.signal instanceof AbortSignal);
  assert.equal(a.signal.aborted, false);
  assert.deepEqual(timeouts, [15000], 'one hung request cannot hold the run forever');
  a.fail(new TypeError('network down'));
  await flush();
  take('b').answer(['only-b']);
  await run;
  assert.deepEqual(shown(), ['only-b']);
  assert.deepEqual(logs(), ['[Clips] Failed to fetch clips for a: network down', '[Clips] Loaded 1 trending clips; 1 of 2 streamers could not be checked.']);
});

// ── Audit 74: a failed check is not "no clips" ──────────────────────────────

const json = (status, body) => ({ ok: status < 400, status, json: async () => (typeof body === 'string' ? JSON.parse(body) : body) });
const UNREACHABLE = 'Could not reach Twitch. Check your connection and click Refresh.';
const EMPTY = 'No trending clips found for your monitored streamers.';
const noClips = [{ data: { user: { clips: { edges: [] } } } }];

// Refreshes with streamers a and b, answering each from `replies`: an Error
// rejects the request, anything else is the response.
async function refreshWith(replies) {
  reset();
  const run = refresh.dispatch('click');
  for (const login of ['a', 'b']) {
    const req = take(login);
    if (replies[login] instanceof Error) req.fail(replies[login]); else req.respond(replies[login]);
    await flush();
  }
  await run;
  return grid.textContent.trim();
}

test('audit 74: when every request fails the grid says so, whatever kind of failure it was', T, async () => {
  const failures = {
    offline: [new TypeError('Failed to fetch'), 'Failed to fetch'],
    'HTTP error with a JSON body': [json(503, [{ data: { user: null } }]), 'HTTP 503'],
    'HTTP error with an HTML body': [json(502, '<html>Bad gateway</html>'), 'HTTP 502'],
    'GraphQL refusal': [json(200, [{ errors: [{ message: 'service timeout' }], data: { user: null } }]), 'Twitch refused the query (service timeout)'],
    'not a batch answer': [json(200, { error: 'Bad Request' }), 'unexpected answer'],
  };
  for (const [kind, [reply, reason]] of Object.entries(failures)) {
    assert.equal(await refreshWith({ a: reply, b: reply }), UNREACHABLE, kind);
    assert.deepEqual(logs(), ['a', 'b'].map(l => `[Clips] Failed to fetch clips for ${l}: ${reason}`), kind);
  }
});

test('audit 74: channels that really have no clips, or no longer exist, still read as empty', T, async () => {
  assert.equal(await refreshWith({ a: json(200, noClips), b: json(200, [{ data: { user: null } }]) }), EMPTY);
  assert.deepEqual(logs(), []);
});

test('audit 74: with some failures the count is given, and clips beside an error are kept', T, async () => {
  assert.equal(await refreshWith({ a: json(200, noClips), b: json(500, {}) }), 'No trending clips found; 1 of 2 streamers could not be checked.');
  const partial = [{ errors: [{ message: 'one field failed' }], data: { user: { clips: { edges: [{ node: { id: 'c', title: 'kept', viewCount: 1 } }] } } } }];
  await refreshWith({ a: json(200, partial), b: json(200, noClips) });
  assert.deepEqual(shown(), ['kept']);
  assert.deepEqual(logs(), ['[Clips] Loaded 1 trending clips.']);
});

test('audit 74: a superseded run that fails neither writes nor counts', T, async () => {
  reset(['a']);
  const first = refresh.dispatch('click');
  const old = take('a');
  const second = refresh.dispatch('click');
  old.respond(json(503, {}));
  await first;
  assert.match(grid.textContent, /Fetching trending clips/);
  take('a').answer([]);
  await second;
  assert.equal(grid.textContent.trim(), EMPTY);
  assert.deepEqual(logs(), []);
});
