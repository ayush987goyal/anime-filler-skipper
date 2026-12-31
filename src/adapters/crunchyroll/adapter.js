/**
 * Crunchyroll streaming site adapter.
 *
 * Capabilities:
 *  - Receives passive Bearer token + CMS episode payloads from `main-world.js`
 *  - Fetches same-origin Crunchyroll v2 CMS metadata (with `?locale=en-US` for
 *    consistent title cross-checking across UI languages)
 *  - Handles both continuous numbering (Naruto 1-220, Shippuden 1-500, One Piece)
 *    and per-season numbering resets (S2 E1) with title/air-date verification
 *  - Jumps across multi-episode filler arcs in ONE hop via CMS season lookup,
 *    with a stale-DOM-safe "Next Episode" fallback
 *  - Exposes live diagnostics for the extension popup & "Copy Debug Info"
 */

import {
  EPISODE_TYPE,
  classifyEpisode,
  computeSkipBlock,
  isSeriesAutoSkipEnabled,
  shouldSkipType,
} from '../../core/filler-engine.js';
import {
  findTargetEpisodeInSeasons,
  resolveAbsoluteEpisode,
  resolveAflSlug,
} from '../../core/episode-matcher.js';
import {
  SESSION_CHAIN_KEY,
  SESSION_SEASONS_KEY,
  SESSION_TOAST_KEY,
  allowEpisodeInSession,
  isEpisodeAllowedInSession,
  loadSettings,
  readSessionJson,
  writeSessionJson,
} from '../../core/storage.js';
import { showToast } from '../../ui/toast.js';
import { removeBadge, renderBadge } from '../../ui/badge.js';

const CR_MAX_EPISODE_META_CACHE = 500;
const CR_MAX_SERIES_SEASONS_CACHE = 5;
const CR_MAX_SEASON_EPISODES_CACHE = 20;
const CR_SESSION_SEASONS_MAX_ENTRIES = 3;
const CR_SESSION_SEASONS_TTL_MS = 30 * 60 * 1000;
const CR_DEFAULT_CMS_TIMEOUT_MS = 8000;
const CR_DEFAULT_SEASON_CONCURRENCY = 6;

const CR_STRONG_VERIFY_REASONS = new Set([
  'verified-by-airdate',
  'verified-by-title',
  'fingerprinted-by-airdate',
  'fingerprinted-by-title',
]);

function crLruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function crLruSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

