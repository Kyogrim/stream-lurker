// The release check (scripts/release-verdict.mjs, run by check-release.mjs)
// against stubbed GitHub answers: it says Ready only for a release the in-app
// updater can install, and only after comparing the installer's hash.
//   audit 53/64  no installer in dist/ skipped the hash and still said
//                "hashes match"
//   audit 65     the releases feed, which is what installed copies read, was
//                never looked at
//   rebuilt      a build made after publishing left another installer in
//                dist/, and a good live release was called NOT READY
// Run: node --test test/release-verdict.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
let mod;
test.before(async () => { mod = await import(pathToFileURL(path.join(SCRIPTS, 'release-verdict.mjs')).href); });

const VERSION = '0.16.0-beta';
const TAG = `v${VERSION}`;
const EXE = `Stream-Lurker-Setup-${VERSION}.exe`;
const HEAD = 'a'.repeat(40);
const BYTES = Buffer.alloc(5000, 7);
const SHA512 = crypto.createHash('sha512').update(BYTES).digest('base64');
const SHA256 = crypto.createHash('sha256').update(BYTES).digest('hex');
const LOCAL = { sha512: SHA512, sha256: SHA256 };

// As electron-builder writes it.
const latestYml = ({ version = VERSION, url = EXE, fileSha = SHA512, size = BYTES.length, file = EXE, sha = SHA512 } = {}) =>
  `version: ${version}\nfiles:\n  - url: ${url}\n    sha512: ${fileSha}\n    size: ${size}\npath: ${file}\nsha512: ${sha}\nreleaseDate: '2026-12-25T01:02:03.456Z'\n`;

const asset = (id, name, extra = {}) => ({ id, name, size: 100, state: 'uploaded', digest: null, ...extra });
const release = (extra = {}) => ({
  id: 1, tag_name: TAG, draft: false, target_commitish: HEAD,
  assets: [asset(11, 'latest.yml'), asset(12, EXE, { size: BYTES.length, digest: `sha256:${SHA256}` }), asset(13, `${EXE}.blockmap`)],
  ...extra,
});
const published = (extra = {}) => ({
  version: VERSION, feed: { status: 200, tag: TAG }, releases: [release()], latest: { id: 1, tag_name: TAG },
  yml: { status: 200, text: latestYml() }, blockmap: 200, local: LOCAL, ...extra,
});
const drafted = (extra = {}) => ({
  version: VERSION, draft: true, head: HEAD, releases: [release({ draft: true })],
  yml: { status: 200, text: latestYml() }, local: LOCAL, ...extra,
});
const problems = facts => mod.releaseVerdict(facts).problems;
// Exactly one problem, matching `re`, and so never Ready.
function onlyProblem(facts, re, label) {
  const verdict = mod.releaseVerdict(facts);
  assert.equal(verdict.ready, false, label);
  assert.equal(verdict.how, null, `${label}: no claim about the hash`);
  assert.equal(verdict.problems.length, 1, `${label}: ${verdict.problems.join(' | ')}`);
  assert.match(verdict.problems[0], re, label);
}

test('a good release is Ready, published or as a draft, and says what the hash was compared with', () => {
  for (const facts of [published(), drafted()]) {
    assert.deepEqual(mod.releaseVerdict(facts), { tag: TAG, ready: true, problems: [], how: "dist/ against latest.yml, and against GitHub's digest of the upload" });
  }
  const { ready, how } = mod.releaseVerdict(published({ local: null, remote: { status: 200, sha512: SHA512 } }));
  assert.equal(ready, true);
  assert.match(how, /downloaded/);
});

test('audit 53/64: without a hash comparison the release is never Ready', () => {
  onlyProblem(published({ local: null }), /hash was not verified/, 'nothing in dist/, nothing downloaded');
  const noDigest = [release({ assets: release().assets.map(a => ({ ...a, digest: null })) })];
  onlyProblem(published({ releases: noDigest }), /hash was not verified/, 'dist/ alone does not say what was uploaded');
  assert.equal(mod.needsDownload(null, { digest: 'sha256:x' }), true);
  assert.equal(mod.needsDownload(LOCAL, { digest: null }), true);
  assert.equal(mod.needsDownload(LOCAL, { digest: 'sha256:x' }), false, 'a draft: any difference is a problem already');
  const digest = `sha256:${SHA256}`;
  assert.equal(mod.needsDownload(LOCAL, { digest }, { draft: false, sha512: SHA512 }), false);
  assert.equal(mod.needsDownload(LOCAL, { digest }, { draft: false, sha512: 'x' }), true);
  assert.equal(mod.needsDownload(LOCAL, { digest: 'sha256:x' }, { draft: false, sha512: SHA512 }), true);
});

