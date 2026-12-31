/**
 * MV3 Background Service Worker (Chrome & Firefox).
 *
 * Handles:
 *  - Scoped static JSON fetches from jsDelivr CDN (no remote code execution)
 *    with cross-tab in-flight request deduplication and AbortController timeouts
 *  - Dedicated IndexedDB cache (`afs_cache_db_v1`) with atomic LRU eviction so
 *    large JSON blobs never touch `chrome.storage.local` (zero `storage.onChanged`
 *    broadcast storms and zero 10 MB quota exhaustion)
 *  - Per-tab live status tracking for the toolbar popup
 */

const extApi = typeof browser !== 'undefined' ? browser : chrome;

const ALLOWED_FETCH_HOSTS = new Set(['cdn.jsdelivr.net', 'raw.githubusercontent.com']);
const TAB_STATUS_PREFIX = 'afs_tab_status_';
const FETCH_TIMEOUT_MS = 8000;
const NOT_FOUND_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

const IDB_NAME = 'afs_cache_db_v1';
const IDB_VERSION = 1;
const IDB_STORE = 'entries';
const CACHE_KEY_SHOW_PREFIX = 'afs_cache_show_v1_';
const CACHE_KEY_SHOW_MANIFEST = 'afs_cache_show_manifest_v1';
const MAX_PERSISTED_SHOWS = 25;
const MAX_BG_MEMORY_ENTRIES = 64;
const CACHE_MISS = Symbol('afs-cache-miss');

const memoryTabStatus = new Map();
const bgMemoryCache = new Map();
const inFlightFetches = new Map();

let idbPromise = null;
let idbUnavailable = false;
let idbWriteQueue = Promise.resolve();
let bgCacheEpoch = 0;

function memGet(key) {
  if (!bgMemoryCache.has(key)) return undefined;
  const val = bgMemoryCache.get(key);
  bgMemoryCache.delete(key);
  bgMemoryCache.set(key, val);
  return val;
}

function memSet(key, value) {
  bgMemoryCache.delete(key);
  bgMemoryCache.set(key, value);
  while (bgMemoryCache.size > MAX_BG_MEMORY_ENTRIES) {
    const oldestKey = bgMemoryCache.keys().next().value;
    bgMemoryCache.delete(oldestKey);
  }
}

function openCacheDb() {
  if (idbUnavailable || typeof indexedDB === 'undefined') {
    idbUnavailable = true;
    return Promise.resolve(null);
  }
  if (idbPromise) return idbPromise;

  idbPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db) => {
      if (settled) return;
      settled = true;
      if (!db) {
        idbUnavailable = true;
        idbPromise = null;
      }
      resolve(db);
    };

    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch (_) {}
          idbPromise = null;
        };
        finish(db);
      };
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch (_) {
      finish(null);
    }
  });

  return idbPromise;
}

function idbReadRecord(db, key) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const rec = req.result;
        resolve(rec && Object.prototype.hasOwnProperty.call(rec, 'value') ? rec.value : null);
      };
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}

async function idbGet(key) {
  if (typeof key !== 'string' || !key) return null;
  const cached = memGet(key);
  if (cached !== undefined) {
    return cached === CACHE_MISS ? null : cached;
  }

  const db = await openCacheDb();
  if (!db) return null;

  const value = await idbReadRecord(db, key);
  memSet(key, value === null ? CACHE_MISS : value);
  return value;
}

function buildUpdatedManifest(existingManifest, showKey, timestamp) {
  const list = Array.isArray(existingManifest)
    ? existingManifest.filter((item) => item && typeof item.key === 'string')
    : [];
  const next = list.filter((item) => item.key !== showKey);
  next.push({ key: showKey, touchedAt: timestamp });

  const evicted = [];
  while (next.length > MAX_PERSISTED_SHOWS) {
    const oldest = next.shift();
    if (oldest && oldest.key) evicted.push(oldest.key);
  }
  return { next, evicted };
}

