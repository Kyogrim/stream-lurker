// Gate tests for main/kick-scan.js against a fake Kick that knows channels by
// slug only, as the real API does. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { SLUG_RETRY_MS, createKickSlugs, checkKickChannel } = require('../main/kick-scan');

const T0 = Date.UTC(2026, 11, 25, 8, 0, 0);

// channels: slug -> { username, live } | an HTTP status | 'throw' | raw text.
function fakeKick(channels) {
  const calls = [];
  const logs = [];
  const slugs = createKickSlugs();
  const inits = [];
  const request = async (url, init) => {
    const slug = url.replace('https://kick.com/api/v1/channels/', '');
    calls.push(slug);
    inits.push(init);
    const c = Object.hasOwn(channels, slug) ? channels[slug] : 404;
    if (c === 'throw') throw new Error('timed out after 15s');
    if (typeof c === 'number') return { status: c, ok: false, text: '' };
    if (typeof c === 'string') return { status: 200, ok: true, text: c };
    const livestream = c.live ? { session_title: 'Title', viewer_count: 7, categories: [{ name: 'Slots' }], created_at: '2026-10-19 09:00:17' } : null;
    return { status: 200, ok: true, text: JSON.stringify({ slug, user: { username: c.username }, livestream }) };
  };
  return {
    calls, inits, logs, slugs, channels,
    check: (username, now = T0) => checkKickChannel(username, { request, log: t => logs.push(t), userAgent: 'ua/1', slugs, now }),
  };
}

test('10: a name whose channel lives at the "-" address is found there, under the monitored name', async () => {
  const kick = fakeKick({ 'foo-bar': { username: 'Foo_Bar', live: true } });
  assert.deepEqual(await kick.check('Foo_Bar'), {
    platform: 'kick', username: 'Foo_Bar', isLive: true, title: 'Title', viewerCount: 7, category: 'Slots',
    liveSince: '2026-10-19T09:00:17.000Z', resolvedUrl: 'https://kick.com/foo-bar',
  });
  assert.deepEqual(kick.calls, ['foo_bar', 'foo-bar']);
  assert.deepEqual(kick.logs, ['[Kick] Foo_Bar is at https://kick.com/foo-bar.']);
  // Remembered: the next scan makes one request and says nothing new, live or not.
  kick.channels['foo-bar'].live = false;
  const next = await kick.check('foo_bar');
  assert.deepEqual([next.isLive, next.error, next.resolvedUrl], [false, undefined, 'https://kick.com/foo-bar']);
  assert.deepEqual(kick.calls, ['foo_bar', 'foo-bar', 'foo-bar']);
  assert.equal(kick.logs.length, 1);
  assert.equal(kick.slugs.slugFor('FOO_BAR'), 'foo-bar');
  // A check that then fails still says where the channel's page is.
  kick.channels['foo-bar'] = 403;
  const blocked = await kick.check('foo_bar');
  assert.deepEqual([blocked.error, blocked.resolvedUrl], ['Status 403', 'https://kick.com/foo-bar']);
});

test('10: every "_" is replaced, and the request is the one Kick always got', async () => {
  const kick = fakeKick({ 'a-b-c': { username: 'A_B_c', live: true } });
  assert.equal((await kick.check('a_b_c')).isLive, true);
  for (const init of kick.inits) {
    assert.deepEqual(init, { headers: { 'User-Agent': 'ua/1', 'Accept': 'application/json', 'Accept-Language': 'en-US,en;q=0.9' } });
  }
});

test('10: a "-" channel that belongs to somebody else is never attached to the entry', async () => {
  const kick = fakeKick({ 'foo-bar': { username: 'foo-bar', live: true } });
  const r = await kick.check('foo_bar');
  assert.deepEqual([r.isLive, r.error, r.resolvedUrl], [false, 'Status 404', 'https://kick.com/foo_bar']);
  assert.equal(kick.slugs.slugFor('foo_bar'), 'foo_bar');
  // An answer that does not say whose channel it is does not count either.
  for (const body of ['{"livestream":{}}', '{"user":{"username":null},"livestream":{}}', '[]']) {
    const odd = await fakeKick({ 'foo-bar': body }).check('foo_bar');
    assert.equal(odd.error, 'Status 404', body);
  }
});

