/**
 * Storage abstraction across MV3 browser extensions (chrome.storage.local)
 * and Tampermonkey/Violentmonkey userscripts (GM_getValue / localStorage),
 * plus sessionStorage helpers for per-tab "Watch anyway" exceptions & skip receipts.
 */

import { DEFAULT_SETTINGS } from './filler-engine.js';

export const SETTINGS_STORAGE_KEY = 'afs_settings_v1';
export const SESSION_ALLOWED_KEY = 'afs_allowed_v1';
export const SESSION_TOAST_KEY = 'afs_toast_v1';
export const SESSION_CHAIN_KEY = 'afs_chain_v1';
export const SESSION_SEASONS_KEY = 'afs_cr_seasons_v1';

export function createExtensionStorage(chromeApi) {
  const area = chromeApi.storage.local;
  return {
    async get(key, fallback = null) {
      try {
        const res = await area.get(key);
        return Object.prototype.hasOwnProperty.call(res, key) ? res[key] : fallback;
      } catch (_) {
        return fallback;
      }
    },
    async set(key, value) {
      try {
        await area.set({ [key]: value });
      } catch (_) {}
    },
    async remove(key) {
      try {
        await area.remove(key);
      } catch (_) {}
    },
  };
}

export function createUserscriptStorage() {
  return {
    async get(key, fallback = null) {
      try {
        if (typeof GM_getValue === 'function') {
          const val = GM_getValue(key, undefined);
          return val !== undefined ? val : fallback;
        }
      } catch (_) {}
      try {
        const raw = localStorage.getItem(key);
        return raw !== null ? JSON.parse(raw) : fallback;
      } catch (_) {
        return fallback;
      }
    },
    async set(key, value) {
      try {
        if (typeof GM_setValue === 'function') {
          GM_setValue(key, value);
          return;
        }
      } catch (_) {}
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch (_) {}
    },
    async remove(key) {
      try {
        if (typeof GM_deleteValue === 'function') {
          GM_deleteValue(key);
          return;
        }
      } catch (_) {}
      try {
        localStorage.removeItem(key);
      } catch (_) {}
    },
  };
}

export async function loadSettings(storage) {
  const saved = await storage.get(SETTINGS_STORAGE_KEY, null);
  if (!saved || typeof saved !== 'object') {
    return {
      ...DEFAULT_SETTINGS,
      disabledSeries: {},
      manualOverrides: {},
    };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    disabledSeries: { ...(saved.disabledSeries || {}) },
    manualOverrides: { ...(saved.manualOverrides || {}) },
  };
}

export async function saveSettings(storage, settings) {
  await storage.set(SETTINGS_STORAGE_KEY, settings);
}

export function readSessionJson(key, fallback = null) {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) {
    return fallback;
  }
}

export function writeSessionJson(key, value) {
  try {
    if (value === null || value === undefined) {
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, JSON.stringify(value));
    }
  } catch (_) {}
}

export function allowEpisodeInSession(slug, epNum, episodeId) {
  const arr = readSessionJson(SESSION_ALLOWED_KEY, []);
  const set = new Set(Array.isArray(arr) ? arr : []);
  if (slug && Number.isInteger(epNum)) set.add(`${slug}:${epNum}`);
  if (episodeId) set.add(`id:${episodeId}`);
  writeSessionJson(SESSION_ALLOWED_KEY, Array.from(set));
}

export function isEpisodeAllowedInSession(slug, epNum, episodeId) {
  const arr = readSessionJson(SESSION_ALLOWED_KEY, []);
  const set = new Set(Array.isArray(arr) ? arr : []);
  return (
    (episodeId && set.has(`id:${episodeId}`)) ||
    (slug && Number.isInteger(epNum) && set.has(`${slug}:${epNum}`))
  );
}

export function clearSessionAllowlist() {
  writeSessionJson(SESSION_ALLOWED_KEY, []);
}
