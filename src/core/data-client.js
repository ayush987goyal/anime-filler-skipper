/**
 * Static JSON data client with Stale-While-Revalidate (SWR), 7-day local caching,
 * bundled offline fallback, in-flight deduplication, negative caching / failure backoff,
 * and bounded LRU eviction.
 *
 * Fetches pure static JSON (zero remote code) from jsDelivr CDN backed by this repo:
 *   - data/index.json           (~13-25 KB)
 *   - mappings/crunchyroll.json (~2 KB)
 *   - data/shows/<slug>.json    (~5-180 KB, lazy-loaded per show)
 */

export const DEFAULT_CDN_BASE =
  'https://cdn.jsdelivr.net/gh/ayush987goyal/anime-filler-skipper@main';

export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_MAX_MEMORY_SHOWS = 10;
export const DEFAULT_MAX_PERSISTED_SHOWS = 25;
export const DEFAULT_ERROR_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_NOT_FOUND_BACKOFF_MS = 15 * 60 * 1000; // 15 minutes

export const CACHE_KEY_INDEX = 'afs_cache_index_v1';
export const CACHE_KEY_MAPPINGS = 'afs_cache_mappings_v1';
export const CACHE_KEY_SHOW_PREFIX = 'afs_cache_show_v1_';
export const CACHE_KEY_SHOW_MANIFEST = 'afs_cache_show_manifest_v1';

function isNotFoundError(err) {
  if (!err) return false;
  if (err.status === 404 || err.statusCode === 404) return true;
  return /\bHTTP\s*404\b/i.test(String(err.message || err));
}

