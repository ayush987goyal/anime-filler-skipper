/**
 * Show resolution (curated ID map -> exact normalized title) and
 * absolute episode resolver with episode-title / air-date safety verification
 * for multi-season Crunchyroll shows that reset episode numbers per season (S2 E1).
 *
 * Episode air-date verification idea inspired by aljaz-h/NuvioDesktop-FillerSkip.
 */

const SPINOFF_OR_MOVIE_RE =
  /\b(movie|film|ova|oav|spin-?off|junior\s+high|chibi|rock\s+lee|vigilantes|squishy|the\s+very\s+final|the\s+last|road\s+to\s+ninja|blood\s+prison|lost\s+tower|will\s+of\s+fire|wrath\s+of\s+the\s+dragon|fusion\s+reborn|dragon\s+cry|phoenix\s+priestess|captured\s+in\s+her\s+eyes)\b/i;

const TITLE_STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'in', 'to', 'and', 'is', 'on', 'at', 'for']);
const EMPTY_TOKEN_SET = new Set();

const NON_ASCII_RE = /[^\x00-\x7f]/;
const DIACRITICS_RE = /[\u0300-\u036f]/g;
const CRUNCHYROLL_SUFFIX_RE = /\s*[-|–—]\s*(?:Watch on\s+)?Crunchyroll.*$/i;
const WATCH_PREFIX_RE = /^Watch\s+/i;
const YEAR_PAREN_RE = /\(\d{4}\)/g;
const MEDIA_PAREN_RE = /\((?:tv|sub|dub)\)/gi;
const NON_ALNUM_RE = /[^a-z0-9]+/g;
const PAREN_ALT_RE = /\s*\([^)]*\)\s*/g;
const ISO_DATE_RE = /(\d{4})-(\d{2})-(\d{2})/;

const INDEX_SHOWS_CACHE = new WeakMap();
const SEASONS_SUMMARY_CACHE = new WeakMap();
const SHOW_DETAILS_CACHE = new WeakMap();

const EMPTY_SEASONS_SUMMARY = Object.freeze({
  mainSeasons: [],
  seasonIndexById: new Map(),
  priorCounts: [],
  seasonResets: [],
  episodeIndex: null,
  byAirDay: null,
  byToken: null,
  targetCacheByDetails: new WeakMap(),
  targetCacheNoDetails: null,
});

export function normalizeTitle(raw) {
  if (!raw) return '';
  let str = String(raw);
  if (NON_ASCII_RE.test(str)) {
    str = str.normalize('NFKD').replace(DIACRITICS_RE, '');
  }
  return str
    .replace(CRUNCHYROLL_SUFFIX_RE, '')
    .replace(WATCH_PREFIX_RE, '')
    .replace(YEAR_PAREN_RE, '')
    .replace(MEDIA_PAREN_RE, '')
    .toLowerCase()
    .replace(NON_ALNUM_RE, ' ')
    .trim();
}

export function tokenizeTitle(raw) {
  const norm = normalizeTitle(raw);
  if (!norm) return new Set();
  const parts = norm.split(' ');
  const tokens = parts.filter((w) => w.length > 1 && !TITLE_STOP_WORDS.has(w));
  return new Set(tokens.length > 0 ? tokens : parts.filter(Boolean));
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let overlap = 0;
  for (const t of small) {
    if (large.has(t)) overlap++;
  }
  const union = setA.size + setB.size - overlap;
  return union === 0 ? 0 : overlap / union;
}

export function titleSimilarity(a, b) {
  return jaccardSimilarity(tokenizeTitle(a), tokenizeTitle(b));
}

export function parseIsoDateDay(raw) {
  if (!raw) return null;
  const m = String(raw).match(ISO_DATE_RE);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? Math.floor(ms / 86400000) : null;
}

