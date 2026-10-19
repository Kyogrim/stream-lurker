// Gate tests for main/tv-link.js (contract C2): the TV code, the live list a
// TV receives, the wrong-code guard, the hardened server, the on/off
// controller, and how main.js wires them. The handler runs on real sockets,
// driven by raw HTTP the way Kyogrim TV calls it; other devices are faked
// with 127.0.0.x source addresses. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  TV_LINK_HOST, TV_LINK_PORTS, TV_CODE_ALPHABET, TV_CODE_LENGTH, GLOBAL_FAILURES_PER_WINDOW,
  newTvLinkCode, normalizeTvLinkCode, formatTvLinkCode, isAllowedTvHost, addressKey, createTvLinkGuard,
  toLiveItem, buildLivePayload, lanAddresses, createTvLinkHandler, createTvLinkServer, createTvLinkController,
} = require('../main/tv-link');
const { EXPORT_OMIT_KEYS, IMPORT_KEYS, RENDERER_KEYS } = require('../main/config-boundary');

const CODE = 'ABCD2345';

const LIVE_TWITCH = { platform: 'twitch', username: 'Kai_Cenat', isLive: true, title: 'IRL', viewerCount: 12000.7, category: 'Just Chatting', liveSince: '2026-10-18T18:00:00Z' };
const LIVE_YOUTUBE = { platform: 'youtube', username: 'lofigirl', isLive: true, title: 'beats', viewerCount: 900, category: 'YouTube Live', liveSince: 'not a date', sessionId: 'jfKfPfyJRdk' };
const LIVE_KICK = { platform: 'kick', username: 'adin', isLive: true, title: 'k', viewerCount: -5, category: 'IRL', liveSince: '' };
const OFFLINE = { platform: 'twitch', username: 'sleepy', isLive: false, title: '', viewerCount: 0, category: '', liveSince: '' };

// A TV link on an ephemeral 127.0.0.1 port. request() can pose as another
// device on the network with `from: '127.0.0.x'`.
async function startTvLink(overrides = {}) {
  let port = 0;
  const logs = [];
  const live = overrides.live || { results: [LIVE_TWITCH, OFFLINE], order: [], scannedAt: Date.parse('2026-10-18T20:00:00Z') };
  const guard = overrides.guard || createTvLinkGuard();
  const handler = createTvLinkHandler({
    getPort: () => port,
    getCode: () => ('code' in overrides ? overrides.code : CODE),
    getLive: () => live,
    guard,
    log: (t) => logs.push(t),
    now: overrides.now,
  });
  const server = createTvLinkServer(handler, overrides.server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;

  const request = (p, { method = 'GET', headers = {}, from } = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: p, method, agent: false, localAddress: from,
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: body ? JSON.parse(body) : null }));
    });
    req.on('error', reject);
    req.end();
  });
  const close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return { request, close, logs, guard, server, get port() { return port; } };
}

const withCode = (code = CODE) => ({ 'X-Pairing-Code': code });

// ── The code ────────────────────────────────────────────────────────────────

test('new codes are 8 symbols from the remote-friendly alphabet, and vary', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const code = newTvLinkCode(crypto.randomBytes);
    assert.equal(code.length, TV_CODE_LENGTH);
    for (const ch of code) assert.ok(TV_CODE_ALPHABET.includes(ch), `${ch} not in alphabet`);
    seen.add(code);
  }
  assert.equal(seen.size, 200);
  assert.ok(!/[01ILO]/.test(TV_CODE_ALPHABET), 'look-alike characters stay out');
});

test('code generation skips bytes that would bias the alphabet', () => {
  // 248..255 are past the last full multiple of 31: never used.
  let calls = 0;
  const randomBytes = (n) => Buffer.from(new Array(n).fill(++calls === 1 ? 250 : 0));
  assert.equal(newTvLinkCode(randomBytes), TV_CODE_ALPHABET[0].repeat(TV_CODE_LENGTH));
  assert.equal(calls, 2);
});

test('normalize accepts what a person types and rejects anything else', () => {
  assert.equal(normalizeTvLinkCode('abcd-2345'), CODE);
  assert.equal(normalizeTvLinkCode(' ABCD 2345 '), CODE);
  assert.equal(normalizeTvLinkCode('ABCD234'), null);
  assert.equal(normalizeTvLinkCode('ABCD23450'), null);
  assert.equal(normalizeTvLinkCode('ABCD1345'), null);      // 1 is not in the alphabet
  assert.equal(normalizeTvLinkCode(12345678), null);
  assert.equal(formatTvLinkCode(CODE), 'ABCD-2345');
});

