/**
 * Static JSON data client with 7-day local caching + bundled offline fallback.
 *
 * Fetches pure static JSON (zero remote code) from jsDelivr CDN backed by this repo:
 *   - data/index.json         (~25 KB)
 *   - mappings/crunchyroll.json (~2 KB)
 *   - data/shows/<slug>.json  (~5-15 KB, lazy-loaded per show)
 */

export const DEFAULT_CDN_BASE =
  'https://cdn.jsdelivr.net/gh/ayush987goyal/anime-filler-skipper@main';

export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const CACHE_KEY_INDEX = 'afs_cache_index_v1';
const CACHE_KEY_MAPPINGS = 'afs_cache_mappings_v1';
const CACHE_KEY_SHOW_PREFIX = 'afs_cache_show_v1_';

export function createDataClient({
  storage,
  fetchJson,
  bundledIndex,
  bundledMappings,
  cdnBase = DEFAULT_CDN_BASE,
  ttlMs = CACHE_TTL_MS,
}) {
  const memoryCache = new Map();

  async function fetchCached(cacheKey, url, fallbackValue) {
    const now = Date.now();
    const mem = memoryCache.get(cacheKey);
    if (mem && now - mem.fetchedAt < ttlMs) {
      return mem.value;
    }

    const stored = await storage.get(cacheKey, null);
    if (stored && stored.value && now - (stored.fetchedAt || 0) < ttlMs) {
      memoryCache.set(cacheKey, stored);
      return stored.value;
    }

    if (typeof fetchJson === 'function') {
      try {
        const fresh = await fetchJson(url);
        if (fresh && typeof fresh === 'object') {
          const entry = { fetchedAt: now, value: fresh };
          memoryCache.set(cacheKey, entry);
          await storage.set(cacheKey, entry);
          return fresh;
        }
      } catch (_) {
        // Fall through to stale cache or bundled offline snapshot
      }
    }

    if (stored && stored.value) {
      memoryCache.set(cacheKey, stored);
      return stored.value;
    }

    if (typeof fallbackValue === 'function') {
      return fallbackValue() || null;
    }

    return fallbackValue || null;
  }

  return {
    async getIndex() {
      return fetchCached(CACHE_KEY_INDEX, `${cdnBase}/data/index.json`, bundledIndex);
    },

    async getCrunchyrollMappings() {
      return fetchCached(CACHE_KEY_MAPPINGS, `${cdnBase}/mappings/crunchyroll.json`, bundledMappings);
    },

    async getShowDetails(slug) {
      if (!slug) return null;
      const safeSlug = encodeURIComponent(String(slug).trim());
      return fetchCached(`${CACHE_KEY_SHOW_PREFIX}${safeSlug}`, `${cdnBase}/data/shows/${safeSlug}.json`, null);
    },

    async clearCache() {
      memoryCache.clear();
      await storage.remove(CACHE_KEY_INDEX);
      await storage.remove(CACHE_KEY_MAPPINGS);
    },
  };
}
