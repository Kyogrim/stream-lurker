// Stream Lurker Connector — reads your platform cookies (including httpOnly ones,
// which a page script can't) and posts them to the desktop app's localhost
// receiver so it can log in without you copy-pasting cookies. The protocol
// (port walk, proof check, import) lives in connector.js, shared with the
// background worker.

const SL = window.SLConnector;
const deps = { fetch: window.fetch.bind(window), crypto: window.crypto };
const store = { ...deps, storage: chrome.storage.local };

const codeInput = document.getElementById('code');
const dot = document.getElementById('dot');
const conn = document.getElementById('conn');
const result = document.getElementById('result');
const buttons = Array.from(document.querySelectorAll('button[data-platform]'));
const syncSummary = document.getElementById('sync-summary');
const syncRows = document.getElementById('sync-rows');
const syncNowBtn = document.getElementById('sync-now');

let verified = false;
let busy = false;
let checkSeq = 0;
let checkTimer = null;
let settleTimer = null;
let codeSaved = Promise.resolve(); // the worker reads the code from storage

function setResult(msg, kind) {
  result.textContent = msg || '';
  result.className = 'result' + (kind ? ' ' + kind : '');
}

function currentCode() {
  return SL.normalizeCode(codeInput.value);
}

function updateButtons() {
  buttons.forEach(b => { b.disabled = busy || !verified; });
}

function applyConnection(app) {
  const view = SL.describeConnection(app);
  verified = app.status === 'verified';
  dot.className = 'dot' + (view.tone === 'ok' ? ' ok' : view.tone === 'idle' ? ' idle' : '');
  conn.textContent = view.text;
  updateButtons();
  return view;
}

// Restore + persist the pairing code. Every edit re-checks the app, because
// the code is what the app's proof is checked against.
chrome.storage.local.get('pairingCode', (d) => {
  if (d && d.pairingCode && !codeInput.value) codeInput.value = d.pairingCode;
  refreshConnection();
});
codeInput.addEventListener('input', () => {
  codeSaved = Promise.resolve(chrome.storage.local.set({ pairingCode: currentCode() })).catch(() => {});
  clearTimeout(checkTimer);
  checkTimer = setTimeout(refreshConnection, 350);
});

async function refreshConnection() {
  const seq = ++checkSeq;
  const code = currentCode();
  let app;
  try { app = await SL.findApp({ ...deps, code }); } catch (e) { app = { status: 'not-found' }; }
  if (seq !== checkSeq) return; // a newer check (the code changed) owns the status line
  applyConnection(app);
  if (app.status !== 'verified') return;
  settlePending();
  resyncIfFixed(code).catch(() => {});
}

// A Connect whose popup closed before the app answered (see startConnect in
// connector.js). While the app still works on it, it is asked again.
async function settlePending() {
  clearTimeout(settleTimer);
  if (busy) return;
  let running = [];
  try { running = await SL.settleConnects(store); } catch (e) { /* the worker asks too */ }
  if (running.length) settleTimer = setTimeout(settlePending, 2000);
}

// A stored auto-sync failure that this check shows is fixed (the right code
// pasted, a new code made in the app, the app updated) would otherwise stay in
// red until the next alarm, up to 30 min, telling the user to do what they just
// did. Run the pass now, once the worker can read the code that was just verified.
const FIXABLE_STATUSES = ['code-mismatch', 'code-too-short', 'not-paired', 'app-code-too-short', 'app-outdated'];
async function resyncIfFixed(code) {
  await codeSaved;
  const s = await chrome.storage.local.get({ pairingCode: '', lastResyncStatus: '' });
  if (!FIXABLE_STATUSES.includes(s.lastResyncStatus) || SL.normalizeCode(s.pairingCode) !== code) return;
  syncNow();
}

