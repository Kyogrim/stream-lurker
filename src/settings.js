// Settings panel: hydrate inputs from config, save changes, and re-apply
// platform service toggles to the rest of the UI.

import { PLATFORMS, state, appendLogMessage } from './state.js';
import { renderMonitoredList } from './streamers.js';
import { renderStreamsGrid, updateStats } from './dashboard.js';
import { refreshFollowsList } from './follows.js';
import { renderLeaderboard } from './leaderboard.js';
import { renderLiveNow } from './live-now.js';
import { renderCalendar } from './calendar.js';
import { applyDefaultQuality } from './multi-lurk.js';

const DEFAULT_MAX_TABS = 2;

// Platforms that are not yet available — locked off in the UI ("Coming Soon")
// and force-disabled regardless of saved config so a stale rumbleEnabled:true
// can't re-enable them.
const LOCKED_PLATFORMS = ['rumble'];

// Pairs settings sliders with their value displays for hydration + live update.
const SLIDER_PAIRS = [
  { id: 'interval-slider', display: 'interval-display-val', configKey: 'checkInterval' },
  { id: 'max-twitch-tabs-slider', display: 'max-twitch-tabs-display-val', configKey: 'maxTwitchTabs', defaultVal: DEFAULT_MAX_TABS },
  { id: 'max-kick-tabs-slider', display: 'max-kick-tabs-display-val', configKey: 'maxKickTabs', defaultVal: DEFAULT_MAX_TABS },
  { id: 'max-youtube-tabs-slider', display: 'max-youtube-tabs-display-val', configKey: 'maxYoutubeTabs', defaultVal: DEFAULT_MAX_TABS },
  { id: 'max-rumble-tabs-slider', display: 'max-rumble-tabs-display-val', configKey: 'maxRumbleTabs', defaultVal: DEFAULT_MAX_TABS },
];

export function hydrateSettingsUI() {
  const cfg = state.currentConfig;
  if (!cfg) return;

  for (const { id, display, configKey, defaultVal } of SLIDER_PAIRS) {
    const slider = document.getElementById(id);
    const displayEl = document.getElementById(display);
    if (!slider || !displayEl) continue;
    const val = cfg[configKey] ?? defaultVal ?? '';
    slider.value = val;
    displayEl.textContent = val;
  }

  const autoOpenToggle = document.getElementById('auto-open-toggle');
  if (autoOpenToggle) autoOpenToggle.checked = !!cfg.autoOpen;

  for (const p of PLATFORMS) {
    const toggle = document.getElementById(`${p}-enabled-toggle`);
    if (!toggle) continue;
    if (LOCKED_PLATFORMS.includes(p)) {
      // Force locked platforms off and keep the toggle disabled.
      cfg[`${p}Enabled`] = false;
      toggle.checked = false;
      toggle.disabled = true;
    } else {
      toggle.checked = cfg[`${p}Enabled`] !== false;
    }
  }

  const twitchClientId = document.getElementById('twitch-client-id');
  const twitchClientSecret = document.getElementById('twitch-client-secret');
  if (twitchClientId) twitchClientId.value = cfg.twitchClientId || '';
  if (twitchClientSecret) twitchClientSecret.value = cfg.twitchClientSecret || '';

  const qualitySelect = document.getElementById('quality-select');
  if (qualitySelect) qualitySelect.value = cfg.defaultQuality || '160p';

  const autoClaimPointsToggle = document.getElementById('auto-claim-points-toggle');
  if (autoClaimPointsToggle) autoClaimPointsToggle.checked = cfg.autoClaimPoints !== false;

  const notificationsToggle = document.getElementById('notifications-toggle');
  if (notificationsToggle) notificationsToggle.checked = cfg.notificationsEnabled !== false;

  const launchOnStartupToggle = document.getElementById('launch-on-startup-toggle');
  if (launchOnStartupToggle) launchOnStartupToggle.checked = !!cfg.launchOnStartup;

  const startMinimizedToggle = document.getElementById('start-minimized-toggle');
  if (startMinimizedToggle) startMinimizedToggle.checked = !!cfg.startMinimized;
}