test('the TV code never leaves in a backup, and no backup or renderer can set the link', () => {
  assert.ok(EXPORT_OMIT_KEYS.includes('tvLinkCode'));
  for (const key of ['tvLinkCode', 'tvLinkEnabled']) {
    assert.ok(!IMPORT_KEYS.includes(key), `${key} must not be importable`);
    assert.ok(!RENDERER_KEYS.includes(key), `${key} must not be writable through saveConfig`);
  }
});

// ── The live list ───────────────────────────────────────────────────────────

test('toLiveItem builds every URL from a fixed host', () => {
  assert.deepEqual(toLiveItem(LIVE_TWITCH), {
    platform: 'twitch', username: 'Kai_Cenat', title: 'IRL', category: 'Just Chatting', viewers: 12000,
    liveSince: '2026-10-18T18:00:00.000Z', url: 'https://www.twitch.tv/Kai_Cenat',
    thumbnailUrl: 'https://static-cdn.jtvnw.net/previews-ttv/live_user_kai_cenat-640x360.jpg', videoId: '',
  });
  const y = toLiveItem(LIVE_YOUTUBE);
  assert.equal(y.url, 'https://www.youtube.com/watch?v=jfKfPfyJRdk');
  assert.equal(y.thumbnailUrl, 'https://i.ytimg.com/vi/jfKfPfyJRdk/mqdefault.jpg');
  assert.equal(y.liveSince, '');
  const k = toLiveItem(LIVE_KICK);
  assert.equal(k.url, 'https://kick.com/adin');
  assert.equal(k.viewers, 0);
  assert.equal(k.thumbnailUrl, '');
  assert.equal(toLiveItem({ ...LIVE_YOUTUBE, sessionId: '' }).url, 'https://www.youtube.com/@lofigirl/live');
});

test('toLiveItem drops names a platform would never issue, so none reach a URL', () => {
  for (const username of ['x/../../evil?a=b', 'a b', 'javascript:alert(1)', '//evil.com', 'a%2Fb', 'a#b', 'a\\b']) {
    assert.equal(toLiveItem({ ...LIVE_TWITCH, username }), null, `twitch ${username}`);
    assert.equal(toLiveItem({ ...LIVE_KICK, username }), null, `kick ${username}`);
    assert.equal(toLiveItem({ ...LIVE_YOUTUBE, username, sessionId: '' }), null, `youtube ${username}`);
  }
  for (const username of ['..', '.', '@..']) {
    assert.equal(toLiveItem({ ...LIVE_TWITCH, username }), null, `twitch ${username}`);
    assert.equal(toLiveItem({ ...LIVE_KICK, username }), null, `kick ${username}`);
  }
  // A dot-only YouTube handle is one the app accepts; behind its @ it stays a
  // plain segment and the URL keeps YouTube's host and path.
  for (const username of ['..', '.', '@..', '...']) {
    const url = new URL(toLiveItem({ ...LIVE_YOUTUBE, username, sessionId: '' }).url);
    assert.equal(url.host, 'www.youtube.com');
    assert.match(url.pathname, /^\/@\.+\/live$/);
  }
  assert.equal(toLiveItem({ ...LIVE_TWITCH, username: 'a'.repeat(26) }), null);
  assert.equal(toLiveItem({ ...LIVE_KICK, username: 'k'.repeat(101) }), null);
  const yt = toLiveItem({ ...LIVE_YOUTUBE, sessionId: 'abc"><script>' });
  assert.equal(yt.videoId, '');
  assert.equal(yt.thumbnailUrl, '');
});

test('toLiveItem keeps every name the app lets a user add (config-boundary.js rules)', () => {
  const { channelNameProblem } = require('../main/config-boundary');
  const names = {
    youtube: ['@ホロライブ', '@한국어채널', 'josé', '@name·x', 'Lofi.Girl_-1', 'n'.repeat(100), '...', '_', '-', '·', '@___'],
    kick: ['k'.repeat(41), 'k'.repeat(100), 'some-name_1'],
    twitch: ['kai_cenat', 'A1'],
  };
  const base = { twitch: LIVE_TWITCH, kick: LIVE_KICK, youtube: { ...LIVE_YOUTUBE, sessionId: '' } };
  for (const [platform, list] of Object.entries(names)) {
    for (const username of list) {
      assert.equal(channelNameProblem(platform, username), null, `the app accepts ${platform} ${username}`);
      assert.ok(toLiveItem({ ...base[platform], username }), `the TV gets ${platform} ${username}`);
    }
  }
  assert.equal(toLiveItem({ ...base.youtube, username: '@ホロライブ' }).url,
    `https://www.youtube.com/@${encodeURIComponent('ホロライブ')}/live`);
});

test('toLiveItem drops offline, unknown-platform and nameless results', () => {
  assert.equal(toLiveItem(OFFLINE), null);
  assert.equal(toLiveItem({ ...LIVE_TWITCH, platform: 'rumble' }), null);
  assert.equal(toLiveItem({ ...LIVE_TWITCH, username: '   ' }), null);
  assert.equal(toLiveItem(null), null);
  assert.equal(toLiveItem({ ...LIVE_TWITCH, isLive: 'yes' }), null);
});

