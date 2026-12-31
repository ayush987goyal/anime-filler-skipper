import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CACHE_KEY_INDEX,
  CACHE_KEY_MAPPINGS,
  CACHE_KEY_SHOW_MANIFEST,
  CACHE_KEY_SHOW_PREFIX,
  createDataClient,
} from '../src/core/data-client.js';
import {
  SETTINGS_STORAGE_KEY,
  invalidateSettingsCache,
  loadSettings,
  saveSettings,
} from '../src/core/storage.js';
import { createUserscriptFetcher } from '../src/userscript/network.js';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const stats = { gets: 0, sets: 0, removes: 0, clears: 0 };
  return {
    map,
    stats,
    async get(key, fallback = null) {
      stats.gets += 1;
      return map.has(key) ? structuredClone(map.get(key)) : fallback;
    },
    async set(key, value) {
      stats.sets += 1;
      map.set(key, structuredClone(value));
    },
    async remove(key) {
      stats.removes += 1;
      map.delete(key);
    },
  };
}

test('SWR returns bundled index & mappings immediately on cold start and refreshes in background', async () => {
  const storage = createMemoryStorage();
  const bundledIndex = { version: 'bundled', shows: { naruto: { title: 'Naruto' } } };
  const bundledMappings = { version: 'bundled', bySeriesId: { GY9PJ5KWR: 'naruto' } };
  const freshIndex = { version: 'cdn-fresh', shows: { naruto: { title: 'Naruto Fresh' } } };
  const freshMappings = { version: 'cdn-fresh', bySeriesId: { GY9PJ5KWR: 'naruto' } };

  let fetchCalls = 0;
  const fetchJson = async (url) => {
    fetchCalls += 1;
    await new Promise((r) => setTimeout(r, 80));
    if (url.endsWith('/data/index.json')) return freshIndex;
    if (url.endsWith('/mappings/crunchyroll.json')) return freshMappings;
    return null;
  };

  const client = createDataClient({
    storage,
    fetchJson,
    bundledIndex,
    bundledMappings,
  });

  const t0 = performance.now();
  const [idx, map] = await Promise.all([client.getIndex(), client.getCrunchyrollMappings()]);
  const elapsedMs = performance.now() - t0;

  assert.equal(idx.version, 'bundled');
  assert.equal(map.version, 'bundled');
  assert.ok(elapsedMs < 40, `Expected non-blocking SWR return (<40ms), got ${elapsedMs.toFixed(1)}ms`);

  // Wait for background SWR refresh to finish
  await client.flushPending();
  assert.equal(fetchCalls, 2);

  // Subsequent calls now receive fresh CDN data from memory cache
  const [idx2, map2] = await Promise.all([client.getIndex(), client.getCrunchyrollMappings()]);
  assert.equal(idx2.version, 'cdn-fresh');
  assert.equal(map2.version, 'cdn-fresh');
  assert.equal(fetchCalls, 2);
});

test('SWR returns stale (>7d) persisted cache immediately without blocking on CDN', async () => {
  let clock = 10_000_000_000;
  const ttlMs = 1000;
  const storage = createMemoryStorage({
    [`${CACHE_KEY_SHOW_PREFIX}naruto`]: {
      fetchedAt: clock - 5000, // expired
      value: { slug: 'naruto', version: 'stale' },
    },
  });

  let fetchCalls = 0;
  const client = createDataClient({
    storage,
    ttlMs,
    now: () => clock,
    fetchJson: async () => {
      fetchCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      return { slug: 'naruto', version: 'refreshed' };
    },
  });

  const t0 = performance.now();
  const first = await client.getShowDetails('naruto');
  const elapsedMs = performance.now() - t0;

  assert.equal(first.version, 'stale');
  assert.ok(elapsedMs < 40, `Expected immediate stale return, got ${elapsedMs.toFixed(1)}ms`);

  await client.flushPending();
  assert.equal(fetchCalls, 1);

  const second = await client.getShowDetails('naruto');
  assert.equal(second.version, 'refreshed');
  assert.equal(fetchCalls, 1);
});

test('in-flight deduplication coalesces 20 concurrent cold misses into 1 fetch & 1 storage read', async () => {
  const storage = createMemoryStorage();
  let fetchCalls = 0;

  const client = createDataClient({
    storage,
    fetchJson: async () => {
      fetchCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return { slug: 'one-piece', episodes: [1, 2, 3] };
    },
  });

  const results = await Promise.all(
    Array.from({ length: 20 }, () => client.getShowDetails('one-piece'))
  );

  assert.equal(fetchCalls, 1);
  assert.equal(storage.stats.gets, 2); // 1 for show lookup + 1 for manifest update
  for (const res of results) {
    assert.deepEqual(res, { slug: 'one-piece', episodes: [1, 2, 3] });
  }
});