test('audit 53/64: a wrong hash or size is caught, whichever field carries it', () => {
  const yml = fields => ({ yml: { status: 200, text: latestYml(fields) } });
  const remote = { status: 200, sha512: SHA512 };
  // files[0].sha512 is the one the updater checks.
  assert.ok(problems(drafted(yml({ fileSha: 'WRONG' }))).some(p => /two different sha512/.test(p)));
  assert.ok(problems(drafted(yml({ fileSha: 'WRONG' }))).some(p => /does not match the installer in dist/.test(p)));
  assert.ok(problems(published({ ...yml({ fileSha: 'WRONG' }), remote })).some(p => /does not match the uploaded installer/.test(p)));
  onlyProblem(published(yml({ sha: 'WRONG' })), /two different sha512/, 'top-level sha512');
  onlyProblem(published({ ...yml({ sha: 'WRONG', fileSha: 'WRONG' }), local: null, remote }), /does not match the uploaded installer/, 'both, by download');
  onlyProblem(drafted(yml({ sha: 'WRONG', fileSha: 'WRONG' })), /does not match the installer in dist/, 'both, by dist/');
  onlyProblem(published({ ...yml({ sha: 'WRONG', fileSha: 'WRONG' }), remote }), /does not match the uploaded installer/, 'both, live');
  onlyProblem(published(yml({ size: 4999 })), /says 4999 bytes, the uploaded installer has 5000/, 'size');
  onlyProblem(drafted({ local: { sha512: SHA512, sha256: 'other' } }), /uploaded installer is not the one in dist/, 'a short upload');
  onlyProblem(published({ local: { sha512: SHA512, sha256: 'other' }, remote: { status: 200, sha512: 'SHORT' } }), /does not match the uploaded installer/, 'a short upload, live');
  onlyProblem(published({ local: null, remote: { status: 404 } }), /download answered 404/, 'no installer behind the link');
});

test('rebuilt: another build in dist/ is held against a draft, not against a live release whose own hash holds', () => {
  const REBUILT = { sha512: 'REBUILT', sha256: 'rebuilt' };
  const live = mod.releaseVerdict(published({ local: REBUILT, remote: { status: 200, sha512: SHA512 } }));
  assert.deepEqual([live.ready, live.problems], [true, []]);
  assert.match(live.how, /the uploaded installer, downloaded/, 'never a claim about dist/');
  assert.match(live.note, /^dist\/ holds another build than the published one\..*bump the version/);
  assert.equal('note' in mod.releaseVerdict(published()), false);
  // latest.yml wrong and dist/ the very file that was uploaded: no other build.
  const badYml = mod.releaseVerdict(published({ yml: { status: 200, text: latestYml({ sha: 'WRONG', fileSha: 'WRONG' }) }, remote: { status: 200, sha512: SHA512 } }));
  assert.deepEqual([badYml.ready, badYml.note], [false, undefined]);
  // GitHub's digest alone is not a comparison with latest.yml.
  onlyProblem(published({ local: REBUILT }), /hash was not verified/, 'not downloaded');
  onlyProblem(published({ local: REBUILT, remote: { status: 404 } }), /download answered 404/, 'not reachable');
  // Before publishing, dist/ is what was meant to be uploaded.
  assert.deepEqual(problems(drafted({ local: REBUILT })), ['latest.yml sha512 does not match the installer in dist/', 'the uploaded installer is not the one in dist/']);
  assert.equal(mod.releaseVerdict(drafted({ local: REBUILT })).note, undefined);
});

test('latest.yml for another version or file, or missing, is caught', () => {
  const yml = fields => ({ yml: { status: 200, text: latestYml(fields) } });
  onlyProblem(published(yml({ version: '0.15.0-beta' })), /says version 0\.15\.0-beta/, 'version');
  onlyProblem(published(yml({ file: 'x.exe' })), /path is x\.exe/, 'path');
  onlyProblem(published(yml({ url: 'x.exe' })), /files\[0\]\.url is x\.exe/, 'url');
  onlyProblem(published({ yml: { status: 404, text: 'Not Found' } }), /latest\.yml download answered 404/, 'not reachable: one line, not one per field');
  const without = name => [release({ assets: release().assets.filter(a => a.name !== name) })];
  for (const name of ['latest.yml', EXE, `${EXE}.blockmap`]) {
    onlyProblem(published({ releases: without(name) }), new RegExp(`^${name.replace(/\./g, '\\.')} missing`), name);
  }
  const broken = [release({ assets: release().assets.map(a => (a.name.endsWith('.blockmap') ? { ...a, state: 'starter' } : a)) })];
  onlyProblem(published({ releases: broken }), /blockmap missing/, 'an upload that broke off');
});