export function createDataClient({
  storage,
  cacheStorage = storage,
  fetchJson,
  bundledIndex,
  bundledMappings,
  cdnBase = DEFAULT_CDN_BASE,
  ttlMs = CACHE_TTL_MS,
  maxMemoryShows = DEFAULT_MAX_MEMORY_SHOWS,
  maxPersistedShows = DEFAULT_MAX_PERSISTED_SHOWS,
  errorBackoffMs = DEFAULT_ERROR_BACKOFF_MS,
  notFoundBackoffMs = DEFAULT_NOT_FOUND_BACKOFF_MS,
  now = () => Date.now(),
}) {
  const store = cacheStorage || storage;
  const memoryCoreCache = new Map();
  const memoryShowCache = new Map();
  const pendingLookups = new Map();
  const inFlightRevalidations = new Map();
  const failureBackoff = new Map();

  let cacheEpoch = 0;
  let manifestQueue = Promise.resolve();

  function getMem(cacheKey, isShow) {
    const map = isShow ? memoryShowCache : memoryCoreCache;
    if (!map.has(cacheKey)) return null;
    const entry = map.get(cacheKey);
    if (isShow) {
      map.delete(cacheKey);
      map.set(cacheKey, entry);
    }
    return entry;
  }

  function setMem(cacheKey, entry, isShow) {
    const map = isShow ? memoryShowCache : memoryCoreCache;
    map.delete(cacheKey);
    map.set(cacheKey, entry);
    if (isShow && maxMemoryShows > 0) {
      while (map.size > maxMemoryShows) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
      }
    }
  }

  async function persistEntry(cacheKey, entry, isShow, epoch) {
    if (epoch !== cacheEpoch || !store) return;
    try {
      await store.set(cacheKey, entry);
    } catch (_) {
      return;
    }
    if (!isShow || store.managesLru) return;

    manifestQueue = manifestQueue
      .then(async () => {
        if (epoch !== cacheEpoch) return;
        const raw = await store.get(CACHE_KEY_SHOW_MANIFEST, []);
        const manifest = Array.isArray(raw)
          ? raw.filter((item) => item && typeof item.key === 'string')
          : [];
        const nextManifest = manifest.filter((item) => item.key !== cacheKey);
        nextManifest.push({ key: cacheKey, touchedAt: entry.fetchedAt || now() });

        const evicted = [];
        if (maxPersistedShows > 0) {
          while (nextManifest.length > maxPersistedShows) {
            const oldest = nextManifest.shift();
            if (oldest && oldest.key) evicted.push(oldest.key);
          }
        }

        if (epoch !== cacheEpoch) return;
        await store.set(CACHE_KEY_SHOW_MANIFEST, nextManifest);
        for (const oldKey of evicted) {
          memoryShowCache.delete(oldKey);
          try {
            await store.remove(oldKey);
          } catch (_) {}
        }
      })
      .catch(() => {});

    await manifestQueue;
  }

  function revalidate(cacheKey, url, isShow) {
    if (typeof fetchJson !== 'function') return Promise.resolve(null);
    if (inFlightRevalidations.has(cacheKey)) {
      return inFlightRevalidations.get(cacheKey);
    }

    const currentTime = now();
    if ((failureBackoff.get(cacheKey) || 0) > currentTime) {
      return Promise.resolve(null);
    }

    const epoch = cacheEpoch;
    const promise = (async () => {
      try {
        const fresh = await fetchJson(url, { cacheKey, ttlMs });
        if (epoch !== cacheEpoch) return null;
        if (fresh && typeof fresh === 'object') {
          const entry = { fetchedAt: now(), value: fresh };
          failureBackoff.delete(cacheKey);
          setMem(cacheKey, entry, isShow);
          await persistEntry(cacheKey, entry, isShow, epoch);
          return fresh;
        }
        failureBackoff.set(cacheKey, now() + errorBackoffMs);
        return null;
      } catch (err) {
        if (epoch !== cacheEpoch) return null;
        const is404 = isNotFoundError(err);
        const ts = now();
        const backoff = is404 ? notFoundBackoffMs : errorBackoffMs;
        failureBackoff.set(cacheKey, ts + backoff);
        if (is404) {
          await persistEntry(cacheKey, { notFound: true, fetchedAt: ts }, isShow, epoch);
        }
        return null;
      } finally {
        if (inFlightRevalidations.get(cacheKey) === promise) {
          inFlightRevalidations.delete(cacheKey);
        }
      }
    })();

    inFlightRevalidations.set(cacheKey, promise);
    return promise;
  }

  function resolveFallback(fallbackValue) {
    if (typeof fallbackValue === 'function') {
      return fallbackValue() || null;
    }
    return fallbackValue || null;
  }

  async function fetchCached(cacheKey, url, fallbackValue, isShow) {
    const currentTime = now();
    const mem = getMem(cacheKey, isShow);

    // 1. In-memory cache hit (fresh or stale SWR)
    if (mem && mem.value) {
      const isFresh = mem.fetchedAt > 0 && currentTime - mem.fetchedAt < ttlMs;
      if (isFresh) {
        return mem.value;
      }
      if ((failureBackoff.get(cacheKey) || 0) <= currentTime) {
        revalidate(cacheKey, url, isShow).catch(() => {});
      }
      return mem.value;
    }

    // 2. Negative cache / failure backoff hit
    if ((failureBackoff.get(cacheKey) || 0) > currentTime) {
      return resolveFallback(fallbackValue);
    }

    // 3. Coalesce concurrent cold lookups for the same key
    if (pendingLookups.has(cacheKey)) {
      return pendingLookups.get(cacheKey);
    }

    const epoch = cacheEpoch;
    const lookupPromise = (async () => {
      let stored = null;
      if (store) {
        try {
          stored = await store.get(cacheKey, null);
        } catch (_) {
          stored = null;
        }
      }

      if (epoch !== cacheEpoch) {
        return resolveFallback(fallbackValue);
      }

      const checkTime = now();

      // 3a. Persisted 404 negative cache entry
      if (stored && stored.notFound) {
        const expiresAt = (stored.fetchedAt || 0) + notFoundBackoffMs;
        if (expiresAt > checkTime) {
          failureBackoff.set(cacheKey, expiresAt);
          return resolveFallback(fallbackValue);
        }
      }

      // 3b. Persisted value hit (fresh or stale SWR)
      if (stored && stored.value) {
        setMem(cacheKey, stored, isShow);
        const isFresh = (stored.fetchedAt || 0) > 0 && checkTime - stored.fetchedAt < ttlMs;
        if (isFresh) {
          return stored.value;
        }
        if ((failureBackoff.get(cacheKey) || 0) <= checkTime) {
          revalidate(cacheKey, url, isShow).catch(() => {});
        }
        return stored.value;
      }

      // 3c. Cold miss with bundled offline snapshot: return immediately & revalidate in background (SWR)
      const resolvedFallback = resolveFallback(fallbackValue);
      if (resolvedFallback) {
        setMem(cacheKey, { fetchedAt: 0, value: resolvedFallback }, isShow);
        if ((failureBackoff.get(cacheKey) || 0) <= checkTime) {
          revalidate(cacheKey, url, isShow).catch(() => {});
        }
        return resolvedFallback;
      }

      // 3d. Cold miss with no fallback (show details): await deduplicated network fetch
      return revalidate(cacheKey, url, isShow);
    })().finally(() => {
      if (pendingLookups.get(cacheKey) === lookupPromise) {
        pendingLookups.delete(cacheKey);
      }
    });

    pendingLookups.set(cacheKey, lookupPromise);
    return lookupPromise;
  }

  return {
    async getIndex() {
      return fetchCached(CACHE_KEY_INDEX, `${cdnBase}/data/index.json`, bundledIndex, false);
    },

    async getCrunchyrollMappings() {
      return fetchCached(
        CACHE_KEY_MAPPINGS,
        `${cdnBase}/mappings/crunchyroll.json`,
        bundledMappings,
        false
      );
    },

    async getShowDetails(slug) {
      if (!slug) return null;
      const safeSlug = encodeURIComponent(String(slug).trim());
      return fetchCached(
        `${CACHE_KEY_SHOW_PREFIX}${safeSlug}`,
        `${cdnBase}/data/shows/${safeSlug}.json`,
        null,
        true
      );
    },

    async clearCache() {
      cacheEpoch += 1;
      memoryCoreCache.clear();
      memoryShowCache.clear();
      failureBackoff.clear();
      pendingLookups.clear();
      inFlightRevalidations.clear();

      await manifestQueue.catch(() => {});

      if (!store) return;

      if (typeof store.clear === 'function') {
        await store.clear();
        return;
      }

      let manifest = [];
      try {
        const raw = await store.get(CACHE_KEY_SHOW_MANIFEST, []);
        if (Array.isArray(raw)) manifest = raw;
      } catch (_) {}

      const removals = [];
      for (const item of manifest) {
        if (item && typeof item.key === 'string') {
          removals.push(store.remove(item.key).catch(() => {}));
        }
      }
      await Promise.all(removals);

      if (typeof store.clearPrefix === 'function') {
        try {
          await store.clearPrefix(CACHE_KEY_SHOW_PREFIX);
        } catch (_) {}
      }

      await Promise.all([
        store.remove(CACHE_KEY_SHOW_MANIFEST).catch(() => {}),
        store.remove(CACHE_KEY_INDEX).catch(() => {}),
        store.remove(CACHE_KEY_MAPPINGS).catch(() => {}),
      ]);
    },

    async flushPending() {
      await Promise.allSettled([
        ...pendingLookups.values(),
        ...inFlightRevalidations.values(),
        manifestQueue,
      ]);
    },
  };
}