test('negative caching prevents 404 retry storms across calls and fresh client instances', async () => {
  let clock = 1_000_000;
  const storage = createMemoryStorage();
  let fetchCalls = 0;

  const fetchJson = async () => {
    fetchCalls += 1;
    const err = new Error('HTTP 404');
    err.status = 404;
    throw err;
  };

  const client1 = createDataClient({
    storage,
    fetchJson,
    notFoundBackoffMs: 60_000,
    now: () => clock,
  });

  for (let i = 0; i < 20; i += 1) {
    const res = await client1.getShowDetails('missing-show');
    assert.equal(res, null);
  }
  assert.equal(fetchCalls, 1);

  // Fresh client instance reading persisted negative cache still avoids network
  const client2 = createDataClient({
    storage,
    fetchJson,
    notFoundBackoffMs: 60_000,
    now: () => clock,
  });
  const fromFreshClient = await client2.getShowDetails('missing-show');
  assert.equal(fromFreshClient, null);
  assert.equal(fetchCalls, 1);

  // After backoff expires, retries once
  clock += 61_000;
  await client2.getShowDetails('missing-show');
  assert.equal(fetchCalls, 2);
});

test('failure backoff prevents stale offline/500 retry storms without overwriting stale data', async () => {
  let clock = 5_000_000;
  const storage = createMemoryStorage({
    [`${CACHE_KEY_SHOW_PREFIX}bleach`]: {
      fetchedAt: clock - 10_000,
      value: { slug: 'bleach', title: 'Bleach Stale' },
    },
  });

  let fetchCalls = 0;
  const client = createDataClient({
    storage,
    ttlMs: 1000,
    errorBackoffMs: 300_000,
    now: () => clock,
    fetchJson: async () => {
      fetchCalls += 1;
      throw new Error('HTTP 500');
    },
  });

  for (let i = 0; i < 20; i += 1) {
    const res = await client.getShowDetails('bleach');
    assert.equal(res.title, 'Bleach Stale');
    await client.flushPending();
  }

  assert.equal(fetchCalls, 1);
  assert.equal(storage.stats.gets, 1);
  // Persisted stale value was NOT overwritten with an error
  assert.equal(storage.map.get(`${CACHE_KEY_SHOW_PREFIX}bleach`).value.title, 'Bleach Stale');

  // After backoff passes, retries once
  clock += 301_000;
  await client.getShowDetails('bleach');
  await client.flushPending();
  assert.equal(fetchCalls, 2);
});

test('LRU eviction bounds persisted shows and clearCache removes 100% of cached show entries', async () => {
  const storage = createMemoryStorage({
    [SETTINGS_STORAGE_KEY]: { enabled: true, watchMode: 'pure_filler' },
  });

  const client = createDataClient({
    storage,
    maxMemoryShows: 4,
    maxPersistedShows: 10,
    bundledIndex: { shows: {} },
    bundledMappings: { bySeriesId: {} },
    fetchJson: async (url) => {
      const m = url.match(/shows\/([^/]+)\.json$/);
      if (m) return { slug: m[1], payload: 'x'.repeat(2048) };
      return { ok: true };
    },
  });

  await client.getIndex();
  await client.getCrunchyrollMappings();
  await client.flushPending();

  for (let i = 1; i <= 35; i += 1) {
    const show = await client.getShowDetails(`show-${i}`);
    assert.equal(show.slug, `show-${i}`);
  }
  await client.flushPending();

  const persistedShowKeys = [...storage.map.keys()].filter((k) => k.startsWith(CACHE_KEY_SHOW_PREFIX));
  assert.equal(persistedShowKeys.length, 10, 'Persisted show count must stay capped at maxPersistedShows');
  assert.equal(storage.map.has(`${CACHE_KEY_SHOW_PREFIX}show-1`), false, 'Oldest show must be evicted');
  assert.equal(storage.map.has(`${CACHE_KEY_SHOW_PREFIX}show-35`), true, 'Most recent show must be retained');
  assert.equal(storage.map.get(CACHE_KEY_SHOW_MANIFEST).length, 10);

  // clearCache() must wipe 100% of show keys, manifest, index, and mappings — while preserving settings!
  await client.clearCache();
  const remainingCacheKeys = [...storage.map.keys()].filter((k) => k.startsWith('afs_cache_'));
  assert.deepEqual(remainingCacheKeys, []);
  assert.equal(storage.map.has(SETTINGS_STORAGE_KEY), true);
  assert.equal(storage.map.has(CACHE_KEY_INDEX), false);
  assert.equal(storage.map.has(CACHE_KEY_MAPPINGS), false);
});

