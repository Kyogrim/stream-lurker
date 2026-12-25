// Mirrors config.launchOnStartup into the OS login items. Tested with a fake
// `app` in test/main-login-item.test.js.
//
// Why: on Windows, getLoginItemSettings() only reports openAtLogin when it is
// asked with the SAME args the entry was written with (Electron compares the
// whole "exe" + args command line). Asked with none, it always said false, so
// turning the setting off returned early and the app kept starting at every
// sign-in.

// Started this way the app comes up in the tray instead of stealing focus.
const STARTUP_ARGS = ['--hidden'];

// Whether a launchItems entry runs this exe. Electron's list cannot be trusted
// for that: Windows cuts an unquoted command at its first space, so an entry
// for C:\Program Files\X\x.exe comes back as path C:\Program with the rest in
// args, and Electron before 44.10 cut our own path the same way. Installed in
// Program Files, every other program's unquoted entry then counted as ours,
// and turning the setting off deleted them.
function launchesThisExe(item, exePath) {
  const command = [item.path, ...(Array.isArray(item.args) ? item.args : [])].join(' ').toLowerCase();
  const exe = String(exePath).toLowerCase();
  return command === exe || command.startsWith(`${exe} `);
}

// Names of the per-user entries that run this exe, whoever wrote them.
function ownEntryNames(app, current, exePath) {
  if (!Array.isArray(current.launchItems)) return []; // not Windows
  // Electron 30 (v0.14 and older) wrote the exe path without quotes, and from
  // 44.10 Electron no longer finds such an entry by the exe's full path, only
  // by the part before the first space.
  const [cut] = String(exePath).split(' ');
  const unquoted = app.getLoginItemSettings({ path: cut, args: STARTUP_ARGS }) || {};
  return [...current.launchItems, ...(Array.isArray(unquoted.launchItems) ? unquoted.launchItems : [])]
    .filter(item => item && item.scope === 'user' && typeof item.name === 'string' && launchesThisExe(item, exePath))
    .map(item => item.name);
}

// Returns 'enabled', 'disabled' or 'unchanged', for the log.
function syncLoginItem(app, want, exePath = process.execPath) {
  const current = app.getLoginItemSettings({ args: STARTUP_ARGS }) || {};

  if (want) {
    // Never rewrite an entry that is already there: every write with the
    // default enabled:true re-approves it, silently undoing a user who turned
    // it off in Task Manager's Startup apps.
    if (current.openAtLogin) return 'unchanged';
    app.setLoginItemSettings({ openAtLogin: true, args: STARTUP_ARGS });
    return 'enabled';
  }

  // Off: remove our entry and any other per-user entry that launches this exe
  // (written by an older build, under another name or with other args), so a
  // mismatch in the command line can never leave the app stuck at login.
  // Only entries that were read and run this exe: the default entry name is
  // the same for every copy of the app, so clearing it unread would let an
  // unpacked test build switch off the installed app's startup.
  const names = new Set(ownEntryNames(app, current, exePath));
  if (current.openAtLogin) names.add('');
  if (!names.size) return 'unchanged';
  for (const name of names) {
    app.setLoginItemSettings(name ? { openAtLogin: false, name } : { openAtLogin: false });
  }
  return 'disabled';
}

module.exports = { STARTUP_ARGS, syncLoginItem };
