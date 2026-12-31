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
import { resolveAbsoluteEpisode, resolveAflSlug } from '../../core/episode-matcher.js';
import {
  SESSION_CHAIN_KEY,
  SESSION_TOAST_KEY,
  allowEpisodeInSession,
  isEpisodeAllowedInSession,
  loadSettings,
  readSessionJson,
  writeSessionJson,
} from '../../core/storage.js';
import { showToast } from '../../ui/toast.js';
import { removeBadge, renderBadge, setBadgeHidden } from '../../ui/badge.js';

const MAX_EVAL_WAIT_MS = 500;
const NON_EPISODIC_TTL_MS = 5 * 60 * 1000;
const MAX_NON_EPISODIC_CACHE = 200;
const MAX_WAITING_ATTEMPTS = 6;
const MAX_WAITING_MAP_SIZE = 100;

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

export function createCrunchyrollController({ storage, dataClient, onStatusChange = null }) {
  let capturedAuthHeader = null;
  const episodeMetaCache = new Map(); // episodeId -> normalized episode
  const seriesSeasonsCache = new Map(); // `${seriesId}|${audioLocale}` -> orderedSeasons[]
  const nonEpisodicCache = new Map(); // episodeId -> expiresAt timestamp
  const waitingAttempts = new Map(); // episodeId -> count

  let started = false;
  let isEvaluating = false;
  let pendingRerun = false;
  let pendingRerunForce = false;
  let lastSkippedEpisodeId = null;
  let lastSkippedDomSignature = null;
  let lastSkipAt = 0;
  let evaluatedSafeEpisodeId = null;
  let badgeRenderedForEpisodeId = null;
  let lastPublishedKey = null;
  let lastHref = '';

  let domObserver = null;
  let isObservingDom = false;
  let fallbackPollTimer = null;
  let nextEpisodeRetryTimer = null;
  let messageHandler = null;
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
      updatedAt: new Date().toISOString(),
    };
    currentStatus = nextStatus;

    const statusKey = [
      nextStatus.state,
      nextStatus.url,
      nextStatus.episodeId || '',
      nextStatus.seriesId || '',
      nextStatus.rawEpisodeNumber ?? '',
      nextStatus.absoluteEpisodeNumber ?? '',
      nextStatus.aflSlug || '',
      nextStatus.episodeType || '',
      nextStatus.verified ? '1' : '0',
      nextStatus.verifyReason || '',
      nextStatus.detectionMode || '',
      nextStatus.autoSkipEnabledForShow ? '1' : '0',
    ].join('|');

    if (statusKey === lastPublishedKey) return;
    lastPublishedKey = statusKey;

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

  function ingestCmsPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    const items = Array.isArray(payload.data) ? payload.data : payload.data ? [payload.data] : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'episode' || item.episode_metadata || item.episode_number !== undefined) {
        const norm = normalizeCmsEpisode(item);
        if (norm && norm.id) {
          if (norm.episodeNumber !== null) {
            nonEpisodicCache.delete(norm.id);
            episodeMetaCache.set(norm.id, norm);
          } else {
            markNonEpisodic(norm.id);
          }
        }
      } else if (item.id && item.type && item.type !== 'series' && item.type !== 'season') {
        markNonEpisodic(String(item.id));
      }
    }
  }

  async function cmsGetJsonWithStatus(pathWithQuery) {
    if (!capturedAuthHeader) return { ok: false, status: 0, data: null };
    const sep = pathWithQuery.includes('?') ? '&' : '?';
    const url = pathWithQuery.startsWith('http')
      ? pathWithQuery
      : `${window.location.origin}${pathWithQuery}${sep}locale=en-US`;
    const res = await fetch(url, {
      credentials: 'include',
      headers: {
        Authorization: capturedAuthHeader,
        Accept: 'application/json',
      },
    });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    return { ok: true, status: res.status, data: await res.json() };
  }

  async function cmsGetJson(pathWithQuery) {
    const res = await cmsGetJsonWithStatus(pathWithQuery);
    return res.ok ? res.data : null;
  }

  async function fetchEpisodeMetaViaCms(episodeId) {
    if (!episodeId) return null;
    if (episodeMetaCache.has(episodeId)) return episodeMetaCache.get(episodeId);
    if (isNonEpisodicCached(episodeId)) return null;
    if (!capturedAuthHeader) return null;

    let allDefinitiveMiss = true;
    for (const path of [
      `/content/v2/cms/objects/${encodeURIComponent(episodeId)}`,
      `/content/v2/cms/episodes/${encodeURIComponent(episodeId)}`,
    ]) {
      try {
        const res = await cmsGetJsonWithStatus(path);
        if (res.ok && res.data) {
          ingestCmsPayload(res.data);
          if (episodeMetaCache.has(episodeId)) return episodeMetaCache.get(episodeId);
          if (isNonEpisodicCached(episodeId)) return null;
        } else if (res.status !== 404) {
          allDefinitiveMiss = false;
        }
      } catch (_) {
        allDefinitiveMiss = false;
      }
    }

    if (allDefinitiveMiss) {
      markNonEpisodic(episodeId);
    }
    return null;
  }

  async function loadOrderedSeasonsForSeries(seriesId, audioLocale, currentSeasonId) {
    const cacheKey = `${seriesId}|${audioLocale || 'any'}`;
    if (seriesSeasonsCache.has(cacheKey)) {
      return seriesSeasonsCache.get(cacheKey);
    }
    if (!capturedAuthHeader || !seriesId) return [];

    const orderedSeasons = [];
    try {
      const seasonsRes = await cmsGetJson(`/content/v2/cms/series/${encodeURIComponent(seriesId)}/seasons`);
      const allSeasons = Array.isArray(seasonsRes?.data) ? seasonsRes.data : [];

      const matching = allSeasons
        .filter((s) => {
          if (!audioLocale) return true;
          if (s.audio_locale === audioLocale) return true;
          if (Array.isArray(s.audio_locales) && s.audio_locales.includes(audioLocale)) return true;
          if (Array.isArray(s.versions) && s.versions.some((v) => v.audio_locale === audioLocale)) return true;
          return false;
        })
        .sort((a, b) => (Number(a.season_number) || 0) - (Number(b.season_number) || 0));

      const chosen = matching.length > 0 ? matching : allSeasons;

      for (const s of chosen) {
        if (!s || !s.id) continue;
        let fetchSeasonId = s.id;
        if (audioLocale && Array.isArray(s.versions)) {
          const ver = s.versions.find((v) => v.audio_locale === audioLocale && v.guid);
          if (ver) fetchSeasonId = ver.guid;
        }
        try {
          const epRes = await cmsGetJson(`/content/v2/cms/seasons/${encodeURIComponent(fetchSeasonId)}/episodes`);
          const eps = (epRes?.data || [])
            .map(normalizeCmsEpisode)
            .filter((e) => e && e.id);
          for (const e of eps) {
            episodeMetaCache.set(e.id, e);
          }
          orderedSeasons.push({
            id: fetchSeasonId,
            rawId: s.id,
            seasonNumber: Number(s.season_number) || 0,
            title: s.title || '',
            episodes: eps,
          });
        } catch (_) {}
      }
    } catch (_) {}

    // Fallback: if /seasons failed, at least load current season's episodes
    if (orderedSeasons.length === 0 && currentSeasonId) {
      try {
        const epRes = await cmsGetJson(`/content/v2/cms/seasons/${encodeURIComponent(currentSeasonId)}/episodes`);
        const eps = (epRes?.data || []).map(normalizeCmsEpisode).filter((e) => e && e.id);
        for (const e of eps) episodeMetaCache.set(e.id, e);
        orderedSeasons.push({
          id: currentSeasonId,
          rawId: currentSeasonId,
          seasonNumber: 1,
          title: '',
          episodes: eps,
        });
      } catch (_) {}
    }

    if (orderedSeasons.length > 0) {
      seriesSeasonsCache.set(cacheKey, orderedSeasons);
    }
    return orderedSeasons;
  }

  /**
   * Build a map of absoluteEpisodeNumber -> Crunchyroll episode object for 1-hop jumping.
   */
  function findTargetEpisodeInSeasons(orderedSeasons, currentMeta, targetAbsoluteEp, showDetails) {
    // Pass 1: direct match by episodeNumber when numbering is continuous
    for (const season of orderedSeasons) {
      for (const ep of season.episodes) {
        if (ep.episodeNumber === targetAbsoluteEp) {
          // Verify if this season uses reset numbering: only direct-match when continuous or season 1
          const res = resolveAbsoluteEpisode({ currentMeta: ep, orderedSeasons, showDetails });
          if (res.epNum === targetAbsoluteEp) return ep;
        }
      }
    }

    // Pass 2: walk every episode across seasons using resolveAbsoluteEpisode (handles S2 E1 resets!)
    for (const season of orderedSeasons) {
      for (const ep of season.episodes) {
        const res = resolveAbsoluteEpisode({ currentMeta: ep, orderedSeasons, showDetails });
        if (res.epNum === targetAbsoluteEp) return ep;
      }
    }

    return null;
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

  async function evaluateCurrentPage(force = false) {
    const episodeId = getWatchEpisodeId();
    if (!episodeId) {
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
    if (isEvaluating) {
      pendingRerun = true;
      if (force) pendingRerunForce = true;
      return;
    }
    if (!force && episodeId === lastSkippedEpisodeId && Date.now() - lastSkipAt < 4000) return;

    isEvaluating = true;
    try {
      const settings = await loadSettings(storage);
      const [indexData, mappings] = await Promise.all([
        dataClient.getIndex(),
        dataClient.getCrunchyrollMappings(),
      ]);

      // 1. Prefer CMS metadata keyed directly to the URL's episodeId
      let meta = await fetchEpisodeMetaViaCms(episodeId);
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
      const showTitle = showSummary?.title || showDetails?.title || meta.seriesTitle || resolved.slug;

      // Load season layout when CMS is available so we can handle S2 E1 resets & 1-hop skips
      let orderedSeasons = [];
      if (detectionMode === 'cms' && meta.seriesId) {
        orderedSeasons = await loadOrderedSeasonsForSeries(meta.seriesId, meta.audioLocale, meta.seasonId);
      }

      const epResolution = resolveAbsoluteEpisode({
        currentMeta: meta,
        orderedSeasons,
        showDetails,
      });

      const absEp = epResolution.epNum;
      const classified = classifyEpisode(showSummary, showDetails, absEp);
      const autoSkipAllowed = isSeriesAutoSkipEnabled(settings, meta.seriesId);
      const shouldSkip =
        autoSkipAllowed &&
        epResolution.verified &&
        shouldSkipType(classified.type, settings.watchMode);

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

      lastSkippedEpisodeId = episodeId;
      lastSkippedDomSignature = getDomSignature();
      lastSkipAt = Date.now();
      disconnectObserver();
      pauseVideos();

      // 1-hop instant CMS jump directly to the next canon/mixed episode!
      if (block.nextWatchableEp && orderedSeasons.length > 0) {
        const target = findTargetEpisodeInSeasons(orderedSeasons, meta, block.nextWatchableEp, showDetails);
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
          if (getWatchEpisodeId() === episodeId && !isEpisodeAllowedInSession(resolved.slug, absEp, episodeId)) {
            clickNextEpisodeFallback();
          }
        }, 1200);
      }
    } finally {
      isEvaluating = false;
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
    if (typeof document !== 'undefined' && document.hidden) return;
    fallbackPollTimer = setInterval(handleRouteChange, 1000);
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

    // Listen to passive MAIN-world messages
    messageHandler = (event) => {
      if (event.origin !== window.location.origin) return;
      const msg = event.data;
      if (!msg || msg.source !== 'afs-cr-main') return;

      if (msg.type === 'auth' && msg.token) {
        capturedAuthHeader = msg.token;
        const epId = getWatchEpisodeId();
        if (epId && epId !== evaluatedSafeEpisodeId && !isNonEpisodicCached(epId)) {
          waitingAttempts.delete(epId);
          ensureObserverForWatch();
          scheduleEvaluation(120);
        }
      } else if (msg.type === 'cms' && msg.data) {
        ingestCmsPayload(msg.data);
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
    };
    window.addEventListener('message', messageHandler);

    // Request replay of any auth/CMS messages captured before content script loaded
    try {
      window.postMessage({ source: 'afs-cr-isolated', type: 'handshake' }, window.location.origin);
    } catch (_) {}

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
      visibilityHandler = () => {
        if (document.hidden) {
          stopFallbackPoll();
        } else {
          handleRouteChange();
          startFallbackPoll();
        }
      };
      document.addEventListener('visibilitychange', visibilityHandler);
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
    if (messageHandler) {
      window.removeEventListener('message', messageHandler);
      messageHandler = null;
    }
    if (popstateHandler) {
      window.removeEventListener('popstate', popstateHandler);
      popstateHandler = null;
    }
    if (fullscreenHandler) {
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
    if (visibilityHandler) {
      document.removeEventListener('visibilitychange', visibilityHandler);
      visibilityHandler = null;
    }
    if (domReadyHandler) {
      document.removeEventListener('DOMContentLoaded', domReadyHandler);
      domReadyHandler = null;
    }
  }

  return {
    start,
    stop,
    reevaluate: () => {
      const epId = getWatchEpisodeId();
      evaluatedSafeEpisodeId = null;
      lastPublishedKey = null;
      if (epId) {
        waitingAttempts.delete(epId);
        nonEpisodicCache.delete(epId);
        ensureObserverForWatch();
      }
      scheduleEvaluation(50, true);
    },
    getStatus: () => ({ ...currentStatus }),
  };
}