async function connect(platform) {
  const name = SL.PLATFORM_NAMES[platform] || platform;
  const pairingCode = currentCode();
  if (!pairingCode) { setResult('Enter the pairing code shown in the app first.', 'err'); return; }

  busy = true;
  updateButtons();
  setResult('Checking Stream Lurker…', null);
  try {
    // Prove the listener again right before sending anything: the port may
    // have changed hands since the popup opened.
    checkSeq++; // supersedes a debounced check still in flight
    const app = await SL.findApp({ ...deps, code: pairingCode });
    const view = applyConnection(app);
    if (app.status !== 'verified') { setResult(view.text, 'err'); return; }

    setResult(`Reading ${name} cookies…`, null);
    const cookies = await SL.collectCookies(platform, chrome.cookies);
    if (!cookies.length) { setResult(`No ${name} cookies found. Open ${name} and log in there first.`, 'err'); return; }
    await codeSaved;
    if ((await SL.settleConnects(store)).includes(platform)) {
      setResult(`Stream Lurker is still checking the ${name} sign-in you sent a moment ago. The result shows below.`, null);
      return;
    }
    const connectId = await SL.startConnect(store, platform);
    // Missing while the browser still holds the manifest of connector 1.0 or
    // 1.1, whose files the app has replaced. The next popup asks, then.
    if (chrome.alarms) chrome.alarms.create(SL.CONNECT_ALARM, { delayInMinutes: 1 });
    setResult(`Stream Lurker is signing in to ${name}… You can close this popup.`, null);
    const r = await SL.postImport({ ...deps, port: app.port, code: pairingCode, platform, cookies, connectId });
    await SL.finishConnect(store, platform, connectId, r, { shown: true });
    if (r.success) {
      const who = `${r.username ? ' as ' + r.username : ''}${r.cookiesSet != null ? ` (${r.cookiesSet} cookies)` : ''}`;
      if (r.verified === false) setResult(`${name} connected${who}, but not confirmed yet: Stream Lurker could not see it signed in. Check Platform Logins in the app in a while.`, null);
      else setResult(`✓ ${name} connected${who}.`, 'ok');
    } else if (r.httpStatus === 403) {
      setResult(r.error || 'The app rejected the pairing code. Paste the current one from Stream Lurker.', 'err');
    } else {
      setResult(r.error || `Import failed (HTTP ${r.httpStatus}).`, 'err');
    }
  } catch (e) {
    setResult(SL.importFailureText(e), 'err');
  } finally {
    busy = false;
    updateButtons();
    settlePending();
  }
}

// ── Auto-sync panel ──────────────────────────────────────────────────────────
async function renderSync() {
  const state = await chrome.storage.local.get({
    connectedPlatforms: [], lastResync: null, lastResyncStatus: '', lastResyncResults: {}, pendingConnects: {},
  });
  const view = SL.describeSync(state, Date.now());
  if (!syncNowBtn.dataset.running) {
    syncSummary.textContent = view.summary.text;
    syncSummary.className = 'sync-summary ' + view.summary.tone;
  }
  syncNowBtn.hidden = !state.connectedPlatforms.length;

  const rows = view.rows.map((row) => {
    const el = document.createElement('div');
    el.className = 'sync-row';
    const name = document.createElement('span');
    name.className = 'sync-name ' + row.platform;
    name.textContent = row.name;
    const text = document.createElement('span');
    text.className = 'sync-text ' + row.tone;
    text.textContent = row.text;
    el.append(name, text);
    if (row.connected) {
      const stop = document.createElement('button');
      stop.className = 'ghost';
      stop.textContent = 'Stop';
      stop.title = `Stop auto-syncing ${row.name} from this browser. This does not sign you out of the app.`;
      stop.addEventListener('click', () => {
        SL.updatePlatform(chrome.storage.local, row.platform, { connected: false, result: null, pending: null });
      });
      el.append(stop);
    }
    return el;
  });
  syncRows.replaceChildren(...rows);
}

async function syncNow() {
  if (syncNowBtn.dataset.running) return;
  syncNowBtn.dataset.running = '1';
  syncNowBtn.disabled = true;
  syncSummary.textContent = 'Syncing…';
  syncSummary.className = 'sync-summary idle';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'resync-now' });
    if (r && r.status === 'error') setResult('Sync failed: ' + r.error, 'err');
  } catch (e) {
    setResult('Could not start a sync: ' + e.message, 'err');
  } finally {
    delete syncNowBtn.dataset.running;
    syncNowBtn.disabled = false;
    renderSync();
  }
}
syncNowBtn.addEventListener('click', syncNow);

chrome.storage.onChanged.addListener((_changes, area) => { if (area === 'local') renderSync(); });
setInterval(renderSync, 30000); // keeps "12 min ago" honest while the popup stays open

buttons.forEach(b => b.addEventListener('click', () => connect(b.dataset.platform)));
updateButtons();
renderSync();
