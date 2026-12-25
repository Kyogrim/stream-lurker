// Checks a release the way the in-app updater reads it. Run from the repo
// root, before and after publishing (see "Releasing" in CLAUDE.md):
//   node scripts/check-release.mjs --draft        the draft the build uploaded to
//   node scripts/check-release.mjs                the published release
//   node scripts/check-release.mjs 0.14.0-beta    another version than package.json's
//
// electron-builder uploads the installer, its blockmap and latest.yml in
// parallel, and on v0.15.0-beta two uploads each created a release for the
// same tag: one with the installer and latest.yml, one with only the
// blockmap, which GitHub then called "latest". This fails on that, and on
// anything else the updater would trip over. The rules are in
// release-verdict.mjs. It only reads.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { REPO, checkRelease } from './release-verdict.mjs';

const args = process.argv.slice(2);
const draft = args.includes('--draft');
const rest = args.filter(a => a !== '--draft');
if (rest.length > 1 || rest.some(a => a.startsWith('-'))) {
  console.error('usage: node scripts/check-release.mjs [--draft] [version]');
  process.exit(2);
}
const version = rest[0] || JSON.parse(fs.readFileSync('package.json', 'utf8')).version;

const io = {
  api: async (path) => JSON.parse(execFileSync('gh', ['api', `repos/${REPO}/${path}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })),
  async *asset(id) {
    const gh = spawn('gh', ['api', '-H', 'Accept: application/octet-stream', `repos/${REPO}/releases/assets/${id}`], { stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(gh, 'close');
    yield* gh.stdout;
    const [code] = await closed;
    if (code !== 0) throw new Error(`gh could not download asset ${id} (exit ${code})`);
  },
  get: (url, init) => fetch(url, init),
  async local(v) {
    const file = `dist/Stream Lurker Setup ${v}.exe`;
    if (!fs.existsSync(file)) return null;
    const sha512 = crypto.createHash('sha512');
    const sha256 = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) { sha512.update(chunk); sha256.update(chunk); }
    return { sha512: sha512.digest('base64'), sha256: sha256.digest('hex') };
  },
  head: () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  wait: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
};

try {
  const { tag, ready, problems, how, note } = await checkRelease(io, { version, draft });
  if (ready) {
    console.log(`${tag}: one ${draft ? 'draft' : 'release, latest'}, installer + blockmap + latest.yml, hashes match (${how}). Ready${draft ? ' to publish' : ''}.`);
  } else {
    console.error(`${tag}: NOT READY\n- ${problems.join('\n- ')}`);
    process.exitCode = 1;
  }
  if (note) console.log(note);
} catch (err) {
  console.error(`v${version}: NOT CHECKED, ${err.message}`);
  process.exitCode = 1;
}
