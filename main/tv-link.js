// The TV link (contract C2): a read-only list of who is live, for Kyogrim TV
// or any other client on the home network that holds the TV code. Off until
// the user turns it on in System Settings.
//
// Unlike the extension receiver (cookie-receiver.js) this listens on every
// interface, because the TV is another device. It answers GETs only, reads no
// request body and changes nothing. Each request is checked before anything
// is sent:
//
//   Host     an IP literal or localhost, with the bound port: a DNS-rebinding
//            page reaches the server under its own hostname and is refused
//   Origin, Sec-Fetch-*   must be absent: browsers send them, a TV app never
//            does, so a web page on any device is refused before the code is
//            even looked at (and cannot spend anyone's wrong-code budget)
//   /tv/v1/ping  no code; { app, api }, so a TV can find the PC by scanning
//   /tv/v1/live  TV code in X-Pairing-Code, compared in constant time. No
//            header at all is 401 and not counted. Wrong codes: 5 in a row
//            lock that address out for 60 s, and 20 a minute in total stop
//            every address that has not shown the right code yet (a guesser
//            with many addresses gets the total, not 5 each)
//
// There is no Access-Control-Allow-Origin, so no web page can read an answer.
// It is plain HTTP, so the code crosses the LAN in the clear; that is why the
// code is separate from the extension's and unlocks nothing but this list.
// Nothing here proves the server is Stream Lurker either, so Kyogrim TV
// rebuilds every link from platform + name itself and opens nothing it is
// handed. Tested over real sockets in test/main-tv-link.test.js.

const http = require('http');
const net = require('net');
const { codesMatch } = require('./cookie-receiver');
const { CHANNEL_NAME_RULES } = require('./config-boundary');

const API_VERSION = 1;
// Every interface: the TV is another device on the network.
const TV_LINK_HOST = '0.0.0.0';
// Fallbacks thousands apart, like the receiver's: Hyper-V, WSL and Docker
// reserve ports in blocks. Kyogrim TV scans the same list.
const TV_LINK_PORTS = [47110, 43110, 39110];
const LIVE_PLATFORMS = ['twitch', 'kick', 'youtube'];
const MAX_LIVE_ITEMS = 100;
// Reservations change across reboots; the app runs for weeks.
const TV_LINK_RETRY_MS = 10 * 60 * 1000;

const LOCKOUT_AFTER_FAILURES = 5;
const LOCKOUT_MS = 60 * 1000;
const GLOBAL_FAILURES_PER_WINDOW = 20;
const MAX_TRACKED_ADDRESSES = 64;
const MAX_TRUSTED_ADDRESSES = 8;

// 31 symbols with no 0/O, 1/I/L look-alikes: typed on a TV with a remote.
// 8 of them is about 40 bits; at 20 guesses a minute that is tens of
// thousands of years on average, with nothing offline to attack.
const TV_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const TV_CODE_LENGTH = 8;

// Uniform over the alphabet: a byte is used only below the largest multiple
// of 31 (248), so no symbol comes up more often than another.
function newTvLinkCode(randomBytes) {
  const limit = 256 - (256 % TV_CODE_ALPHABET.length);
  let out = '';
  while (out.length < TV_CODE_LENGTH) {
    for (const b of randomBytes(TV_CODE_LENGTH * 2)) {
      if (b < limit && out.length < TV_CODE_LENGTH) out += TV_CODE_ALPHABET[b % TV_CODE_ALPHABET.length];
    }
  }
  return out;
}

// Accepts what a person types: any case, with dashes or spaces. Null for
// anything that is not a code, so a hand-edited config gets a new one.
function normalizeTvLinkCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.replace(/[\s-]/g, '').toUpperCase();
  if (code.length !== TV_CODE_LENGTH) return null;
  for (const ch of code) if (!TV_CODE_ALPHABET.includes(ch)) return null;
  return code;
}

