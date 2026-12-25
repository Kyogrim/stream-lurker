// Gate tests for the Electron the app ships (audit-28, audit-51). Raise the
// floor with every bump: a build on an older Electron than the last release
// also deletes the cookie database that release wrote (see "The profile" in
// CLAUDE.md). Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const json = (rel) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n'));
const wanted = json('package.json').devDependencies.electron;
const lock = json('package-lock.json').packages;

// 44.13.3 carries the libxslt use-after-free fix (CVE-2026-125350, attacked in
// the wild, reachable from any ad frame), about 1,000 other engine backports,
// and the login item matching that login-item.js expects (44.10).
const FLOOR = [44, 13, 3];

test('electron is pinned to one exact version, the same in package.json and the lockfile', () => {
  assert.match(wanted, /^\d+\.\d+\.\d+$/, 'exact: a range would let an install move Chromium under the cookie database');
  assert.equal(lock[''].devDependencies.electron, wanted);
  assert.equal(lock['node_modules/electron'].version, wanted);
  assert.match(lock['node_modules/electron'].resolved, new RegExp(`/electron-${wanted.replace(/\./g, '\\.')}\\.tgz$`));
});

test('audit-28: electron is never older than the last security floor', () => {
  const have = wanted.split('.').map(Number);
  const diff = have.map((n, i) => n - FLOOR[i]).find(n => n !== 0) || 0;
  assert.ok(diff >= 0, `electron ${wanted} is older than ${FLOOR.join('.')}`);
});

// On 45.8.2 a <webview> created while the window is hidden, minimized or on
// another tab starts out with document.visibilityState 'hidden', and Twitch
// then never starts: every stream auto-opened in the tray sat at 0:00. Before
// lifting this, keep new cells visible (webpreferences="backgroundThrottling=no"
// worked in a trial) and watch a stream opened in the tray play.
test('electron stays on 44 until streams opened in the tray play on 45', () => {
  assert.equal(wanted.split('.')[0], '44');
});