function getIndexShowsLookup(indexShows) {
  let cached = INDEX_SHOWS_CACHE.get(indexShows);
  if (cached) return cached;

  const main = new Map();
  const spinoff = new Map();

  for (const [slug, info] of Object.entries(indexShows)) {
    if (!info || !info.title) continue;
    const candidateIsSpinoff =
      SPINOFF_OR_MOVIE_RE.test(info.title) || SPINOFF_OR_MOVIE_RE.test(slug.replace(/-/g, ' '));
    const bucket = candidateIsSpinoff ? spinoff : main;

    const normFull = normalizeTitle(info.title);
    if (normFull && !bucket.has(normFull)) {
      bucket.set(normFull, slug);
    }

    // Strip parenthetical alt titles on AFL like "Ace Attorney (Gyakuten Saiban)"
    if (info.title.includes('(')) {
      const mainTitle = info.title.replace(PAREN_ALT_RE, ' ').trim();
      const normMain = normalizeTitle(mainTitle);
      if (normMain && !bucket.has(normMain)) {
        bucket.set(normMain, slug);
      }
    }
  }

  cached = { main, spinoff };
  INDEX_SHOWS_CACHE.set(indexShows, cached);
  return cached;
}

function getSeasonsSummary(orderedSeasons) {
  if (!Array.isArray(orderedSeasons) || orderedSeasons.length === 0) {
    return EMPTY_SEASONS_SUMMARY;
  }

  let cached = SEASONS_SUMMARY_CACHE.get(orderedSeasons);
  if (cached) return cached;

  const mainSeasons = [];
  const seasonIndexById = new Map();
  const priorCounts = [];
  const seasonResets = [];
  let runningPriorCount = 0;

  // Filter out movie/OVA seasons when counting cumulative episodes across seasons
  for (let sIdx = 0; sIdx < orderedSeasons.length; sIdx++) {
    const s = orderedSeasons[sIdx];
    if (!s || !Array.isArray(s.episodes)) continue;
    if (SPINOFF_OR_MOVIE_RE.test(s.title || '')) continue;

    let minEp = Infinity;
    const uniqueIntEps = new Set();
    for (let eIdx = 0; eIdx < s.episodes.length; eIdx++) {
      const e = s.episodes[eIdx];
      const n = e?.episodeNumber;
      if (Number.isInteger(n) && n > 0) {
        uniqueIntEps.add(n);
        if (n < minEp) minEp = n;
      }
    }
    if (uniqueIntEps.size === 0) continue;

    const mainIdx = mainSeasons.length;
    mainSeasons.push(s);
    if (!seasonIndexById.has(s.id)) {
      seasonIndexById.set(s.id, mainIdx);
    }
    priorCounts.push(runningPriorCount);
    seasonResets.push(mainIdx > 0 && minEp <= 1);
    runningPriorCount += uniqueIntEps.size;
  }

  cached = {
    mainSeasons,
    seasonIndexById,
    priorCounts,
    seasonResets,
    episodeIndex: null,
    byAirDay: null,
    byToken: null,
    targetCacheByDetails: new WeakMap(),
    targetCacheNoDetails: null,
  };
  SEASONS_SUMMARY_CACHE.set(orderedSeasons, cached);
  return cached;
}

function getShowDetailsEntryDay(entry) {
  if (entry.day === undefined) {
    entry.day = parseIsoDateDay(entry.row?.aired);
  }
  return entry.day;
}

function getShowDetailsEntryTokens(entry) {
  if (entry.tokens === null) {
    entry.tokens = entry.row && entry.row.title ? tokenizeTitle(entry.row.title) : EMPTY_TOKEN_SET;
  }
  return entry.tokens;
}

function getShowDetailsIndex(showDetails) {
  let cached = SHOW_DETAILS_CACHE.get(showDetails);
  if (cached) return cached;

  const episodes = showDetails.episodes;
  const byEp = new Map();
  const entries = new Array(episodes.length);

  for (let i = 0; i < episodes.length; i++) {
    const row = episodes[i];
    const entry = { row, idx: i, day: undefined, tokens: null };
    entries[i] = entry;
    if (row) {
      byEp.set(row.ep, entry);
    }
  }

  cached = {
    byEp,
    entries,
    byAirDay: null,
    rowsByEp: null,
    byToken: null,
  };
  SHOW_DETAILS_CACHE.set(showDetails, cached);
  return cached;
}

function ensureShowDetailsAirDayIndex(detailsIndex) {
  if (detailsIndex.byAirDay !== null) return detailsIndex.byAirDay;

  const byAirDay = new Map();
  const { entries } = detailsIndex;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry.row) continue;
    const day = getShowDetailsEntryDay(entry);
    if (day !== null) {
      let dayList = byAirDay.get(day);
      if (!dayList) {
        dayList = [];
        byAirDay.set(day, dayList);
      }
      dayList.push(entry);
    }
  }

  detailsIndex.byAirDay = byAirDay;
  return byAirDay;
}