async function crMapWithConcurrency(items, concurrency, worker, signal) {
  const results = new Array(items.length);
  if (items.length === 0) return results;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIdx = 0;

  async function runWorker() {
    while (nextIdx < items.length) {
      if (signal && signal.aborted) return;
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = [];
  for (let i = 0; i < limit; i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  return results;
}

function crSelectSeasonsToFetch(allSeasons, audioLocale, currentSeasonId) {
  if (!Array.isArray(allSeasons) || allSeasons.length === 0) return [];

  const matchesLocale = (s, loc) => {
    if (!loc) return true;
    if (s.audio_locale === loc) return true;
    if (Array.isArray(s.audio_locales) && s.audio_locales.includes(loc)) return true;
    if (Array.isArray(s.versions) && s.versions.some((v) => v.audio_locale === loc)) return true;
    return false;
  };

  const sortBySeasonNum = (arr) =>
    arr.slice().sort((a, b) => (Number(a.season_number) || 0) - (Number(b.season_number) || 0));

  if (audioLocale) {
    const matching = allSeasons.filter((s) => s && matchesLocale(s, audioLocale));
    if (matching.length > 0) return sortBySeasonNum(matching);
  }

  // Avoid hammering dozens of unmatched dub seasons when audioLocale is absent or unmatched:
  // 1. Prefer seasons matching currentSeasonId's audio_locale when available.
  if (currentSeasonId) {
    const curSeason = allSeasons.find(
      (s) =>
        s &&
        (s.id === currentSeasonId ||
          (Array.isArray(s.versions) && s.versions.some((v) => v.guid === currentSeasonId)))
    );
    const curLocale =
      curSeason?.audio_locale ||
      (Array.isArray(curSeason?.versions)
        ? curSeason.versions.find((v) => v.guid === currentSeasonId)?.audio_locale
        : '');
    if (curLocale) {
      const curMatching = allSeasons.filter((s) => s && matchesLocale(s, curLocale));
      if (curMatching.length > 0) return sortBySeasonNum(curMatching);
    }
  }

  // 2. If multiple distinct locales exist across seasons, pick ja-JP (or the first locale seen).
  const locales = new Set(allSeasons.map((s) => s?.audio_locale).filter(Boolean));
  if (locales.size > 1) {
    const preferredLocale = locales.has('ja-JP') ? 'ja-JP' : locales.values().next().value;
    const preferred = allSeasons.filter((s) => s && matchesLocale(s, preferredLocale));
    if (preferred.length > 0) return sortBySeasonNum(preferred);
  }

  return sortBySeasonNum(allSeasons.filter(Boolean));
}

function crCompactSeasonsForStorage(orderedSeasons) {
  return orderedSeasons.map((s) => ({
    id: s.id,
    rawId: s.rawId,
    seasonNumber: s.seasonNumber,
    title: s.title || '',
    episodes: (s.episodes || []).map((e) => ({
      id: e.id,
      slugTitle: e.slugTitle || '',
      title: e.title || '',
      seasonId: e.seasonId || s.id,
      seasonNumber: e.seasonNumber || s.seasonNumber || 0,
      aired: e.aired || '',
      episodeNumber: e.episodeNumber,
    })),
  }));
}

function crReadSessionSeasonsStore() {
  const raw = readSessionJson(SESSION_SEASONS_KEY, null);
  if (!Array.isArray(raw)) return [];
  const now = Date.now();
  return raw.filter(
    (entry) =>
      entry &&
      typeof entry.key === 'string' &&
      Array.isArray(entry.seasons) &&
      entry.seasons.length > 0 &&
      now - (Number(entry.ts) || 0) <= CR_SESSION_SEASONS_TTL_MS
  );
}

function crWriteSessionSeasonsStore(entries) {
  let list = entries.slice(-CR_SESSION_SEASONS_MAX_ENTRIES);
  while (list.length > 0) {
    try {
      sessionStorage.setItem(SESSION_SEASONS_KEY, JSON.stringify(list));
      return true;
    } catch (_) {
      // QuotaExceededError or restricted storage — evict oldest entry and retry
      list = list.slice(1);
    }
  }
  return false;
}

export function getLocalePrefix(pathname = window.location.pathname) {
  const m = String(pathname).match(/^(\/[a-z]{2}(?:-[a-z]{2})?)(?=\/(?:watch|series)\/)/i);
  return m ? m[1] : '';
}

export function getWatchEpisodeId(pathname = window.location.pathname) {
  const m = String(pathname).match(/\/watch\/([A-Z0-9]+)/i);
  return m ? m[1] : null;
}

export function normalizeCmsEpisode(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const meta = raw.episode_metadata && typeof raw.episode_metadata === 'object' ? raw.episode_metadata : raw;
  const id = raw.id || meta.id;
  if (!id) return null;

  const epNumRaw =
    meta.episode_number ??
    raw.episode_number ??
    meta.episode ??
    raw.episode ??
    meta.sequence_number ??
    raw.sequence_number;
  const epNum =
    typeof epNumRaw === 'number'
      ? epNumRaw
      : /^\d+$/.test(String(epNumRaw || '').trim())
        ? parseInt(String(epNumRaw).trim(), 10)
        : null;

  return {
    id: String(id),
    slugTitle: raw.slug_title || meta.slug_title || '',
    title: raw.title || meta.title || '',
    seriesId: String(meta.series_id || raw.series_id || '').toUpperCase(),
    seriesTitle: meta.series_title || raw.series_title || '',
    seasonId: String(meta.season_id || raw.season_id || ''),
    seasonTitle: meta.season_title || raw.season_title || '',
    seasonNumber: Number(meta.season_number ?? raw.season_number ?? 0) || 0,
    audioLocale: meta.audio_locale || raw.audio_locale || '',
    aired: meta.episode_air_date || raw.episode_air_date || '',
    episodeNumber: Number.isInteger(epNum) ? epNum : null,
  };
}

const STATUS_COMPARE_KEYS = [
  'state',
  'episodeId',
  'seriesId',
  'seriesTitle',
  'rawEpisodeNumber',
  'absoluteEpisodeNumber',
  'aflSlug',
  'matchSource',
  'episodeType',
  'verified',
  'verifyReason',
  'detectionMode',
  'autoSkipEnabledForShow',
];

export function isStatusSemanticallyEqual(a, b) {
  if (!a || !b) return false;
  for (const key of STATUS_COMPARE_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function createCrunchyrollController({
  storage,
  dataClient,
  onStatusChange = null,
  fetchImpl = null,
  cmsTimeoutMs = CR_DEFAULT_CMS_TIMEOUT_MS,
  seasonConcurrency = CR_DEFAULT_SEASON_CONCURRENCY,
}) {
  const doFetch =
    typeof fetchImpl === 'function'
      ? fetchImpl
      : typeof window !== 'undefined' && typeof window.fetch === 'function'
        ? window.fetch.bind(window)
        : (...args) => fetch(...args);
  let capturedAuthHeader = null;
  const episodeMetaCache = new Map(); // LRU (max 500): episodeId -> normalized episode
  const seriesSeasonsCache = new Map(); // LRU (max 5): `${seriesId}|${audioLocale}` -> orderedSeasons[]
  const seasonEpisodesCache = new Map(); // LRU (max 20): seasonId -> normalized episodes[]
  const inFlightSeasons = new Map(); // cacheKey -> { promise, controller, waiters }

  let debounceTimer = null;
  let evalGeneration = 0;
  let activeEvalEpisodeId = null;
  let activeEvalAbortController = null;
  let lastSkippedEpisodeId = null;
  let lastSkippedDomSignature = null;
  let lastSkipAt = 0;
  let evaluatedSafeEpisodeId = null;
  let urlCheckInterval = null;
  let mutationObserver = null;
  let lastEmittedStatus = null;

  let currentStatus = {
    state: 'idle',
    url: window.location.href,
    episodeId: null,
    seriesId: null,
    seriesTitle: '',
    rawEpisodeNumber: null,
    absoluteEpisodeNumber: null,
    aflSlug: null,
    matchSource: null,
    episodeType: EPISODE_TYPE.UNKNOWN,
    verified: false,
    verifyReason: '',
    detectionMode: 'none',
    autoSkipEnabledForShow: true,
    updatedAt: new Date().toISOString(),
  };

  function publishStatus(patch) {
    const nextStatus = {
      ...currentStatus,
      ...patch,
      url: window.location.href,
    };
    const changed = !lastEmittedStatus || !isStatusSemanticallyEqual(lastEmittedStatus, nextStatus);
    if (!changed) {
      currentStatus = { ...currentStatus, url: nextStatus.url };
      return;
    }
    currentStatus = {
      ...nextStatus,
      updatedAt: new Date().toISOString(),
    };
    lastEmittedStatus = currentStatus;
    if (typeof onStatusChange === 'function') {
      try {
        onStatusChange(currentStatus);
      } catch (_) {}
    }
  }

  function ingestCmsPayload(payload, sourceUrl = '') {
    if (!payload || typeof payload !== 'object') return;
    const items = Array.isArray(payload)
      ? payload
      : Array.isArray(payload.data)
        ? payload.data
        : payload.data
          ? [payload.data]
          : [];
    const normalizedBatch = [];
    for (const item of items) {
      if (item && (item.type === 'episode' || item.episode_metadata || item.episode_number !== undefined)) {
        const norm = normalizeCmsEpisode(item);
        if (norm && norm.id && norm.episodeNumber !== null) {
          crLruSet(episodeMetaCache, norm.id, norm, CR_MAX_EPISODE_META_CACHE);
          normalizedBatch.push(norm);
        }
      }
    }
    if (sourceUrl && normalizedBatch.length > 0) {
      const seasonMatch = String(sourceUrl).match(/\/content\/v2\/cms\/seasons\/([^/?]+)\/episodes/i);
      if (seasonMatch) {
        try {
          const sid = decodeURIComponent(seasonMatch[1]);
          crLruSet(seasonEpisodesCache, sid, normalizedBatch, CR_MAX_SEASON_EPISODES_CACHE);
        } catch (_) {}
      }
    }
  }

  function getCachedOrderedSeasons(seriesId, audioLocale) {
    if (!seriesId) return null;
    const cacheKey = `${seriesId}|${audioLocale || 'any'}`;
    const mem = crLruGet(seriesSeasonsCache, cacheKey);
    if (mem) return mem;

    const entries = crReadSessionSeasonsStore();
    const idx = entries.findIndex((e) => e.key === cacheKey);
    if (idx >= 0) {
      const hit = entries[idx];
      crLruSet(seriesSeasonsCache, cacheKey, hit.seasons, CR_MAX_SERIES_SEASONS_CACHE);
      // Refresh LRU order in sessionStorage
      entries.splice(idx, 1);
      entries.push({ ...hit, ts: Date.now() });
      crWriteSessionSeasonsStore(entries);
      return hit.seasons;
    }
    return null;
  }

  function persistOrderedSeasons(cacheKey, orderedSeasons) {
    crLruSet(seriesSeasonsCache, cacheKey, orderedSeasons, CR_MAX_SERIES_SEASONS_CACHE);
    const entries = crReadSessionSeasonsStore().filter((e) => e.key !== cacheKey);
    entries.push({
      key: cacheKey,
      ts: Date.now(),
      seasons: crCompactSeasonsForStorage(orderedSeasons),
    });
    crWriteSessionSeasonsStore(entries);
  }

  async function cmsGetJson(pathWithQuery, { signal = null, timeoutMs = cmsTimeoutMs, outStatus = null } = {}) {
    if (!capturedAuthHeader) return null;
    if (signal && signal.aborted) return null;

    const sep = pathWithQuery.includes('?') ? '&' : '?';
    const url = pathWithQuery.startsWith('http')
      ? pathWithQuery
      : `${window.location.origin}${pathWithQuery}${sep}locale=en-US`;

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timerId = null;

    const onExternalAbort = () => {
      try {
        controller?.abort();
      } catch (_) {}
    };

    if (controller) {
      if (signal) {
        if (signal.aborted) {
          controller.abort();
          return null;
        }
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      if (timeoutMs > 0) {
        timerId = setTimeout(() => {
          if (outStatus) outStatus.timedOut = true;
          try {
            controller.abort();
          } catch (_) {}
        }, timeoutMs);
      }
    }

    try {
      const fetchOpts = {
        credentials: 'include',
        headers: {
          Authorization: capturedAuthHeader,
          Accept: 'application/json',
        },
      };
      if (controller) fetchOpts.signal = controller.signal;
      const res = await doFetch(url, fetchOpts);
      if (!res.ok) return null;
      return await res.json();
    } catch (_) {
      return null;
    } finally {
      if (timerId !== null) clearTimeout(timerId);
      if (signal && controller) {
        try {
          signal.removeEventListener('abort', onExternalAbort);
        } catch (_) {}
      }
    }
  }

  async function fetchEpisodeMetaViaCms(episodeId, signal = null) {
    if (!episodeId) return null;
    const cached = crLruGet(episodeMetaCache, episodeId);
    if (cached) return cached;
    if (!capturedAuthHeader) return null;
    if (signal && signal.aborted) return null;

    for (const path of [
      `/content/v2/cms/objects/${encodeURIComponent(episodeId)}`,
      `/content/v2/cms/episodes/${encodeURIComponent(episodeId)}`,
    ]) {
      if (signal && signal.aborted) return null;
      const status = { timedOut: false };
      try {
        const json = await cmsGetJson(path, { signal, outStatus: status });
        if (signal && signal.aborted) return null;
        ingestCmsPayload(json);
        const found = crLruGet(episodeMetaCache, episodeId);
        if (found) return found;
        // If the primary endpoint timed out (hung/blackholed CMS), fail fast to DOM fallback
        if (status.timedOut) break;
      } catch (_) {}
    }
    return null;
  }

  async function loadSingleSeasonEpisodes(seasonId, seasonNumber = 0, seasonTitle = '', signal = null) {
    if (!seasonId || !capturedAuthHeader) return null;
    if (signal && signal.aborted) return null;

    const cachedEps = crLruGet(seasonEpisodesCache, seasonId);
    if (cachedEps) {
      return {
        id: seasonId,
        rawId: seasonId,
        seasonNumber: Number(seasonNumber) || 0,
        title: seasonTitle || '',
        episodes: cachedEps,
      };
    }

    const epRes = await cmsGetJson(`/content/v2/cms/seasons/${encodeURIComponent(seasonId)}/episodes`, { signal });
    if (signal && signal.aborted) return null;
    if (!epRes || !Array.isArray(epRes.data)) return null;

    const eps = epRes.data.map(normalizeCmsEpisode).filter((e) => e && e.id);
    for (const e of eps) {
      crLruSet(episodeMetaCache, e.id, e, CR_MAX_EPISODE_META_CACHE);
    }
    crLruSet(seasonEpisodesCache, seasonId, eps, CR_MAX_SEASON_EPISODES_CACHE);
    return {
      id: seasonId,
      rawId: seasonId,
      seasonNumber: Number(seasonNumber) || 0,
      title: seasonTitle || '',
      episodes: eps,
    };
  }

  async function fetchOrderedSeasonsImpl(seriesId, audioLocale, currentSeasonId, cacheKey, sharedSignal) {
    let orderedSeasons = [];
    let seasonsListSucceeded = false;

    try {
      const seasonsRes = await cmsGetJson(`/content/v2/cms/series/${encodeURIComponent(seriesId)}/seasons`, {
        signal: sharedSignal,
      });
      if (sharedSignal && sharedSignal.aborted) return [];

      const allSeasons = Array.isArray(seasonsRes?.data) ? seasonsRes.data : [];
      if (allSeasons.length > 0) {
        seasonsListSucceeded = true;
        const chosen = crSelectSeasonsToFetch(allSeasons, audioLocale, currentSeasonId);
        const fetched = await crMapWithConcurrency(
          chosen,
          seasonConcurrency,
          async (s) => {
            if (!s || !s.id) return null;
            if (sharedSignal && sharedSignal.aborted) return null;
            let fetchSeasonId = s.id;
            if (audioLocale && Array.isArray(s.versions)) {
              const ver = s.versions.find((v) => v.audio_locale === audioLocale && v.guid);
              if (ver) fetchSeasonId = ver.guid;
            }
            const cachedEps = crLruGet(seasonEpisodesCache, fetchSeasonId);
            if (cachedEps) {
              return {
                id: fetchSeasonId,
                rawId: s.id,
                seasonNumber: Number(s.season_number) || 0,
                title: s.title || '',
                episodes: cachedEps,
              };
            }
            const epRes = await cmsGetJson(
              `/content/v2/cms/seasons/${encodeURIComponent(fetchSeasonId)}/episodes`,
              { signal: sharedSignal }
            );
            if (sharedSignal && sharedSignal.aborted) return null;
            if (!epRes || !Array.isArray(epRes.data)) return null;
            const eps = epRes.data.map(normalizeCmsEpisode).filter((e) => e && e.id);
            for (const e of eps) {
              crLruSet(episodeMetaCache, e.id, e, CR_MAX_EPISODE_META_CACHE);
            }
            crLruSet(seasonEpisodesCache, fetchSeasonId, eps, CR_MAX_SEASON_EPISODES_CACHE);
            return {
              id: fetchSeasonId,
              rawId: s.id,
              seasonNumber: Number(s.season_number) || 0,
              title: s.title || '',
              episodes: eps,
            };
          },
          sharedSignal
        );
        if (sharedSignal && sharedSignal.aborted) return [];
        orderedSeasons = fetched.filter(Boolean);
      }
    } catch (_) {}

    // Fallback: if /seasons failed, at least load current season's episodes
    if (orderedSeasons.length === 0 && currentSeasonId && !(sharedSignal && sharedSignal.aborted)) {
      const single = await loadSingleSeasonEpisodes(currentSeasonId, 1, '', sharedSignal);
      if (single && !(sharedSignal && sharedSignal.aborted)) {
        orderedSeasons = [single];
      }
    }

    if (seasonsListSucceeded && orderedSeasons.length > 0 && !(sharedSignal && sharedSignal.aborted)) {
      persistOrderedSeasons(cacheKey, orderedSeasons);
    }
    return orderedSeasons;
  }

  async function loadOrderedSeasonsForSeries(seriesId, audioLocale, currentSeasonId, signal = null) {
    if (!capturedAuthHeader || !seriesId) return [];
    if (signal && signal.aborted) return [];

    const cached = getCachedOrderedSeasons(seriesId, audioLocale);
    if (cached) return cached;

    const cacheKey = `${seriesId}|${audioLocale || 'any'}`;
    let entry = inFlightSeasons.get(cacheKey);
    if (!entry) {
      const sharedController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      entry = {
        controller: sharedController,
        waiters: 0,
        promise: null,
      };
      entry.promise = fetchOrderedSeasonsImpl(
        seriesId,
        audioLocale,
        currentSeasonId,
        cacheKey,
        sharedController ? sharedController.signal : null
      ).finally(() => {
        if (inFlightSeasons.get(cacheKey) === entry) {
          inFlightSeasons.delete(cacheKey);
        }
      });
      inFlightSeasons.set(cacheKey, entry);
    }

    entry.waiters++;
    let released = false;
    const releaseWaiter = (didAbort) => {
      if (released) return;
      released = true;
      entry.waiters--;
      if (didAbort && entry.waiters <= 0 && entry.controller) {
        try {
          entry.controller.abort();
        } catch (_) {}
      }
    };

    if (!signal) {
      try {
        return await entry.promise;
      } finally {
        releaseWaiter(false);
      }
    }

    let onAbort = null;
    const abortPromise = new Promise((resolve) => {
      onAbort = () => {
        releaseWaiter(true);
        resolve([]);
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    try {
      return await Promise.race([entry.promise, abortPromise]);
    } finally {
      if (onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch (_) {}
      }
      releaseWaiter(signal.aborted);
    }
  }

  /**
   * Look up the Crunchyroll episode object for `targetAbsoluteEp` using the O(1)/WeakMap-indexed
   * `findTargetEpisodeInSeasons` matcher. When `partial: true` (single current-season lookup),
   * requires strong title/air-date verification if the season looks like a per-season reset
   * (S2+ starting at Ep 1) so we never mis-jump without full season offsets.
   */
  function findTargetEpisodeForSkip(
    orderedSeasons,
    currentMeta,
    targetAbsoluteEp,
    showDetails,
    { partial = false } = {}
  ) {
    if (!Array.isArray(orderedSeasons) || orderedSeasons.length === 0) return null;

    let requireStrongVerify = false;
    if (partial && orderedSeasons.length === 1) {
      const season = orderedSeasons[0];
      const intEps = (season.episodes || [])
        .map((e) => e.episodeNumber)
        .filter((n) => Number.isInteger(n) && n > 0);
      const minInSeason = intEps.length > 0 ? Math.min(...intEps) : 1;
      const seasonNum = Number(currentMeta?.seasonNumber || season.seasonNumber || 0);
      if (seasonNum > 1 && minInSeason <= 1) {
        requireStrongVerify = true;
      }
    }

    const candidate = findTargetEpisodeInSeasons({
      orderedSeasons,
      targetAbsoluteEp,
      showDetails,
    });
    if (!candidate) return null;

    if (requireStrongVerify) {
      const res = resolveAbsoluteEpisode({ currentMeta: candidate, orderedSeasons, showDetails });
      if (!(res.epNum === targetAbsoluteEp && res.verified && CR_STRONG_VERIFY_REASONS.has(res.reason))) {
        return null;
      }
    }

    return candidate;
  }
  function getDomSignature() {
    const h1 =
      document.querySelector('.erc-current-media-info h1')?.textContent ||
      document.querySelector("[data-t='episode-title']")?.textContent ||
      document.querySelector('h1')?.textContent ||
      '';
    return `${h1.trim()}|${(document.title || '').trim()}`;
  }

  function detectFromDom() {
    let seriesId = null;
    let seriesTitle = '';

    const seriesLinks = Array.from(document.querySelectorAll("a[href*='/series/']"));
    for (const a of seriesLinks) {
      const m = (a.getAttribute('href') || '').match(/\/series\/([A-Z0-9]+)/i);
      if (m) {
        seriesId = m[1].toUpperCase();
        seriesTitle = (a.textContent || '').trim();
        break;
      }
    }

    if (!seriesTitle) {
      seriesTitle =
        document.querySelector("meta[property='og:title']")?.getAttribute('content') || document.title || '';
    }

    const parseEp = (text) => {
      if (!text) return null;
      const m = text.match(/\bS\d+\s*E(\d{1,4})\b/i) || text.match(/\bE(?:pisode)?\s*(\d{1,4})\b/i);
      if (!m) return null;
      const n = parseInt(m[1], 10);
      return Number.isInteger(n) && n > 0 ? n : null;
    };

    const epHeading =
      document.querySelector('.erc-current-media-info h1')?.textContent ||
      document.querySelector("[data-t='episode-title']")?.textContent ||
      document.querySelector('h1.title')?.textContent ||
      document.querySelector('h1')?.textContent ||
      '';

    for (const text of [
      epHeading,
      document.querySelector("meta[property='og:title']")?.getAttribute('content') || '',
      document.title || '',
    ]) {
      const epNum = parseEp(text);
      if (epNum !== null) {
        return {
          seriesId,
          seriesTitle,
          episodeNumber: epNum,
          title: epHeading.replace(/^\s*(?:S\d+\s*)?E\d+\s*[-–—:]\s*/i, '').trim(),
          aired: '',
          seasonId: '',
        };
      }
    }
    return null;
  }

  function clickNextEpisodeFallback() {
    for (const sel of [
      "[data-t='next-episode'] a[href*='/watch/']",
      ".up-next-section a[href*='/watch/']",
      "a[data-t*='next'][href*='/watch/']",
    ]) {
      const el = document.querySelector(sel);
      if (el) {
        el.click();
        return true;
      }
    }

    const candidates = Array.from(document.querySelectorAll("a[href*='/watch/'], button, [role='button']"));
    const scored = candidates
      .map((el) => {
        const text = [
          el.textContent || '',
          el.getAttribute('aria-label') || '',
          el.getAttribute('title') || '',
          el.getAttribute('data-t') || '',
        ]
          .join(' ')
          .toLowerCase();
        const href = el instanceof HTMLAnchorElement ? el.href : '';
        const score =
          (text.includes('next') ? 3 : 0) +
          (text.includes('episode') ? 2 : 0) +
          (href.includes('/watch/') ? 1 : 0);
        return { el, score };
      })
      .filter((c) => c.score >= 3)
      .sort((a, b) => b.score - a.score);

    if (scored[0]) {
      scored[0].el.click();
      return true;
    }
    return false;
  }

  function pauseVideos() {
    try {
      document.querySelectorAll('video').forEach((v) => {
        if (!v.paused) v.pause();
      });
    } catch (_) {}
  }

  function maybeShowPendingToast(currentEpisodeId) {
    const receipt = readSessionJson(SESSION_TOAST_KEY, null);
    if (!receipt) return;
    if (Date.now() - (receipt.ts || 0) > 120000) {
      writeSessionJson(SESSION_TOAST_KEY, null);
      return;
    }
    if (receipt.fromEpisodeId && currentEpisodeId === receipt.fromEpisodeId) return;

    writeSessionJson(SESSION_TOAST_KEY, null);

    const rangeText =
      receipt.rangeStart === receipt.rangeEnd
        ? `Ep ${receipt.rangeStart}`
        : `Ep ${receipt.rangeStart}\u2013${receipt.rangeEnd} (${receipt.rangeEnd - receipt.rangeStart + 1} eps)`;
    const destText = receipt.toEp ? ` \u2192 Ep ${receipt.toEp}` : '';

    showToast({
      title: `Skipped ${receipt.showTitle} filler: ${rangeText}${destText}`,
      subtitle: 'Pure filler skipped (canon & mixed episodes are kept).',
      actionLabel: `Watch Ep ${receipt.fromEp} anyway`,
      durationMs: 10000,
      onAction: () => {
        allowEpisodeInSession(receipt.aflSlug, receipt.fromEp, receipt.fromEpisodeId);
        if (receipt.fromUrl) {
          window.location.assign(receipt.fromUrl);
        }
      },
    });
  }

  function abortActiveEvaluation() {
    if (activeEvalAbortController) {
      try {
        activeEvalAbortController.abort();
      } catch (_) {}
      activeEvalAbortController = null;
    }
    activeEvalEpisodeId = null;
    evalGeneration++;
  }

  function cancelStaleEvaluationForCurrentUrl() {
    const epId = getWatchEpisodeId();
    if (activeEvalAbortController && activeEvalEpisodeId && epId !== activeEvalEpisodeId) {
      abortActiveEvaluation();
    }
  }

  async function evaluateCurrentPage(force = false) {
    const episodeId = getWatchEpisodeId();
    if (!episodeId) {
      abortActiveEvaluation();
      removeBadge();
      publishStatus({ state: 'not-watching', episodeId: null });
      return;
    }

    maybeShowPendingToast(episodeId);

    if (!force && episodeId === evaluatedSafeEpisodeId) return;
    if (!force && episodeId === lastSkippedEpisodeId && Date.now() - lastSkipAt < 4000) return;

    // If an evaluation is already running for THIS exact episode and not forced, don't duplicate it.
    // If an evaluation is running for a DIFFERENT episode (stale SPA nav) or forced, abort it immediately!
    if (activeEvalAbortController) {
      if (!force && activeEvalEpisodeId === episodeId) return;
      abortActiveEvaluation();
    }

    const generation = ++evalGeneration;
    const evalController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const signal = evalController ? evalController.signal : null;
    activeEvalEpisodeId = episodeId;
    activeEvalAbortController = evalController;

    const isStale = () =>
      generation !== evalGeneration ||
      Boolean(signal && signal.aborted) ||
      getWatchEpisodeId() !== episodeId;

    try {
      const settings = await loadSettings(storage);
      if (isStale()) return;

      const [indexData, mappings] = await Promise.all([
        dataClient.getIndex(),
        dataClient.getCrunchyrollMappings(),
      ]);
      if (isStale()) return;

      // 1. Prefer CMS metadata keyed directly to the URL's episodeId
      let meta = await fetchEpisodeMetaViaCms(episodeId, signal);
      if (isStale()) return;
      let detectionMode = meta ? 'cms' : 'dom';

      if (!meta) {
        const domSig = getDomSignature();
        if (lastSkippedDomSignature && domSig === lastSkippedDomSignature) {
          scheduleEvaluation(400);
          return;
        }
        meta = detectFromDom();
      }

      if (!meta || (!meta.seriesId && !meta.seriesTitle)) {
        publishStatus({ state: 'waiting-for-metadata', episodeId, detectionMode });
        return;
      }

      const resolved = resolveAflSlug({
        seriesId: meta.seriesId,
        seriesTitle: meta.seriesTitle,
        mappings,
        indexShows: indexData?.shows,
        manualOverrides: settings.manualOverrides,
      });

      if (!resolved) {
        removeBadge();
        evaluatedSafeEpisodeId = episodeId;
        publishStatus({
          state: 'unmapped',
          episodeId,
          seriesId: meta.seriesId || null,
          seriesTitle: meta.seriesTitle || '',
          rawEpisodeNumber: meta.episodeNumber,
          absoluteEpisodeNumber: null,
          aflSlug: null,
          matchSource: null,
          episodeType: EPISODE_TYPE.UNKNOWN,
          verified: false,
          verifyReason: 'show-not-in-afl-index',
          detectionMode,
          autoSkipEnabledForShow: isSeriesAutoSkipEnabled(settings, meta.seriesId),
        });
        return;
      }

      const showSummary = indexData?.shows?.[resolved.slug] || null;
      const showDetails = await dataClient.getShowDetails(resolved.slug);
      if (isStale()) return;
      const showTitle = showSummary?.title || showDetails?.title || meta.seriesTitle || resolved.slug;

      // 2. Lazy season loading: start from memory/sessionStorage cache (0 network requests).
      let orderedSeasons = [];
      if (detectionMode === 'cms' && meta.seriesId) {
        orderedSeasons = getCachedOrderedSeasons(meta.seriesId, meta.audioLocale) || [];
      }

      let epResolution = resolveAbsoluteEpisode({
        currentMeta: meta,
        orderedSeasons,
        showDetails,
      });

      // Only load full season layout BEFORE classification when numbering could be a per-season
      // reset (seasonNumber !== 1) and title/air-date didn't positively verify the episode number.
      const needsSeasonsForVerification =
        detectionMode === 'cms' &&
        Boolean(meta.seriesId) &&
        orderedSeasons.length === 0 &&
        meta.seasonNumber !== 1 &&
        (!epResolution.verified || !CR_STRONG_VERIFY_REASONS.has(epResolution.reason));

      if (needsSeasonsForVerification) {
        orderedSeasons = await loadOrderedSeasonsForSeries(
          meta.seriesId,
          meta.audioLocale,
          meta.seasonId,
          signal
        );
        if (isStale()) return;
        epResolution = resolveAbsoluteEpisode({
          currentMeta: meta,
          orderedSeasons,
          showDetails,
        });
      }

      const absEp = epResolution.epNum;
      const classified = classifyEpisode(showSummary, showDetails, absEp);
      const autoSkipAllowed = isSeriesAutoSkipEnabled(settings, meta.seriesId);
      const shouldSkip =
        autoSkipAllowed &&
        epResolution.verified &&
        shouldSkipType(classified.type, settings.watchMode);

      if (isStale()) return;

      publishStatus({
        state: shouldSkip ? 'skipping' : 'watching',
        episodeId,
        seriesId: meta.seriesId || null,
        seriesTitle: showTitle,
        rawEpisodeNumber: meta.episodeNumber,
        absoluteEpisodeNumber: absEp,
        aflSlug: resolved.slug,
        matchSource: resolved.matchSource,
        episodeType: classified.type,
        verified: epResolution.verified,
        verifyReason: epResolution.reason,
        detectionMode,
        autoSkipEnabledForShow: autoSkipAllowed,
      });

      // Render subtle status badge if enabled
      if (settings.showBadge && classified.type !== EPISODE_TYPE.UNKNOWN) {
        renderBadge({
          type: classified.type,
          showTitle,
          epNum: absEp,
          verified: epResolution.verified,
          skippedPaused: !autoSkipAllowed,
        });
      } else {
        removeBadge();
      }

      const activeChain = readSessionJson(SESSION_CHAIN_KEY, null);

      if (!shouldSkip) {
        evaluatedSafeEpisodeId = episodeId;
        lastSkippedDomSignature = null;
        if (activeChain && activeChain.aflSlug === resolved.slug && !shouldSkipType(classified.type, settings.watchMode)) {
          writeSessionJson(SESSION_CHAIN_KEY, null);
          writeSessionJson(SESSION_TOAST_KEY, {
            ...activeChain,
            toEp: absEp,
            ts: Date.now(),
          });
          maybeShowPendingToast(episodeId);
        }
        return;
      }

      // Respect per-tab "Watch anyway" exception
      if (isEpisodeAllowedInSession(resolved.slug, absEp, episodeId)) {
        evaluatedSafeEpisodeId = episodeId;
        lastSkippedDomSignature = null;
        writeSessionJson(SESSION_CHAIN_KEY, null);
        return;
      }

      const block = computeSkipBlock(showSummary, showDetails, absEp, settings.watchMode);
      if (!block) {
        evaluatedSafeEpisodeId = episodeId;
        return;
      }

      const originalFrom =
        activeChain && activeChain.aflSlug === resolved.slug
          ? activeChain
          : {
              aflSlug: resolved.slug,
              showTitle,
              fromEp: absEp,
              fromUrl: window.location.href,
              fromEpisodeId: episodeId,
              rangeStart: block.start,
              rangeEnd: block.end,
            };

      // Stop the filler video immediately while resolving the 1-hop destination
      pauseVideos();

      // 3. 1-hop instant CMS jump directly to the next canon/mixed episode!
      let target = null;
      if (block.nextWatchableEp) {
        if (orderedSeasons.length > 0) {
          target = findTargetEpisodeForSkip(orderedSeasons, meta, block.nextWatchableEp, showDetails);
        }

        // Step A: Current-season-first lookup (1 CMS request handles most intra-season skips!)
        if (!target && detectionMode === 'cms' && meta.seasonId && orderedSeasons.length === 0) {
          const currentSeason = await loadSingleSeasonEpisodes(
            meta.seasonId,
            meta.seasonNumber,
            meta.seasonTitle,
            signal
          );
          if (isStale()) return;
          if (currentSeason && currentSeason.episodes.length > 0) {
            target = findTargetEpisodeForSkip(
              [currentSeason],
              meta,
              block.nextWatchableEp,
              showDetails,
              { partial: true }
            );
          }
        }

        // Step B: Cross-season lookup — fetch remaining seasons in parallel with bounded concurrency
        if (!target && detectionMode === 'cms' && meta.seriesId && orderedSeasons.length === 0) {
          orderedSeasons = await loadOrderedSeasonsForSeries(
            meta.seriesId,
            meta.audioLocale,
            meta.seasonId,
            signal
          );
          if (isStale()) return;
          if (orderedSeasons.length > 0) {
            target = findTargetEpisodeForSkip(orderedSeasons, meta, block.nextWatchableEp, showDetails);
          }
        }
      }

      if (isStale()) return;
      if (isEpisodeAllowedInSession(resolved.slug, absEp, episodeId)) {
        evaluatedSafeEpisodeId = episodeId;
        lastSkippedDomSignature = null;
        writeSessionJson(SESSION_CHAIN_KEY, null);
        return;
      }

      lastSkippedEpisodeId = episodeId;
      lastSkippedDomSignature = getDomSignature();
      lastSkipAt = Date.now();
      pauseVideos();

      if (target && target.id && target.id !== episodeId) {
        writeSessionJson(SESSION_CHAIN_KEY, null);
        writeSessionJson(SESSION_TOAST_KEY, {
          ...originalFrom,
          toEp: block.nextWatchableEp,
          ts: Date.now(),
        });
        const prefix = getLocalePrefix();
        const slugPart = target.slugTitle ? `/${target.slugTitle}` : '';
        window.location.replace(`${prefix}/watch/${target.id}${slugPart}`);
        return;
      }

      // Fallback: step forward via Crunchyroll's "Next Episode" control
      writeSessionJson(SESSION_CHAIN_KEY, { ...originalFrom, ts: Date.now() });
      showToast({
        title: `Skipping ${showTitle} filler (Ep ${absEp})\u2026`,
        subtitle: `Jumping ahead to Ep ${block.nextWatchableEp || 'next canon episode'}.`,
        actionLabel: `Stop & Watch Ep ${absEp}`,
        durationMs: 6000,
        onAction: () => {
          writeSessionJson(SESSION_CHAIN_KEY, null);
          allowEpisodeInSession(resolved.slug, absEp, episodeId);
          evaluatedSafeEpisodeId = episodeId;
        },
      });

      if (!clickNextEpisodeFallback()) {
        setTimeout(() => {
          if (
            generation === evalGeneration &&
            getWatchEpisodeId() === episodeId &&
            !isEpisodeAllowedInSession(resolved.slug, absEp, episodeId)
          ) {
            clickNextEpisodeFallback();
          }
        }, 1200);
      }
    } finally {
      if (generation === evalGeneration) {
        activeEvalAbortController = null;
        activeEvalEpisodeId = null;
      }
    }
  }

  function scheduleEvaluation(delayMs = 250, force = false) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      evaluateCurrentPage(force).catch((err) => {
        console.warn('[Anime Filler Skipper] Evaluation error:', err);
      });
    }, delayMs);
  }

  let boundOnMessage = null;
  let boundCheckUrl = null;
  let boundOnFullscreen = null;
  let activePort = null;
  const pendingPorts = [];
  let portConnected = false;

  function start() {
    function handleMainMessage(msg) {
      if (!msg || msg.source !== 'afs-cr-main') return;

      if (msg.type === 'auth' && msg.token) {
        const authChanged = msg.token !== capturedAuthHeader;
        capturedAuthHeader = msg.token;
        if (authChanged) scheduleEvaluation(120);
      } else if (msg.type === 'cms' && msg.data) {
        ingestCmsPayload(msg.data, msg.url);
        if (String(msg.url || '').includes('/cms/objects/') || String(msg.url || '').includes('/cms/episodes/')) {
          scheduleEvaluation(120);
        }
      } else if (msg.type === 'route') {
        cancelStaleEvaluationForCurrentUrl();
        const epId = getWatchEpisodeId();
        if (epId !== evaluatedSafeEpisodeId) evaluatedSafeEpisodeId = null;
        scheduleEvaluation(180);
      }
    }

    function sendHandshake() {
      try {
        if (typeof MessageChannel === 'function') {
          const channel = new MessageChannel();
          const port = channel.port1;
          pendingPorts.push(port);
          port.onmessage = (event) => {
            const msg = event.data;
            if (!msg || msg.source !== 'afs-cr-main') return;
            if (msg.type === 'handshake-ack') {
              if (portConnected) {
                try {
                  port.close();
                } catch (_) {}
                return;
              }
              portConnected = true;
              activePort = port;
              window.removeEventListener('message', onWindowMessage);
              boundOnMessage = null;
              for (const p of pendingPorts) {
                if (p !== activePort) {
                  try {
                    p.onmessage = null;
                    p.close();
                  } catch (_) {}
                }
              }
              pendingPorts.length = 0;
              return;
            }
            handleMainMessage(msg);
          };
          window.postMessage(
            { source: 'afs-cr-isolated', type: 'handshake' },
            window.location.origin,
            [channel.port2]
          );
          return;
        }
      } catch (_) {
        // Fall through to legacy window.postMessage handshake if MessageChannel is unavailable
      }
      try {
        window.postMessage({ source: 'afs-cr-isolated', type: 'handshake' }, window.location.origin);
      } catch (_) {}
    }

    function onWindowMessage(event) {
      if (event.origin !== window.location.origin) return;
      if (event.source && event.source !== window) return;
      const msg = event.data;
      if (!msg || msg.source !== 'afs-cr-main') return;
      if (msg.type === 'ready') {
        if (!portConnected && pendingPorts.length < 3) {
          sendHandshake();
        }
        return;
      }
      handleMainMessage(msg);
    }

    // Temporary window listener for fallback and late main-world ready;
    // removed immediately once MessagePort handshake-ack arrives.
    boundOnMessage = onWindowMessage;
    window.addEventListener('message', onWindowMessage);
    sendHandshake();

    let lastHref = window.location.href;
    boundCheckUrl = () => {
      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        cancelStaleEvaluationForCurrentUrl();
        const epId = getWatchEpisodeId();
        if (epId !== evaluatedSafeEpisodeId) evaluatedSafeEpisodeId = null;
        scheduleEvaluation(180);
      }
    };

    boundOnFullscreen = () => {
      if (document.fullscreenElement) removeBadge();
      else scheduleEvaluation(100, true);
    };

    window.addEventListener('popstate', boundCheckUrl);
    window.addEventListener('fullscreenchange', boundOnFullscreen);
    urlCheckInterval = setInterval(boundCheckUrl, 500);

    const startObserver = () => {
      if (!document.documentElement) return;
      if (typeof MutationObserver !== 'undefined') {
        mutationObserver = new MutationObserver(() => {
          const epId = getWatchEpisodeId();
          if (epId && epId !== evaluatedSafeEpisodeId) {
            scheduleEvaluation(350);
          }
        });
        mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
      }
      scheduleEvaluation(200);
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    } else {
      startObserver();
    }
  }

  function stop() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (urlCheckInterval) {
      clearInterval(urlCheckInterval);
      urlCheckInterval = null;
    }
    if (mutationObserver) {
      try {
        mutationObserver.disconnect();
      } catch (_) {}
      mutationObserver = null;
    }
    if (activePort) {
      try {
        activePort.onmessage = null;
        activePort.close();
      } catch (_) {}
      activePort = null;
    }
    for (const p of pendingPorts) {
      try {
        p.onmessage = null;
        p.close();
      } catch (_) {}
    }
    pendingPorts.length = 0;
    portConnected = false;
    if (boundOnMessage && typeof window.removeEventListener === 'function') {
      window.removeEventListener('message', boundOnMessage);
      boundOnMessage = null;
    }
    if (boundCheckUrl && typeof window.removeEventListener === 'function') {
      window.removeEventListener('popstate', boundCheckUrl);
      boundCheckUrl = null;
    }
    if (boundOnFullscreen && typeof window.removeEventListener === 'function') {
      window.removeEventListener('fullscreenchange', boundOnFullscreen);
      boundOnFullscreen = null;
    }
    abortActiveEvaluation();
  }

  return {
    start,
    stop,
    evaluate: (force = false) => evaluateCurrentPage(force),
    reevaluate: () => {
      evaluatedSafeEpisodeId = null;
      scheduleEvaluation(50, true);
    },
    getStatus: () => ({ ...currentStatus }),
    getCacheStats: () => ({
      episodeMetaSize: episodeMetaCache.size,
      seriesSeasonsSize: seriesSeasonsCache.size,
      seasonEpisodesSize: seasonEpisodesCache.size,
      inFlightSeasonsSize: inFlightSeasons.size,
    }),
  };
}