export function applyServiceToggles() {
  const cfg = state.currentConfig;
  if (!cfg) return;
  const on = Object.fromEntries(PLATFORMS.map(p => [p, cfg[`${p}Enabled`] !== false]));

  // 1. Manage Streamers radio options.
  for (const p of PLATFORMS) {
    document.querySelector(`.platform-option.${p}-opt`)?.classList.toggle('hidden', !on[p]);
  }
  const checkedRadio = document.querySelector('input[name="platform"]:checked');
  if (checkedRadio && !on[checkedRadio.value]) {
    const firstEnabled = PLATFORMS.find(p => on[p]);
    if (firstEnabled) {
      const targetRadio = document.querySelector(`input[name="platform"][value="${firstEnabled}"]`);
      if (targetRadio) targetRadio.checked = true;
    }
  }
  // With no platform left there is nothing to add a channel to.
  const addForm = document.getElementById('add-streamer-form');
  const noPlatform = !PLATFORMS.some(p => on[p]);
  addForm?.querySelectorAll('button[type="submit"], #streamer-username').forEach(el => {
    el.disabled = noPlatform;
    el.style.opacity = noPlatform ? '0.5' : ''; // a disabled .btn has no look of its own
  });

  // 2. Platform Logins cards.
  for (const p of PLATFORMS) {
    document.querySelector(`.login-card.${p}-login-card`)?.classList.toggle('hidden', !on[p]);
  }

  // 3. Leaderboard legend rows.
  for (const p of PLATFORMS) {
    document.querySelector(`.legend-${p}`)?.classList.toggle('hidden', !on[p]);
  }

  // 4. Follows panel: Twitch is the only platform whose follows can be listed.
  document.querySelector('.follows-import-panel')?.classList.toggle('hidden', !on.twitch);

  renderMonitoredList();
  renderStreamsGrid();
  updateStats();
  renderLiveNow();
}

// A Save button's result line, for a few seconds: the element's own text, or
// why the settings are not on disk. They are in effect either way, and main
// keeps trying to write them, so nothing on the page is rolled back.
function showSaveResult(el, res) {
  if (!el) return;
  el.dataset.savedText ??= el.textContent;
  const failed = res?.saved === false;
  el.textContent = failed
    ? `Not saved to disk: ${res.error}. The change is lost if Stream Lurker closes before it can be written.`
    : el.dataset.savedText;
  el.style.color = failed ? 'var(--danger-color)' : '';
  el.classList.remove('hidden');
  // Or the timer of an earlier click hides this one early.
  clearTimeout(el.hideTimer);
  el.hideTimer = setTimeout(() => el.classList.add('hidden'), failed ? 10000 : 3000);
}

