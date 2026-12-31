/**
 * Core filler classification, watch modes, and skip-range calculations.
 * Platform- and browser-agnostic.
 */

export const EPISODE_TYPE = Object.freeze({
  MANGA_CANON: 'manga_canon',
  ANIME_CANON: 'anime_canon',
  MIXED: 'mixed_canon_filler',
  FILLER: 'filler',
  CANON_OR_MIXED: 'canon_or_mixed',
  UNKNOWN: 'unknown',
});

export const WATCH_MODES = Object.freeze({
  PURE_FILLER: 'pure_filler',
  PURE_AND_ANIME_CANON: 'pure_and_anime_canon',
});

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  watchMode: WATCH_MODES.PURE_FILLER,
  showBadge: true,
  disabledSeries: {},
  manualOverrides: {},
});

export function expandRangesToSet(ranges) {
  const set = new Set();
  if (!Array.isArray(ranges)) return set;
  for (const pair of ranges) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const start = Number(pair[0]);
    const end = Number(pair[1]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start <= 0 || end < start) continue;
    for (let n = start; n <= end; n++) set.add(n);
  }
  return set;
}

export function isSeriesAutoSkipEnabled(settings, seriesId) {
  if (!settings || settings.enabled === false) return false;
  const key = String(seriesId || '').toUpperCase();
  if (key && settings.disabledSeries && settings.disabledSeries[key] === true) {
    return false;
  }
  return true;
}

export function shouldSkipType(epType, watchMode = WATCH_MODES.PURE_FILLER) {
  if (epType === EPISODE_TYPE.FILLER) return true;
  if (watchMode === WATCH_MODES.PURE_AND_ANIME_CANON && epType === EPISODE_TYPE.ANIME_CANON) {
    return true;
  }
  return false;
}

/**
 * Determine an episode's classification using detailed per-episode data when available,
 * or falling back to compact index ranges.
 */
export function classifyEpisode(showSummary, showDetails, epNum) {
  if (!Number.isInteger(epNum) || epNum <= 0) {
    return { type: EPISODE_TYPE.UNKNOWN, title: '', aired: '' };
  }

  if (showDetails && Array.isArray(showDetails.episodes) && showDetails.episodes.length > 0) {
    const row = showDetails.episodes.find((e) => e.ep === epNum);
    if (row) {
      return {
        type: row.type || EPISODE_TYPE.UNKNOWN,
        title: row.title || '',
        aired: row.aired || '',
      };
    }
  }

  if (!showSummary) {
    return { type: EPISODE_TYPE.UNKNOWN, title: '', aired: '' };
  }

  const fillerSet = expandRangesToSet(showSummary.fillerRanges);
  if (fillerSet.has(epNum)) {
    return { type: EPISODE_TYPE.FILLER, title: '', aired: '' };
  }

  const animeCanonSet = expandRangesToSet(showSummary.animeCanonRanges);
  if (animeCanonSet.has(epNum)) {
    return { type: EPISODE_TYPE.ANIME_CANON, title: '', aired: '' };
  }

  if (showSummary.episodeCount && epNum <= showSummary.episodeCount) {
    return { type: EPISODE_TYPE.CANON_OR_MIXED, title: '', aired: '' };
  }

  return { type: EPISODE_TYPE.UNKNOWN, title: '', aired: '' };
}

/**
 * Build the Set of all skippable episode numbers for a show under the active watch mode.
 */
export function getSkippableSet(showSummary, showDetails, watchMode = WATCH_MODES.PURE_FILLER) {
  const skipSet = new Set();

  if (showDetails && Array.isArray(showDetails.episodes) && showDetails.episodes.length > 0) {
    for (const row of showDetails.episodes) {
      if (shouldSkipType(row.type, watchMode)) skipSet.add(row.ep);
    }
    return skipSet;
  }

  if (showSummary) {
    for (const n of expandRangesToSet(showSummary.fillerRanges)) {
      skipSet.add(n);
    }
    if (watchMode === WATCH_MODES.PURE_AND_ANIME_CANON) {
      for (const n of expandRangesToSet(showSummary.animeCanonRanges)) {
        skipSet.add(n);
      }
    }
  }

  return skipSet;
}

/**
 * Given a skippable episode number, return the contiguous skip block:
 * { start, end, nextWatchableEp } or null if epNum is not skippable.
 */
export function computeSkipBlock(showSummary, showDetails, epNum, watchMode = WATCH_MODES.PURE_FILLER) {
  if (!Number.isInteger(epNum) || epNum <= 0) return null;
  const skipSet = getSkippableSet(showSummary, showDetails, watchMode);
  if (!skipSet.has(epNum)) return null;

  let start = epNum;
  while (start > 1 && skipSet.has(start - 1)) {
    start -= 1;
  }

  const totalEpisodes =
    (showDetails && showDetails.episodeCount) ||
    (showSummary && showSummary.episodeCount) ||
    Math.max(...skipSet);

  let end = epNum;
  while (skipSet.has(end + 1)) {
    end += 1;
  }

  const nextWatchableEp = end + 1 <= totalEpisodes ? end + 1 : null;
  return { start, end, nextWatchableEp };
}
