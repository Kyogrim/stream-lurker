// Gate tests for main/login-item.js (F27): "Launch on startup" can be turned
// off again on Windows, and turning it off touches nothing but this app's own
// entries. The fake app reproduces Electron's win32 behaviour
// (shell/browser/browser_win.cc): the Run value is `"exe" args`, openAtLogin is
// an exact string compare against the args it was asked with, and launchItems
// are matched on the entry's program, which Windows cuts at the first space
// when the command is not quoted.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { STARTUP_ARGS, syncLoginItem } = require('../main/login-item');

const EXE = 'C:\\Users\\u\\AppData\\Local\\Programs\\Stream Lurker\\Stream Lurker.exe';
const ALL_USERS_EXE = 'C:\\Program Files\\Stream Lurker\\Stream Lurker.exe';
const AUMID = 'electron.app.Stream Lurker';

// CommandLineToArgvW, then base::CommandLine: switches are not in GetArgs().
function parseCommand(cmd) {
  const m = /^"([^"]*)"\s*(.*)$/.exec(cmd) || /^(\S*)\s*(.*)$/.exec(cmd);
  const words = (m[2].match(/"[^"]*"|\S+/g) || []).map(w => w.replace(/"/g, ''));
  return { program: m[1], args: words.filter(w => !/^[-/]./.test(w)) };
}

// cutsOwnPath: Electron before 44.10 parsed the path it looked up as a command
// line too (electron/electron#54419).
function fakeWinApp(initial = {}, { exe = EXE, cutsOwnPath = false } = {}) {
  const run = new Map(Object.entries(initial)); // value name -> command line
  const approvedOff = new Set(); // StartupApproved "disabled" entries
  const calls = [];
  const commandLine = (args = []) => [`"${exe}"`, ...args].join(' ');
  return {
    run,
    approvedOff,
    calls,
    getLoginItemSettings(options = {}) {
      const full = options.path || exe;
      const lookup = (cutsOwnPath ? parseCommand(full).program : full).toLowerCase();
      const launchItems = [];
      for (const [name, cmd] of run) {
        const { program, args } = parseCommand(cmd);
        if (program.toLowerCase() !== lookup) continue;
        launchItems.push({ name, path: program, args, scope: 'user', enabled: !approvedOff.has(name) });
      }
      return {
        openAtLogin: run.get(AUMID) === [`"${full}"`, ...(options.args || [])].join(' '),
        executableWillLaunchAtLogin: launchItems.some(i => i.enabled),
        launchItems,
      };
    },
    setLoginItemSettings(settings) {
      calls.push(settings);
      const name = settings.name || AUMID;
      if (settings.openAtLogin) {
        run.set(name, commandLine(settings.args));
        if (settings.enabled === false) approvedOff.add(name); else approvedOff.delete(name);
      } else {
        run.delete(name);
        approvedOff.delete(name);
      }
    },
  };
}

const sync = (app, want, exe = EXE) => syncLoginItem(app, want, exe);

test('enable from nothing writes the entry with --hidden', () => {
  const app = fakeWinApp();
  assert.equal(sync(app, true), 'enabled');
  assert.equal(app.run.get(AUMID), `"${EXE}" --hidden`);
  assert.deepEqual(STARTUP_ARGS, ['--hidden']);
});

test('enable when already registered does not rewrite (keeps a Task Manager "disabled")', () => {
  const app = fakeWinApp({ [AUMID]: `"${EXE}" --hidden` });
  app.approvedOff.add(AUMID); // user disabled it in Task Manager > Startup apps
  assert.equal(sync(app, true), 'unchanged');
  assert.equal(app.calls.length, 0, 'a write with enabled:true would re-approve it');
  assert.ok(app.approvedOff.has(AUMID));
});

test('regression F27: disable removes an entry registered with --hidden', () => {
  const app = fakeWinApp({ [AUMID]: `"${EXE}" --hidden` });
  // The bug: asked without args, Electron reports false, so "off" looked done.
  assert.equal(app.getLoginItemSettings().openAtLogin, false);
  assert.equal(sync(app, false), 'disabled');
  assert.equal(app.run.size, 0);
});

test('disable also removes an entry written without args or under another name', () => {
  const app = fakeWinApp({ [AUMID]: `"${EXE}"`, 'com.streamlurker.app': `"${EXE}" --hidden`, OtherApp: '"C:\\other.exe"' });
  assert.equal(sync(app, false), 'disabled');
  assert.deepEqual([...app.run.keys()], ['OtherApp'], 'another program\'s entry is left alone');
});