// "ABCD-EFGH": two halves are easier to read off one screen onto another.
function formatTvLinkCode(code) {
  const c = typeof code === 'string' ? code : '';
  return c.length === TV_CODE_LENGTH ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

const IPV4_LITERAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isIpv4Literal(host) {
  const m = IPV4_LITERAL.exec(host);
  return !!m && m.slice(1).every(o => Number(o) <= 255);
}

// The Host header names the server the client meant. A hostname here means
// a DNS name resolved to this PC, which is how a rebinding page gets in, so
// only literals are served (plus localhost, for testing on this machine).
function isAllowedTvHost(hostHeader, port) {
  if (typeof hostHeader !== 'string' || !port) return false;
  const host = hostHeader.trim().toLowerCase();
  const suffix = `:${port}`;
  if (!host.endsWith(suffix)) return false;
  const name = host.slice(0, -suffix.length);
  if (name === 'localhost') return true;
  if (name.startsWith('[') && name.endsWith(']')) return net.isIPv6(name.slice(1, -1));
  return isIpv4Literal(name);
}

// One key per device: an IPv4 client can also appear as ::ffff:a.b.c.d on a
// dual-stack socket.
function addressKey(address) {
  const a = String(address || '');
  return a.startsWith('::ffff:') ? a.slice(7) : a;
}

// Paired TVs are remembered across restarts (config.tvLinkTrusted) for this
// long after they last showed the code, so a restart does not hand a guesser
// the chance to keep them out; their stored time is refreshed at most daily.
const TRUSTED_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const TRUSTED_REFRESH_MS = 24 * 60 * 60 * 1000;

// What is safe to keep from a stored tvLinkTrusted list (hand-edited or from
// an older build): address-looking strings with a recent finite time, newest
// last, at most `max`.
function sanitizeTrusted(list, { now = Date.now(), max = MAX_TRUSTED_ADDRESSES, maxAgeMs = TRUSTED_MAX_AGE_MS } = {}) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(e => e && typeof e.address === 'string' && /^[0-9a-f.:]{2,45}$/i.test(e.address)
      && Number.isFinite(e.at) && e.at <= now && now - e.at < maxAgeMs)
    .map(e => ({ address: addressKey(e.address), at: e.at }))
    .sort((a, b) => a.at - b.at)
    .slice(-max);
}

