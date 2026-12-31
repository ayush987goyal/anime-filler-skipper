/**
 * Show resolution (curated ID map -> exact normalized title) and
 * absolute episode resolver with episode-title / air-date safety verification
 * for multi-season Crunchyroll shows that reset episode numbers per season (S2 E1).
 *
 * Episode air-date verification idea inspired by aljaz-h/NuvioDesktop-FillerSkip.
 */

const SPINOFF_OR_MOVIE_RE =
  /\b(movie|film|ova|oav|spin-?off|junior\s+high|chibi|rock\s+lee|vigilantes|squishy|the\s+very\s+final|the\s+last|road\s+to\s+ninja|blood\s+prison|lost\s+tower|will\s+of\s+fire|wrath\s+of\s+the\s+dragon|fusion\s+reborn|dragon\s+cry|phoenix\s+priestess|captured\s+in\s+her\s+eyes)\b/i;

export function normalizeTitle(raw) {
  if (!raw) return '';
  return String(raw)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s*[-|–—]\s*(?:Watch on\s+)?Crunchyroll.*$/i, '')
    .replace(/^Watch\s+/i, '')
    .replace(/\(\d{4}\)/g, '')
    .replace(/\((?:tv|sub|dub)\)/gi, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function tokenizeTitle(raw) {
  const norm = normalizeTitle(raw);
  if (!norm) return new Set();
  const stop = new Set(['the', 'a', 'an', 'of', 'in', 'to', 'and', 'is', 'on', 'at', 'for']);
  const tokens = norm.split(' ').filter((w) => w.length > 1 && !stop.has(w));
  return new Set(tokens.length > 0 ? tokens : norm.split(' ').filter(Boolean));
}

export function titleSimilarity(a, b) {
  const setA = tokenizeTitle(a);
  const setB = tokenizeTitle(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let overlap = 0;
  for (const t of setA) {
    if (setB.has(t)) overlap++;
  }
  const union = setA.size + setB.size - overlap;
  return union === 0 ? 0 : overlap / union;
}

export function parseIsoDateDay(raw) {
  if (!raw) return null;
  const m = String(raw).match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? Math.floor(ms / 86400000) : null;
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

  if (!seriesTitle || !indexShows) return null;
  const normQuery = normalizeTitle(seriesTitle);
  if (!normQuery) return null;

  const queryIsSpinoff = SPINOFF_OR_MOVIE_RE.test(seriesTitle);

  for (const [slug, info] of Object.entries(indexShows)) {
    if (!info || !info.title) continue;
    const candidateIsSpinoff = SPINOFF_OR_MOVIE_RE.test(info.title) || SPINOFF_OR_MOVIE_RE.test(slug.replace(/-/g, ' '));
    if (queryIsSpinoff !== candidateIsSpinoff) continue;

    // Strip parenthetical alt titles on AFL like "Ace Attorney (Gyakuten Saiban)"
    const mainTitle = info.title.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    if (normalizeTitle(info.title) === normQuery || normalizeTitle(mainTitle) === normQuery) {
      return { slug, matchSource: 'exact-title' };
    }
  }

  return null;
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

  // Filter out movie/OVA seasons when counting cumulative episodes across seasons
  const mainSeasons = orderedSeasons.filter((s) => {
    if (!s || !Array.isArray(s.episodes)) return false;
    if (SPINOFF_OR_MOVIE_RE.test(s.title || '')) return false;
    const intEps = s.episodes.filter((e) => Number.isInteger(e.episodeNumber) && e.episodeNumber > 0);
    return intEps.length > 0;
  });

  // Check if any season after the first resets episode numbers back to 1
  const currentSeasonIdx = mainSeasons.findIndex((s) => s.id === currentMeta.seasonId);
  let numberingResets = false;
  if (currentSeasonIdx > 0) {
    const curIntEps = mainSeasons[currentSeasonIdx].episodes
      .map((e) => e.episodeNumber)
      .filter((n) => Number.isInteger(n) && n > 0);
    const minInSeason = curIntEps.length ? Math.min(...curIntEps) : rawEp;
    if (minInSeason <= 1) {
      numberingResets = true;
    }
  }

  let candidateEp = rawEp;
  if (numberingResets && currentSeasonIdx > 0) {
    let priorCount = 0;
    for (let i = 0; i < currentSeasonIdx; i++) {
      const uniqueIntEps = new Set(
        mainSeasons[i].episodes
          .map((e) => e.episodeNumber)
          .filter((n) => Number.isInteger(n) && n > 0)
      );
      priorCount += uniqueIntEps.size;
    }
    candidateEp = priorCount + rawEp;
  }

  // If we don't have detailed per-episode metadata (titles/air dates), trust continuous numbering
  // directly, or trust computed season offset when seasons were fully loaded.
  if (!showDetails || !Array.isArray(showDetails.episodes) || showDetails.episodes.length === 0) {
    return {
      epNum: candidateEp,
      verified: !numberingResets,
      confidence: numberingResets ? 0.65 : 0.9,
      reason: numberingResets ? 'season-sum-unverified' : 'continuous-numbering',
    };
  }

  const aflByEp = new Map(showDetails.episodes.map((e) => [e.ep, e]));
  const curTitle = currentMeta.title || '';
  const curDay = parseIsoDateDay(currentMeta.aired);

  const scoreAgainstRow = (row) => {
    if (!row) return { score: 0, dateMatch: false, titleScore: 0 };
    const titleScore = curTitle && row.title ? titleSimilarity(curTitle, row.title) : 0;
    const rowDay = parseIsoDateDay(row.aired);
    const dateMatch = curDay !== null && rowDay !== null && Math.abs(curDay - rowDay) <= 1;
    const score = Math.max(titleScore, dateMatch ? 0.95 : 0);
    return { score, dateMatch, titleScore };
  };

  // 1. Verify our primary candidate episode against AFL title / air date
  const candidateRow = aflByEp.get(candidateEp);
  const candidateCheck = scoreAgainstRow(candidateRow);
  if (candidateCheck.dateMatch || candidateCheck.titleScore >= 0.45) {
    return {
      epNum: candidateEp,
      verified: true,
      confidence: Math.max(candidateCheck.score, 0.85),
      reason: candidateCheck.dateMatch ? 'verified-by-airdate' : 'verified-by-title',
    };
  }

  // 2. If candidate didn't match (e.g. shifted by a recap/special or missing season),
  //    search AFL rows for a high-confidence air-date or title fingerprint match!
  let bestRow = null;
  let bestScore = 0;
  let bestReason = '';
  for (const row of showDetails.episodes) {
    const check = scoreAgainstRow(row);
    if (check.score > bestScore) {
      bestScore = check.score;
      bestRow = row;
      bestReason = check.dateMatch ? 'fingerprinted-by-airdate' : 'fingerprinted-by-title';
    }
  }

  if (bestRow && bestScore >= 0.72) {
    return {
      epNum: bestRow.ep,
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
    confidence: candidateCheck.score,
    reason: 'season-reset-unverified',
  };
}
