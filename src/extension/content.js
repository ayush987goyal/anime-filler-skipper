/**
 * MV3 Extension isolated-world content script entrypoint.
 * Bundled by scripts/build.mjs with BUNDLED_INDEX and BUNDLED_MAPPINGS injected.
 */

import { createDataClient } from '../core/data-client.js';
import {
  clearSessionAllowlist,
  createExtensionStorage,
  invalidateSettingsCache,
} from '../core/storage.js';
import { createCrunchyrollController, getWatchEpisodeId } from '../adapters/crunchyroll/adapter.js';

const extApi = typeof browser !== 'undefined' ? browser : chrome;

const storage = createExtensionStorage(extApi);

function createBackgroundCacheBridge(api) {
  const persistedByBg = new Map();
  const persistedNotFoundByBg = new Set();

  async function fetchJson(url, meta = {}) {
    const res = await api.runtime.sendMessage({
      type: 'AFS_FETCH_JSON',
      url,
      cacheKey: meta?.cacheKey || null,
      ttlMs: typeof meta?.ttlMs === 'number' ? meta.ttlMs : 0,
    });
    if (res && res.ok) {
      if (res.persisted && meta?.cacheKey && res.data && typeof res.data === 'object') {
        persistedByBg.set(meta.cacheKey, res.data);
      }
      return res.data;
    }
    if (res?.persistedNotFound && meta?.cacheKey) {
      persistedNotFoundByBg.add(meta.cacheKey);
    }
    const err = new Error(res?.error || `HTTP ${res?.status || 'error'}`);
    if (res?.status) err.status = res.status;
    throw err;
  }

  const cacheStorage = {
    managesLru: true,
    async get(key, fallback = null) {
      try {
        const res = await api.runtime.sendMessage({ type: 'AFS_CACHE_GET', key });
        return res && res.ok && res.value !== undefined && res.value !== null ? res.value : fallback;
      } catch (_) {
        return fallback;
      }
    },
    async set(key, value) {
      if (value && value.value && persistedByBg.get(key) === value.value) {
        persistedByBg.delete(key);
        return;
      }
      if (value && value.notFound && persistedNotFoundByBg.has(key)) {
        persistedNotFoundByBg.delete(key);
        return;
      }
      try {
        await api.runtime.sendMessage({ type: 'AFS_CACHE_SET', key, value });
      } catch (_) {}
    },
    async remove(key) {
      persistedByBg.delete(key);
      persistedNotFoundByBg.delete(key);
      try {
        await api.runtime.sendMessage({ type: 'AFS_CACHE_REMOVE', key });
      } catch (_) {}
    },
    async clear() {
      persistedByBg.clear();
      persistedNotFoundByBg.clear();
      try {
        await api.runtime.sendMessage({ type: 'AFS_CACHE_CLEAR' });
      } catch (_) {}
    },
  };

  return { fetchJson, cacheStorage };
}

const { fetchJson: fetchJsonViaBackground, cacheStorage } = createBackgroundCacheBridge(extApi);

const dataClient = createDataClient({
  storage,
  cacheStorage,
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
      invalidateSettingsCache(storage, changes.afs_settings_v1.newValue);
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
      invalidateSettingsCache(storage);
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