function idbSet(key, value) {
  if (typeof key !== 'string' || !key) return Promise.resolve();

  const existing = bgMemoryCache.get(key);
  if (
    existing &&
    existing !== CACHE_MISS &&
    value &&
    typeof existing === 'object' &&
    typeof value === 'object' &&
    existing.fetchedAt &&
    existing.fetchedAt === value.fetchedAt &&
    Boolean(existing.notFound) === Boolean(value.notFound)
  ) {
    return Promise.resolve();
  }

  const epoch = bgCacheEpoch;
  memSet(key, value);

  const task = idbWriteQueue
    .then(async () => {
      if (epoch !== bgCacheEpoch) return;
      const isShow = key.startsWith(CACHE_KEY_SHOW_PREFIX);
      const db = await openCacheDb();

      if (!db) {
        if (isShow) {
          const curManifest = memGet(CACHE_KEY_SHOW_MANIFEST);
          const { next, evicted } = buildUpdatedManifest(
            curManifest === CACHE_MISS ? [] : curManifest,
            key,
            Date.now()
          );
          memSet(CACHE_KEY_SHOW_MANIFEST, next);
          for (const oldKey of evicted) {
            bgMemoryCache.delete(oldKey);
          }
        }
        return;
      }

      if (!isShow) {
        await new Promise((resolve) => {
          try {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            tx.objectStore(IDB_STORE).put({ key, value });
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
          } catch (_) {
            resolve();
          }
        });
        return;
      }

      await new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          const store = tx.objectStore(IDB_STORE);
          const manifestReq = store.get(CACHE_KEY_SHOW_MANIFEST);
          manifestReq.onsuccess = () => {
            if (epoch !== bgCacheEpoch) return;
            const existingManifest = manifestReq.result?.value || [];
            const { next, evicted } = buildUpdatedManifest(existingManifest, key, Date.now());
            store.put({ key, value });
            store.put({ key: CACHE_KEY_SHOW_MANIFEST, value: next });
            for (const oldKey of evicted) {
              store.delete(oldKey);
              bgMemoryCache.set(oldKey, CACHE_MISS);
            }
            memSet(CACHE_KEY_SHOW_MANIFEST, next);
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch (_) {
          resolve();
        }
      });
    })
    .catch(() => {});

  idbWriteQueue = task;
  return task;
}

function idbRemove(key) {
  if (typeof key !== 'string' || !key) return Promise.resolve();
  const epoch = bgCacheEpoch;
  bgMemoryCache.set(key, CACHE_MISS);

  const task = idbWriteQueue
    .then(async () => {
      if (epoch !== bgCacheEpoch) return;
      const isShow = key.startsWith(CACHE_KEY_SHOW_PREFIX);
      const db = await openCacheDb();
      if (!db) {
        if (isShow) {
          const curManifest = memGet(CACHE_KEY_SHOW_MANIFEST);
          if (Array.isArray(curManifest)) {
            memSet(
              CACHE_KEY_SHOW_MANIFEST,
              curManifest.filter((item) => item && item.key !== key)
            );
          }
        }
        return;
      }

      await new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          const store = tx.objectStore(IDB_STORE);
          store.delete(key);
          if (isShow) {
            const manifestReq = store.get(CACHE_KEY_SHOW_MANIFEST);
            manifestReq.onsuccess = () => {
              const list = Array.isArray(manifestReq.result?.value)
                ? manifestReq.result.value.filter((item) => item && item.key !== key)
                : [];
              store.put({ key: CACHE_KEY_SHOW_MANIFEST, value: list });
              memSet(CACHE_KEY_SHOW_MANIFEST, list);
            };
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch (_) {
          resolve();
        }
      });
    })
    .catch(() => {});

  idbWriteQueue = task;
  return task;
}

async function clearLegacyStorageLocalCache() {
  try {
    if (!extApi.storage || !extApi.storage.local) return;
    const all = await extApi.storage.local.get(null);
    const legacyKeys = Object.keys(all || {}).filter((k) => k.startsWith('afs_cache_'));
    if (legacyKeys.length > 0) {
      await extApi.storage.local.remove(legacyKeys);
    }
  } catch (_) {}
}