function ensureShowDetailsRowsByEp(detailsIndex) {
  if (detailsIndex.rowsByEp !== null) return detailsIndex.rowsByEp;

  const rowsByEp = new Map();
  const { entries } = detailsIndex;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry.row) continue;
    let epList = rowsByEp.get(entry.row.ep);
    if (!epList) {
      epList = [];
      rowsByEp.set(entry.row.ep, epList);
    }
    epList.push(entry);
  }

  detailsIndex.rowsByEp = rowsByEp;
  return rowsByEp;
}

function ensureShowDetailsTokenIndex(detailsIndex) {
  if (detailsIndex.byToken !== null) return detailsIndex.byToken;

  const byToken = new Map();
  const { entries } = detailsIndex;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const tokens = getShowDetailsEntryTokens(entry);
    if (tokens.size === 0) continue;
    for (const token of tokens) {
      let list = byToken.get(token);
      if (!list) {
        list = [];
        byToken.set(token, list);
      }
      list.push(entry);
    }
  }

  detailsIndex.byToken = byToken;
  return byToken;
}

function ensureSeasonsEpisodeIndex(orderedSeasons, summary) {
  if (summary.episodeIndex !== null) return summary.episodeIndex;

  const byRawNumber = new Map();
  const byCandidateEp = new Map();
  const allEntries = [];
  let order = 0;

  for (let sIdx = 0; sIdx < orderedSeasons.length; sIdx++) {
    const season = orderedSeasons[sIdx];
    if (!season || !Array.isArray(season.episodes)) continue;
    const eps = season.episodes;
    for (let eIdx = 0; eIdx < eps.length; eIdx++) {
      const ep = eps[eIdx];
      if (!ep) continue;
      const rawEp = ep.episodeNumber;
      const curOrder = order++;
      if (!Number.isInteger(rawEp) || rawEp <= 0) continue;

      let rawList = byRawNumber.get(rawEp);
      if (!rawList) {
        rawList = [];
        byRawNumber.set(rawEp, rawList);
      }
      rawList.push(ep);

      const mainIdx = summary.seasonIndexById.has(ep.seasonId)
        ? summary.seasonIndexById.get(ep.seasonId)
        : -1;
      const resets = mainIdx > 0 ? summary.seasonResets[mainIdx] : false;
      const candidateEp = resets ? summary.priorCounts[mainIdx] + rawEp : rawEp;

      let candList = byCandidateEp.get(candidateEp);
      if (!candList) {
        candList = [];
        byCandidateEp.set(candidateEp, candList);
      }
      candList.push({ ep, order: curOrder });

      allEntries.push({ ep, order: curOrder, day: undefined, tokens: null });
    }
  }

  summary.episodeIndex = { byRawNumber, byCandidateEp, allEntries };
  return summary.episodeIndex;
}

function ensureSeasonsAirDayIndex(summary) {
  if (summary.byAirDay !== null) return summary.byAirDay;

  const byAirDay = new Map();
  const { allEntries } = summary.episodeIndex;
  for (let i = 0; i < allEntries.length; i++) {
    const entry = allEntries[i];
    if (entry.day === undefined) {
      entry.day = parseIsoDateDay(entry.ep.aired);
    }
    if (entry.day !== null) {
      let list = byAirDay.get(entry.day);
      if (!list) {
        list = [];
        byAirDay.set(entry.day, list);
      }
      list.push(entry);
    }
  }

  summary.byAirDay = byAirDay;
  return byAirDay;
}

function ensureSeasonsTokenIndex(summary) {
  if (summary.byToken !== null) return summary.byToken;

  const byToken = new Map();
  const { allEntries } = summary.episodeIndex;
  for (let i = 0; i < allEntries.length; i++) {
    const entry = allEntries[i];
    if (entry.tokens === null) {
      entry.tokens = entry.ep.title ? tokenizeTitle(entry.ep.title) : EMPTY_TOKEN_SET;
    }
    if (entry.tokens.size === 0) continue;
    for (const token of entry.tokens) {
      let list = byToken.get(token);
      if (!list) {
        list = [];
        byToken.set(token, list);
      }
      list.push(entry);
    }
  }

  summary.byToken = byToken;
  return byToken;
}

