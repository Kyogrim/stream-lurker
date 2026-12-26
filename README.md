<div align="center">

# Stream Lurker

**Lurk everything. Miss nothing.**

A desktop app that monitors your favourite Twitch, Kick and YouTube channels, opens them
automatically the moment they go live, and lets you lurk a whole lineup at once in a single
low-CPU window.

[![Download](https://img.shields.io/github/v/release/Kyogrim/stream-lurker?label=download&style=for-the-badge&color=22d3ee)](https://github.com/Kyogrim/stream-lurker/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-blue?style=for-the-badge)](#license)
[![Platform](https://img.shields.io/badge/platform-Windows-lightgrey?style=for-the-badge)](https://github.com/Kyogrim/stream-lurker/releases/latest)

![Stream Lurker dashboard](docs/screenshots/monitor-panel.png)

</div>

## What it does

Following a lot of streamers is a chore: you miss the start of streams, you juggle a dozen
browser tabs, and each one eats a chunk of your CPU. Stream Lurker runs quietly in the
background, polls the platforms on a schedule, and takes care of it for you.

- **Never miss a go-live.** A background scanner checks every few minutes and can open a
  channel the second it starts — or just tell you about it and leave the opening to you.
- **Lurk a lineup, not a tab bar.** Streams open as muted, low-quality containers inside one
  window, so watching six channels doesn't cost six browser tabs' worth of RAM.
- **Support the streamers you follow.** Watch time is counted, and Twitch channel points are
  claimed automatically while you lurk.
- **Stay in control of your machine.** Per-stream quality caps, a Ghost Mode that stops
  drawing a stream to save CPU, and priority rules that decide who gets watched when limits are hit.

> **Beta.** Stream Lurker is stable in day-to-day use but still evolving —
> expect the occasional rough edge, and please open an issue if you hit one.

## Highlights

### Multi-Lurk Grid

Every live channel in one window, each with its own chat, mute, quality, reload and
Picture-in-Picture controls, and a header line showing your all-time watch time for that
streamer alongside their current viewers and uptime. Streams run muted at low quality by
default; the built-in Ghost Mode stops drawing the picture for the ones you only want
*credited*, not watched, which saves CPU. The stream itself keeps running and downloading.

![Multi-Lurk Grid with four simultaneous streams](docs/screenshots/multi-lurk-grid.png)

### Lurk Stats

Your lurking, quantified: total watch time, sessions, streaks, longest session, a six-month
activity heatmap, the full ranking, and a per-platform split. Click any streamer for their own
breakdown — rank, share of your total, longest session, when you last watched them.

![Lurk Stats with activity heatmap and full leaderboard](docs/screenshots/lurk-stats.png)

### Per-streamer alert modes

Not every channel deserves the same treatment. Each one can be set to:

| | |
|---|---|
| ⚡ **Auto-open** | Opens the stream the moment they go live |
| 🔔 **Notify only** | Tells you they're live and leaves it at that — click the alert to start watching |
| 🔕 **Ignore** | Still monitored and listed, but never alerts or opens |

### Lurk Calendar

Twitch schedules for the week and each YouTube channel's next scheduled stream, plus your own
manual lurk plans (Kick has no schedule to sync).

![Lurk Calendar weekly schedule](docs/screenshots/calendar.png)

### And the rest

| | |
|---|---|
| **Live-now glance** | A top-bar pill showing who's live right now, one click to open any of them. |
| **Pop-out / PiP** | Float any single stream in an always-on-top window; the grid copy goes into Ghost Mode meanwhile, so it is not drawn twice. If the stream drops out, the window brings it back by itself. On YouTube, the live chat is closed when a video comes up beside a chat wider than itself; the "Live chat" card under the video opens it again, and it then stays open until you close it. |
| **1-click login** | A companion browser extension imports your existing sessions — no copy-pasting cookies. |
| **Browser extensions** | Load unpacked Chromium extensions (7TV, …) into the stream containers. Ad blockers load but cannot block ads here: the app's own request handling on the stream session takes precedence. |
| **Clips** | Browse trending clips from the Twitch streamers you monitor. |
| **Backup & transfer** | Export your streamers, history and settings to a file — or import them on another PC. |
| **Live-status file** | After every scan, who's live is written to `live-status.json` for other programs on your PC (overlays, Stream Deck, companion apps). See Notes. |
| **Runs in the tray** | Optionally launches with Windows and starts straight to the tray, so the scanner is always going. |
| **In-app updates** | **System Settings → Check for Updates** finds, downloads and installs a new version when you ask. The app does not check on its own. |

## Install

### Download (recommended)

Grab the latest Windows installer from the [**Releases page**](https://github.com/Kyogrim/stream-lurker/releases/latest)
and run it.

Updates are not automatic. Now and then, open **System Settings → Check for Updates**: when a
new version is out, click **Download Update**, then **Restart & Install**. A downloaded update
also installs the next time you quit the app.

### Run from source

Requires [Node.js](https://nodejs.org/) (LTS).

```bash
npm install
```

**If Stream Lurker is installed on this PC (or `%APPDATA%/stream-lurker` exists), do not run a
bare `npm start`.** It uses the installed app's profile: if the installed app is running it just
brings that window forward, and if it is closed the source build runs on your real profile. A
source build can run a newer Electron than your installed copy, and the newer one upgrades the
login (cookie) database in a way the older one cannot read. The older version then deletes it
on its next start, which signs you out everywhere. Use the recipe below instead. Once you have
quit the app, it copies the profile folder, switches off `launchOnStartup` in the copy's
`config.json`, and points the build at the copy. (An `npm start` build never touches the Windows
sign-in entry. A packaged test build does, so the copy has **Launch on Windows Startup** off.)
On a PC that has never run Stream Lurker, a bare `npm start` is fine.

The recipe is for **Git Bash** (it comes with Git for Windows) and does not work in PowerShell
or cmd. Paste it as one block into one window. Electron ignores an empty `--user-data-dir`, and
one it cannot create, and quietly uses your real profile instead, so the last line starts the
build only once the copy is in place.

```bash
# Quit the app first (tray > Quit Stream Lurker): a copy taken mid-write can be torn.
COPY="C:/path/to/profile-copy"   # <- a folder that does not exist yet
mkdir "$COPY" && cp -r "$APPDATA/stream-lurker/." "$COPY" &&
node -e "const f=process.argv[1],fs=require('fs'),c=JSON.parse(fs.readFileSync(f,'utf8'));c.launchOnStartup=false;fs.writeFileSync(f,JSON.stringify(c,null,2))" "$COPY/config.json" &&
[ -f "$COPY/config.json" ] && npm start -- --user-data-dir="$COPY"
```

To start the same copy again later, run the `COPY=` line and the last two lines (they switch
`launchOnStartup` off again). If the recipe stopped with an error before the app opened, delete
the copy folder and run all of it again.

Build your own distributable:

```bash
npm run dist          # Windows installer
npm run dist-linux    # Linux AppImage / tar.gz (build from source only: untested, never published)
```

Linux is not supported yet: no release ships a Linux build, and packaged Linux builds are
untested.

## Getting started

First launch walks you through it, and you can reopen the guide any time from
**System Settings → Setup Guide**.

![First-run setup guide](docs/screenshots/setup-guide.png)

1. **Sign in** under **Platform Logins**. The quickest route is the 1-click **Stream Lurker
   Connector** extension — load it from the `extension/` folder via your browser's
   *Extensions → Developer mode → Load unpacked*, enter the pairing code the app shows, and
   click Connect. The extension then keeps that login fresh on its own (see Notes for exactly
   what it sends). Pasting cookies manually also works.
2. **Add streamers** under **Manage Streamers**. Their order is the watch priority, used when
   per-platform stream limits are reached, and the button beside each one sets how it alerts you.
3. **Turn on Auto-Open** on the dashboard and leave it running. Set your default quality,
   per-platform limits and startup behaviour under **System Settings**. A new default quality also
   reaches streams that are already open, except those whose auto quality you switched off.

## Notes

- Sessions and settings are stored locally in Electron's user-data directory
  (`%APPDATA%/stream-lurker` on Windows). Nothing is uploaded anywhere, and none of it is part
  of this repository.
- Your config — including all watch history — is written atomically and kept alongside a
  rolling backup, so an unexpected shutdown can't leave it corrupt.
  When a save fails (another program is holding the file, or the disk is full), the app keeps
  trying, and it asks before it quits with changes that are not saved.
- The connector extension reads a platform's cookies in your browser when you click
  **Connect** for it. After that it re-reads and re-sends them by itself about every 30
  minutes, for the platforms you connected and only while its pairing code is filled in,
  because Google keeps rotating its sign-in tokens and a one-time copy goes stale. You can close
  the popup while a Connect is running: the extension asks Stream Lurker about a minute later
  whether it worked, and shows the result the next time you open it.
  - **What it sends.** Twitch: `twitch.tv` cookies. Kick: `kick.com` cookies. YouTube:
    `youtube.com` cookies, plus the ones set for `google.com` and `accounts.google.com`
    themselves. Those Google cookies are your Google account sign-in, not just YouTube's.
    Cookies of other Google sites (`mail.google.com`, `docs.google.com`, …) are filtered out
    and never sent, and the app drops anything outside this list on its side too.
  - **Where it sends them.** Only to `127.0.0.1`, never over the network, and only to a
    listener that first proves it knows your pairing code: the extension sends a random
    challenge and checks the answer before it sends anything. The app refuses imports with the
    wrong code (after five wrong codes in a row it refuses every import for a minute) and
    refuses requests that come from web pages.
  - **Signing out.** Sign a platform out in Stream Lurker, or sign in to it with another
    session from inside the app, and the app turns down the extension's automatic re-sync for
    it; the extension then stops syncing that platform and its popup says so. Clicking
    **Connect** for it in the extension turns syncing back on.
  - **Stopping it.** Click **Stop** next to a platform in the popup's Auto-sync list, clear
    the pairing code to pause all syncing, or remove the extension. **New code** in Platform
    Logins makes the app reject the code the extension has saved.
- **When a session ends.** Stream Lurker asks Twitch and YouTube whether your sessions still work,
  shortly after launch and every 45 minutes. After two clear "signed out" answers it shows the
  platform as disconnected and notifies you once. Kick's own page drops a session that has ended, so
  the app notices that one while a Kick stream is open, or when it asks Kick during the extension's
  re-sync (the first one after a start, then every 12 hours). If your browser is signed in, the next
  automatic re-sync connects the platform again. If a sign-in is already gone when the app starts, it
  tells you then, at most once a week per platform.
- **When Connect is refused.** If YouTube or Kick does not accept the session from your browser,
  Connect says so and puts your previous session back. "Not confirmed yet" means the cookies were
  saved but the app could not see the platform accept them. Only one Connect per platform is checked at
  a time; a second click asks you to wait. If you sign out while one is being checked, you stay signed
  out.
- **When a player dies.** A stream whose player stops is loaded again by itself, and its watch time
  pauses until it plays. A stream waiting on an age or content prompt gets an amber frame and
  "Needs a click" (a "!" in a small cell); the app never answers it for you.
- **Live-status file.** After every scan the app replaces
  `%APPDATA%/stream-lurker/live-status.json` with who's live, for other programs on this PC to
  read. It never leaves the PC and opens no port. Version 1 holds `app` (`"stream-lurker"`),
  `version` (1), `scannedAt`, `scanIntervalSeconds` and `live`: your monitored channels that
  are live, in your list's order, each with `platform`, `username`, `url` (the channel's page),
  `title`, `category`, `viewers`, `liveSince` (UTC), `videoId` (the YouTube video, `""`
  elsewhere), `unconfirmed` and `confirmedAt`. `unchecked` lists the channels this scan couldn't
  check and had nothing to carry for, channels added while it ran, and the channels of a platform
  you switched off: they may or may not be live (right after the PC wakes, before the network is
  back, every check can fail; that isn't "nobody live").
  - `unconfirmed: true` means this scan couldn't check that channel (a network error, the
    platform refusing), so the entry is the last confirmed one; `confirmedAt` says when that
    was. As in the app, a failed check doesn't end a stream, but after twice the interval plus
    a minute without a confirmation the channel is left out.
  - For a link, use `url`, not the name: a Kick channel's address can differ from its name.
    Usernames pass the same checks as when you add a channel; a YouTube one may or may not start
    with `@`. Titles and categories are the platform's own text: escape them before showing them
    as HTML.
  - Treat a list older than twice `scanIntervalSeconds` plus five minutes as stale: the app is
    closed, the PC slept, or scanning stopped. A long list scans slower, so allow more if yours
    is long. The file stays when the app quits, and isn't written while your settings file
    can't be read.
  - Each update is a rename (a file watcher sees a rename, not a change). Read the file whole
    and close it: on Windows an open file can't be replaced, and the app retries for about a
    second before skipping that update. After a power cut it can be empty; treat a file you
    can't parse as no information. Details are in `main/live-status.js`.
- Rumble support is scaffolded but disabled — it's not usable yet.
- Not affiliated with Twitch, Kick, YouTube, or Rumble. Use it in line with each platform's
  terms of service.

## License

MIT