test('10: a name that keeps its "_", and one without any, cost one request', async () => {
  const kick = fakeKick({ zullyy_cs: { username: 'zullyy_cs', live: true }, 'zullyy-cs': { username: 'other', live: false } });
  assert.equal((await kick.check('zullyy_cs')).isLive, true);
  assert.equal((await kick.check('deleted')).error, 'Status 404');
  assert.equal((await kick.check('with-dash')).error, 'Status 404');
  assert.deepEqual(kick.calls, ['zullyy_cs', 'deleted', 'with-dash']);
});

test('10: a name found under neither address is retried once an hour, not on every scan', async () => {
  const kick = fakeKick({});
  for (let i = 0; i < 5; i++) assert.equal((await kick.check('no_one', T0 + i * 3 * 60000)).error, 'Status 404');
  assert.deepEqual(kick.calls, ['no_one', 'no-one', 'no_one', 'no_one', 'no_one', 'no_one']);
  kick.channels['no-one'] = { username: 'no_one', live: true };
  assert.equal((await kick.check('no_one', T0 + SLUG_RETRY_MS)).isLive, true);
});

test('10: a second request that fails keeps the 404 and is tried again on the next scan', async () => {
  for (const failure of ['throw', 403, 500, '<html>not json']) {
    const kick = fakeKick({ 'foo-bar': failure });
    const r = await kick.check('foo_bar');
    assert.deepEqual([r.isLive, r.error], [false, 'Status 404'], String(failure));
    kick.channels['foo-bar'] = { username: 'foo_bar', live: true };
    assert.equal((await kick.check('foo_bar', T0 + 1000)).isLive, true, String(failure));
  }
});

test('10: only a 404 is worth a second address; a block or an outage is not', async () => {
  const kick = fakeKick({ foo_bar: 403, down_now: 'throw' });
  assert.equal((await kick.check('foo_bar')).error, 'Status 403');
  assert.equal((await kick.check('down_now')).error, 'timed out after 15s');
  assert.deepEqual(kick.calls, ['foo_bar', 'down_now']);
  assert.deepEqual(kick.logs, ['Kick check for foo_bar blocked by Cloudflare (403).', 'Kick check failed for down_now: timed out after 15s']);
});

test('10: a remembered address that is gone is looked for again from the name', async () => {
  const kick = fakeKick({ 'foo-bar': { username: 'foo_bar', live: true } });
  await kick.check('foo_bar');
  delete kick.channels['foo-bar'];
  kick.channels.foo_bar = { username: 'foo_bar', live: true };
  assert.equal((await kick.check('foo_bar')).error, 'Status 404');
  const r = await kick.check('foo_bar');
  assert.deepEqual([r.isLive, r.resolvedUrl], [true, 'https://kick.com/foo_bar']);
});

test('a channel answer: offline is clean, anything unreadable is an error', async () => {
  const kick = fakeKick({ off: { username: 'off', live: false }, html: '<html>', nul: 'null', bare: JSON.stringify({ user: { username: 'bare' }, livestream: {} }) });
  assert.deepEqual(await kick.check('off'), {
    platform: 'kick', username: 'off', isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', resolvedUrl: 'https://kick.com/off',
  });
  assert.equal((await kick.check('html')).error, 'Kick returned a response that is not JSON');
  assert.equal((await kick.check('nul')).error, 'Kick returned an unexpected response');
  const bare = await kick.check('bare');
  assert.deepEqual([bare.isLive, bare.title, bare.viewerCount, bare.category, bare.liveSince], [true, 'Live Stream', 0, 'Gaming', '']);
});

test('a start Kick sends in an unknown form keeps its text as the session id', async () => {
  const kick = fakeKick({ odd: JSON.stringify({ user: { username: 'odd' }, livestream: { created_at: 'soon' } }) });
  const r = await kick.check('odd');
  assert.deepEqual([r.isLive, r.liveSince, r.sessionId], [true, '', 'soon']);
});
