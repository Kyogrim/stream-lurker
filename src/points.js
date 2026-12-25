// Channel Points auto-claimer module.
// Background poller that scans active Twitch lurks and auto-claims channel points.

import { state, appendLogMessage } from './state.js';
import { autoClaimPointsScript } from './inject.js';
import { guestReady, holdWhilePending, withTimeout } from './guest-call.js';

const POLL_INTERVAL_MS = 30_000;
// Past this a cell stops holding up the cells after it and the next poll.
const CLAIM_TIMEOUT_MS = 5_000;

let polling = false;
// Webviews whose last claim call has not settled (see guest-call.js).
const inFlight = new WeakSet();
async function claimOne(webview, username, timeoutMs, log) {
  try {
    // One round trip: the claim script is its own readiness probe, it does
    // nothing on a page without a chest.
    const call = webview.executeJavaScript(autoClaimPointsScript());
    holdWhilePending(webview, call, inFlight);
    if (await withTimeout(call, timeoutMs) === true) {
      log(`[Rewards - ${username}] Claimed channel points chest!`);
    }
  } catch (err) {
    log(`[Points - ${username}] Polling process error: ${err.message || err}`);
  }
}

// One pass over the Twitch cells. Options exist for the tests; the app calls it
// with none.
export async function pollOnce({
  cells = Array.from(document.querySelectorAll('.stream-grid-cell[data-platform="twitch"]')),
  timeoutMs = CLAIM_TIMEOUT_MS,
  log = appendLogMessage,
} = {}) {
  const cfg = state.currentConfig;
  if (!cfg) return;

  const wantPoints = cfg.autoClaimPoints !== false;
  if (!wantPoints) return;

  const jobs = [];
  for (const cell of cells) {
    const webview = cell.querySelector('webview');
    if (!webview || inFlight.has(webview) || !guestReady(cell, webview)) continue;
    jobs.push(claimOne(webview, cell.dataset.username, timeoutMs, log));
  }
  // In parallel and settled, so one slow or broken cell never skips the rest.
  await Promise.allSettled(jobs);
}

// One poll at a time. Safe only because every call inside is bounded by
// CLAIM_TIMEOUT_MS: a busy flag over an unbounded await would stop claiming
// for good after the first hang.
export async function pollTick(options) {
  if (polling) return false;
  polling = true;
  try {
    await pollOnce(options);
  } finally {
    polling = false;
  }
  return true;
}

export function startPointsPoller() {
  setInterval(() => {
    pollTick().catch(err => console.error('Error in Points poller:', err?.message || err));
  }, POLL_INTERVAL_MS);
}
