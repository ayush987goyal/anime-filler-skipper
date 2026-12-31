#!/usr/bin/env node
/**
 * Regression guard for weekly data scrapes (inspired by nickEatsBread/filler-scrape).
 * Prevents a truncated crawl or AFL HTML layout change from silently overwriting good data.
 *
 * Usage:
 *   node scraper/check-regression.js <before-index.json> <after-index.json>
 */

import fs from 'node:fs';

const BENCHMARK_SHOWS = {
  naruto: { minEpisodes: 220, minFillers: 85 },
  'naruto-shippuden': { minEpisodes: 500, minFillers: 195 },
};

export function checkRegression(before, after) {
  const errors = [];
  const beforeShows = before?.shows || {};
  const afterShows = after?.shows || {};

  const beforeCount = Object.keys(beforeShows).length;
  const afterCount = Object.keys(afterShows).length;

  if (afterCount === 0) {
    errors.push('after index has 0 shows');
    return errors;
  }

  // Only enforce total-count drop when previous index was already populated (> 20 shows)
  if (beforeCount >= 20 && afterCount < Math.floor(beforeCount * 0.9)) {
    errors.push(`show count dropped sharply: ${beforeCount} -> ${afterCount}`);
  }

  // Verify benchmark shows never vanish or lose large chunks of filler data
  for (const [slug, req] of Object.entries(BENCHMARK_SHOWS)) {
    const entry = afterShows[slug];
    if (!entry) {
      errors.push(`benchmark show missing: ${slug}`);
      continue;
    }
    if ((entry.episodeCount || 0) < req.minEpisodes) {
      errors.push(`${slug}: episodeCount ${entry.episodeCount} < expected ${req.minEpisodes}`);
    }
    if ((entry.fillerCount || 0) < req.minFillers) {
      errors.push(`${slug}: fillerCount ${entry.fillerCount} < expected ${req.minFillers}`);
    }
  }

  // Guard against any previously tracked show losing > 30% of its filler count unexpectedly
  for (const [slug, prev] of Object.entries(beforeShows)) {
    const cur = afterShows[slug];
    if (!cur) continue;
    if ((prev.fillerCount || 0) >= 10 && (cur.fillerCount || 0) < Math.floor(prev.fillerCount * 0.7)) {
      errors.push(`${slug}: fillerCount dropped sharply (${prev.fillerCount} -> ${cur.fillerCount})`);
    }
  }

  return errors;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [beforePath, afterPath] = process.argv.slice(2);
  if (!beforePath || !afterPath) {
    console.error('Usage: node scraper/check-regression.js <before.json> <after.json>');
    process.exit(2);
  }
  const before = JSON.parse(fs.readFileSync(beforePath, 'utf8'));
  const after = JSON.parse(fs.readFileSync(afterPath, 'utf8'));
  const errors = checkRegression(before, after);
  if (errors.length > 0) {
    console.error('[check-regression] FAILED:\n - ' + errors.join('\n - '));
    process.exit(1);
  }
  console.log(
    `[check-regression] PASSED (${Object.keys(before.shows || {}).length} -> ${Object.keys(after.shows || {}).length} shows)`
  );
}