test('the v0.15.0-beta split: two releases on one tag, the newer without latest.yml', () => {
  const stray = release({ id: 2, assets: [asset(23, `${EXE}.blockmap`)] });
  const main = release({ assets: release().assets.filter(a => !a.name.endsWith('.blockmap')) });
  const found = problems(published({ releases: [stray, main], latest: { id: 2, tag_name: TAG } }));
  assert.ok(found.some(p => /^2 releases on v0\.16\.0-beta \(want 1\): 2 \[.*blockmap\]; 1 \[latest\.yml/.test(p)), found.join('\n'));
  assert.ok(found.some(p => /latest release is v0\.16\.0-beta \(2\)/.test(p)));
  // A draft left over on the tag counts, and is named as one.
  assert.match(problems(published({ releases: [release(), release({ id: 3, draft: true })] }))[0], /3 \(draft\)/);
  assert.match(problems(published({ releases: [] }))[0], /^0 releases on v0\.16\.0-beta \(want 1\)$/);
});

test('a draft is a problem once it should be public, and required before', () => {
  onlyProblem(published({ releases: [release({ draft: true })] }), /the release is a draft/, 'final');
  onlyProblem(drafted({ releases: [release()] }), /already published/, '--draft');
  // GitHub makes the tag from the draft's target when it is published.
  onlyProblem(drafted({ releases: [release({ draft: true, target_commitish: 'main' })] }), /would tag main, not HEAD: gh release edit v0\.16\.0-beta --target a{40}/, 'target');
});

// ── What installed copies read ──────────────────────────────────────────────

const entry = tag => `<entry><id>tag:github.com,2008:Repository/1/${tag}</id><updated>2026-12-25T00:00:00Z</updated><link rel="alternate" type="text/html" href="https://github.com/Kyogrim/stream-lurker/releases/tag/${tag}"/><title>x</title></entry>`;
const atom = (...tags) => `<?xml version="1.0"?><feed><link type="text/html" rel="alternate" href="https://github.com/Kyogrim/stream-lurker/releases"/>${tags.map(entry).join('')}</feed>`;

test('audit 65: the feed is read as the updater reads it', () => {
  const pick = (...tags) => mod.feedTag(atom(...tags));
  assert.equal(pick('v0.16.0-beta', 'v0.15.0-beta'), 'v0.16.0-beta');
  assert.equal(pick('nightly', 'v1.2', 'v0.16.0-beta'), 'v0.16.0-beta', 'not a version');
  assert.equal(pick('v0.17.0-alpha', 'v0.17.0-rc.1', 'v0.16.0-beta'), 'v0.16.0-beta', 'channels a beta is not offered');
  assert.equal(pick('v1.0.0', 'v0.16.0-beta'), 'v1.0.0');
  assert.equal(pick('0.17.0-beta.2'), '0.17.0-beta.2');
  assert.equal(pick(), null);
  assert.equal(mod.feedTag('Not Found'), null);
});

test('audit 65: the updater picks the same tag from the same feed', async () => {
  // The installed electron-updater's own provider, given each feed. If an
  // upgrade moves it or changes its rule, feedTag has to follow.
  const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider');
  const { SemVer } = createRequire(require.resolve('electron-updater'))('semver'); // its own copy, as in the app
  for (const tags of [['v0.16.0-beta', 'v0.15.0-beta'], ['nightly', 'v1.2', 'v0.16.0-beta'], ['v0.17.0-alpha', 'v0.17.0-rc.1', 'v0.16.0-beta'], ['v1.0.0', 'v0.16.0-beta']]) {
    const executor = { request: async o => (o.path.endsWith('.atom') ? atom(...tags) : latestYml()) };
    const updater = { allowPrerelease: true, channel: null, currentVersion: new SemVer('0.15.0-beta'), fullChangelog: false };
    const provider = new GitHubProvider({ provider: 'github', owner: 'Kyogrim', repo: 'stream-lurker' }, updater, { executor, platform: 'win32', isUseMultipleRangeRequest: true });
    assert.equal((await provider.getLatestVersion()).tag, mod.feedTag(atom(...tags)), tags.join(', '));
  }
});

test('audit 65: a private repo is one line that says so; a newer tag in the feed is a problem', () => {
  onlyProblem(published({ feed: { status: 404, tag: null }, yml: undefined }), /not public \(HTTP 404\): no installed copy can update/, 'private');
  // releases/latest is right here, and every installed beta would still fail.
  onlyProblem(published({ feed: { status: 200, tag: 'v0.17.0-beta' } }), /feed offers installed copies v0\.17\.0-beta, not v0\.16\.0-beta/, 'bare tag');
  onlyProblem(published({ latest: { id: 9, tag_name: 'v0.15.0-beta' } }), /latest release is v0\.15\.0-beta/, 'latest');
});

// ── Reading GitHub ──────────────────────────────────────────────────────────

// A stub of what check-release.mjs passes in, recording every read.
function stubIo({ feeds = [atom(TAG)], releases = [release()], local = null, bytes = BYTES, yml = latestYml(), links = 200 } = {}) {
  const calls = [];
  const io = {
    api: async p => { calls.push(`api ${p}`); return p === 'releases/latest' ? { id: 1, tag_name: TAG } : [...releases, release({ id: 99, tag_name: 'v0.15.0-beta' })]; },
    async *asset(id) { calls.push(`asset ${id}`); const all = id === 11 ? Buffer.from(yml) : bytes; yield all.subarray(0, 100); yield all.subarray(100); },
    get: async (url, init = {}) => {
      const name = url.split('/').at(-1);
      calls.push(`${init.method || 'GET'} ${name}`);
      if (name === 'releases.atom') { const next = feeds.length > 1 ? feeds.shift() : feeds[0]; return typeof next === 'number' ? new Response('', { status: next }) : new Response(next); }
      if (links !== 200) return new Response('', { status: links });
      return new Response(init.method === 'HEAD' ? null : name === 'latest.yml' ? yml : bytes);
    },
    local: async v => { calls.push(`local ${v}`); return local; },
    head: () => HEAD,
    wait: async ms => { calls.push(`wait ${ms}`); },
  };
  return { io, calls };
}

test('a published release: hashed from dist/ when it is there, from the download when it is not', async () => {
  const here = stubIo({ local: LOCAL });
  assert.equal((await mod.checkRelease(here.io, { version: VERSION })).ready, true);
  assert.ok(here.calls.includes(`HEAD ${EXE}`) && !here.calls.includes(`GET ${EXE}`), 'no 112 MB download');

  const away = stubIo();
  const verdict = await mod.checkRelease(away.io, { version: VERSION });
  assert.deepEqual([verdict.ready, verdict.problems], [true, []]);
  assert.ok(away.calls.includes(`GET ${EXE}`));
  // Built again since: the published file decides, and is hashed in full.
  const rebuilt = stubIo({ local: { sha512: 'REBUILT', sha256: 'rebuilt' } });
  const other = await mod.checkRelease(rebuilt.io, { version: VERSION });
  assert.deepEqual([other.ready, other.problems], [true, []]);
  assert.ok(rebuilt.calls.includes(`GET ${EXE}`));
  assert.match(other.note, /dist\/ holds another build/);
  // What the old script called Ready: dist/ gone, and a wrong hash.
  const wrong = await mod.checkRelease(stubIo({ yml: latestYml({ sha: 'WRONG', fileSha: 'WRONG' }) }).io, { version: VERSION });
  assert.deepEqual(wrong.problems, ['latest.yml sha512 does not match the uploaded installer']);
  const short = await mod.checkRelease(stubIo({ bytes: BYTES.subarray(0, 1000) }).io, { version: VERSION });
  assert.equal(short.ready, false);
  // The digest vouches for the bytes, not for the public link to them.
  const dead = await mod.checkRelease(stubIo({ local: LOCAL, links: 404 }).io, { version: VERSION });
  assert.equal(dead.ready, false);
});

test('a draft is checked through the API only: nothing about it is public yet', async () => {
  const { io, calls } = stubIo({ releases: [release({ draft: true })] });
  const verdict = await mod.checkRelease(io, { version: VERSION, draft: true });
  assert.deepEqual([verdict.ready, verdict.problems], [true, []]);
  assert.deepEqual(calls, ['api releases?per_page=100', 'asset 11', `local ${VERSION}`, 'asset 12']);
});

test('audit 65: the feed is given about 30 seconds to catch up, a private repo none', async () => {
  const slow = stubIo({ feeds: [atom('v0.15.0-beta'), 502, atom(TAG)], local: LOCAL });
  assert.equal((await mod.checkRelease(slow.io, { version: VERSION })).ready, true);
  assert.equal(slow.calls.filter(c => c.startsWith('wait')).length, 2);

  const never = stubIo({ feeds: [atom('v0.15.0-beta')], local: LOCAL });
  assert.match((await mod.checkRelease(never.io, { version: VERSION })).problems[0], /feed offers installed copies v0\.15\.0-beta/);
  assert.equal(never.calls.filter(c => c.startsWith('wait')).reduce((ms, c) => ms + Number(c.slice(5)), 0), 30000);

  const hidden = stubIo({ feeds: [404] });
  assert.equal((await mod.checkRelease(hidden.io, { version: VERSION })).problems.length, 1);
  assert.deepEqual(hidden.calls, ['GET releases.atom'], 'and nothing else is asked');
});

test('check-release.mjs loads, and refuses a mistyped flag instead of checking the wrong thing', () => {
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'check-release.mjs'), '--drfat'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: .*\[--draft\] \[version\]/);
});