test('buildLivePayload orders by the monitored list, then scan order', () => {
  const p = buildLivePayload({
    results: [LIVE_KICK, OFFLINE, LIVE_TWITCH, LIVE_YOUTUBE],
    order: ['youtube:lofigirl', 'TWITCH:kai_cenat'],
    scannedAt: Date.parse('2026-10-18T20:00:00Z'),
  });
  assert.equal(p.app, 'stream-lurker');
  assert.equal(p.api, 1);
  assert.equal(p.scannedAt, '2026-10-18T20:00:00.000Z');
  assert.deepEqual(p.live.map(i => i.username), ['lofigirl', 'Kai_Cenat', 'adin']);
  assert.deepEqual(buildLivePayload({ results: undefined }), { app: 'stream-lurker', api: 1, scannedAt: null, live: [] });
});

test('lanAddresses: home network, then Tailscale, then host-only adapters a TV cannot reach', () => {
  const list = lanAddresses({
    'vEthernet (Default Switch)': [{ address: '172.30.160.1', family: 'IPv4', internal: false }],
    Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    Tailscale: [{ address: '100.88.169.90', family: 'IPv4', internal: false }],
    Ethernet: [
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '192.168.1.101', family: 'IPv4', internal: false },
    ],
    Unplugged: [{ address: '169.254.10.2', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.20.0.1', family: 4, internal: false }],
  });
  assert.deepEqual(list.map(a => [a.address, a.kind]), [
    ['192.168.1.101', 'lan'], ['100.88.169.90', 'tailscale'], ['172.30.160.1', 'virtual'], ['172.20.0.1', 'virtual'],
  ]);
});

// ── Requests ────────────────────────────────────────────────────────────────

test('Host must be an IP literal or localhost on the bound port', () => {
  assert.ok(isAllowedTvHost('192.168.1.101:47110', 47110));
  assert.ok(isAllowedTvHost('localhost:47110', 47110));
  assert.ok(isAllowedTvHost('[fe80::1]:47110', 47110));
  assert.ok(!isAllowedTvHost('[:::::]:47110', 47110), 'only a real IPv6 literal');
  assert.ok(!isAllowedTvHost('evil.example:47110', 47110), 'DNS rebinding arrives under a hostname');
  assert.ok(!isAllowedTvHost('localhost.:47110', 47110));
  assert.ok(!isAllowedTvHost('192.168.1.101:80', 47110));
  assert.ok(!isAllowedTvHost('999.1.1.1:47110', 47110));
  assert.ok(!isAllowedTvHost('192.168.1.101', 47110));
  assert.ok(!isAllowedTvHost(undefined, 47110));
  assert.equal(addressKey('::ffff:192.168.1.50'), '192.168.1.50');
});

test('ping answers without a code and says nothing else', async (t) => {
  const s = await startTvLink();
  t.after(s.close);
  const r = await s.request('/tv/v1/ping');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { app: 'stream-lurker', api: 1 });
  assert.equal(r.headers['access-control-allow-origin'], undefined);
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('live needs the code; with it, only live streams come back', async (t) => {
  const s = await startTvLink();
  t.after(s.close);
  assert.equal((await s.request('/tv/v1/live', { headers: withCode('ZZZZ9999') })).status, 403);
  const ok = await s.request('/tv/v1/live', { headers: withCode('abcd-2345') });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.scannedAt, '2026-10-18T20:00:00.000Z');
  assert.deepEqual(ok.json.live.map(i => i.username), ['Kai_Cenat']);
});

test('no code minted yet: nothing matches, not even an empty header', async (t) => {
  const s = await startTvLink({ code: '' });
  t.after(s.close);
  assert.equal((await s.request('/tv/v1/live', { headers: withCode('') })).status, 403);
  assert.equal((await s.request('/tv/v1/live', { headers: withCode(CODE) })).status, 403);
});

test('refused before the code: a hostname, any Origin, browser fetch metadata, other methods and paths', async (t) => {
  const s = await startTvLink();
  t.after(s.close);
  const code = withCode();
  assert.equal((await s.request('/tv/v1/live', { headers: { ...code, Host: `rebind.example:${s.port}` } })).status, 403);
  assert.equal((await s.request('/tv/v1/live', { headers: { ...code, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await s.request('/tv/v1/live', { headers: { ...code, Origin: 'null' } })).status, 403);
  assert.equal((await s.request('/tv/v1/live', { headers: { ...code, 'Sec-Fetch-Mode': 'no-cors' } })).status, 403);
  const post = await s.request('/tv/v1/live', { method: 'POST', headers: code });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET');
  assert.equal((await s.request('/import', { headers: code })).status, 404);
  assert.equal((await s.request('/tv/v1/live/../ping', { headers: code })).status, 200, 'URL is normalized before routing');
});

test('requests with no code, or from a browser, are never counted against the device', async (t) => {
  // A web page in the TV's own browser can send codeless GETs (<img>) all day:
  // they must not lock the TV out.
  const s = await startTvLink();
  t.after(s.close);
  // 8 rounds of 2: under the 20-connects-in-10-s limit, which is not what is tested here.
  for (let i = 0; i < 8; i++) {
    assert.equal((await s.request('/tv/v1/live', { from: '127.0.0.9' })).status, 401);
    assert.equal((await s.request('/tv/v1/live', { from: '127.0.0.9', headers: { ...withCode('ZZZZ9999'), 'Sec-Fetch-Dest': 'image' } })).status, 403);
  }
  assert.equal((await s.request('/tv/v1/live', { from: '127.0.0.9', headers: withCode() })).status, 200);
  assert.equal(s.guard.trackedAddresses(), 0);
});

test('5 wrong codes lock that address out, with Retry-After, even for the right code', async (t) => {
  const s = await startTvLink();
  t.after(s.close);
  for (let i = 0; i < 5; i++) {
    assert.equal((await s.request('/tv/v1/live', { headers: withCode('ZZZZ9999') })).status, 403);
  }
  const locked = await s.request('/tv/v1/live', { headers: withCode() });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers['retry-after']) > 0);
  // ping is never locked: a TV can still find the PC to say "wrong code".
  assert.equal((await s.request('/tv/v1/ping')).status, 200);
});

test('many addresses cannot reset the count: past the global allowance only paired TVs get in', async (t) => {
  const s = await startTvLink();
  t.after(s.close);
  // The real TV pairs first.
  assert.equal((await s.request('/tv/v1/live', { from: '127.0.0.2', headers: withCode() })).status, 200);

  const statuses = [];
  for (let i = 0; i < 70; i++) {
    const r = await s.request('/tv/v1/live', { from: `127.0.0.${10 + i}`, headers: withCode('ZZZZ9999') });
    statuses.push(r.status);
  }
  assert.equal(statuses.filter(x => x === 403).length, GLOBAL_FAILURES_PER_WINDOW, 'only the allowance is ever compared');
  assert.ok(statuses.slice(GLOBAL_FAILURES_PER_WINDOW).every(x => x === 429));
  // A new device, even with the right code, waits out the window...
  assert.equal((await s.request('/tv/v1/live', { from: '127.0.0.200', headers: withCode() })).status, 429);
  // ...but the paired TV is never caught by someone else's guessing.
  assert.equal((await s.request('/tv/v1/live', { from: '127.0.0.2', headers: withCode() })).status, 200);
  // And the log says so a bounded number of times, not once per guess.
  assert.ok(s.logs.length <= 3, `log lines: ${s.logs.length}`);
});

test('the global allowance is a sliding window: no burst gets twice 20 across a boundary', () => {
  let now = 0;
  const g = createTvLinkGuard({ now: () => now });
  now = 59_950;
  let compared = 0;
  for (let i = 0; i < 40; i++) {
    now += 5;   // 40 guesses in 200 ms, straddling 60 s
    if (g.check(`10.1.0.${i}`).ok) { compared++; g.fail(`10.1.0.${i}`); }
  }
  assert.equal(compared, GLOBAL_FAILURES_PER_WINDOW);
  // A minute after the burst it opens again, for another 20 at most.
  now += 60_000;
  assert.equal(g.check('10.1.1.1').ok, true);
});

test('paired TVs are persisted, refreshed at most daily, restored with an expiry, and pass the cap', () => {
  let now = 1_000_000_000_000;
  const saved = [];
  const g = createTvLinkGuard({ now: () => now, onTrustedChange: (list) => saved.push(list) });
  g.succeed('192.168.1.50');
  assert.deepEqual(saved, [[{ address: '192.168.1.50', at: now }]]);
  now += 60_000;
  g.succeed('192.168.1.50');
  assert.equal(saved.length, 1, 'a TV polling every minute is not a config write every minute');
  now += 24 * 3600_000;
  g.succeed('192.168.1.50');
  assert.equal(saved.length, 2, 'refreshed once a day');

  // After a restart: restored, so a guesser burning the allowance cannot keep it out.
  const h = createTvLinkGuard({ now: () => now });
  h.restoreTrusted([
    ...saved[1],
    { address: '192.168.1.60', at: now - 31 * 24 * 3600_000 },   // expired
    { address: 'not an address!', at: now },                      // junk
    { address: '192.168.1.70', at: NaN },
    null,
  ]);
  assert.deepEqual(h.trustedList().map(e => e.address), ['192.168.1.50']);
  for (let i = 0; i < GLOBAL_FAILURES_PER_WINDOW; i++) h.fail(`10.2.0.${i}`);
  assert.equal(h.check('10.2.9.9').ok, false);
  assert.equal(h.check('192.168.1.50').ok, true);
  assert.equal(h.check('::ffff:192.168.1.50').ok, true, 'same device on a dual-stack socket');
  h.reset();
  assert.deepEqual(h.trustedList(), [], 'New Code forgets every paired TV');
});

test('cycling addresses with the code cannot push the TV out or force a save per request', () => {
  let now = 1_000_000_000_000;
  let saves = 0;
  const g = createTvLinkGuard({ now: () => now, onTrustedChange: () => { saves++; } });
  g.succeed('192.168.1.50');                    // the real TV
  for (let i = 0; i < 7; i++) g.succeed(`192.168.1.${100 + i}`);
  assert.equal(saves, 8);
  // Full of pairings used today: newcomers are served but not added, and nothing is saved.
  for (let i = 0; i < 500; i++) { now += 10; g.succeed(`10.9.${i >> 8}.${i & 255}`); g.succeed('192.168.1.50'); }
  assert.equal(saves, 8);
  assert.ok(g.trustedList().some(e => e.address === '192.168.1.50'), 'the TV keeps its pairing');
  // A pairing unused for a day does make room.
  now += 24 * 3600_000;
  g.succeed('192.168.1.50');
  g.succeed('192.168.1.200');
  assert.ok(g.trustedList().some(e => e.address === '192.168.1.200'));
});

test('a pairing expires while the app keeps running, not only across a restart', () => {
  let now = 1_000_000_000_000;
  const g = createTvLinkGuard({ now: () => now });
  g.succeed('192.168.1.50');
  now += 31 * 24 * 3600_000;
  for (let i = 0; i < GLOBAL_FAILURES_PER_WINDOW; i++) g.fail(`10.3.0.${i}`);
  assert.equal(g.check('192.168.1.50').ok, false, 'an address unseen for 31 days is a stranger again');
});

test('a guesser pacing itself at the cap gets at most a couple of log lines a minute', async (t) => {
  let now = 0;
  const guard = createTvLinkGuard({ now: () => now });
  const s = await startTvLink({ guard, now: () => now });
  t.after(s.close);
  const minutes = 20;
  for (let elapsed = 0; elapsed < minutes * 60_000; elapsed += 2_900) {
    now = elapsed;
    await s.request('/tv/v1/live', { from: `127.0.3.${(elapsed / 2_900) % 200 + 1}`, headers: withCode('ZZZZ9999') });
  }
  assert.ok(s.logs.length <= minutes * 2 + 2, `${s.logs.length} log lines in ${minutes} minutes`);
});

test('the guard forgets quiet offenders and never grows past its cap', () => {
  let now = 0;
  const g = createTvLinkGuard({ maxAddresses: 3, globalMax: 1000, now: () => now });
  for (let i = 0; i < 3; i++) g.fail(`10.0.0.${i}`);
  assert.equal(g.trackedAddresses(), 3);
  assert.deepEqual(g.check('10.0.0.99'), { ok: false, retryAfterMs: 60000, reason: 'busy' }, 'full of recent offenders: newcomers wait');
  now += 60000;
  assert.equal(g.check('10.0.0.99').ok, true, 'a minute later the quiet ones are gone');
  g.fail('10.0.0.99');
  assert.ok(g.trackedAddresses() <= 3);
  // A lapsed count starts over instead of locking on an old streak.
  const h = createTvLinkGuard({ now: () => now });
  for (let i = 0; i < 4; i++) h.fail('10.0.0.5');
  now += 61000;
  assert.equal(h.fail('10.0.0.5').lockedNow, false);
});

test('one device cannot hold the connections a TV needs', async (t) => {
  // headersTimeoutMs below maxSocketMs on purpose: the combination in which
  // Node 24 never fired socket.setTimeout, which left idle sockets open forever.
  const s = await startTvLink({ server: { maxPerAddress: 4, headersTimeoutMs: 300, checkIntervalMs: 100, maxSocketMs: 400 } });
  t.after(s.close);
  // Four idle sockets from one address are its limit; a fifth is dropped at once.
  const started = Date.now();
  const held = [];
  for (let i = 0; i < 5; i++) {
    const sock = net.connect({ host: '127.0.0.1', port: s.port, localAddress: '127.0.0.50' });
    sock.on('error', () => {});
    // Listening from the start: a socket can close before a later await gets to it.
    const closedAt = new Promise((r) => sock.once('close', () => r(Date.now() - started)));
    held.push({ sock, closedAt });
    await Promise.race([new Promise((r) => sock.once('connect', r)), closedAt]);
  }
  t.after(() => held.forEach(x => x.sock.destroy()));
  const fifth = await held[4].closedAt;
  assert.ok(fifth < 300, `fifth socket dropped after ${fifth} ms`);
  // While that address is full, it gets nothing more...
  await assert.rejects(s.request('/tv/v1/ping', { from: '127.0.0.50' }));
  // ...and the TV, from its own address, is served.
  assert.equal((await s.request('/tv/v1/live', { from: '127.0.0.2', headers: withCode() })).status, 200);
  // The held slots are freed soon, not after Node's default 30 s, so the same
  // device is served again. (Measured on the server's side: over Windows
  // loopback the idle client is not always told its socket was closed.)
  await new Promise((r) => setTimeout(r, 700));
  assert.equal((await s.request('/tv/v1/ping', { from: '127.0.0.50' })).status, 200);
});

test('many devices filling every slot cannot keep the TV out: the longest-held unpaired socket gives way', async (t) => {
  const s = await startTvLink({ server: { maxConnections: 64, maxPerAddress: 4 } });
  t.after(s.close);
  // 20 devices, 4 sockets each, more than the 64 slots.
  const held = [];
  for (let a = 0; a < 20; a++) {
    for (let i = 0; i < 4; i++) {
      const sock = net.connect({ host: '127.0.0.1', port: s.port, localAddress: `127.0.1.${a + 1}` });
      sock.on('error', () => {});
      held.push(new Promise((r) => { sock.once('connect', r); sock.once('close', r); }));
      t.after(() => sock.destroy());
    }
  }
  await Promise.all(held);
  // The TV, from its own address, is served every time.
  for (let i = 0; i < 10; i++) {
    assert.equal((await s.request('/tv/v1/live', { from: '127.0.0.2', headers: withCode() })).status, 200);
  }
});

test('an address reconnecting faster than any TV would is refused outright', async (t) => {
  const s = await startTvLink({ server: { maxConnectsPerWindow: 20, rateWindowMs: 10_000 } });
  t.after(s.close);
  const results = [];
  for (let i = 0; i < 25; i++) {
    results.push(s.request('/tv/v1/ping', { from: '127.0.0.60' }).then(r => r.status, () => 'refused'));
  }
  const statuses = await Promise.all(results);
  assert.equal(statuses.filter(x => x === 200).length <= 20, true);
  assert.ok(statuses.includes('refused'));
  // Everyone else is unaffected.
  assert.equal((await s.request('/tv/v1/ping', { from: '127.0.0.2' })).status, 200);
});

test('100 addresses churning connections never evict the TV before its request', async (t) => {
  const s = await startTvLink({ server: { maxConnections: 64, maxPerAddress: 4 } });
  t.after(s.close);
  let stop = false;
  const sockets = [];
  t.after(() => { stop = true; sockets.forEach(x => x.destroy()); });
  // Each address connects every ~0.5 s (under the reconnect limit); together
  // that is ~200 connections a second against 64 slots.
  const churn = (async () => {
    let n = 0;
    while (!stop) {
      const sock = net.connect({ host: '127.0.0.1', port: s.port, localAddress: `127.0.4.${(n++ % 100) + 1}` });
      sock.on('error', () => {});
      sockets.push(sock);
      if (sockets.length > 400) sockets.shift().destroy();
      await new Promise((r) => setTimeout(r, 5));
    }
  })();
  await new Promise((r) => setTimeout(r, 600));   // let it fill every slot
  for (let i = 0; i < 10; i++) {
    assert.equal((await s.request('/tv/v1/live', { from: '127.0.0.2', headers: withCode() })).status, 200);
    await new Promise((r) => setTimeout(r, 50));
  }
  stop = true;
  await churn;
});

test('a paired TV is never the one evicted, however slowly it sends its request', async (t) => {
  const PAIRED = '127.0.0.2';
  const s = await startTvLink({ server: { maxConnections: 16, maxPerAddress: 4, isProtected: (a) => a === PAIRED } });
  t.after(s.close);
  // Watch the paired TV's sockets from the server's side.
  const pairedClosed = [];
  s.server.on('connection', (sock) => {
    if (sock.remoteAddress === PAIRED) sock.once('close', () => pairedClosed.push(Date.now()));
  });
  const opened = [];
  const connect = (from) => new Promise((r) => {
    const sock = net.connect({ host: '127.0.0.1', port: s.port, localAddress: from });
    sock.on('error', () => {});
    opened.push(sock);
    sock.once('connect', r);
    sock.once('close', r);
  });
  // The TV connects first (so its sockets are the oldest) and then just sits there.
  for (let i = 0; i < 2; i++) await connect(PAIRED);
  // Then strangers fill every remaining slot and keep arriving.
  for (let i = 0; i < 40; i++) await connect(`127.0.6.${(i % 13) + 1}`);
  t.after(() => opened.forEach(x => x.destroy()));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(pairedClosed.length, 0, 'every eviction fell on an unpaired socket');
});

test('the guard says which pairings are new (write now) and which are refreshes (write later)', () => {
  let now = 1_000_000_000_000;
  const calls = [];
  const g = createTvLinkGuard({ now: () => now, onTrustedChange: (list, meta) => calls.push(meta) });
  g.succeed('192.168.1.50');
  now += 25 * 3600_000;
  g.succeed('192.168.1.50');
  assert.deepEqual(calls, [{ added: true }, { added: false }]);
  assert.equal(g.isTrusted('192.168.1.50'), true);
  assert.equal(g.isTrusted('::ffff:192.168.1.50'), true);
  assert.equal(g.isTrusted('192.168.1.51'), false);
  now += 31 * 24 * 3600_000;
  assert.equal(g.isTrusted('192.168.1.50'), false, 'expired');
});

test('a throwing live source answers 500 instead of hanging the TV', async (t) => {
  let port = 0;
  const logs = [];
  const handler = createTvLinkHandler({
    getPort: () => port, getCode: () => CODE, getLive: () => { throw new Error('boom'); },
    guard: createTvLinkGuard(), log: (l) => logs.push(l),
  });
  const server = createTvLinkServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/tv/v1/live', agent: false, headers: withCode() },
      (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(status, 500);
  assert.ok(logs.some(l => l.includes('boom')));
});

// ── The on/off controller ───────────────────────────────────────────────────

function fakeServer() {
  return { closed: false, close() { this.closed = true; }, closeAllConnections() { this.dropped = true; } };
}

function fakeController({ binds }) {
  const timers = [];
  const logs = [];
  const changes = [];
  let calls = 0;
  const controller = createTvLinkController({
    listen: () => binds[Math.min(calls++, binds.length - 1)](),
    log: (l) => logs.push(l),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: (id) => { timers[id - 1].cleared = true; },
    retryMs: 1000,
    onChange: () => changes.push(controller.state()),
  });
  return { controller, timers, logs, changes, get calls() { return calls; } };
}

test('controller: a bind that fails after switching off leaves no error, log or retry', async () => {
  let failBind;
  const f = fakeController({ binds: [() => new Promise((r) => { failBind = r; })] });
  f.controller.sync(true);
  await flush();
  f.controller.sync(false);
  failBind({ server: null, errors: [{ port: 47110, code: 'EACCES' }] });
  await flush();
  assert.deepEqual(f.controller.state(), { listening: false, port: 0, starting: false, error: '' });
  assert.equal(f.timers.length, 0);
  assert.ok(!f.logs.some(l => l.includes('Trying again')));
});

test('controller: a listen that throws is retried like a failed bind', async () => {
  const f = fakeController({ binds: [() => { throw new Error('boom'); }, () => ({ server: fakeServer(), port: 47110 })] });
  f.controller.sync(true);
  await flush();
  assert.equal(f.controller.state().error, 'boom');
  assert.equal(f.timers.length, 1);
  f.timers[0].fn();
  await flush();
  assert.equal(f.controller.state().listening, true);
});

test('controller: every change is announced, so Settings never shows a stale state', async () => {
  const f = fakeController({ binds: [() => ({ server: null, errors: [] }), () => ({ server: fakeServer(), port: 47110 })] });
  f.controller.sync(true);
  await flush();
  f.timers[0].fn();
  await flush();
  f.controller.sync(false);
  const seen = f.changes.map(c => (c.listening ? 'on' : c.error ? 'error' : c.starting ? 'starting' : 'off'));
  // The retry off the timer is announced too, so the old error does not linger.
  assert.deepEqual(seen, ['starting', 'error', 'starting', 'on', 'off']);
});

const flush = () => new Promise((r) => setImmediate(r));

test('controller: on, off, on leaves exactly one listening socket', async () => {
  const servers = [];
  const f = fakeController({ binds: [() => { const s = fakeServer(); servers.push(s); return { server: s, port: 47110 }; }] });
  f.controller.sync(true);
  await flush();
  assert.deepEqual(f.controller.state(), { listening: true, port: 47110, starting: false, error: '' });
  f.controller.sync(false);
  assert.ok(servers[0].closed && servers[0].dropped);
  f.controller.sync(true);
  f.controller.sync(true);   // a second sync while starting does not bind twice
  await flush();
  assert.equal(f.calls, 2);
  assert.equal(f.controller.state().listening, true);
});

test('controller: switched off while the bind is in flight closes what it got', async () => {
  let resolveBind;
  const s = fakeServer();
  const f = fakeController({ binds: [() => new Promise((r) => { resolveBind = r; })] });
  f.controller.sync(true);
  await flush();
  f.controller.sync(false);
  resolveBind({ server: s, port: 47110 });
  await flush();
  assert.ok(s.closed);
  assert.equal(f.controller.state().listening, false);
});

test('controller: a failed bind reports, retries, and switching off clears both', async () => {
  const f = fakeController({ binds: [() => ({ server: null, errors: [{ port: 47110, code: 'EACCES' }] }), () => ({ server: fakeServer(), port: 43110 })] });
  f.controller.sync(true);
  await flush();
  assert.match(f.controller.state().error, /47110 EACCES/);
  assert.equal(f.timers.length, 1);
  f.controller.sync(false);
  assert.equal(f.controller.state().error, '', 'no stale error after switching off');
  assert.ok(f.timers[0].cleared);
  f.controller.sync(true);
  assert.equal(f.controller.state().error, '', 'a new attempt starts clean');
  await flush();
  assert.equal(f.controller.state().port, 43110);
  // The retry path itself.
  const g = fakeController({ binds: [() => ({ server: null, errors: [] }), () => ({ server: fakeServer(), port: 47110 })] });
  g.controller.sync(true);
  await flush();
  g.timers[0].fn();
  await flush();
  assert.equal(g.controller.state().listening, true);
});

test('ports are pinned (Kyogrim TV scans this list), never the extension receiver\'s, on every interface', () => {
  assert.deepEqual(TV_LINK_PORTS, [47110, 43110, 39110]);
  const receiverPorts = [47100, 47101, 47102, 47103, 47104, 43100, 39100, 35100, 31100];
  assert.ok(TV_LINK_PORTS.every(p => !receiverPorts.includes(p)));
  assert.equal(TV_LINK_HOST, '0.0.0.0');
});

// ── main.js wiring (it cannot load outside Electron, so it is read as text) ──

test('main.js: the link only follows config.tvLinkEnabled === true, through syncTvLink', () => {
  const mainJs = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!mainJs.includes("'0.0.0.0'"), 'the LAN bind lives in tv-link.js only');
  assert.match(mainJs, /function syncTvLink\(\) \{\n  const on = config\.tvLinkEnabled === true;/);
  assert.match(mainJs, /step\('tv link', \(\) => \{ syncTvLink\(\); \}\);/);
  // Before the early return for a file that is still unreadable, so every path re-syncs.
  const retryStart = mainJs.indexOf('function retryConfigLoad');
  const retry = mainJs.slice(retryStart, mainJs.indexOf('\n}\n', retryStart));
  assert.ok(retry.indexOf('syncTvLink();') > retry.indexOf('loadConfig();'), 'after the reload');
  assert.ok(retry.indexOf('syncTvLink();') < retry.indexOf('if (configWriteLocked)'), 'before any return');
  const imp = mainJs.slice(mainJs.indexOf("ipcMain.handle('import-config'"));
  assert.ok(imp.slice(0, imp.indexOf('\n});')).includes('syncTvLink();'), 'an import re-syncs the link');
  assert.equal((mainJs.match(/tvLink\.sync\(/g) || []).length, 1, 'syncTvLink is the only caller');
  assert.ok(mainJs.includes('host: TV_LINK_HOST') && mainJs.includes('createTvLinkServer(handleTvLinkRequest,'));
  // Paired TVs: restored when the link turns on, forgotten with a new code,
  // a new pairing written at once, a refresh flushed with watch time (every
  // minute and on exit), and their sockets protected from eviction.
  assert.match(mainJs, /tvLinkGuard\.restoreTrusted\(config\.tvLinkTrusted\)/);
  // (watchTimeDirty is what persistOnExit and the minute flush write for;
  // main-lifecycle-wiring.test.js pins both.)
  assert.match(mainJs, /if \(added\) saveConfig\(\);\n\s+else watchTimeDirty = true;/);
  assert.ok(mainJs.includes('isProtected: (a) => tvLinkGuard.isTrusted(a)'));
  const rotate = mainJs.slice(mainJs.indexOf("ipcMain.handle('rotate-tv-link-code'"));
  assert.ok(rotate.slice(0, rotate.indexOf('\n});')).includes('config.tvLinkTrusted = [];'));
  // State is pushed, and the preload exposes it.
  assert.ok(mainJs.includes("webContents.send('tv-link-state', tvLinkInfo())"));
  const preloadJs = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(preloadJs.includes("safeOn('tv-link-state'"));
});

test('paired TV addresses never leave in a backup and no backup or renderer can set them', () => {
  assert.ok(EXPORT_OMIT_KEYS.includes('tvLinkTrusted'));
  assert.ok(!IMPORT_KEYS.includes('tvLinkTrusted'));
  assert.ok(!RENDERER_KEYS.includes('tvLinkTrusted'));
});
