// Whether a release is one the in-app updater can install. check-release.mjs
// runs this against GitHub, test/release-verdict.test.js against stubbed
// answers.
import crypto from 'node:crypto';

export const REPO = 'Kyogrim/stream-lurker';
const SITE = `https://github.com/${REPO}`;
const FEED_TRIES = 7;
const FEED_RETRY_MS = 5000;

export const installerName = (version) => `Stream-Lurker-Setup-${version}.exe`;

// The version the updater offers: installed copies are betas, and for those
// electron-updater takes the first tag in releases.atom that is a valid
// version and not an alpha or a channel of its own (GitHubProvider.js in
// electron-updater 6.8.9). It never asks which release is "latest", and the
// feed also lists tags that have no release at all.
export function feedTag(atom) {
  for (const entry of String(atom).split(/<entry[\s>]/).slice(1)) {
    const tag = /<link\b[^>]*\bhref="[^"]*\/tag\/([^"/]+)"/.exec(entry)?.[1];
    const version = tag && /^v?\d+\.\d+\.\d+(?:-([0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z.-]+)?$/.exec(tag);
    if (version && (version[1] === undefined || version[1] === 'beta')) return tag;
  }
  return null;
}

// The fields of electron-builder's latest.yml that decide a download. `file`
// is the first entry of `files:`, which is the one the updater uses; the
// top-level path and sha512 are kept for old versions of it.
export function parseLatestYml(text) {
  const yml = String(text).replace(/\r\n/g, '\n');
  const field = (block, name) => {
    const m = new RegExp(`^(?:  - |    )?${name}: *(.+?) *$`, 'm').exec(block);
    return m ? m[1].replace(/^(['"])(.*)\1$/, '$2') : undefined;
  };
  const files = /^files:\n((?:[ -].*(?:\n|$))*)/m.exec(yml);
  const first = files ? files[1].split(/^(?= *- )/m)[0] : '';
  const rest = files ? yml.replace(files[0], '') : yml;
  return {
    version: field(rest, 'version'),
    path: field(rest, 'path'),
    sha512: field(rest, 'sha512'),
    file: { url: field(first, 'url'), sha512: field(first, 'sha512'), size: Number(field(first, 'size')) },
  };
}

// The release to look at when a tag has more than one: the updater needs the
// one holding latest.yml.
function pickRelease(releases) {
  return releases.find(r => r.assets.some(a => a.name === 'latest.yml')) || releases[0];
}

// An upload that broke off stays listed in another state than "uploaded".
const uploaded = (release, name) => release?.assets.find(a => a.name === name && (a.state || 'uploaded') === 'uploaded');

// GitHub's own sha256 of the upload stands in for downloading it, but only
// next to the file that was uploaded. On a draft, dist/ is that file, and any
// difference is an upload gone wrong. A live release takes no uploads any
// more, so there dist/ may just have been built again: when it is not what
// latest.yml (sha512) and GitHub describe, only the published file can say
// what installed copies get.
export function needsDownload(local, asset, { draft = true, sha512 } = {}) {
  if (!local || !asset?.digest) return true;
  return !draft && (local.sha512 !== sha512 || asset.digest !== `sha256:${local.sha256}`);
}

// The decision, from what was read:
//   draft     true before publishing (--draft), false for a published release
//   head      the commit the draft must tag (draft only)
//   feed      { status, tag } of releases.atom, read without a login
//   releases  the API's releases on this tag, drafts included
//   latest    the API's releases/latest
//   yml       { status, text } of latest.yml
//   local     { sha512, sha256 } of the installer in dist/, or null
//   remote    { status, sha512 } of the uploaded installer, or null when it
//             was not downloaded
//   blockmap  HTTP status of the public blockmap
// Resolves { tag, ready, problems, how }; how says what the hash was compared
// with, and is set only when a comparison ran and held. note, when there is
// one, is something to know that is wrong with dist/, not with the release.
export function releaseVerdict({ version, draft = false, head, feed, releases = [], latest, yml, local = null, remote = null, blockmap }) {
  const tag = `v${version}`;
  const installer = installerName(version);
  const problems = [];
  let note = null;
  const done = (how = null) => ({ tag, ready: problems.length === 0, problems, how, ...(note && { note }) });

  if (!draft) {
    if (feed.status !== 200) {
      problems.push(`the repo or its feed is not public (HTTP ${feed.status}): no installed copy can update`);
      return done();
    }
    if (feed.tag !== tag) problems.push(`the releases feed offers installed copies ${feed.tag || 'no version'}, not ${tag}`);
  }

  if (releases.length !== 1) {
    const list = releases.map(r => `${r.id}${r.draft ? ' (draft)' : ''} [${r.assets.map(a => a.name).join(', ')}]`).join('; ');
    problems.push(`${releases.length} releases on ${tag} (want 1)${list ? `: ${list}` : ''}`);
  }
  const release = pickRelease(releases);
  if (!release) return done();

  for (const want of ['latest.yml', installer, `${installer}.blockmap`]) {
    if (!uploaded(release, want)) problems.push(`${want} missing from release ${release.id}`);
  }
  if (draft) {
    if (!release.draft) problems.push('the release is already published; check it without --draft');
    else if (release.target_commitish !== head) {
      problems.push(`publishing would tag ${release.target_commitish}, not HEAD: gh release edit ${tag} --target ${head}`);
    }
  } else {
    if (release.draft) problems.push('the release is a draft');
    if (latest.tag_name !== tag || latest.id !== release.id) {
      problems.push(`GitHub's latest release is ${latest.tag_name} (${latest.id}), not the ${tag} release with latest.yml`);
    }
    if (blockmap !== 200) problems.push(`${installer}.blockmap download answered ${blockmap}`);
  }

  const asset = uploaded(release, installer);
  if (!uploaded(release, 'latest.yml') || !asset) return done();
  if (yml.status !== 200) {
    problems.push(`latest.yml download answered ${yml.status}`);
    return done();
  }

  const info = parseLatestYml(yml.text);
  if (info.version !== version) problems.push(`latest.yml says version ${info.version}`);
  for (const [name, value] of [['path', info.path], ['files[0].url', info.file.url]]) {
    if (value !== installer) problems.push(`latest.yml ${name} is ${value}, not ${installer}`);
  }
  if (info.file.size !== asset.size) problems.push(`latest.yml says ${info.file.size} bytes, the uploaded installer has ${asset.size}`);
  if (info.sha512 !== info.file.sha512) problems.push('latest.yml has two different sha512 values for the installer');

  // The updater refuses a download whose sha512 is not files[0].sha512.
  let how = null;
  if (draft && local && local.sha512 !== info.file.sha512) problems.push('latest.yml sha512 does not match the installer in dist/');
  if (draft && local && asset.digest && asset.digest !== `sha256:${local.sha256}`) problems.push('the uploaded installer is not the one in dist/');
  if (!draft && local && remote?.status === 200 && remote.sha512 !== local.sha512) {
    note = 'dist/ holds another build than the published one. Installed copies get the published one; to ship the one in dist/, bump the version.';
  }
  if (remote && remote.status !== 200) problems.push(`${installer} download answered ${remote.status}`);
  else if (remote && remote.sha512 !== info.file.sha512) problems.push('latest.yml sha512 does not match the uploaded installer');
  else if (remote) how = 'the uploaded installer, downloaded, against latest.yml';
  else if (!needsDownload(local, asset, { draft, sha512: info.file.sha512 })) how = "dist/ against latest.yml, and against GitHub's digest of the upload";
  else problems.push('the installer hash was not verified');
  return done(problems.length ? null : how);
}

async function hashOf(chunks) {
  const sha512 = crypto.createHash('sha512');
  for await (const chunk of chunks) sha512.update(chunk);
  return sha512.digest('base64');
}

async function textOf(chunks) {
  const parts = [];
  for await (const chunk of chunks) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts).toString('utf8');
}

// A release can take a moment to reach the feed. A private repo answers 404
// however long this waits.
async function readFeed(io, tag) {
  for (let tries = FEED_TRIES; ; tries--) {
    const res = await io.get(`${SITE}/releases.atom`);
    const feed = { status: res.status, tag: res.status === 200 ? feedTag(await res.text()) : null };
    if (feed.tag === tag || feed.status === 404 || tries <= 1) return feed;
    await io.wait(FEED_RETRY_MS);
  }
}

// Reads what releaseVerdict needs, through:
//   io.api(path)       a signed-in GET on the repo's REST API, as JSON
//   io.asset(id)       a release asset's bytes, signed in, as async chunks
//   io.get(url, init)  fetch, with no login: what installed copies can reach
//   io.local(version)  { sha512, sha256 } of the installer in dist/, or null
//   io.head()          the checked-out commit
//   io.wait(ms)
// A draft and its files are not public, so --draft reads only through the API.
export async function checkRelease(io, { version, draft = false }) {
  const tag = `v${version}`;
  const installer = installerName(version);
  const facts = { version, draft };
  if (draft) facts.head = io.head();
  else {
    facts.feed = await readFeed(io, tag);
    if (facts.feed.status !== 200) return releaseVerdict(facts);
  }

  facts.releases = (await io.api('releases?per_page=100')).filter(r => r.tag_name === tag);
  if (!draft) facts.latest = await io.api('releases/latest');
  const release = pickRelease(facts.releases);
  const open = async (name) => {
    if (draft) return { status: 200, body: io.asset(uploaded(release, name).id) };
    return io.get(`${SITE}/releases/download/${tag}/${name}`);
  };

  if (uploaded(release, 'latest.yml')) {
    const res = await open('latest.yml');
    facts.yml = { status: res.status, text: res.status === 200 ? await textOf(res.body) : '' };
  }
  if (!draft) facts.blockmap = (await io.get(`${SITE}/releases/download/${tag}/${installer}.blockmap`, { method: 'HEAD' })).status;
  const asset = uploaded(release, installer);
  if (asset && facts.yml?.status === 200) {
    facts.local = await io.local(version);
    const { sha512 } = parseLatestYml(facts.yml.text).file;
    if (needsDownload(facts.local, asset, { draft, sha512 })) {
      const res = await open(installer);
      facts.remote = { status: res.status, sha512: res.status === 200 ? await hashOf(res.body) : null };
    } else if (!draft) {
      // The bytes are known from the digest; what is left is whether the
      // public link reaches them.
      const { status } = await io.get(`${SITE}/releases/download/${tag}/${installer}`, { method: 'HEAD' });
      if (status !== 200) facts.remote = { status };
    }
  }
  return releaseVerdict(facts);
}
