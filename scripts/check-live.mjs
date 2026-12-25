// Plays one live channel per platform in the real app and says what works. Run
// it before every release, from the repo root:
//   npm run check:live
//   npm run check:live -- kick:somechannel youtube:@somechannel
//
// Kick quality, YouTube theater and YouTube playback all broke because the
// sites changed, with every test green, so this looks at the live sites. It
// uses a new empty profile, off screen and muted, and removes it afterwards;
// nobody is signed in. Takes about three minutes, longer when there are ads.
//
// Exit code: 0 all three work, 1 something does not, 2 nothing failed but a
// platform had no live channel to try (name one that is live).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Channels that are live most of the day and have no age prompt. The first live
// one is used.
export const DEFAULT_CHANNELS = {
  twitch: ['relaxbeats', 'gamesdonequick', 'bobross', 'monstercat'],
  kick: ['asmongold247', 'messymaj', 'xqc', 'trainwreckstv'],
  youtube: ['@NASA', '@aljazeeraenglish', '@LofiGirl', '@euronews'],
};
export const QUALITY = '160p';

// YouTube's player stopped after 52-60 s, so a cell has to play for longer than
// that in one go: a player that dies and is reloaded each minute would add up
// to any total. Ads do not count: they only pushed the stop back.
export const PLAY_SECONDS = 90;
const GIVE_UP_MS = 6 * 60 * 1000;
const STARTUP_MS = 2 * 60 * 1000;

// "kick:name" arguments replace that platform's default list.
export function channelsFrom(args) {
  const named = {};
  for (const arg of args) {
    const m = /^(twitch|kick|youtube):(@?[\w.-]+)$/i.exec(arg);
    if (!m) throw new Error(`"${arg}" is not platform:channel (twitch, kick or youtube)`);
    (named[m[1].toLowerCase()] ||= []).push(m[2]);
  }
  return { ...DEFAULT_CHANNELS, ...named };
}

export function profileConfig(channels) {
  return {
    launchOnStartup: false, onboardingComplete: true, notificationsEnabled: false, autoOpen: false,
    checkInterval: 30, defaultQuality: QUALITY,
    streamers: Object.entries(channels).flatMap(([platform, names]) => names.map(username => ({ platform, username }))),
  };
}

// What one cell's samples ({ at, time, height, ad, theater, note }, 5 s apart)
// amount to. A cell plays while its video time moves on; an ad is a different
// video, so its time and height say nothing about the stream.
export function judge(samples, quality = QUALITY) {
  let run = 0;
  let longest = 0;
  for (let i = 1; i < samples.length; i++) {
    const [a, b] = [samples[i - 1], samples[i]];
    if (a.ad || b.ad) continue;
    run = b.time > a.time ? run + (b.at - a.at) / 1000 : 0;
    longest = Math.max(longest, run);
  }
  const own = samples.filter(s => !s.ad);
  const last = own.at(-1) || { height: 0, theater: false, note: '' };
  // The same margin the app's own check allows (qualityStep in src/inject.js).
  const capped = quality === 'source' || last.height <= parseInt(quality, 10) * 1.25;
  const playing = run >= PLAY_SECONDS;
  return {
    playing, longest: Math.round(longest), height: last.height, capped, theater: last.theater, note: last.note,
    ok: playing && last.height > 0 && capped && last.theater,
  };
}

const NAMES = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube' };

// result: { platform, username, samples }, username null when none was live.
export function resultLine({ platform, username, samples }, tried, quality = QUALITY) {
  const name = NAMES[platform].padEnd(8);
  if (!username) return `----  ${name} no live channel found (tried ${tried.join(', ')})`;
  const r = judge(samples, quality);
  const parts = [
    r.playing ? 'playing' : `NOT PLAYING (longest run ${r.longest} s)`,
    `${r.height || '?'}p for the ${quality} setting${r.capped ? '' : ': TOO HIGH'}`,
    r.theater ? 'theater on' : 'theater OFF',
  ];
  if (!r.ok && r.note) parts.push(r.note);
  return `${r.ok ? 'ok  ' : 'FAIL'}  ${name} ${username}: ${parts.join(', ')}`;
}

export function exitCode(results, quality = QUALITY) {
  if (results.some(r => r.username && !judge(r.samples, quality).ok)) return 1;
  return results.some(r => !r.username) ? 2 : 0;
}

// The electron binary, from node_modules. An engine left over from before a bump
// would test something that is not being released.
function electronPath() {
  const require = createRequire(import.meta.url);
  const wanted = require('../package.json').devDependencies.electron;
  const installed = require('electron/package.json').version;
  if (installed !== wanted) throw new Error(`node_modules has Electron ${installed}, package.json wants ${wanted}: run npm ci`);
  return require('electron');
}

// Resolves to one result per platform. Whatever happens, the app is stopped
// and its profile removed.
async function runApp(channels) {
  const electron = electronPath();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-lurker-check-'));
  fs.writeFileSync(path.join(profile, '.check-live'), '');
  fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify(profileConfig(channels)));
  const app = spawn(electron, ['-r', path.join(REPO, 'scripts', 'check-live.app.js'), REPO, `--user-data-dir=${profile}`],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  let output = '';
  for (const stream of [app.stdout, app.stderr]) stream.on('data', d => { output = (output + d).slice(-4000); });
  const exited = new Promise(resolve => app.once('exit', resolve));
  const results = new Map();
  try {
    await new Promise((resolve, reject) => {
      const startup = setTimeout(() => reject(new Error(`the app did not finish its first scan in ${STARTUP_MS / 1000} s`)), STARTUP_MS);
      const wanted = Object.keys(channels).length;
      process.once('SIGINT', () => reject(new Error('interrupted')));
      app.once('error', reject);
      app.once('exit', code => reject(new Error(`the app stopped by itself (exit code ${code})\n${output}`)));
      app.on('message', (m) => {
        if (m.type === 'channel') {
          results.set(m.platform, { platform: m.platform, username: m.username, samples: [] });
          console.log(m.username ? `Opened ${m.username} on ${NAMES[m.platform]}.` : `No live channel on ${NAMES[m.platform]}.`);
          if (results.size === wanted) {
            clearTimeout(startup);
            setTimeout(resolve, GIVE_UP_MS);
          }
        } else {
          const { platform, type, ...sample } = m;
          results.get(platform).samples.push(sample);
        }
        if (results.size === wanted && [...results.values()].every(r => !r.username || judge(r.samples).ok)) resolve();
      });
      app.send({ channels });
    });
  } finally {
    if (app.connected) app.disconnect(); // it quits on that
    const killer = setTimeout(() => app.kill(), 10_000);
    await exited;
    clearTimeout(killer);
    // Windows holds files of a process that has just ended for a moment.
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
  return [...results.values()];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const channels = channelsFrom(process.argv.slice(2));
    const results = await runApp(channels);
    console.log('');
    for (const r of results) console.log(resultLine(r, channels[r.platform]));
    process.exit(exitCode(results));
  } catch (err) {
    console.error(`check:live could not run: ${err.message}`);
    process.exit(1);
  }
}