export function setupSettingsHandlers() {
  const cfg = () => state.currentConfig;

  // Auto-open toggle.
  const autoOpenToggle = document.getElementById('auto-open-toggle');
  autoOpenToggle?.addEventListener('change', async () => {
    cfg().autoOpen = autoOpenToggle.checked;
    await window.api.saveConfig(cfg());
    appendLogMessage(`[System] Auto-open active streams is now ${cfg().autoOpen ? 'ENABLED' : 'DISABLED'}.`);
  });

  // Slider live displays.
  for (const { id, display } of SLIDER_PAIRS) {
    const slider = document.getElementById(id);
    const displayEl = document.getElementById(display);
    if (!slider || !displayEl) continue;
    slider.addEventListener('input', () => { displayEl.textContent = slider.value; });
  }

  // Save General settings.
  const saveGeneralSettingsBtn = document.getElementById('save-general-settings');
  const generalSettingsSuccess = document.getElementById('general-settings-success');
  saveGeneralSettingsBtn?.addEventListener('click', async () => {
    const c = cfg();
    for (const { id, configKey } of SLIDER_PAIRS) {
      const slider = document.getElementById(id);
      if (slider) c[configKey] = parseInt(slider.value, 10);
    }
    for (const p of PLATFORMS) {
      if (LOCKED_PLATFORMS.includes(p)) { c[`${p}Enabled`] = false; continue; }
      const toggle = document.getElementById(`${p}-enabled-toggle`);
      if (toggle) c[`${p}Enabled`] = toggle.checked;
    }
    const qualitySelect = document.getElementById('quality-select');
    if (qualitySelect) c.defaultQuality = qualitySelect.value;
    applyDefaultQuality();

    const res = await window.api.saveConfig(c);
    applyServiceToggles();
    renderLeaderboard(); // Lurk Stats leaves out platforms that are off
    showSaveResult(generalSettingsSuccess, res);
  });

  // Save Twitch credentials.
  const saveTwitchSettingsBtn = document.getElementById('save-twitch-settings');
  const twitchSettingsSuccess = document.getElementById('twitch-settings-success');
  saveTwitchSettingsBtn?.addEventListener('click', async () => {
    cfg().twitchClientId = document.getElementById('twitch-client-id').value.trim();
    cfg().twitchClientSecret = document.getElementById('twitch-client-secret').value.trim();
    showSaveResult(twitchSettingsSuccess, await window.api.saveConfig(cfg()));
  });

  // Channel Points toggle.
  const autoClaimPointsToggle = document.getElementById('auto-claim-points-toggle');
  autoClaimPointsToggle?.addEventListener('change', () => {
    cfg().autoClaimPoints = autoClaimPointsToggle.checked;
    window.api.saveConfig(cfg());
    appendLogMessage(`[Rewards] Auto-claim Channel Points set to: ${autoClaimPointsToggle.checked}`);
  });

  // Go-live notifications toggle.
  const notificationsToggle = document.getElementById('notifications-toggle');
  notificationsToggle?.addEventListener('change', () => {
    cfg().notificationsEnabled = notificationsToggle.checked;
    window.api.saveConfig(cfg());
    appendLogMessage(`[Alerts] Go-live notifications ${notificationsToggle.checked ? 'ENABLED' : 'DISABLED'}.`);
  });

  // Startup behaviour. Saved through the normal config path; main applies the
  // OS-level login item whenever the config is written.
  const launchOnStartupToggle = document.getElementById('launch-on-startup-toggle');
  launchOnStartupToggle?.addEventListener('change', async () => {
    cfg().launchOnStartup = launchOnStartupToggle.checked;
    await window.api.saveConfig(cfg());
    appendLogMessage(`[System] Launch on Windows startup ${launchOnStartupToggle.checked ? 'ENABLED' : 'DISABLED'}.`);
  });

  const startMinimizedToggle = document.getElementById('start-minimized-toggle');
  startMinimizedToggle?.addEventListener('change', async () => {
    cfg().startMinimized = startMinimizedToggle.checked;
    await window.api.saveConfig(cfg());
    appendLogMessage(`[System] Start minimised to tray ${startMinimizedToggle.checked ? 'ENABLED' : 'DISABLED'}.`);
  });

  // Backup & transfer.
  const transferMsg = document.getElementById('config-transfer-msg');
  const showTransferMsg = (text, isError) => {
    if (!transferMsg) return;
    transferMsg.textContent = text;
    transferMsg.style.color = isError ? 'var(--danger-color)' : '';
    transferMsg.classList.remove('hidden');
    // Or the timer of an earlier message hides this one early.
    clearTimeout(transferMsg.hideTimer);
    transferMsg.hideTimer = setTimeout(() => transferMsg.classList.add('hidden'), 5000);
  };

  document.getElementById('export-config-btn')?.addEventListener('click', async () => {
    const res = await window.api.exportConfig();
    if (res?.canceled) return;
    if (res?.success) {
      showTransferMsg('Settings exported.');
      appendLogMessage(`[Config] Exported settings to ${res.filePath}`);
    } else {
      showTransferMsg(res?.error || 'Export failed.', true);
    }
  });

  document.getElementById('import-config-btn')?.addEventListener('click', async () => {
    const res = await window.api.importConfig();
    if (res?.canceled) return;
    if (res?.success) {
      // Re-hydrate every panel from the imported config rather than making the
      // user restart to see it.
      state.currentConfig = res.config;
      // Main's list of synced events is the backup's now; the next sync starts
      // from this one, and would keep the old channels' events.
      const synced = res.config.syncedCalendarEvents;
      state.platformSchedules = Array.isArray(synced) ? synced : [];
      hydrateSettingsUI();
      applyServiceToggles();
      renderCalendar();
      renderLeaderboard(); // imported watch history
      refreshFollowsList();
      applyDefaultQuality();
      const count = `${res.streamers} streamer${res.streamers === 1 ? '' : 's'}`;
      if (res.saveError) showTransferMsg(`Imported ${count}, but not saved to disk yet: ${res.saveError}.`, true);
      else showTransferMsg(`Imported ${count}.`);
      appendLogMessage('[Config] Settings imported. Your previous setup was backed up first.');
    } else {
      showTransferMsg(res?.error || 'Import failed.', true);
    }
  });
}
