// Runs the real main.js, whole, outside Electron: its sign-in, re-sync and
// session-check code against a fake cookie jar, clock, pages and Twitch, so a
// test can play days of 30-minute re-syncs against 45-minute checks. Every
// module under main/ is loaded into the same context, so all timers and dates
// are the simulated ones. Nothing starts by itself: app.whenReady() never
// resolves here. Not a test file itself (no .test.js suffix).
//
// SL_LAB_ROOT points the lab at another checkout, to watch a test fail on the
// code it guards against.
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { Readable } = require('stream');
const { EventEmitter } = require('events');
const { createClock } = require('./main-auth-fakes');

const ROOT = process.env.SL_LAB_ROOT || path.join(__dirname, '..');
// main.js makes this folder when it saves (the saves themselves are faked), and
// a scan leaves its live-status.json there.
const PROFILE = path.join(os.tmpdir(), `sl-lab-${process.pid}`);
process.on('exit', () => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* held open */ } });
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const EPOCH = Date.UTC(2026, 11, 25);
const CODE = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';

// Stands in for every Electron object main.js touches while it loads.
function stub() {
  return new Proxy(function () {}, {
    get: (t, key) => {
      if (key === Symbol.toPrimitive) return () => '';
      if (typeof key === 'symbol' || key === 'then') return undefined;
      if (!(key in t) || key === 'name' || key === 'length') t[key] = stub();
      return t[key];
    },
    set: (t, key, value) => { t[key] = value; return true; },
    apply: () => stub(),
    construct: () => stub(),
  });
}

const hostOf = (domain) => String(domain).replace(/^\./, '').toLowerCase();

// Electron's ses.cookies, as far as main.js uses it. hang() stops answering
// writes, as after a crash of Chromium's network service, until the function it
// returns is called.
function createJar(now) {
  let jar = [];
  let hung = null;
  const matchesUrl = (c, url) => {
    const host = new URL(url).hostname;
    return hostOf(c.domain) === host || (c.domain.startsWith('.') && host.endsWith(c.domain));
  };
  const within = (c, domain) => hostOf(c.domain) === domain || hostOf(c.domain).endsWith(`.${domain}`);
  return {
    all: () => jar.map((c) => ({ ...c })),
    hang() {
      let release;
      hung = new Promise((r) => { release = r; });
      return () => { hung = null; release(); };
    },
    drop(name, domain) { jar = jar.filter((c) => !(c.name === name && within(c, domain))); },
    // domain: what a request to that host would carry, not its subdomains'
    // own cookies (measured on Electron 44.13.3).
    async get(f = {}) {
      return jar.filter((c) => (!f.name || c.name === f.name) && (!f.domain || matchesUrl(c, `https://${f.domain}`)) && (!f.url || matchesUrl(c, f.url)));
    },
    async remove(url, name) {
      jar = jar.filter((c) => !(c.name === name && hostOf(c.domain) === new URL(url).hostname));
    },
    async set(details) {
      if (hung) await hung;
      if (details.expirationDate <= now() / 1000) return;
      const { url, ...cookie } = details;
      const domain = cookie.domain || new URL(url).hostname;
      jar = jar.filter((c) => !(c.name === cookie.name && c.domain === domain));
      jar.push({ ...cookie, domain, hostOnly: !cookie.domain, session: details.expirationDate === undefined });
    },
    async flushStore() {},
  };
}

