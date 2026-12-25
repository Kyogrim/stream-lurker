// How a release is published: the build uploads into a draft made beforehand,
// and publishing that draft is what creates the tag.
//   audit 52  electron-builder uploads the installer and the blockmap at the
//             same time, and each upload could create its own release
//   audit 55  a tag pushed before the build is what the updater is offered,
//             and it has no latest.yml until the build is up
// Run: node --test test/release-config.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const pkg = JSON.parse(read('package.json'));

test('audit 52: the build publishes to a draft, so nothing half-uploaded is ever live', () => {
  assert.equal(pkg.build.publish.length, 1);
  assert.equal(pkg.build.publish[0].releaseType, 'draft');
  // The updater reads owner and repo; the check script must look there too.
  const { owner, repo } = pkg.build.publish[0];
  assert.match(read('scripts/release-verdict.mjs'), new RegExp(`REPO = '${owner}/${repo}'`));
});

for (const doc of ['CLAUDE.md', 'AGENTS.md']) {
  test(`audit 52/55: ${doc} makes the draft first and never pushes the tag`, () => {
    const text = read(doc);
    const start = text.indexOf('\n### Releasing\n');
    assert.ok(start > 0);
    const section = text.slice(start, text.indexOf('\n### ', start + 5));
    const steps = /```bash\n([\s\S]*?)```/.exec(section)[1];
    const order = ['gh release create "v$V" --draft --target "$(git rev-parse HEAD)"', 'npm run release', 'check-release.mjs --draft', 'gh release edit "v$V" --draft=false --latest', 'node scripts/check-release.mjs\n', 'git fetch --tags origin'];
    const at = order.map(step => steps.indexOf(step));
    order.forEach((step, i) => assert.ok(at[i] >= 0, `missing: ${step}`));
    assert.deepEqual(at, [...at].sort((a, b) => a - b), 'in this order');
    assert.doesNotMatch(steps, /git tag|git push origin v/);
  });

  test(`${doc} says what a live release still takes, and only what is true of the uploads and the updater`, () => {
    const text = read(doc);
    // electron-publish skips a live release with a warning (the publisher test
    // below), and takes a draft on the tag with or without the v.
    assert.match(text, /\*\*A live release takes no more uploads\.\*\*/);
    assert.doesNotMatch(text, /the `v` counts/);
    // describeUpdateError has its own words for it.
    assert.doesNotMatch(text, /Cannot find latest\.yml/);
  });
}

// electron-builder's publisher. A dev dependency, so a runtime-only install has
// none. Looked for here only: a worktree inside another checkout would
// otherwise find that one's version.
const PUBLISHER = path.join(ROOT, 'node_modules', 'electron-publish');
const installed = fs.existsSync(PUBLISHER);

// The installed GitHub publisher uploading a build to an in-memory GitHub.
// electron-builder starts the installer and the blockmap together and, until
// its publisher cache is fixed (PublishManager.getOrCreatePublisher), gives
// each upload a publisher of its own, so each looks for the release itself.
// Resolves the releases it ends with.
async function uploadBuild({ releaseType, existing }) {
  const load = createRequire(path.join(PUBLISHER, 'package.json'));
  const { httpExecutor, log } = load('builder-util');
  const { GitHubPublisher } = load(PUBLISHER);
  const saved = { request: httpExecutor.request, doApiRequest: httpExecutor.doApiRequest, info: log.info, warn: log.warn };
  const releases = [];
  const create = (r) => {
    const id = releases.length + 1;
    releases.unshift({ id, assets: [], upload_url: `https://uploads.github.com/repos/o/r/releases/${id}/assets{?name}`, published_at: r.draft ? null : new Date().toISOString(), ...r });
    return releases[0];
  };
  existing.forEach(create);
  const answer = () => new Promise(resolve => setImmediate(resolve));
  log.info = () => {};
  log.warn = () => {};
  httpExecutor.request = async (_options, _cancel, data) => { await answer(); return JSON.stringify(data ? create(data) : releases); };
  httpExecutor.doApiRequest = async ({ path: p }) => {
    await answer();
    const [, id, name] = /releases\/(\d+)\/assets\?name=(.+)$/.exec(p);
    releases.find(r => r.id === Number(id)).assets.push(name);
  };
  const upload = name => new GitHubPublisher({ cancellationToken: null, progress: null }, { provider: 'github', owner: 'o', repo: 'r', token: 'x'.repeat(40), releaseType }, '9.9.9-beta', { publish: 'always' })
    .upload({ file: name, fileContent: Buffer.from(name), safeArtifactName: name });
  try {
    await Promise.all([upload('setup.exe'), upload('setup.exe.blockmap')]);
    await upload('latest.yml');
    return releases.map(r => ({ draft: r.draft, assets: r.assets.sort() }));
  } finally {
    Object.assign(httpExecutor, { request: saved.request, doApiRequest: saved.doApiRequest });
    Object.assign(log, { info: saved.info, warn: saved.warn });
  }
}

test('audit 52: with the draft made first, the installed publisher puts all three files in it', { skip: !installed && 'electron-builder is not installed' }, async () => {
  const { releaseType } = pkg.build.publish[0];
  const all = ['latest.yml', 'setup.exe', 'setup.exe.blockmap'];
  assert.deepEqual(await uploadBuild({ releaseType, existing: [{ tag_name: 'v9.9.9-beta', draft: true }] }), [{ draft: true, assets: all }]);
  // Without it the upload still splits, which is why the draft comes first;
  // as drafts, at least neither half is live.
  const split = await uploadBuild({ releaseType, existing: [] });
  assert.deepEqual(split.flatMap(r => r.assets).sort(), all);
  assert.ok(split.every(r => r.draft), JSON.stringify(split));
});

test('what Releasing says about uploads: none to a live release, and a draft on the tag without the v takes them too', { skip: !installed && 'electron-builder is not installed' }, async () => {
  const { releaseType } = pkg.build.publish[0];
  assert.deepEqual(await uploadBuild({ releaseType, existing: [{ tag_name: 'v9.9.9-beta', draft: false }] }), [{ draft: false, assets: [] }]);
  const [bare, ...more] = await uploadBuild({ releaseType, existing: [{ tag_name: '9.9.9-beta', draft: true }] });
  assert.deepEqual([bare.assets.length, more], [3, []]);
});