/**
 * Resolve a Crunchyroll show to an AnimeFillerList slug.
 * Priority:
 *   1. User's manual override for seriesId
 *   2. Curated Crunchyroll seriesId -> slug map (exact O(1) ID lookup)
 *   3. Exact normalized title match against data/index.json (guarded against movies/spin-offs)
 */
export function resolveAflSlug({ seriesId, seriesTitle, mappings, indexShows, manualOverrides }) {
  const cleanId = String(seriesId || '').trim().toUpperCase();

  if (cleanId && manualOverrides && manualOverrides[cleanId]) {
    const slug = String(manualOverrides[cleanId]).trim();
    if (slug && (!indexShows || indexShows[slug])) {
      return { slug, matchSource: 'manual' };
    }
  }

  if (cleanId && mappings && mappings.series && mappings.series[cleanId]) {
    const entry = mappings.series[cleanId];
    if (entry && entry.slug) {
      return { slug: entry.slug, matchSource: 'curated-id' };
    }
  }

  if (!seriesTitle || !indexShows || typeof indexShows !== 'object') return null;
  const normQuery = normalizeTitle(seriesTitle);
  if (!normQuery) return null;

  const queryIsSpinoff = SPINOFF_OR_MOVIE_RE.test(seriesTitle);
  const lookup = getIndexShowsLookup(indexShows);
  const bucket = queryIsSpinoff ? lookup.spinoff : lookup.main;
  const slug = bucket.get(normQuery);

  return slug ? { slug, matchSource: 'exact-title' } : null;
}

/**
 * Detect whether a series' seasons on Crunchyroll use continuous absolute numbering
 * (e.g., S2 starts at Ep 53) or reset per season (S2 starts at Ep 1).
 *
 * Each season entry in `orderedSeasons` should look like:
 *   { id, seasonNumber, title, episodes: [{ id, episodeNumber, title, aired }] }
 */