// Wrong-code accounting for the whole server. Per address: 5 consecutive
// wrong codes lock it for lockMs, and a quiet address's count lapses after
// lockMs. Overall: once globalMax wrong codes have arrived within any lockMs
// (a sliding window, so a burst cannot straddle a boundary and get twice the
// allowance), only addresses that have shown the right code (trusted) get
// through. Entries are only kept for recent offenders, so the table cannot be
// flushed by cycling addresses: a full table refuses newcomers instead.
// onTrustedChange(list, { added }) runs when the trusted set should be
// persisted: added for a new pairing (worth writing at once), otherwise a
// daily refresh of a known one's time (fine to write with the next save).
function createTvLinkGuard({
  maxFailures = LOCKOUT_AFTER_FAILURES, lockMs = LOCKOUT_MS, globalMax = GLOBAL_FAILURES_PER_WINDOW,
  maxAddresses = MAX_TRACKED_ADDRESSES, maxTrusted = MAX_TRUSTED_ADDRESSES, now = Date.now,
  onTrustedChange = () => {},
} = {}) {
  const offenders = new Map();   // key -> { failures, lockedUntil, lastAt }
  const trusted = new Map();     // key -> { at, savedAt }, most recent last
  let recentFailures = [];       // times of the last globalMax wrong codes

  const prune = (t) => {
    for (const [key, e] of offenders) {
      if (e.lockedUntil <= t && t - e.lastAt >= lockMs) offenders.delete(key);
    }
  };
  const recent = (t) => {
    recentFailures = recentFailures.filter(at => t - at < lockMs);
    return recentFailures;
  };
  const trustedList = () => [...trusted].map(([address, e]) => ({ address, at: e.at }));

  return {
    // { ok: true } or { ok: false, retryAfterMs, reason: 'locked' | 'busy' }.
    check(address) {
      const t = now();
      const key = addressKey(address);
      const e = offenders.get(key);
      if (e && e.lockedUntil > t) return { ok: false, retryAfterMs: e.lockedUntil - t, reason: 'locked' };
      const paired = trusted.get(key);
      // Expires in memory as it does on disk: the app runs for weeks, and a
      // DHCP lease can hand an old TV's address to another device.
      if (paired && t - paired.at < TRUSTED_MAX_AGE_MS) return { ok: true };
      const r = recent(t);
      if (r.length >= globalMax) return { ok: false, retryAfterMs: r[0] + lockMs - t, reason: 'busy' };
      if (!e && offenders.size >= maxAddresses) {
        prune(t);
        if (offenders.size >= maxAddresses) return { ok: false, retryAfterMs: lockMs, reason: 'busy' };
      }
      return { ok: true };
    },
    // { failures, lockedNow, braked } where braked: this failure used up the
    // global allowance.
    fail(address) {
      const t = now();
      const key = addressKey(address);
      const r = recent(t);
      const braked = r.length === globalMax - 1;
      r.push(t);
      if (r.length > globalMax) r.shift();
      let e = offenders.get(key);
      if (e && t - e.lastAt >= lockMs && e.lockedUntil <= t) { offenders.delete(key); e = null; }
      if (!e) {
        if (offenders.size >= maxAddresses) prune(t);
        e = { failures: 0, lockedUntil: 0, lastAt: t };
        if (offenders.size < maxAddresses) offenders.set(key, e);
      }
      e.failures++;
      e.lastAt = t;
      const lockedNow = e.failures >= maxFailures;
      const count = e.failures;
      if (lockedNow) { e.failures = 0; e.lockedUntil = t + lockMs; }
      return { failures: count, lockedNow, braked };
    },
    succeed(address) {
      const t = now();
      const key = addressKey(address);
      offenders.delete(key);
      const known = trusted.get(key);
      if (!known) {
        // Room is made only by dropping a pairing not used for a day, never
        // one in use: otherwise cycling addresses with the code pushes the
        // real TV out, and turns every request into a config write.
        if (trusted.size >= maxTrusted) {
          const [oldestKey, oldest] = trusted.entries().next().value;
          if (t - oldest.at < TRUSTED_REFRESH_MS) return;
          trusted.delete(oldestKey);
        }
        trusted.set(key, { at: t, savedAt: t });
        onTrustedChange(trustedList(), { added: true });
        return;
      }
      // Most recent last. A known TV's stored time is refreshed once a day:
      // it polls every minute, which must not mean a write every minute.
      trusted.delete(key);
      const save = t - known.savedAt >= TRUSTED_REFRESH_MS;
      trusted.set(key, { at: t, savedAt: save ? t : known.savedAt });
      if (save) onTrustedChange(trustedList(), { added: false });
    },
    // Paired and not expired: the same test check() applies.
    isTrusted(address) {
      const paired = trusted.get(addressKey(address));
      return !!paired && now() - paired.at < TRUSTED_MAX_AGE_MS;
    },
    // From config at start (or after a reload); see sanitizeTrusted.
    restoreTrusted(list) {
      trusted.clear();
      for (const e of sanitizeTrusted(list, { now: now(), max: maxTrusted })) {
        trusted.set(e.address, { at: e.at, savedAt: e.at });
      }
    },
    reset() {
      offenders.clear();
      trusted.clear();
      recentFailures = [];
    },
    trustedList,
    trackedAddresses() { return offenders.size; },
  };
}

