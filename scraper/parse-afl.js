/**
 * Zero-dependency HTML parser for AnimeFillerList.com pages.
 *
 * Parsing conventions (such as normalising Drupal's `mixed_canon/filler` class
 * token and cross-checking the Quick List against the full episode table) are
 * inspired by nickEatsBread/filler-scrape (MIT License), extended here to keep
 * all four categories plus per-episode titles and air dates.
 */

export const CATEGORY = Object.freeze({
  MANGA_CANON: 'manga_canon',
  ANIME_CANON: 'anime_canon',
  MIXED: 'mixed_canon_filler',
  FILLER: 'filler',
});

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
};

export function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&([a-z]+);/gi, (full, name) => NAMED_ENTITIES[name.toLowerCase()] ?? full);
}

export function stripTags(html) {
  if (!html) return '';
  return decodeHtmlEntities(String(html).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalise a raw AnimeFillerList category token from a CSS class or Type cell.
 * Handles: "manga_canon", "mixed_canon/filler odd", "Mixed Canon/Filler",
 *          "Anime Canon", "filler even".
 */
export function normaliseCategory(raw) {
  if (!raw) return null;
  const token = String(raw)
    .replace(/\b(odd|even|first|last)\b/gi, ' ')
    .trim()
    .toLowerCase()
    .replace(/[\s/_-]+/g, '_')
    .replace(/^_+|_+$/g, '');

  switch (token) {
    case 'manga_canon':
      return CATEGORY.MANGA_CANON;
    case 'anime_canon':
      return CATEGORY.ANIME_CANON;
    case 'mixed_canon_filler':
      return CATEGORY.MIXED;
    case 'filler':
      return CATEGORY.FILLER;
    default:
      return null;
  }
}

/**
 * Expand a Quick List range string (e.g. "26, 97, 101-106") into sorted unique integers.
 */
export function expandRangesDetailed(text) {
  const out = new Set();
  const skipped = [];
  if (!text) return { numbers: [], skipped };

  const tokens = String(text)
    .split(/[,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  for (const token of tokens) {
    const single = /^(\d+)$/.exec(token);
    if (single) {
      const n = Number(single[1]);
      if (n > 0) out.add(n);
      continue;
    }

    const range = /^(\d+)\s*(?:[-\u2010-\u2015\u2212~]|to)\s*(\d+)$/i.exec(token);
    if (range) {
      let lo = Number(range[1]);
      let hi = Number(range[2]);
      if (lo > hi) [lo, hi] = [hi, lo];
      if (lo <= 0 || hi - lo > 10000) {
        skipped.push(token);
        continue;
      }
      for (let n = lo; n <= hi; n++) out.add(n);
      continue;
    }

    skipped.push(token);
  }

  return { numbers: [...out].sort((a, b) => a - b), skipped };
}

export function expandRanges(text) {
  return expandRangesDetailed(text).numbers;
}

/**
 * Compress sorted unique integer episode numbers into inclusive [start, end] pairs.
 * Example: [26, 97, 101, 102, 103] -> [[26, 26], [97, 97], [101, 103]]
 */
export function compressRanges(numbers) {
  const sorted = [...new Set((numbers || []).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  if (sorted.length === 0) return [];
  const ranges = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push([start, prev]);
      start = cur;
      prev = cur;
    }
  }
  ranges.push([start, prev]);
  return ranges;
}

/**
 * Parse the AnimeFillerList /shows index HTML into [{ slug, title }].
 */
export function parseShowIndex(html) {
  if (!html) return [];
  const showListMatch = /<div\b[^>]*id=["']ShowList["'][^>]*>([\s\S]*?)<\/div>\s*(?:<\/div>|<footer|<aside|<section|$)/i.exec(html);
  const scope = showListMatch ? showListMatch[0] : html;
  const seen = new Set();
  const shows = [];

  const linkRe = /<a\b[^>]*href=["']\/shows\/([^"'/?#]+)\/?["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(scope)) !== null) {
    let slug;
    try {
      slug = decodeURIComponent(m[1]).trim();
    } catch {
      slug = m[1].trim();
    }
    const title = stripTags(m[2]);
    if (!slug || !title || seen.has(slug)) continue;
    seen.add(slug);
    shows.push({ slug, title });
  }
  return shows;
}

/**
 * Parse the #Condensed Quick List summary block from a show page.
 */
export function parseQuickList(html) {
  if (!html) return null;
  const condensedStart = html.search(/<div\b[^>]*id=["']Condensed["'][^>]*>/i);
  if (condensedStart < 0) return null;

  // Scan until the episode table or Jump section begins
  const tail = html.slice(condensedStart);
  const stopIdx = tail.search(/<table\b|<div\b[^>]*class=["'][^"']*EpisodeList/i);
  const block = stopIdx > 0 ? tail.slice(0, stopIdx) : tail.slice(0, 20000);

  const byCategory = {};
  const skipped = {};
  let sawAnyRow = false;

  const rowRe = /<div\b([^>]*)>([\s\S]*?)<\/div>/gi;
  let m;
  while ((m = rowRe.exec(block)) !== null) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    const episodesMatch = /<span\b[^>]*class=["'][^"']*\bEpisodes\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(inner);
    if (!episodesMatch) continue;

    const classMatch = /\bclass=["']([^"']*)["']/i.exec(attrs);
    const labelMatch = /<span\b[^>]*class=["'][^"']*\bLabel\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(inner);
    const labelText = labelMatch ? stripTags(labelMatch[1]).replace(/episodes\s*:?\s*$/i, '') : '';

    const category = normaliseCategory(classMatch?.[1]) || normaliseCategory(labelText);
    if (!category) continue;

    const episodesText = stripTags(episodesMatch[1]);
    if (!episodesText) continue;

    sawAnyRow = true;
    const expanded = expandRangesDetailed(episodesText);
    const existing = byCategory[category] || [];
    byCategory[category] = [...new Set([...existing, ...expanded.numbers])].sort((a, b) => a - b);
    if (expanded.skipped.length) {
      skipped[category] = [...(skipped[category] || []), ...expanded.skipped];
    }
  }

  return sawAnyRow ? { byCategory, skipped } : null;
}

/**
 * Parse the per-episode HTML table into full episode objects:
 * [{ ep, title, type, aired }] plus byCategory map.
 */
export function parseEpisodeTable(html) {
  if (!html) return null;
  const rows = [];
  const trRe = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;
  let m;

  while ((m = trRe.exec(html)) !== null) {
    const trAttrs = m[1] || '';
    const trBody = m[2] || '';

    const numMatch = /<td\b[^>]*class=["'][^"']*\bNumber\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(trBody);
    if (!numMatch) continue;

    const numbers = expandRanges(stripTags(numMatch[1]));
    if (numbers.length === 0) continue;

    const trClass = /\bclass=["']([^"']*)["']/i.exec(trAttrs)?.[1] || '';
    const typeMatch = /<td\b[^>]*class=["'][^"']*\bType\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(trBody);
    const typeText = typeMatch ? stripTags(typeMatch[1]) : '';
    const type = normaliseCategory(trClass) || normaliseCategory(typeText);
    if (!type) continue;

    const titleMatch = /<td\b[^>]*class=["'][^"']*\bTitle\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(trBody);
    const dateMatch = /<td\b[^>]*class=["'][^"']*\bDate\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(trBody);

    const title = titleMatch ? stripTags(titleMatch[1]) : '';
    const airedRaw = dateMatch ? stripTags(dateMatch[1]) : '';
    const aired = /^\d{4}-\d{2}-\d{2}$/.test(airedRaw) ? airedRaw : '';

    for (const ep of numbers) {
      rows.push({ ep, type, title, aired });
    }
  }

  if (rows.length === 0) return null;

  // Deduplicate by episode number while keeping order
  const byEp = new Map();
  for (const row of rows) {
    if (!byEp.has(row.ep)) byEp.set(row.ep, row);
  }
  const episodes = [...byEp.values()].sort((a, b) => a.ep - b.ep);

  const byCategory = {};
  for (const epObj of episodes) {
    (byCategory[epObj.type] ||= []).push(epObj.ep);
  }

  return { episodes, byCategory };
}

export function parseShowTitle(html) {
  if (!html) return null;
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  if (!h1Match) return null;
  const text = stripTags(h1Match[1]).replace(/\s+filler\s+list$/i, '').trim();
  return text || null;
}

/**
 * Full parse of one AnimeFillerList show page.
 * Cross-checks Quick List vs. full episode table and emits compact ranges + full episode list.
 */
export function parseShowPage(html, slug = '') {
  const title = parseShowTitle(html);
  const quick = parseQuickList(html);
  const table = parseEpisodeTable(html);
  const warnings = [];

  const quickFiller = quick ? (quick.byCategory[CATEGORY.FILLER] || []) : null;
  const tableFiller = table ? (table.byCategory[CATEGORY.FILLER] || []) : null;

  if (quick) {
    for (const [category, tokens] of Object.entries(quick.skipped)) {
      warnings.push(`unparseable quick-list token(s) in ${category}: ${tokens.join(', ')}`);
    }
  }
  if (!quick) warnings.push('quick list missing; using episode table');
  if (!table) warnings.push('episode table missing; using quick list only');

  let disagreement = null;
  if (quickFiller && tableFiller) {
    const tSet = new Set(tableFiller);
    const qSet = new Set(quickFiller);
    const onlyInQuickList = quickFiller.filter((n) => !tSet.has(n));
    const onlyInTable = tableFiller.filter((n) => !qSet.has(n));
    if (onlyInQuickList.length || onlyInTable.length) {
      disagreement = { onlyInQuickList, onlyInTable };
      warnings.push(
        `quick list and table disagree (${onlyInQuickList.length} quick-only, ${onlyInTable.length} table-only)`
      );
    }
  }

  const categories = table?.byCategory ?? quick?.byCategory ?? {};
  const fillerNumbers = quickFiller ?? tableFiller ?? [];
  const animeCanonNumbers =
    (quick?.byCategory[CATEGORY.ANIME_CANON]) ?? (table?.byCategory[CATEGORY.ANIME_CANON]) ?? [];
  const mixedNumbers =
    (quick?.byCategory[CATEGORY.MIXED]) ?? (table?.byCategory[CATEGORY.MIXED]) ?? [];

  const allNumbers = new Set([
    ...Object.values(table?.byCategory || {}).flat(),
    ...Object.values(quick?.byCategory || {}).flat(),
  ]);
  const episodeCount = allNumbers.size > 0 ? Math.max(...allNumbers) : 0;

  return {
    slug,
    title,
    episodeCount,
    fillerNumbers,
    fillerRanges: compressRanges(fillerNumbers),
    animeCanonRanges: compressRanges(animeCanonNumbers),
    mixedRanges: compressRanges(mixedNumbers),
    episodes: table?.episodes ?? [],
    categories,
    source: table ? 'table+quicklist' : quick ? 'quicklist' : 'none',
    warnings,
    disagreement,
  };
}