export function resolveAbsoluteEpisode({ currentMeta, orderedSeasons = [], showDetails = null }) {
  const rawEp = currentMeta?.episodeNumber;
  if (!Number.isInteger(rawEp) || rawEp <= 0) {
    return { epNum: null, verified: false, confidence: 0, reason: 'missing-episode-number' };
  }

  const summary = getSeasonsSummary(orderedSeasons);
  const seasonId = currentMeta.seasonId;
  const currentSeasonIdx = summary.seasonIndexById.has(seasonId)
    ? summary.seasonIndexById.get(seasonId)
    : -1;
  const numberingResets = currentSeasonIdx > 0 ? summary.seasonResets[currentSeasonIdx] : false;
  const candidateEp = numberingResets ? summary.priorCounts[currentSeasonIdx] + rawEp : rawEp;

  // If we don't have detailed per-episode metadata (titles/air dates), trust continuous numbering
  // directly, or trust computed season offset when seasons were fully loaded.
  if (
    !showDetails ||
    typeof showDetails !== 'object' ||
    !Array.isArray(showDetails.episodes) ||
    showDetails.episodes.length === 0
  ) {
    return {
      epNum: candidateEp,
      verified: !numberingResets,
      confidence: numberingResets ? 0.65 : 0.9,
      reason: numberingResets ? 'season-sum-unverified' : 'continuous-numbering',
    };
  }

  const detailsIndex = getShowDetailsIndex(showDetails);
  const curTitle = currentMeta.title || '';
  const curDay = parseIsoDateDay(currentMeta.aired);
  let curTokens = null;
  const getCurTokens = () => {
    if (curTokens === null) {
      curTokens = curTitle ? tokenizeTitle(curTitle) : EMPTY_TOKEN_SET;
    }
    return curTokens;
  };

  // 1. Verify our primary candidate episode against AFL title / air date
  const candidateEntry = detailsIndex.byEp.get(candidateEp);
  let candidateScore = 0;
  if (candidateEntry) {
    const candidateDay = curDay !== null ? getShowDetailsEntryDay(candidateEntry) : null;
    const dateMatch = curDay !== null && candidateDay !== null && Math.abs(curDay - candidateDay) <= 1;
    const titleScore =
      curTitle && candidateEntry.row.title
        ? jaccardSimilarity(getCurTokens(), getShowDetailsEntryTokens(candidateEntry))
        : 0;
    candidateScore = Math.max(titleScore, dateMatch ? 0.95 : 0);
    if (dateMatch || titleScore >= 0.45) {
      return {
        epNum: candidateEp,
        verified: true,
        confidence: Math.max(candidateScore, 0.85),
        reason: dateMatch ? 'verified-by-airdate' : 'verified-by-title',
      };
    }
  }

  // 2. If candidate didn't match (e.g. shifted by a recap/special or missing season),
  //    search AFL rows for a high-confidence air-date or title fingerprint match!
  let bestEntry = null;
  let bestScore = 0;
  let bestReason = '';

  const considerCandidate = (entry, score, reason) => {
    if (score <= 0) return;
    if (score > bestScore || (score === bestScore && bestEntry !== null && entry.idx < bestEntry.idx)) {
      bestScore = score;
      bestEntry = entry;
      bestReason = reason;
    }
  };

  // 2a. O(1) air-date window lookup (curDay - 1, curDay, curDay + 1)
  if (curDay !== null) {
    const byAirDay = ensureShowDetailsAirDayIndex(detailsIndex);
    const queryTokens = curTitle ? getCurTokens() : EMPTY_TOKEN_SET;
    for (let d = curDay - 1; d <= curDay + 1; d++) {
      const dayEntries = byAirDay.get(d);
      if (!dayEntries) continue;
      for (let i = 0; i < dayEntries.length; i++) {
        const entry = dayEntries[i];
        const titleScore =
          queryTokens.size > 0 && entry.row.title
            ? jaccardSimilarity(queryTokens, getShowDetailsEntryTokens(entry))
            : 0;
        const score = Math.max(titleScore, 0.95);
        considerCandidate(entry, score, 'fingerprinted-by-airdate');
      }
    }
  }

  // 2b. Title-token inverted index lookup (lazily built only when needed)
  if (curTitle) {
    const queryTokens = getCurTokens();
    const canTitleBeatOrTieEarlier =
      queryTokens.size > 0 && (bestScore < 1 || (bestEntry !== null && bestEntry.idx > 0));

    if (canTitleBeatOrTieEarlier) {
      const byToken = ensureShowDetailsTokenIndex(detailsIndex);
      const overlapCounts = new Map();
      for (const token of queryTokens) {
        const list = byToken.get(token);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const entry = list[i];
          overlapCounts.set(entry, (overlapCounts.get(entry) || 0) + 1);
        }
      }

      const querySize = queryTokens.size;
      for (const [entry, overlap] of overlapCounts) {
        const entryDay = curDay !== null ? getShowDetailsEntryDay(entry) : null;
        const dateMatch = curDay !== null && entryDay !== null && Math.abs(curDay - entryDay) <= 1;
        const union = querySize + entry.tokens.size - overlap;
        const titleScore = union === 0 ? 0 : overlap / union;
        const score = Math.max(titleScore, dateMatch ? 0.95 : 0);
        considerCandidate(entry, score, dateMatch ? 'fingerprinted-by-airdate' : 'fingerprinted-by-title');
      }
    }
  }

  if (bestEntry && bestScore >= 0.72) {
    return {
      epNum: bestEntry.row.ep,
      verified: true,
      confidence: bestScore,
      reason: bestReason,
    };
  }

  // 3. No title/date confirmation: safe to trust continuous numbering when titles are absent/localized,
  //    but flag reset-season numbering as unverified so we never risk skipping canon by mistake.
  if (!numberingResets) {
    return {
      epNum: candidateEp,
      verified: true,
      confidence: 0.75,
      reason: 'continuous-fallback',
    };
  }

  return {
    epNum: candidateEp,
    verified: false,
    confidence: candidateScore,
    reason: 'season-reset-unverified',
  };
}

/**
 * Find the Crunchyroll episode in `orderedSeasons` corresponding to `targetAbsoluteEp`
 * for 1-hop jumping in O(1) cached / O(S) amortized time.
 */