function text(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function isoOrEmpty(value) {
  if (typeof value !== 'string' || !value) return '';
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

// Exactly the names the app lets a user add (one rule set, not a copy), so
// every monitored streamer reaches the TV. None of them can carry a / ? # or
// %, and a YouTube handle is always written after an @, so even "." or ".."
// stays a plain path segment ("/@../live").
const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

// One scan result → what a TV needs to show and open it, or null. Names are
// checked against each platform's rules and every URL is built here from a
// fixed host, so a strange name or id can only ever end up as text.
function toLiveItem(result) {
  if (!result || result.isLive !== true) return null;
  const platform = String(result.platform || '').toLowerCase();
  // Checked whole, never cut first: a cut name would be a different channel.
  // Each platform's rule below caps the length itself.
  const username = typeof result.username === 'string' ? result.username.trim() : '';
  if (!LIVE_PLATFORMS.includes(platform)) return null;
  if (!CHANNEL_NAME_RULES[platform].pattern.test(username)) return null;

  const viewers = Number(result.viewerCount);
  const item = {
    platform,
    username,
    title: text(result.title, 300),
    category: text(result.category, 100),
    viewers: Number.isFinite(viewers) && viewers > 0 ? Math.floor(viewers) : 0,
    liveSince: isoOrEmpty(result.liveSince),
    url: '',
    thumbnailUrl: '',
    videoId: '',
  };
  if (platform === 'twitch') {
    item.url = `https://www.twitch.tv/${username}`;
    item.thumbnailUrl = `https://static-cdn.jtvnw.net/previews-ttv/live_user_${username.toLowerCase()}-640x360.jpg`;
  } else if (platform === 'kick') {
    item.url = `https://kick.com/${username}`;
  } else {
    // YouTube: sessionId is the live video's id (youtube-live.js).
    const id = typeof result.sessionId === 'string' && YOUTUBE_VIDEO_ID.test(result.sessionId) ? result.sessionId : '';
    const handle = username.startsWith('@') ? username.slice(1) : username;
    item.videoId = id;
    item.url = id ? `https://www.youtube.com/watch?v=${id}` : `https://www.youtube.com/@${encodeURIComponent(handle)}/live`;
    if (id) item.thumbnailUrl = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
  }
  return item;
}

// The /tv/v1/live body. `order` is the monitored list's "platform:name" keys
// in priority order, so the TV shows streams in the order the user ranked
// them; anything not in it keeps scan order, after the ranked ones.
function buildLivePayload({ results, order = [], scannedAt = 0 }) {
  const rank = new Map();
  order.forEach((key, i) => {
    const k = String(key).toLowerCase();
    if (!rank.has(k)) rank.set(k, i);
  });
  const items = (Array.isArray(results) ? results : [])
    .map(toLiveItem)
    .filter(Boolean)
    .map((item, i) => ({ item, i, r: rank.get(`${item.platform}:${item.username.toLowerCase()}`) }))
    .sort((a, b) => {
      const ra = a.r === undefined ? Infinity : a.r;
      const rb = b.r === undefined ? Infinity : b.r;
      return ra === rb ? a.i - b.i : ra - rb;
    })
    .slice(0, MAX_LIVE_ITEMS)
    .map(x => x.item);
  return {
    app: 'stream-lurker',
    api: API_VERSION,
    scannedAt: scannedAt ? new Date(scannedAt).toISOString() : null,
    live: items,
  };
}

// Host-only adapters a TV can never reach (WSL, Hyper-V's vEthernet, Docker,
// VM software): listed last so the Settings card leads with the real one.
const VIRTUAL_ADAPTER = /vethernet|wsl|docker|hyper-v|virtualbox|vmware|vmnet|loopback/i;

// IPv4 addresses the TV could use to reach this PC, home network first, for
// the Settings card. `interfaces` is os.networkInterfaces().
function lanAddresses(interfaces) {
  const out = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    for (const a of Array.isArray(list) ? list : []) {
      const family = a && (a.family === 'IPv4' || a.family === 4);
      if (!family || a.internal || typeof a.address !== 'string') continue;
      if (a.address.startsWith('169.254.')) continue;   // no DHCP answer, not reachable
      const [o1, o2] = a.address.split('.').map(Number);
      let kind = 'other';
      if (VIRTUAL_ADAPTER.test(name)) kind = 'virtual';
      else if (o1 === 10 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168)) kind = 'lan';
      else if (o1 === 100 && o2 >= 64 && o2 <= 127) kind = 'tailscale';
      out.push({ address: a.address, name, kind });
    }
  }
  const order = { lan: 0, tailscale: 1, other: 2, virtual: 3 };
  return out.sort((x, y) => order[x.kind] - order[y.kind]);
}