test('disable with nothing registered writes nothing and reports unchanged', () => {
  const app = fakeWinApp({ OtherApp: '"C:\\other.exe"' });
  assert.equal(sync(app, false), 'unchanged');
  assert.equal(app.calls.length, 0);
});

test('a machine-wide entry is not touched (it cannot be removed per user)', () => {
  const app = fakeWinApp();
  app.getLoginItemSettings = () => ({ openAtLogin: false, launchItems: [{ name: 'X', path: EXE, args: [], scope: 'machine', enabled: true }] });
  assert.equal(sync(app, false), 'unchanged');
  assert.equal(app.calls.length, 0);
});

test('toggling on and off round-trips on the fake registry', () => {
  const app = fakeWinApp();
  assert.equal(sync(app, true), 'enabled');
  assert.equal(sync(app, true), 'unchanged');
  assert.equal(sync(app, false), 'disabled');
  assert.equal(sync(app, false), 'unchanged');
  assert.equal(app.run.size, 0);
});

test('macOS-shaped settings (no launchItems) still work', () => {
  let open = true;
  const app = {
    getLoginItemSettings: () => ({ openAtLogin: open }),
    setLoginItemSettings: (s) => { open = !!s.openAtLogin; },
  };
  assert.equal(sync(app, false), 'disabled');
  assert.equal(open, false);
});

// Real shapes: these programs write their commands unquoted.
const FOREIGN = {
  'Docker Desktop': 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe',
  'Parsec.App.0': 'C:\\Program Files\\Parsec\\parsecd.exe app_silent=1',
  GogGalaxy: 'C:\\Program Files (x86)\\GOG Galaxy\\GalaxyClient.exe /launchViaAutostart',
  Lookalike: 'C:\\Program Files\\Stream Lurker\\Stream Lurker.exe.old',
};

for (const cutsOwnPath of [true, false]) {
  const label = cutsOwnPath ? 'before 44.10' : '44.10 and later';

  test(`audit-50: off never deletes another program's startup entry (Electron ${label})`, () => {
    const app = fakeWinApp(FOREIGN, { exe: ALL_USERS_EXE, cutsOwnPath });
    if (cutsOwnPath) assert.equal(app.getLoginItemSettings().launchItems.length, 4, 'the fake reproduces the over-match');
    assert.equal(sync(app, false, ALL_USERS_EXE), 'unchanged');
    assert.deepEqual(app.calls, []);
    assert.deepEqual([...app.run.keys()], Object.keys(FOREIGN));
  });

  test(`audit-54: off removes the unquoted entry v0.14 wrote, and only that (Electron ${label})`, () => {
    const app = fakeWinApp({ ...FOREIGN, [AUMID]: `${ALL_USERS_EXE} --hidden` }, { exe: ALL_USERS_EXE, cutsOwnPath });
    if (!cutsOwnPath) assert.equal(app.getLoginItemSettings({ args: STARTUP_ARGS }).launchItems.length, 0, 'invisible when asked for by the full path');
    assert.equal(sync(app, false, ALL_USERS_EXE), 'disabled');
    assert.deepEqual([...app.run.keys()], Object.keys(FOREIGN));
    assert.equal(sync(app, false, ALL_USERS_EXE), 'unchanged', 'and it stays quiet on the next start');
  });

  // Every copy of the app writes the same entry name. The packaged check in
  // CLAUDE.md runs dist/win-unpacked on a profile copy with the setting off.
  test(`audit-54: an unpacked build never clears the installed app's entry (Electron ${label})`, () => {
    for (const installed of [`"${ALL_USERS_EXE}" --hidden`, `${ALL_USERS_EXE} --hidden`]) {
      const unpacked = 'D:\\src\\stream watcher\\dist\\win-unpacked\\Stream Lurker.exe';
      const app = fakeWinApp({ [AUMID]: installed }, { exe: unpacked, cutsOwnPath });
      assert.equal(sync(app, false, unpacked), 'unchanged');
      assert.equal(app.run.get(AUMID), installed);
    }
  });
}

test('the exe path compared is the running one unless a test says otherwise', () => {
  const app = fakeWinApp({ mine: process.execPath, OtherApp: '"C:\\other.exe"' }, { exe: process.execPath });
  assert.equal(syncLoginItem(app, false), 'disabled');
  assert.deepEqual([...app.run.keys()], ['OtherApp']);
});
