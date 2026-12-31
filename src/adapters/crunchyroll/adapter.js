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
import { removeBadge, renderBadge } from '../../ui/badge.js';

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

export function createCrunchyrollController({
  storage,
  dataClient,
  onStatusChange = null,
  fetchImpl = null,
}) {
  const doFetch =
    typeof fetchImpl === 'function'
      ? fetchImpl
      : typeof window !== 'undefined' && typeof window.fetch === 'function'
        ? window.fetch.bind(window)
        : (...args) => fetch(...args);

  let capturedAuthHeader = null;
  const episodeMetaCache = new Map(); // episodeId -> normalized episode
  const seriesSeasonsCache = new Map(); // `${seriesId}|${audioLocale}` -> orderedSeasons[]

  let debounceTimer = null;
  let isEvaluating = false;
  let lastSkippedEpisodeId = null;
  let lastSkippedDomSignature = null;
  let lastSkipAt = 0;
  let evaluatedSafeEpisodeId = null;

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
    currentStatus = {
      ...currentStatus,
      ...patch,
      url: window.location.href,
      updatedAt: new Date().toISOString(),
    };
    if (typeof onStatusChange === 'function') {
      try {
        onStatusChange(currentStatus);
      } catch (_) {}
    }
  }

  function ingestCmsPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    const items = Array.isArray(payload)
      ? payload
      : Array.isArray(payload.data)
        ? payload.data
        : payload.data
          ? [payload.data]
          : [];
    for (const item of items) {
      if (item && (item.type === 'episode' || item.episode_metadata || item.episode_number !== undefined)) {
        const norm = normalizeCmsEpisode(item);
        if (norm && norm.id && norm.episodeNumber !== null) {
          episodeMetaCache.set(norm.id, norm);
        }
      }
    }
  }

  async function cmsGetJson(pathWithQuery) {
    if (!capturedAuthHeader) return null;
    const sep = pathWithQuery.includes('?') ? '&' : '?';
    const url = pathWithQuery.startsWith('http')
      ? pathWithQuery
      : `${window.location.origin}${pathWithQuery}${sep}locale=en-US`;
    const res = await doFetch(url, {
      credentials: 'include',
      headers: {
        Authorization: capturedAuthHeader,
        Accept: 'application/json',
      },
    });
    if (!res.ok) return null;
    return res.json();
  }

  async function fetchEpisodeMetaViaCms(episodeId) {
    if (!episodeId) return null;
    if (episodeMetaCache.has(episodeId)) return episodeMetaCache.get(episodeId);
    if (!capturedAuthHeader) return null;

    for (const path of [
      `/content/v2/cms/objects/${encodeURIComponent(episodeId)}`,
      `/content/v2/cms/episodes/${encodeURIComponent(episodeId)}`,
    ]) {
      try {
        const json = await cmsGetJson(path);
        ingestCmsPayload(json);
        if (episodeMetaCache.has(episodeId)) return episodeMetaCache.get(episodeId);
      } catch (_) {}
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

  async function evaluateCurrentPage(force = false) {
    const episodeId = getWatchEpisodeId();
    if (!episodeId) {
      removeBadge();
      publishStatus({ state: 'not-watching', episodeId: null });
      return;
    }

    maybeShowPendingToast(episodeId);

    if (!force && episodeId === evaluatedSafeEpisodeId) return;
    if (isEvaluating) return;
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

      lastSkippedEpisodeId = episodeId;
      lastSkippedDomSignature = getDomSignature();
      lastSkipAt = Date.now();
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
          evaluatedSafeEpisodeId = episodeId;
        },
      });

      if (!clickNextEpisodeFallback()) {
        setTimeout(() => {
          if (getWatchEpisodeId() === episodeId && !isEpisodeAllowedInSession(resolved.slug, absEp, episodeId)) {
            clickNextEpisodeFallback();
          }
        }, 1200);
      }
    } finally {
      isEvaluating = false;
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

  function start() {
    let activePort = null;
    const pendingPorts = [];
    let portConnected = false;

    function handleMainMessage(msg) {
      if (!msg || msg.source !== 'afs-cr-main') return;

      if (msg.type === 'auth' && msg.token) {
        capturedAuthHeader = msg.token;
        scheduleEvaluation(120);
      } else if (msg.type === 'cms' && msg.data) {
        ingestCmsPayload(msg.data);
        if (String(msg.url || '').includes('/cms/objects/') || String(msg.url || '').includes('/cms/episodes/')) {
          scheduleEvaluation(120);
        }
      } else if (msg.type === 'route') {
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
    window.addEventListener('message', onWindowMessage);
    sendHandshake();

    let lastHref = window.location.href;
    const checkUrl = () => {
      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        const epId = getWatchEpisodeId();
        if (epId !== evaluatedSafeEpisodeId) evaluatedSafeEpisodeId = null;
        scheduleEvaluation(180);
      }
    };

    window.addEventListener('popstate', checkUrl);
    window.addEventListener('fullscreenchange', () => {
      if (document.fullscreenElement) removeBadge();
      else scheduleEvaluation(100, true);
    });
    setInterval(checkUrl, 500);

    const startObserver = () => {
      if (!document.documentElement) return;
      const obs = new MutationObserver(() => {
        const epId = getWatchEpisodeId();
        if (epId && epId !== evaluatedSafeEpisodeId) {
          scheduleEvaluation(350);
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
      scheduleEvaluation(200);
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    } else {
      startObserver();
    }
  }

  return {
    start,
    reevaluate: () => {
      evaluatedSafeEpisodeId = null;
      scheduleEvaluation(50, true);
    },
    getStatus: () => ({ ...currentStatus }),
  };
}
