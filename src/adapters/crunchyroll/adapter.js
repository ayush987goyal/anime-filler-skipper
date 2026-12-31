/**
 * Crunchyroll streaming site adapter.
 *
 * Capabilities:
 *  - Receives passive Bearer token + CMS episode payloads from `main-world.js`
 *    via a private `MessageChannel` `MessagePort` (with `window.postMessage` fallback)
 *  - Fetches same-origin Crunchyroll v2 CMS metadata (with `?locale=en-US` for
 *    consistent title cross-checking across UI languages) with bounded-concurrency
 *    parallel season loading, lazy canon-skip avoidance, `sessionStorage` season
 *    persistence across 1-hop reloads, AbortController timeouts, and navigation
 *    generation cancellation
 *  - Handles both continuous numbering (Naruto 1-220, Shippuden 1-500, One Piece)
 *    and per-season numbering resets (S2 E1) with title/air-date verification
 *  - Jumps across multi-episode filler arcs in ONE hop via O(1) indexed CMS lookup,
 *    with a targeted stale-DOM-safe "Next Episode" fallback
 *  - Uses a priority + maxWait scheduler, scoped self-disconnecting MutationObserver,
 *    non-episodic negative caching, fast fullscreen badge toggle, and clean teardown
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
import { removeBadge, renderBadge, setBadgeHidden } from '../../ui/badge.js';

const CR_MAX_EPISODE_META_CACHE = 500;
const CR_MAX_SERIES_SEASONS_CACHE = 5;
const CR_MAX_SEASON_EPISODES_CACHE = 20;
const CR_SESSION_SEASONS_MAX_ENTRIES = 3;
const CR_SESSION_SEASONS_TTL_MS = 30 * 60 * 1000;
const CR_DEFAULT_CMS_TIMEOUT_MS = 8000;
const CR_DEFAULT_SEASON_CONCURRENCY = 6;

const MAX_EVAL_WAIT_MS = 500;
const NON_EPISODIC_TTL_MS = 5 * 60 * 1000;
const MAX_NON_EPISODIC_CACHE = 200;
const MAX_WAITING_ATTEMPTS = 6;
const MAX_WAITING_MAP_SIZE = 100;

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

/**
 * Priority + maxWait evaluation scheduler.
 *
 * Prevents continuous DOM MutationObserver churn (e.g. 60Hz captions/player updates)
 * from starving evaluations or pushing back higher-priority CMS/auth timers:
 *  - A longer-delay schedule call NEVER pushes back an already-armed earlier timer.
 *  - A shorter-delay call preempts the armed timer to fire sooner.
 *  - `force: true` upgrades a pending non-forced run without losing urgency.
 *  - Deadlines are clamped by `firstPendingAt + batchMaxWaitMs` so sustained bursts
 *    always fire within bounded latency.
 */
export function createEvaluationScheduler(
  run,
  {
    maxWaitMs = MAX_EVAL_WAIT_MS,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
  } = {}
) {
  let timerId = null;
  let scheduledAt = 0;
  let firstPendingAt = 0;
  let batchMaxWaitMs = maxWaitMs;
  let pendingForce = false;

  function cancel() {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
    scheduledAt = 0;
    firstPendingAt = 0;
    batchMaxWaitMs = maxWaitMs;
    pendingForce = false;
  }

  function schedule(delayMs = 250, force = false) {
    const current = now();
    const delay = Math.max(0, Number(delayMs) || 0);
    if (force) pendingForce = true;

    if (firstPendingAt === 0) {
      firstPendingAt = current;
      batchMaxWaitMs = Math.max(maxWaitMs, delay);
    }

    const maxDeadline = firstPendingAt + batchMaxWaitMs;
    const requestedAt = Math.min(current + delay, maxDeadline);

    if (timerId !== null) {
      if (requestedAt >= scheduledAt) return;
      clearTimer(timerId);
    }

    scheduledAt = requestedAt;
    const waitMs = Math.max(0, scheduledAt - current);
    timerId = setTimer(() => {
      const shouldForce = pendingForce;
      timerId = null;
      scheduledAt = 0;
      firstPendingAt = 0;
      batchMaxWaitMs = maxWaitMs;
      pendingForce = false;
      run(shouldForce);
    }, waitMs);
  }

  return {
    schedule,
    cancel,
    isPending: () => timerId !== null,
  };
}