test('separate cacheStorage isolates cache writes from settings storage', async () => {
  const settingsStorage = createMemoryStorage();
  const cacheStorage = createMemoryStorage();

  const client = createDataClient({
    storage: settingsStorage,
    cacheStorage,
    fetchJson: async () => ({ slug: 'naruto', episodes: [] }),
  });

  await client.getShowDetails('naruto');
  assert.equal(settingsStorage.stats.gets, 0);
  assert.equal(settingsStorage.stats.sets, 0);
  assert.equal(cacheStorage.map.has(`${CACHE_KEY_SHOW_PREFIX}naruto`), true);
});

test('loadSettings caches in memory, returns isolated clones, and updates on invalidation', async () => {
  const storage = createMemoryStorage({
    [SETTINGS_STORAGE_KEY]: {
      enabled: true,
      watchMode: 'pure_filler',
      showBadge: true,
      disabledSeries: { GY9PJ5KWR: false },
      manualOverrides: {},
    },
  });

  // 20 hot-path reads hit underlying storage only ONCE
  for (let i = 0; i < 20; i += 1) {
    const s = await loadSettings(storage);
    assert.equal(s.enabled, true);
    // Mutating returned clone must NOT corrupt cached value
    s.enabled = false;
    s.disabledSeries.MUTATED = true;
  }
  assert.equal(storage.stats.gets, 1);

  const checkClone = await loadSettings(storage);
  assert.equal(checkClone.enabled, true);
  assert.equal(checkClone.disabledSeries.MUTATED, undefined);
  assert.equal(storage.stats.gets, 1);

  // saveSettings updates cache synchronously
  await saveSettings(storage, { ...checkClone, disabledSeries: { GY9PJ5KWR: true } });
  const afterSave = await loadSettings(storage);
  assert.equal(afterSave.disabledSeries.GY9PJ5KWR, true);
  assert.equal(storage.stats.gets, 1);

  // External change via invalidateSettingsCache(storage, newValue) updates cache without extra read
  invalidateSettingsCache(storage, {
    enabled: false,
    watchMode: 'pure_and_anime_canon',
    showBadge: false,
    disabledSeries: {},
    manualOverrides: { G123: 'naruto' },
  });
  const afterExternalPush = await loadSettings(storage);
  assert.equal(afterExternalPush.enabled, false);
  assert.equal(afterExternalPush.manualOverrides.G123, 'naruto');
  assert.equal(storage.stats.gets, 1);

  // External invalidation without value forces fresh read from storage
  storage.map.set(SETTINGS_STORAGE_KEY, { enabled: true, disabledSeries: { G999: true } });
  invalidateSettingsCache(storage);
  const afterInvalidation = await loadSettings(storage);
  assert.equal(afterInvalidation.enabled, true);
  assert.equal(afterInvalidation.disabledSeries.G999, true);
  assert.equal(storage.stats.gets, 2);
});

test('userscript fetcher enforces GM_xmlhttpRequest timeout, abort, status errors, and fetch fallback timeout', async () => {
  // 1. GM_xmlhttpRequest ontimeout
  let capturedOpts = null;
  const fetchTimeout = createUserscriptFetcher({
    timeoutMs: 1234,
    gmRequest: (opts) => {
      capturedOpts = opts;
      setTimeout(() => opts.ontimeout(), 5);
    },
  });
  await assert.rejects(() => fetchTimeout('https://cdn.jsdelivr.net/test.json'), /timeout/);
  assert.equal(capturedOpts.timeout, 1234);
  assert.equal(typeof capturedOpts.ontimeout, 'function');
  assert.equal(typeof capturedOpts.onabort, 'function');

  // 2. GM_xmlhttpRequest onabort
  const fetchAbort = createUserscriptFetcher({
    gmRequest: (opts) => setTimeout(() => opts.onabort(), 5),
  });
  await assert.rejects(() => fetchAbort('https://cdn.jsdelivr.net/test.json'), /aborted/);

  // 3. GM_xmlhttpRequest 404 propagates err.status
  const fetch404 = createUserscriptFetcher({
    gmRequest: (opts) => opts.onload({ status: 404, responseText: 'Not Found' }),
  });
  await assert.rejects(
    () => fetch404('https://cdn.jsdelivr.net/missing.json'),
    (err) => err.status === 404 && /HTTP 404/.test(err.message)
  );

  // 4. fetch fallback aborts blackholed request via AbortController
  const fetchFallbackTimeout = createUserscriptFetcher({
    timeoutMs: 30,
    fetchImpl: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const e = new Error('The operation was aborted.');
          e.name = 'AbortError';
          reject(e);
        });
      }),
  });
  const t0 = performance.now();
  await assert.rejects(() => fetchFallbackTimeout('https://cdn.jsdelivr.net/hang.json'), /timeout/);
  assert.ok(performance.now() - t0 < 500);
});