// The request handler. deps:
//   getPort()        the port actually bound
//   getCode()        the current TV code, normalized ('' when none: nothing matches)
//   getLive()        { results, order, scannedAt } for buildLivePayload
//   guard            createTvLinkGuard()
//   log(text)
//   now()            for the log's rate limit
function createTvLinkHandler(deps) {
  const { getPort, getCode, getLive, guard, log = () => {}, now = Date.now } = deps;
  // At most one "refused" line a minute, plus a count of what it left out,
  // and at most one "cap reached" line a minute: a guesser pacing itself at
  // the cap must not be able to flood the log (and the dashboard's copy).
  let logWindowStart = -Infinity;
  let unlogged = 0;
  const logRefusal = (line) => {
    const t = now();
    if (t - logWindowStart < LOCKOUT_MS) { unlogged++; return; }
    const extra = unlogged ? ` (${unlogged} more refused in the minute before)` : '';
    logWindowStart = t;
    unlogged = 0;
    log(line + extra);
  };
  let brakeLoggedAt = -Infinity;
  const logBrake = (line) => {
    const t = now();
    if (t - brakeLoggedAt < LOCKOUT_MS) return;
    brakeLoggedAt = t;
    log(line);
  };

  return function handleTvLinkRequest(req, res) {
    const send = (status, obj, headers = {}) => {
      if (res.headersSent) return;
      const body = JSON.stringify(obj);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'close',
        ...headers,
      });
      res.end(body);
    };
    try {
      if (!isAllowedTvHost(req.headers.host, getPort())) return send(403, { error: 'Forbidden' });
      if (req.headers.origin !== undefined) return send(403, { error: 'Forbidden' });
      if (Object.keys(req.headers).some(h => h.startsWith('sec-fetch-'))) return send(403, { error: 'Forbidden' });

      let url;
      try { url = new URL(req.url, 'http://127.0.0.1'); } catch (e) { return send(400, { error: 'Bad request' }); }
      if (url.pathname !== '/tv/v1/ping' && url.pathname !== '/tv/v1/live') return send(404, { error: 'Not found' });
      if (req.method !== 'GET') return send(405, { error: 'Method not allowed' }, { Allow: 'GET' });

      if (url.pathname === '/tv/v1/ping') return send(200, { app: 'stream-lurker', api: API_VERSION });

      const given = req.headers['x-pairing-code'];
      if (given === undefined) return send(401, { error: 'TV code required.' });

      const address = addressKey(req.socket && req.socket.remoteAddress);
      const allowed = guard.check(address);
      if (!allowed.ok) {
        return send(429, { error: 'Too many wrong codes. Try again in a minute.' },
          { 'Retry-After': String(Math.max(1, Math.ceil(allowed.retryAfterMs / 1000))) });
      }
      // Normalized first, so "abcd-efgh" typed on a TV matches; then compared
      // in constant time like the receiver's code. A repeated header arrives
      // as one comma-joined string and simply does not match.
      const typed = typeof given === 'string' ? given : '';
      if (!codesMatch(normalizeTvLinkCode(typed) || typed, getCode())) {
        const r = guard.fail(address);
        if (r.braked) logBrake(`[TV] ${GLOBAL_FAILURES_PER_WINDOW} wrong TV codes in a minute; only TVs already paired are let in until it passes.`);
        logRefusal(`[TV] Refused a TV at ${address || 'an unknown address'}: wrong TV code.`);
        return send(403, { error: 'Wrong TV code. Use the code shown in Stream Lurker under System Settings > TV Link.' });
      }
      guard.succeed(address);
      return send(200, buildLivePayload(getLive()));
    } catch (err) {
      log(`[TV] TV link error: ${err && err.message}`);
      return send(500, { error: 'Internal error' });
    }
  };
}