function idbClear() {
  bgCacheEpoch += 1;
  bgMemoryCache.clear();
  inFlightFetches.clear();

  const task = idbWriteQueue
    .then(async () => {
      const db = await openCacheDb();
      if (db) {
        await new Promise((resolve) => {
          try {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            tx.objectStore(IDB_STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
          } catch (_) {
            resolve();
          }
        });
      }
      await clearLegacyStorageLocalCache();
    })
    .catch(() => {});

  idbWriteQueue = task;
  return task;
}

async function setTabStatus(tabId, status) {
  if (tabId === undefined || tabId === null) return;
  memoryTabStatus.set(tabId, status);
  try {
    if (extApi.storage && extApi.storage.session) {
      await extApi.storage.session.set({ [`${TAB_STATUS_PREFIX}${tabId}`]: status });
    }
  } catch (_) {}
}

async function getTabStatus(tabId) {
  if (tabId === undefined || tabId === null) return null;
  if (memoryTabStatus.has(tabId)) return memoryTabStatus.get(tabId);
  try {
    if (extApi.storage && extApi.storage.session) {
      const key = `${TAB_STATUS_PREFIX}${tabId}`;
      const res = await extApi.storage.session.get(key);
      return res[key] || null;
    }
  } catch (_) {}
  return null;
}

async function fetchAllowedJson(url, { cacheKey = null, ttlMs = 0 } = {}) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return { ok: false, error: 'invalid-url' };
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_FETCH_HOSTS.has(parsed.hostname)) {
    return { ok: false, error: 'disallowed-host' };
  }

  const normalizedUrl = parsed.toString();
  const requestEpoch = bgCacheEpoch;

  // Short-circuit if another tab already populated a fresh entry in IDB
  if (cacheKey && typeof cacheKey === 'string') {
    const cached = await idbGet(cacheKey);
    const now = Date.now();
    if (cached && cached.value && ttlMs > 0 && now - (cached.fetchedAt || 0) < ttlMs) {
      return {
        ok: true,
        data: cached.value,
        cached: true,
        persisted: true,
        fetchedAt: cached.fetchedAt,
      };
    }
    if (cached && cached.notFound && now - (cached.fetchedAt || 0) < NOT_FOUND_CACHE_TTL_MS) {
      return { ok: false, status: 404, cached: true, persistedNotFound: true };
    }
  }

  if (inFlightFetches.has(normalizedUrl)) {
    return inFlightFetches.get(normalizedUrl);
  }

  const fetchPromise = (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
    try {
      const res = await fetch(normalizedUrl, {
        headers: { Accept: 'application/json' },
        signal: controller ? controller.signal : undefined,
      });
      if (!res.ok) {
        let persistedNotFound = false;
        if (res.status === 404 && cacheKey && requestEpoch === bgCacheEpoch) {
          await idbSet(cacheKey, { notFound: true, fetchedAt: Date.now() });
          persistedNotFound = true;
        }
        return { ok: false, status: res.status, persistedNotFound };
      }
      const data = await res.json();
      const fetchedAt = Date.now();
      let persisted = false;
      if (cacheKey && data && typeof data === 'object' && requestEpoch === bgCacheEpoch) {
        await idbSet(cacheKey, { fetchedAt, value: data });
        persisted = true;
      }
      return { ok: true, data, persisted, fetchedAt };
    } catch (err) {
      const isTimeout = err && err.name === 'AbortError';
      return {
        ok: false,
        error: isTimeout ? 'timeout' : err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (inFlightFetches.get(normalizedUrl) === fetchPromise) {
        inFlightFetches.delete(normalizedUrl);
      }
    }
  })();

  inFlightFetches.set(normalizedUrl, fetchPromise);
  return fetchPromise;
}

extApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'AFS_FETCH_JSON') {
    fetchAllowedJson(message.url, {
      cacheKey: message.cacheKey || null,
      ttlMs: typeof message.ttlMs === 'number' ? message.ttlMs : 0,
    }).then(sendResponse, (err) =>
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
    );
    return true;
  }

  if (message.type === 'AFS_CACHE_GET') {
    idbGet(message.key).then(
      (value) => sendResponse({ ok: true, value }),
      () => sendResponse({ ok: true, value: null })
    );
    return true;
  }

  if (message.type === 'AFS_CACHE_SET') {
    idbSet(message.key, message.value).then(
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false })
    );
    return true;
  }

  if (message.type === 'AFS_CACHE_REMOVE') {
    idbRemove(message.key).then(
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false })
    );
    return true;
  }

  if (message.type === 'AFS_CACHE_CLEAR') {
    idbClear().then(
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false })
    );
    return true;
  }

  if (message.type === 'AFS_REPORT_STATUS') {
    const tabId = sender?.tab?.id;
    setTabStatus(tabId, message.status).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === 'AFS_GET_TAB_STATUS') {
    getTabStatus(message.tabId).then((status) => sendResponse({ ok: true, status }));
    return true;
  }

  return false;
});

if (extApi.runtime && extApi.runtime.onInstalled) {
  extApi.runtime.onInstalled.addListener(() => {
    clearLegacyStorageLocalCache();
  });
}

if (extApi.tabs && extApi.tabs.onRemoved) {
  extApi.tabs.onRemoved.addListener((tabId) => {
    memoryTabStatus.delete(tabId);
    try {
      if (extApi.storage && extApi.storage.session) {
        extApi.storage.session.remove(`${TAB_STATUS_PREFIX}${tabId}`);
      }
    } catch (_) {}
  });
}