// youtube(lab), kick(lab): what the probe script finds on that page, or null
// for a page that did not load. twitch(token, lab): { status, login }.
// loadMs: how long a page takes to load (the app then settles for 6 s).
// fetch(url, init, lab): answers every request itself, for the scan and the
// calendar sync; `twitch` is then not asked.
// electron(defaults): more of the fake Electron, laid over what is there.
// modules: stand-ins for what main.js and main/ require, by the name they
// require it under. expose: names in main.js to reach as lab.main.<name>.
function createLab({
  accounts = {}, config: extra = {}, youtube = () => null, kick = () => null, twitch = () => ({ status: 200, login: 'alice' }), loadMs = 2000, fetch: answer = null,
  electron: more = () => ({}), modules = {}, expose = [],
} = {}) {
  const clock = createClock();
  const now = () => EPOCH + clock.now;
  const jar = createJar(now);
  const lab = { clock, jar, log: [], events: [], notes: [], intervals: [], pages: 0, twitchAsked: 0, loadMs, lastSync: null };

  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now()])); }
    static now() { return now(); }
  }

  class FakeWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        setUserAgent() {}, setAudioMuted() {}, isLoadingMainFrame: () => false, isDestroyed: () => this.gone,
        getURL: () => this.url,
        executeJavaScript: async () => (this.signIn ? kick(lab) : this.answer),
      });
      this.gone = false;
      this.url = '';
    }
    setMenuBarVisibility() {}
    isDestroyed() { return this.gone; }
    destroy() { this.gone = true; }
    close() { this.gone = true; this.emit('closed'); }
    async loadURL(url) {
      this.url = url;
      // The in-app sign-in window stays open and asks its page again and again.
      this.signIn = url === 'https://kick.com/login';
      if (this.signIn) return;
      lab.pages++;
      await new Promise((r) => clock.setTimeout(r, lab.loadMs));
      this.answer = (/kick\.com/.test(url) ? kick : youtube)(lab);
      if (!this.answer) throw Object.assign(new Error('ERR_FAILED'), { code: 'ERR_FAILED' });
    }
  }

  class FakeNotification {
    static isSupported() { return true; }
    constructor(options) { this.options = options; }
    on() {}
    show() { lab.notes.push({ at: clock.now, title: this.options.title }); }
  }

  const handlers = new Map();
  const session = { cookies: jar };
  const electron = Object.assign(stub(), {
    app: Object.assign(stub(), {
      requestSingleInstanceLock: () => true, getPath: () => PROFILE, whenReady: () => new Promise(() => {}),
    }),
    BrowserWindow: FakeWindow,
    Notification: FakeNotification,
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    session: { fromPartition: () => session, defaultSession: session },
    net: {
      fetch: async (url, init) => {
        if (answer) return answer(String(url), init, lab);
        lab.twitchAsked++;
        const { status, login = '' } = await twitch(init.headers.Authorization.replace('OAuth ', ''), lab);
        if (!status) throw new Error('net::ERR_INTERNET_DISCONNECTED');
        const body = JSON.stringify(status === 200 ? [{ data: { currentUser: login ? { login } : null } }] : { error: 'x', status });
        return new Response(body, { status });
      },
    },
  });
  Object.assign(electron, more(electron));

  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, clearInterval() {},
    setInterval: (fn, ms) => lab.intervals.push({ fn, ms }),
    Atomics: { wait: () => 'timed-out' }, // sleepSync: no real waiting
    Date: FakeDate, Buffer, URL, URLSearchParams, AbortController, AbortSignal, TextDecoder, TextEncoder, Response,
    process: { on() {}, platform: 'win32', env: {}, argv: [], versions: { chrome: '152.0.0.0' }, exit: (c) => { throw new Error(`exit ${c}`); } },
  });
  const loaded = new Map();
  const load = (file, tail = '') => {
    if (loaded.has(file)) return loaded.get(file).exports;
    const module = { exports: {} };
    loaded.set(file, module);
    const requireFrom = (id) => {
      if (Object.hasOwn(modules, id)) return modules[id];
      if (id === 'electron') return electron;
      if (id === 'electron-updater') return { autoUpdater: stub() };
      if (id.endsWith('/cookie-migration')) return { migrateProfileCookies: () => [] };
      if (!id.startsWith('.')) return require(id);
      const target = path.resolve(path.dirname(file), id);
      return target.endsWith('.json') ? JSON.parse(fs.readFileSync(target, 'utf8')) : load(target.endsWith('.js') ? target : `${target}.js`);
    };
    const wrapped = vm.runInContext(`(function (exports, require, module, __filename, __dirname) {${fs.readFileSync(file, 'utf8')}\n${tail}\n})`, context, { filename: file });
    wrapped(module.exports, requireFrom, module, file, path.dirname(file));
    return module.exports;
  };
  const optional = (name) => `${name}: typeof ${name} === 'function' ? ${name} : async () => {}`;
  const main = load(path.join(ROOT, 'main.js'), `module.exports = {
    get config() { return config; }, set config(v) { config = v; },
    get logs() { return logs; },
    set mainWindow(w) { mainWindow = w; }, set cookieReceiverPort(p) { cookieReceiverPort = p; },
    handleReceiverRequest, checkYouTubeSessionHealth, validateSavedSessions, get autoSync() { return extensionAutoSync; },
    ${optional('checkTwitchSessionHealth')}, ${optional('checkKickSessionHealth')},
    doScan, activeWindows, popoutWindows, dashboardHealth,
    ${expose.map((name) => `${name},`).join(' ')}
  };`);

  const contents = { send: (channel, data) => { if (channel !== 'log-message') lab.events.push({ at: clock.now, channel, ...data }); else lab.log.push(data); } };
  main.mainWindow = { isDestroyed: () => false, webContents: contents };
  main.cookieReceiverPort = 47100;
  main.config = { ...main.config, accounts: { ...accounts }, extensionPairingCode: CODE, ...extra };

  // Runs fn and moves the clock until it settles.
  lab.settle = async (promise) => {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 2000 && !done; i++) {
      await clock.flush();
      if (!done) await clock.advance(100);
    }
    return promise;
  };
  // fetch() as the extension sees it, answered by the app's own receiver.
  const fetch = async (url, init) => {
    const req = Object.assign(Readable.from(init.body ? [Buffer.from(init.body)] : []), {
      url: new URL(url).pathname + new URL(url).search,
      method: init.method,
      headers: { host: new URL(url).host, ...Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])) },
    });
    let status = 0;
    const text = await new Promise((resolve) => {
      const res = { headersSent: false, setHeader() {}, writeHead(s) { status = s; res.headersSent = true; }, end: resolve };
      main.handleReceiverRequest(req, res);
    });
    return { status, ok: status >= 200 && status < 300, json: async () => JSON.parse(text) };
  };
  lab.main = main;
  lab.fetch = fetch;
  // What the extension posts, through its own code: a click, or a re-sync.
  lab.extension = (platform, cookies, { auto = false, connector = require(path.join(ROOT, 'extension', 'connector.js')) } = {}) => {
    if (auto) lab.lastSync = clock.now;
    // timeoutMs is real time here: a test that fails with a request still open
    // must not keep the run waiting for the extension's own two minutes.
    return lab.settle(connector.postImport({ fetch, port: 47100, code: CODE, platform, cookies, auto, timeoutMs: 20000 }));
  };
  // What the dashboard calls; call() leaves the clock where it is.
  lab.call = (channel, ...args) => Promise.resolve(handlers.get(channel)(
    { sender: contents, senderFrame: { parent: null, url: 'app://bundle/index.html' } }, ...args));
  lab.invoke = (channel, ...args) => lab.settle(lab.call(channel, ...args));
  lab.expired = (platform) => lab.events.filter((e) => e.channel === 'session-expired' && e.platform === platform).length;
  lab.connects = (platform) => lab.events.filter((e) => e.channel === 'login-success' && e.platform === platform).length;

  // Plays the app's 45-minute check against the extension's 30-minute re-sync,
  // both at their real offsets from launch. cookies(): what the browser holds
  // at that moment; null for no re-sync (the browser is closed).
  lab.play = async ({ hours, check, platform, cookies = null, syncFrom = 5 * MIN, onTick = () => {} }) => {
    const from = clock.now;
    const ticks = [];
    for (let t = 45 * 1000; t < hours * HOUR; t += 45 * MIN) ticks.push([t, 'check']);
    if (cookies) for (let t = syncFrom; t < hours * HOUR; t += 30 * MIN) ticks.push([t, 'sync']);
    ticks.sort((a, b) => a[0] - b[0]);
    for (const [t, kind] of ticks) {
      if (from + t > clock.now) await clock.advance(from + t - clock.now);
      onTick(lab, kind);
      if (kind === 'check') await lab.settle(check(main));
      else {
        const list = cookies(lab);
        if (list) await lab.extension(platform, list, { auto: true });
      }
    }
    await clock.advance(MIN); // a late verdict still on its way
  };
  return lab;
}

// A Google session as a browser holds it; `v` tells two of them apart.
const googleCookies = (v) => ['.youtube.com', '.google.com'].flatMap((domain) => ['SID', 'HSID', 'SSID', 'SAPISID', '__Secure-1PSID', '__Secure-1PSIDTS']
  .map((name) => ({ name, value: `${name}-${v}`, domain, path: '/', secure: true, httpOnly: true })));
const kickCookies = (v) => [
  { name: 'session_token', value: v, domain: '.kick.com', path: '/', secure: true },
  { name: 'kick_session', value: `visitor-${v}`, domain: '.kick.com', path: '/', secure: true, httpOnly: true },
];
const twitchCookies = (token) => [{ name: 'auth-token', value: token, domain: '.twitch.tv', path: '/', secure: true }];

// What each page's script reports.
const YT_LIVE = { cfgReady: true, loggedIn: true, hasAvatar: true, hasSignIn: false, name: '@me', nameSource: 'ytcfg' };
const YT_DEAD = { cfgReady: true, loggedIn: false, hasAvatar: false, hasSignIn: true, name: null, nameSource: null };

module.exports = { createLab, googleCookies, kickCookies, twitchCookies, YT_LIVE, YT_DEAD, MIN, HOUR, PROFILE };
