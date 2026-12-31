/**
 * MV3 Extension isolated-world content script entrypoint.
 * Bundled by scripts/build.mjs with BUNDLED_INDEX and BUNDLED_MAPPINGS injected.
 */

import { createDataClient } from '../core/data-client.js';
import {
  clearSessionAllowlist,
  createExtensionStorage,
} from '../core/storage.js';
import { createCrunchyrollController, getWatchEpisodeId } from '../adapters/crunchyroll/adapter.js';

const extApi = typeof browser !== 'undefined' ? browser : chrome;

const storage = createExtensionStorage(extApi);

async function fetchJsonViaBackground(url) {
  const res = await extApi.runtime.sendMessage({ type: 'AFS_FETCH_JSON', url });
  if (res && res.ok) return res.data;
  throw new Error(res?.error || `HTTP ${res?.status || 'error'}`);
}

const dataClient = createDataClient({
  storage,
  fetchJson: fetchJsonViaBackground,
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
});

let pendingVisibilityReevaluate = false;

function scheduleSettingsReevaluate() {
  if (!getWatchEpisodeId(window.location.pathname)) return;
  if (document.hidden) {
    if (pendingVisibilityReevaluate) return;
    pendingVisibilityReevaluate = true;
    const onVisible = () => {
      if (document.hidden) return;
      pendingVisibilityReevaluate = false;
      document.removeEventListener('visibilitychange', onVisible);
      if (getWatchEpisodeId(window.location.pathname)) {
        controller.reevaluate();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return;
  }
  controller.reevaluate();
}

if (extApi.storage && extApi.storage.onChanged) {
  extApi.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.afs_settings_v1) {
      scheduleSettingsReevaluate();
    }
  });
}

if (extApi.runtime && extApi.runtime.onMessage) {
  extApi.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === 'AFS_GET_STATUS') {
      sendResponse({ ok: true, status: controller.getStatus() });
      return false;
    }
    if (msg.type === 'AFS_REEVALUATE') {
      controller.reevaluate();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'AFS_CLEAR_ALLOWLIST') {
      clearSessionAllowlist();
      controller.reevaluate();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'AFS_REFRESH_DATA') {
      dataClient
        .clearCache()
        .then(() => {
          controller.reevaluate();
          sendResponse({ ok: true });
        })
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    return false;
  });
}

controller.start();