// A server sized for a few TVs on a network shared with devices that may
// misbehave. Four limits:
//   - an address connecting more than maxConnectsPerWindow times in
//     rateWindowMs is refused (a TV connects about once a minute);
//   - no address holds more than maxPerAddress sockets;
//   - when maxConnections are open, a newcomer gets in by closing the socket
//     held longest by an address that has not paired (isProtected), or the
//     longest held of all if every slot is a paired TV's. A paired TV is
//     therefore never evicted, however slowly it sends its request (at most
//     8 paired addresses x maxPerAddress is under maxConnections, so another
//     victim always exists). An unpaired one, still pairing, survives too:
//     its socket lives milliseconds, so it is not the oldest while anyone
//     else holds a slot, and with every address held to the rate above a
//     whole /24 of churning devices still leaves it well over 100 ms. Node's
//     own maxConnections refuses newcomers instead, which let 16 addresses
//     keep the TV out; choosing the victim by who is busiest made a TV's own
//     pairing burst (ping, code check, fetch) look like the busiest holder;
//   - no socket lives longer than maxSocketMs, a plain timer. Node's header
//     timeout frees an idle or trickling socket after about headersTimeoutMs
//     (plus up to one checkIntervalMs), but socket.setTimeout did not fire at
//     all while a lower header timeout was set (measured on Node 24), so a
//     timer nothing else resets is the backstop. Every answer closes the
//     connection and a TV's request takes milliseconds, so it costs a real
//     client nothing.
function createTvLinkServer(handler, {
  headersTimeoutMs = 3000, requestTimeoutMs = 5000, checkIntervalMs = 1000, maxSocketMs = 10000,
  maxConnections = 64, maxPerAddress = 4, rateWindowMs = 10000, maxConnectsPerWindow = 20,
  maxRateAddresses = 4096, now = Date.now, isProtected = () => false,
} = {}) {
  const server = http.createServer({ connectionsCheckingInterval: checkIntervalMs }, handler);
  server.headersTimeout = headersTimeoutMs;
  server.requestTimeout = requestTimeoutMs;
  server.keepAliveTimeout = 1000;
  const byAddress = new Map();   // key -> how many sockets it holds
  const held = new Map();        // socket -> key, oldest first
  const connects = new Map();    // key -> recent connect times, oldest first
  const forget = (socket) => {
    const key = held.get(socket);
    if (key === undefined) return;
    held.delete(socket);
    const left = byAddress.get(key) - 1;
    if (left > 0) byAddress.set(key, left); else byAddress.delete(key);
  };
  server.on('connection', (socket) => {
    const t = now();
    const key = addressKey(socket.remoteAddress);
    const times = (connects.get(key) || []).filter(at => t - at < rateWindowMs);
    times.push(t);
    connects.delete(key);              // most recent last, so the cap drops the stalest
    connects.set(key, times.slice(-(maxConnectsPerWindow + 1)));
    if (connects.size > maxRateAddresses) connects.delete(connects.keys().next().value);
    if (times.length > maxConnectsPerWindow) { socket.destroy(); return; }

    if ((byAddress.get(key) || 0) >= maxPerAddress) { socket.destroy(); return; }
    if (held.size >= maxConnections) {
      let victim = null;
      for (const [s, k] of held) {
        if (!isProtected(k)) { victim = s; break; }
      }
      if (!victim) victim = held.keys().next().value;
      forget(victim);
      victim.destroy();
    }
    held.set(socket, key);
    byAddress.set(key, (byAddress.get(key) || 0) + 1);
    const lifetime = setTimeout(() => socket.destroy(), maxSocketMs);
    socket.once('close', () => {
      clearTimeout(lifetime);
      forget(socket);
    });
  });
  return server;
}