export function queryEpisodeHeading() {
  const el =
    document.querySelector('.erc-current-media-info h1') ||
    document.querySelector("[data-t='episode-title']") ||
    document.querySelector('h1.title') ||
    document.querySelector('h1');
  return el ? (el.textContent || '').trim() : '';
}

export function getDomSignature(precomputedHeading) {
  const h1 = typeof precomputedHeading === 'string' ? precomputedHeading : queryEpisodeHeading();
  return `${h1}|${(document.title || '').trim()}`;
}

export function detectFromDom(precomputedHeading) {
  let seriesId = null;
  let seriesTitle = '';

  const seriesLink =
    document.querySelector(".erc-current-media-info a[href*='/series/'], a.show-title-link[href*='/series/']") ||
    document.querySelector("a[href*='/series/']");
  if (seriesLink) {
    const m = (seriesLink.getAttribute('href') || '').match(/\/series\/([A-Z0-9]+)/i);
    if (m) {
      seriesId = m[1].toUpperCase();
      seriesTitle = (seriesLink.textContent || '').trim();
    } else {
      const links = document.querySelectorAll("a[href*='/series/']");
      for (let i = 0; i < links.length; i++) {
        const lm = (links[i].getAttribute('href') || '').match(/\/series\/([A-Z0-9]+)/i);
        if (lm) {
          seriesId = lm[1].toUpperCase();
          seriesTitle = (links[i].textContent || '').trim();
          break;
        }
      }
    }
  }

  let ogTitleCache = null;
  const getOgTitle = () => {
    if (ogTitleCache === null) {
      ogTitleCache = document.querySelector("meta[property='og:title']")?.getAttribute('content') || '';
    }
    return ogTitleCache;
  };

  if (!seriesTitle) {
    seriesTitle = getOgTitle() || document.title || '';
  }

  const parseEp = (text) => {
    if (!text) return null;
    const m = text.match(/\bS\d+\s*E(\d{1,4})\b/i) || text.match(/\bE(?:pisode)?\s*(\d{1,4})\b/i);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  };

  const epHeading = typeof precomputedHeading === 'string' ? precomputedHeading : queryEpisodeHeading();
  const candidates = [epHeading, getOgTitle(), document.title || ''];

  for (let i = 0; i < candidates.length; i++) {
    const epNum = parseEp(candidates[i]);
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

function findBestNextEpisodeControl(root) {
  const candidates = root.querySelectorAll("a[href*='/watch/'], button, [role='button']");
  let bestEl = null;
  let bestScore = 0;

  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    const aria = el.getAttribute('aria-label') || '';
    const title = el.getAttribute('title') || '';
    const dataT = el.getAttribute('data-t') || '';
    const text = el.textContent || '';
    const combined = `${text} ${aria} ${title} ${dataT}`.toLowerCase();
    if (!combined.includes('next')) continue;

    const href = el.tagName === 'A' ? el.getAttribute('href') || '' : '';
    const score = 3 + (combined.includes('episode') ? 2 : 0) + (href.includes('/watch/') ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestEl = el;
      if (bestScore >= 6) break;
    }
  }
  return bestEl;
}

export function clickNextEpisodeFallback() {
  // Tier 1: Single-pass O(1) targeted selector for next-episode links and player controls
  const directControl = document.querySelector(
    "[data-t='next-episode'] a[href*='/watch/'], " +
      ".up-next-section a[href*='/watch/'], " +
      "a[data-t*='next' i][href*='/watch/'], " +
      "a[aria-label*='next' i][href*='/watch/'], " +
      "button[aria-label*='next' i], " +
      "[role='button'][aria-label*='next' i], " +
      "button[data-t*='next' i], " +
      "[role='button'][data-t*='next' i], " +
      "button[title*='next' i], " +
      "a[title*='next' i][href*='/watch/']"
  );
  if (directControl) {
    directControl.click();
    return true;
  }

  // Tier 2: Scope scan to player / up-next / media-info containers before scanning the full page
  const scopedContainers = document.querySelectorAll(
    "[data-t='next-episode'], .up-next-section, .erc-current-media-info, [data-t*='player'], [class*='player']"
  );
  for (let i = 0; i < scopedContainers.length; i++) {
    const match = findBestNextEpisodeControl(scopedContainers[i]);
    if (match) {
      match.click();
      return true;
    }
  }

  // Tier 3: Zero-allocation early-exit full-document fallback
  const fallback = findBestNextEpisodeControl(document);
  if (fallback) {
    fallback.click();
    return true;
  }
  return false;
}

function isAfsOwnNode(node) {
  if (!node) return false;
  const el = node.nodeType === 1 ? node : node.parentElement;
  if (!el) return false;
  if (el.id === 'afs-episode-badge' || el.id === 'afs-skip-toast') return true;
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('#afs-episode-badge, #afs-skip-toast'));
  }
  return false;
}

