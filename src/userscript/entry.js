/**
 * Tampermonkey / Violentmonkey Userscript entrypoint.
 * Built from the exact same core, Crunchyroll adapter, and UI modules as the MV3 extension.
 */

import { WATCH_MODES } from '../core/filler-engine.js';
import { createDataClient } from '../core/data-client.js';
import {
  clearSessionAllowlist,
  createUserscriptStorage,
  loadSettings,
  saveSettings,
} from '../core/storage.js';
import { createCrunchyrollController } from '../adapters/crunchyroll/adapter.js';
import { showToast } from '../ui/toast.js';

const storage = createUserscriptStorage();

function fetchJsonViaGM(url) {
  return new Promise((resolve, reject) => {
    if (typeof GM_xmlhttpRequest === 'function') {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        headers: { Accept: 'application/json' },
        onload: (res) => {
          if (res.status >= 200 && res.status < 300) {
            try {
              resolve(JSON.parse(res.responseText));
            } catch (err) {
              reject(err);
            }
          } else {
            reject(new Error(`HTTP ${res.status}`));
          }
        },
        onerror: () => reject(new Error('network-error')),
      });
      return;
    }
    const baseFetch = typeof __AFS_UNPATCHED_FETCH__ === 'function' ? __AFS_UNPATCHED_FETCH__ : fetch;
    baseFetch(url)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(resolve, reject);
  });
}

const dataClient = createDataClient({
  storage,
  fetchJson: fetchJsonViaGM,
  bundledIndex:
    typeof __AFS_GET_BUNDLED_INDEX__ === 'function'
      ? __AFS_GET_BUNDLED_INDEX__
      : typeof __AFS_BUNDLED_INDEX__ !== 'undefined'
        ? __AFS_BUNDLED_INDEX__
        : null,
  bundledMappings:
    typeof __AFS_GET_BUNDLED_MAPPINGS__ === 'function'
      ? __AFS_GET_BUNDLED_MAPPINGS__
      : typeof __AFS_BUNDLED_MAPPINGS__ !== 'undefined'
        ? __AFS_BUNDLED_MAPPINGS__
        : null,
});

const controller = createCrunchyrollController({
  storage,
  dataClient,
  fetchImpl: typeof __AFS_UNPATCHED_FETCH__ === 'function' ? __AFS_UNPATCHED_FETCH__ : null,
});

if (typeof GM_registerMenuCommand === 'function') {
  try {
    GM_registerMenuCommand('Toggle Filler Auto-Skip (On/Off)', async () => {
      const s = await loadSettings(storage);
      s.enabled = !s.enabled;
      await saveSettings(storage, s);
      showToast({
        title: `Anime Filler Skipper: ${s.enabled ? 'ENABLED' : 'PAUSED'}`,
        subtitle: s.enabled ? 'Pure filler episodes will be skipped automatically.' : 'Auto-skipping is paused.',
        durationMs: 3500,
      });
      controller.reevaluate();
    });

    GM_registerMenuCommand('Toggle On-Page Status Badge', async () => {
      const s = await loadSettings(storage);
      s.showBadge = !s.showBadge;
      await saveSettings(storage, s);
      controller.reevaluate();
    });

    GM_registerMenuCommand('Switch Watch Mode (Pure Filler vs +Anime Canon)', async () => {
      const s = await loadSettings(storage);
      s.watchMode =
        s.watchMode === WATCH_MODES.PURE_FILLER
          ? WATCH_MODES.PURE_AND_ANIME_CANON
          : WATCH_MODES.PURE_FILLER;
      await saveSettings(storage, s);
      showToast({
        title: `Watch Mode: ${s.watchMode === WATCH_MODES.PURE_FILLER ? 'Pure Filler Only' : 'Pure Filler + Anime Canon'}`,
        durationMs: 3500,
      });
      controller.reevaluate();
    });

    GM_registerMenuCommand('Clear "Watch Anyway" Exceptions', () => {
      clearSessionAllowlist();
      showToast({ title: 'Cleared "Watch anyway" list for this tab', durationMs: 3000 });
      controller.reevaluate();
    });

    GM_registerMenuCommand('Refresh Filler Data Cache', async () => {
      await dataClient.clearCache();
      showToast({ title: 'Refreshing filler data from CDN\u2026', durationMs: 3000 });
      controller.reevaluate();
    });
  } catch (_) {}
}

controller.start();