export function findTargetEpisodeInSeasons({ orderedSeasons = [], targetAbsoluteEp, showDetails = null }) {
  if (!Number.isInteger(targetAbsoluteEp) || targetAbsoluteEp <= 0) return null;
  if (!Array.isArray(orderedSeasons) || orderedSeasons.length === 0) return null;

  const summary = getSeasonsSummary(orderedSeasons);
  let targetCache;
  if (showDetails && typeof showDetails === 'object') {
    targetCache = summary.targetCacheByDetails.get(showDetails);
    if (!targetCache) {
      targetCache = new Map();
      summary.targetCacheByDetails.set(showDetails, targetCache);
    }
  } else {
    if (!summary.targetCacheNoDetails) {
      summary.targetCacheNoDetails = new Map();
    }
    targetCache = summary.targetCacheNoDetails;
  }

  if (targetCache.has(targetAbsoluteEp)) {
    return targetCache.get(targetAbsoluteEp);
  }

  const epIndex = ensureSeasonsEpisodeIndex(orderedSeasons, summary);

  // Tier 1 (Pass 1): direct match by episodeNumber when numbering is continuous or Season 1
  const rawCandidates = epIndex.byRawNumber.get(targetAbsoluteEp);
  if (rawCandidates) {
    for (let i = 0; i < rawCandidates.length; i++) {
      const ep = rawCandidates[i];
      const res = resolveAbsoluteEpisode({ currentMeta: ep, orderedSeasons, showDetails });
      if (res.epNum === targetAbsoluteEp) {
        targetCache.set(targetAbsoluteEp, ep);
        return ep;
      }
    }
  }

  // Tier 2 (Pass 2 fast path): direct match by computed season-offset candidateEp (handles S2 E1 resets in O(1))
  const candEntries = epIndex.byCandidateEp.get(targetAbsoluteEp);
  if (candEntries) {
    for (let i = 0; i < candEntries.length; i++) {
      const ep = candEntries[i].ep;
      const res = resolveAbsoluteEpisode({ currentMeta: ep, orderedSeasons, showDetails });
      if (res.epNum === targetAbsoluteEp) {
        targetCache.set(targetAbsoluteEp, ep);
        return ep;
      }
    }
  }

  // Tier 3 (Pass 2 shifted-special fallback): only episodes matching the target AFL row's
  // air date (+/- 1 day) or title tokens can fingerprint to `targetAbsoluteEp`
  if (
    showDetails &&
    typeof showDetails === 'object' &&
    Array.isArray(showDetails.episodes) &&
    showDetails.episodes.length > 0
  ) {
    const detailsIndex = getShowDetailsIndex(showDetails);
    const rowsByEp = ensureShowDetailsRowsByEp(detailsIndex);
    const targetRows = rowsByEp.get(targetAbsoluteEp);
    if (targetRows && targetRows.length > 0) {
      const candidateSet = new Set();

      // Air-date window candidates
      let needsAirDay = false;
      for (let i = 0; i < targetRows.length; i++) {
        if (getShowDetailsEntryDay(targetRows[i]) !== null) {
          needsAirDay = true;
          break;
        }
      }
      if (needsAirDay) {
        const byAirDay = ensureSeasonsAirDayIndex(summary);
        for (let i = 0; i < targetRows.length; i++) {
          const day = getShowDetailsEntryDay(targetRows[i]);
          if (day === null) continue;
          for (let d = day - 1; d <= day + 1; d++) {
            const list = byAirDay.get(d);
            if (!list) continue;
            for (let j = 0; j < list.length; j++) {
              candidateSet.add(list[j]);
            }
          }
        }
      }

      // Title-token candidates
      let needsTokens = false;
      for (let i = 0; i < targetRows.length; i++) {
        if (targetRows[i].row && targetRows[i].row.title) {
          needsTokens = true;
          break;
        }
      }
      if (needsTokens) {
        const byToken = ensureSeasonsTokenIndex(summary);
        for (let i = 0; i < targetRows.length; i++) {
          const tokens = getShowDetailsEntryTokens(targetRows[i]);
          for (const token of tokens) {
            const list = byToken.get(token);
            if (!list) continue;
            for (let j = 0; j < list.length; j++) {
              candidateSet.add(list[j]);
            }
          }
        }
      }

      if (candidateSet.size > 0) {
        const sortedCandidates = Array.from(candidateSet).sort((a, b) => a.order - b.order);
        for (let i = 0; i < sortedCandidates.length; i++) {
          const ep = sortedCandidates[i].ep;
          const res = resolveAbsoluteEpisode({ currentMeta: ep, orderedSeasons, showDetails });
          if (res.epNum === targetAbsoluteEp) {
            targetCache.set(targetAbsoluteEp, ep);
            return ep;
          }
        }
      }
    }
  }

  targetCache.set(targetAbsoluteEp, null);
  return null;
}