function isOnlyAfsMutations(records) {
  if (!records || records.length === 0) return true;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (isAfsOwnNode(rec.target)) continue;
    const added = rec.addedNodes;
    const removed = rec.removedNodes;
    const hasNodes = (added && added.length > 0) || (removed && removed.length > 0);
    if (!hasNodes) return false;
    let allOwn = true;
    if (added) {
      for (let j = 0; j < added.length; j++) {
        if (!isAfsOwnNode(added[j])) {
          allOwn = false;
          break;
        }
      }
    }
    if (allOwn && removed) {
      for (let j = 0; j < removed.length; j++) {
        if (!isAfsOwnNode(removed[j])) {
          allOwn = false;
          break;
        }
      }
    }
    if (!allOwn) return false;
  }
  return true;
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
  const nonEpisodicCache = new Map(); // episodeId -> expiresAt timestamp
  const waitingAttempts = new Map(); // episodeId -> count

  let started = false;
  let evalGeneration = 0;
  let activeEvalEpisodeId = null;
  let activeEvalAbortController = null;
  let pendingRerun = false;
  let pendingRerunForce = false;
  let lastSkippedEpisodeId = null;
  let lastSkippedDomSignature = null;
  let lastSkipAt = 0;
  let evaluatedSafeEpisodeId = null;
  let badgeRenderedForEpisodeId = null;
  let lastEmittedStatus = null;
  let lastHref = '';

  let domObserver = null;
  let isObservingDom = false;
  let fallbackPollTimer = null;
  let nextEpisodeRetryTimer = null;
  let messageHandler = null;
  let activePort = null;
  const pendingPorts = [];
  let portConnected = false;
  let popstateHandler = null;
  let fullscreenHandler = null;
  let navHandler = null;
  let visibilityHandler = null;
  let domReadyHandler = null;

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

  function markNonEpisodic(episodeId) {
    if (!episodeId) return;
    if (nonEpisodicCache.size >= MAX_NON_EPISODIC_CACHE && !nonEpisodicCache.has(episodeId)) {
      const oldestKey = nonEpisodicCache.keys().next().value;
      if (oldestKey !== undefined) nonEpisodicCache.delete(oldestKey);
    }
    nonEpisodicCache.set(episodeId, Date.now() + NON_EPISODIC_TTL_MS);
  }

  function isNonEpisodicCached(episodeId) {
    if (!episodeId) return false;
    const expiresAt = nonEpisodicCache.get(episodeId);
    if (expiresAt === undefined) return false;
    if (Date.now() > expiresAt) {
      nonEpisodicCache.delete(episodeId);
      return false;
    }
    return true;
  }

  function getWaitingAttempts(episodeId) {
    return episodeId ? waitingAttempts.get(episodeId) || 0 : 0;
  }

  function incrementWaitingAttempts(episodeId) {
    if (!episodeId) return 0;
    if (waitingAttempts.size >= MAX_WAITING_MAP_SIZE && !waitingAttempts.has(episodeId)) {
      const oldestKey = waitingAttempts.keys().next().value;
      if (oldestKey !== undefined) waitingAttempts.delete(oldestKey);
    }
    const next = (waitingAttempts.get(episodeId) || 0) + 1;
    waitingAttempts.set(episodeId, next);
    return next;
  }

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

  function disconnectObserver() {
    if (domObserver && isObservingDom) {
      domObserver.disconnect();
      isObservingDom = false;
    }
  }

  function shouldObserveWatchDom(episodeId = getWatchEpisodeId()) {
    if (!started || !episodeId) return false;
    if (episodeId === evaluatedSafeEpisodeId) return false;
    if (isNonEpisodicCached(episodeId)) return false;
    if (getWaitingAttempts(episodeId) >= MAX_WAITING_ATTEMPTS) return false;
    return true;
  }

  function markEpisodeSafe(episodeId) {
    evaluatedSafeEpisodeId = episodeId;
    disconnectObserver();
  }

  function ensureObserverForWatch() {
    if (!started || typeof MutationObserver === 'undefined') return;
    const epId = getWatchEpisodeId();
    if (!shouldObserveWatchDom(epId)) {
      disconnectObserver();
      return;
    }
    const target = document.body || document.documentElement;
    if (!target) return;

    if (!domObserver) {
      domObserver = new MutationObserver((records) => {
        const currentEpId = getWatchEpisodeId();
        if (!shouldObserveWatchDom(currentEpId)) {
          disconnectObserver();
          return;
        }
        if (isOnlyAfsMutations(records)) return;
        const attempts = getWaitingAttempts(currentEpId);
        const delayMs = Math.min(350 * Math.pow(2, attempts), 4000);
        scheduleEvaluation(delayMs);
      });
    }
    if (!isObservingDom) {
      domObserver.observe(target, { childList: true, subtree: true });
      isObservingDom = true;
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
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'episode' || item.episode_metadata || item.episode_number !== undefined) {
        const norm = normalizeCmsEpisode(item);
        if (norm && norm.id) {
          if (norm.episodeNumber !== null) {
            nonEpisodicCache.delete(norm.id);
            crLruSet(episodeMetaCache, norm.id, norm, CR_MAX_EPISODE_META_CACHE);
            normalizedBatch.push(norm);
          } else {
            markNonEpisodic(norm.id);
          }
        }
      } else if (item.id && item.type && item.type !== 'series' && item.type !== 'season') {
        markNonEpisodic(String(item.id));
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
      if (outStatus) outStatus.status = res.status;
      if (!res.ok) return null;
      if (outStatus) outStatus.ok = true;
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
    if (isNonEpisodicCached(episodeId)) return null;
    if (!capturedAuthHeader) return null;
    if (signal && signal.aborted) return null;

    let allDefinitiveMiss = true;
    for (const path of [
      `/content/v2/cms/objects/${encodeURIComponent(episodeId)}`,
      `/content/v2/cms/episodes/${encodeURIComponent(episodeId)}`,
    ]) {
      if (signal && signal.aborted) return null;
      const status = { timedOut: false, status: 0, ok: false };
      try {
        const json = await cmsGetJson(path, { signal, outStatus: status });
        if (signal && signal.aborted) return null;
        if (json) {
          ingestCmsPayload(json);
          const found = crLruGet(episodeMetaCache, episodeId);
          if (found) return found;
          if (isNonEpisodicCached(episodeId)) return null;
        } else if (status.timedOut) {
          // If the primary endpoint timed out (hung/blackholed CMS), fail fast to DOM fallback
          allDefinitiveMiss = false;
          break;
        } else if (status.status !== 404) {
          allDefinitiveMiss = false;
        }
      } catch (_) {
        allDefinitiveMiss = false;
      }
    }

    if (allDefinitiveMiss && !(signal && signal.aborted)) {
      markNonEpisodic(episodeId);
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
      disconnectObserver();
      removeBadge();
      badgeRenderedForEpisodeId = null;
      publishStatus({ state: 'not-watching', episodeId: null });
      return;
    }

    maybeShowPendingToast(episodeId);

    if (!force && episodeId === evaluatedSafeEpisodeId) {
      disconnectObserver();
      return;
    }
    if (!force && episodeId === lastSkippedEpisodeId && Date.now() - lastSkipAt < 4000) return;

    // If an evaluation is already running for THIS exact episode and not forced, coalesce a rerun.
    // If an evaluation is running for a DIFFERENT episode (stale SPA nav) or forced, abort it immediately!
    if (activeEvalAbortController) {
      if (!force && activeEvalEpisodeId === episodeId) {
        pendingRerun = true;
        return;
      }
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
        const epHeading = queryEpisodeHeading();
        const domSig = getDomSignature(epHeading);
        if (lastSkippedDomSignature && domSig === lastSkippedDomSignature) {
          scheduleEvaluation(400);
          return;
        }
        meta = detectFromDom(epHeading);
      }

      if (!meta || (!meta.seriesId && !meta.seriesTitle)) {
        if (isNonEpisodicCached(episodeId)) {
          removeBadge();
          badgeRenderedForEpisodeId = null;
          markEpisodeSafe(episodeId);
          publishStatus({
            state: 'waiting-for-metadata',
            episodeId,
            detectionMode: 'cms',
            verifyReason: 'non-episodic',
          });
          return;
        }
        const attempts = incrementWaitingAttempts(episodeId);
        publishStatus({ state: 'waiting-for-metadata', episodeId, detectionMode });
        if (attempts >= MAX_WAITING_ATTEMPTS) {
          disconnectObserver();
        } else {
          ensureObserverForWatch();
        }
        return;
      }

      waitingAttempts.delete(episodeId);

      const resolved = resolveAflSlug({
        seriesId: meta.seriesId,
        seriesTitle: meta.seriesTitle,
        mappings,
        indexShows: indexData?.shows,
        manualOverrides: settings.manualOverrides,
      });

      if (!resolved) {
        removeBadge();
        badgeRenderedForEpisodeId = null;
        markEpisodeSafe(episodeId);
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
        badgeRenderedForEpisodeId = episodeId;
      } else {
        removeBadge();
        badgeRenderedForEpisodeId = null;
      }

      const activeChain = readSessionJson(SESSION_CHAIN_KEY, null);

      if (!shouldSkip) {
        markEpisodeSafe(episodeId);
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
        markEpisodeSafe(episodeId);
        lastSkippedDomSignature = null;
        writeSessionJson(SESSION_CHAIN_KEY, null);
        return;
      }

      const block = computeSkipBlock(showSummary, showDetails, absEp, settings.watchMode);
      if (!block) {
        markEpisodeSafe(episodeId);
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
      disconnectObserver();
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
        markEpisodeSafe(episodeId);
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
          markEpisodeSafe(episodeId);
        },
      });

      if (!clickNextEpisodeFallback()) {
        if (nextEpisodeRetryTimer !== null) {
          clearTimeout(nextEpisodeRetryTimer);
        }
        nextEpisodeRetryTimer = setTimeout(() => {
          nextEpisodeRetryTimer = null;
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
        if (pendingRerun) {
          const rerunForce = pendingRerunForce;
          pendingRerun = false;
          pendingRerunForce = false;
          const epId = getWatchEpisodeId();
          if (started && epId && (rerunForce || epId !== evaluatedSafeEpisodeId)) {
            scheduleEvaluation(50, rerunForce);
          }
        }
      }
    }
  }

  const scheduler = createEvaluationScheduler(
    (force) => {
      evaluateCurrentPage(force).catch((err) => {
        console.warn('[Anime Filler Skipper] Evaluation error:', err);
      });
    },
    { maxWaitMs: MAX_EVAL_WAIT_MS }
  );

  function scheduleEvaluation(delayMs = 250, force = false) {
    scheduler.schedule(delayMs, force);
  }

  function handleRouteChange() {
    const href = window.location.href;
    if (href === lastHref) return;
    lastHref = href;
    cancelStaleEvaluationForCurrentUrl();
    const epId = getWatchEpisodeId();
    if (epId !== evaluatedSafeEpisodeId) {
      evaluatedSafeEpisodeId = null;
    }
    if (epId) {
      waitingAttempts.delete(epId);
      ensureObserverForWatch();
      scheduleEvaluation(180);
    } else {
      disconnectObserver();
      removeBadge();
      badgeRenderedForEpisodeId = null;
      scheduleEvaluation(180);
    }
  }

  function startFallbackPoll() {
    if (!started || fallbackPollTimer !== null) return;
    fallbackPollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      handleRouteChange();
    }, 1000);
  }

  function stopFallbackPoll() {
    if (fallbackPollTimer !== null) {
      clearInterval(fallbackPollTimer);
      fallbackPollTimer = null;
    }
  }

  function start() {
    if (started) return;
    started = true;
    lastHref = window.location.href;

    function handleMainMessage(msg) {
      if (!msg || msg.source !== 'afs-cr-main') return;

      if (msg.type === 'auth' && msg.token) {
        const authChanged = msg.token !== capturedAuthHeader;
        capturedAuthHeader = msg.token;
        const epId = getWatchEpisodeId();
        if (authChanged && epId && epId !== evaluatedSafeEpisodeId && !isNonEpisodicCached(epId)) {
          waitingAttempts.delete(epId);
          ensureObserverForWatch();
          scheduleEvaluation(120);
        }
      } else if (msg.type === 'cms' && msg.data) {
        ingestCmsPayload(msg.data, msg.url);
        const msgUrl = String(msg.url || '');
        if (msgUrl.includes('/cms/objects/') || msgUrl.includes('/cms/episodes/')) {
          const epId = getWatchEpisodeId();
          if (epId && epId !== evaluatedSafeEpisodeId) {
            waitingAttempts.delete(epId);
            if (!isNonEpisodicCached(epId)) {
              ensureObserverForWatch();
            }
            scheduleEvaluation(120);
          }
        }
      } else if (msg.type === 'route') {
        handleRouteChange();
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
              if (messageHandler) {
                window.removeEventListener('message', messageHandler);
                messageHandler = null;
              }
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
    messageHandler = onWindowMessage;
    window.addEventListener('message', messageHandler);
    sendHandshake();

    popstateHandler = () => handleRouteChange();
    window.addEventListener('popstate', popstateHandler);

    fullscreenHandler = () => {
      const isFullscreen = Boolean(document.fullscreenElement);
      const hadBadge = setBadgeHidden(isFullscreen);
      if (!isFullscreen && !hadBadge) {
        const epId = getWatchEpisodeId();
        if (epId && (epId !== evaluatedSafeEpisodeId || badgeRenderedForEpisodeId === epId)) {
          scheduleEvaluation(100, true);
        }
      }
    };
    window.addEventListener('fullscreenchange', fullscreenHandler);

    const navApi = typeof window !== 'undefined' ? window.navigation : null;
    if (navApi && typeof navApi.addEventListener === 'function') {
      navHandler = () => handleRouteChange();
      navApi.addEventListener('navigatesuccess', navHandler);
      navApi.addEventListener('currententrychange', navHandler);
    } else {
      visibilityHandler = () => handleRouteChange();
      window.addEventListener('focus', visibilityHandler);
      startFallbackPoll();
    }

    const startWatchBootstrap = () => {
      domReadyHandler = null;
      if (!started) return;
      const epId = getWatchEpisodeId();
      if (epId) {
        ensureObserverForWatch();
        if (epId !== evaluatedSafeEpisodeId) {
          scheduleEvaluation(200);
        }
      } else {
        disconnectObserver();
        scheduleEvaluation(200);
      }
    };

    if (document.readyState === 'loading') {
      domReadyHandler = startWatchBootstrap;
      document.addEventListener('DOMContentLoaded', domReadyHandler, { once: true });
    } else {
      startWatchBootstrap();
    }
  }

  function stop() {
    if (!started) return;
    started = false;
    pendingRerun = false;
    pendingRerunForce = false;
    scheduler.cancel();
    disconnectObserver();
    domObserver = null;
    stopFallbackPoll();

    if (nextEpisodeRetryTimer !== null) {
      clearTimeout(nextEpisodeRetryTimer);
      nextEpisodeRetryTimer = null;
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
    if (messageHandler && typeof window.removeEventListener === 'function') {
      window.removeEventListener('message', messageHandler);
      messageHandler = null;
    }
    if (popstateHandler && typeof window.removeEventListener === 'function') {
      window.removeEventListener('popstate', popstateHandler);
      popstateHandler = null;
    }
    if (fullscreenHandler && typeof window.removeEventListener === 'function') {
      window.removeEventListener('fullscreenchange', fullscreenHandler);
      fullscreenHandler = null;
    }
    if (navHandler) {
      const navApi = typeof window !== 'undefined' ? window.navigation : null;
      if (navApi && typeof navApi.removeEventListener === 'function') {
        navApi.removeEventListener('navigatesuccess', navHandler);
        navApi.removeEventListener('currententrychange', navHandler);
      }
      navHandler = null;
    }
    if (visibilityHandler && typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', visibilityHandler);
      visibilityHandler = null;
    }
    if (domReadyHandler && typeof document.removeEventListener === 'function') {
      document.removeEventListener('DOMContentLoaded', domReadyHandler);
      domReadyHandler = null;
    }
    abortActiveEvaluation();
  }

  return {
    start,
    stop,
    evaluate: (force = false) => evaluateCurrentPage(force),
    reevaluate: () => {
      const epId = getWatchEpisodeId();
      evaluatedSafeEpisodeId = null;
      if (epId) {
        waitingAttempts.delete(epId);
        nonEpisodicCache.delete(epId);
        ensureObserverForWatch();
      }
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
