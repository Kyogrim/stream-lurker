// Kick live checks (the public v1 channel API). Network access is injected
// (`request` resolves to { status, ok, text }), so every rule here runs under
// plain Node in test/main-kick-scan.test.js.
//
// The API and the channel page are addressed by slug, and the slug is not
// always the name Kick shows: UnderGames_Kick lives at kick.com/undergames-kick
// (undergames_kick is a 404, on the API and as a page), while zullyy_cs keeps
// its underscore. Nothing in the name says which, so the name is asked for
// first and the '-' form only when that is a 404. The answer has to name the
// monitored channel: the '-' form can be somebody else's.

const { parseJsonBody } = require('./scan-fetch');
const { startFields } = require('./live-since');

const KICK_CHANNEL_URL = 'https://kick.com/api/v1/channels/';
// A name whose '-' form was no help either (a deleted channel, a typo) is not
// tried again for this long, or it would cost two requests on every scan. Not
// for the whole session: the app runs for weeks in the tray, and one odd
// answer must not hide a channel until the next restart.
const SLUG_RETRY_MS = 60 * 60 * 1000;

// Which slug each monitored name answered to, for as long as the app runs.
function createKickSlugs() {
  const found = new Map();  // name -> slug
  const failed = new Map(); // name -> when its '-' form was last tried in vain
  return {
    slugFor(username) {
      const name = String(username).toLowerCase();
      return found.get(name) || name;
    },
    // The other slug to try after `slug` came back 404, or ''.
    alternative(username, slug, now) {
      const name = String(username).toLowerCase();
      if (slug !== name) {
        // The remembered slug is gone: the next scan starts over from the name.
        found.delete(name);
        return '';
      }
      if (!name.includes('_')) return '';
      if (failed.has(name) && now - failed.get(name) < SLUG_RETRY_MS) return '';
      return name.replace(/_/g, '-');
    },
    remember(username, slug) {
      found.set(String(username).toLowerCase(), slug);
    },
    markFailed(username, now) {
      failed.set(String(username).toLowerCase(), now);
    },
  };
}

function parseChannel(text) {
  const data = parseJsonBody(text, 'Kick');
  if (!data || typeof data !== 'object') throw new Error('Kick returned an unexpected response');
  return data;
}

// One channel's scan result, under the monitored name whatever the slug: the
// watch history and every open cell are keyed on that name. resolvedUrl is the
// page the cell, its chat and its pop-out load.
async function checkKickChannel(username, { request, log, userAgent, slugs, now = Date.now() }) {
  let resolvedUrl = '';
  const result = (fields) => ({
    platform: 'kick', username, isLive: false, title: '', viewerCount: 0, category: '', liveSince: '', resolvedUrl, ...fields,
  });
  try {
    const ask = (slug) => {
      resolvedUrl = `https://kick.com/${slug}`;
      return request(`${KICK_CHANNEL_URL}${slug}`, {
        headers: { 'User-Agent': userAgent, 'Accept': 'application/json', 'Accept-Language': 'en-US,en;q=0.9' },
      });
    };

    const slug = slugs.slugFor(username);
    let response = await ask(slug);
    let data = null;

    const other = response.status === 404 ? slugs.alternative(username, slug, now) : '';
    if (other) {
      // Whatever goes wrong with this second request, the answer stays the
      // 404 of the first. Only a definite no is remembered.
      const second = await ask(other).catch(() => null);
      if (second && second.ok) {
        try { data = parseChannel(second.text); } catch (e) { /* not an answer */ }
      }
      const owner = data && data.user && typeof data.user.username === 'string' ? data.user.username : '';
      if (owner.toLowerCase() === String(username).toLowerCase()) {
        response = second;
        slugs.remember(username, other);
        log(`[Kick] ${username} is at ${resolvedUrl}.`);
      } else {
        if (data || (second && second.status === 404)) slugs.markFailed(username, now);
        data = null;
        resolvedUrl = `https://kick.com/${slug}`;
      }
    }

    if (!response.ok) {
      // 403 or 404
      if (response.status === 403) log(`Kick check for ${username} blocked by Cloudflare (403).`);
      else log(`Kick API for ${username} returned status: ${response.status}`);
      return result({ error: `Status ${response.status}` });
    }

    const ls = (data || parseChannel(response.text)).livestream;
    if (!ls) return result();
    return result({
      isLive: true,
      title: ls.session_title || 'Live Stream',
      viewerCount: ls.viewer_count || 0,
      category: ls.categories && ls.categories[0] ? ls.categories[0].name : 'Gaming',
      // Never the scan time: go-live dedupe is keyed on this. Kick sends
      // "2026-10-19 09:00:17", UTC with no zone, which the dashboard read
      // as local time (see live-since.js).
      ...startFields(ls.created_at),
    });
  } catch (err) {
    log(`Kick check failed for ${username}: ${err.message}`);
    return result({ error: err.message });
  }
}

module.exports = { SLUG_RETRY_MS, createKickSlugs, checkKickChannel };