// On/off for the link, kept here so the state machine runs under plain Node.
// deps:
//   listen()        resolves { server, port, errors } like listenOnFirstPort
//                   over TV_LINK_PORTS on TV_LINK_HOST, or { server: null, errors }
//   log(text)
//   setTimer(fn, ms) / clearTimer(id)   for the retry after a failed bind
//   retryMs
//   onChange()      after every change state() would show, so Settings can
//                   follow a retry that succeeds ten minutes later
// sync(on) is the only way in: call it whenever config.tvLinkEnabled may have
// changed (startup, the toggle, a config reload, an import).
function createTvLinkController({
  listen, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, retryMs = TV_LINK_RETRY_MS,
  onChange = () => {},
}) {
  let wanted = false;
  let server = null;
  let port = 0;
  let starting = false;
  let error = '';
  let retry = null;

  const changed = () => { try { onChange(); } catch (e) { /* a listener must not break the switch */ } };
  const close = (s) => {
    try { s.close(); } catch (e) { /* already closed */ }
    // close() waits for open connections; a TV mid-poll must not keep the port.
    if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
  };
  // A failed attempt while still wanted: say why and try again later. One
  // that was switched off meanwhile is nobody's business any more.
  const failed = (why) => {
    if (!wanted) return;
    error = why;
    log(`[TV] Could not start the TV link: ${why} Trying again in ${Math.round(retryMs / 60000)} minutes.`);
    if (!retry) retry = setTimer(() => { retry = null; start(); }, retryMs);
  };

  const start = () => {
    if (server || starting || !wanted) return;
    starting = true;
    error = '';
    // Also for a retry off the timer: Settings must stop showing the old
    // error the moment a new attempt begins.
    changed();
    Promise.resolve()
      .then(listen)
      .then(({ server: s, port: p, errors } = {}) => {
        starting = false;
        if (!s) {
          failed(`No port could be opened (${(errors || []).map(e => `${e.port} ${e.code}`).join(', ')}).`);
          return;
        }
        // Turned off while the bind was in flight.
        if (!wanted) { close(s); return; }
        server = s;
        port = p;
        log(`[TV] Sharing who is live with TVs on this network (port ${p}).`);
      })
      .catch((err) => {
        starting = false;
        failed((err && err.message) || 'Could not start.');
      })
      .then(changed);
  };

  return {
    sync(on) {
      wanted = on === true;
      // start() announces itself; already on or starting is no change.
      if (wanted) { start(); return; }
      if (retry) { clearTimer(retry); retry = null; }
      error = '';
      if (server) {
        const s = server;
        server = null;
        port = 0;
        close(s);
        log('[TV] Stopped sharing with TVs.');
      }
      changed();
    },
    state() {
      return { listening: !!server, port, starting, error };
    },
  };
}

module.exports = {
  API_VERSION,
  TV_LINK_HOST,
  TV_LINK_PORTS,
  TV_LINK_RETRY_MS,
  TV_CODE_ALPHABET,
  TV_CODE_LENGTH,
  LOCKOUT_AFTER_FAILURES,
  GLOBAL_FAILURES_PER_WINDOW,
  newTvLinkCode,
  normalizeTvLinkCode,
  formatTvLinkCode,
  isAllowedTvHost,
  addressKey,
  sanitizeTrusted,
  createTvLinkGuard,
  toLiveItem,
  buildLivePayload,
  lanAddresses,
  createTvLinkHandler,
  createTvLinkServer,
  createTvLinkController,
};
