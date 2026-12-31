#!/usr/bin/env node
/**
 * Polite AnimeFillerList.com static dataset generator.
 *
 * Respects robots.txt Crawl-delay (defaults to 10s between requests) and writes:
 *   - data/index.json         (compact index of all AFL shows + filler ranges)
 *   - data/shows/<slug>.json  (per-show episode list with type, title, air date)
 *
 * Usage:
 *   node scraper/scrape.js [--only=naruto,naruto-shippuden] [--limit=10] [--delay-ms=10000]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseShowIndex, parseShowPage } from './parse-afl.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const SHOWS_DIR = path.join(DATA_DIR, 'shows');

const BASE_URL = 'https://www.animefillerlist.com';
const USER_AGENT = 'anime-filler-skipper-bot/0.1 (+https://github.com/ayush987goyal/anime-filler-skipper)';

function parseArgs(argv) {
  const args = { only: null, limit: null, delayMs: null };
  for (const arg of argv) {
    if (arg.startsWith('--only=')) {
      args.only = arg
        .slice('--only='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--limit=')) {
      const n = Number(arg.slice('--limit='.length));
      if (Number.isInteger(n) && n > 0) args.limit = n;
    } else if (arg.startsWith('--delay-ms=')) {
      const n = Number(arg.slice('--delay-ms='.length));
      if (Number.isFinite(n) && n >= 0) args.delayMs = n;
    }
  }
  return args;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchText(url, retries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(30000),
      });
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after')) || attempt * 5;
        await sleep(retryAfter * 1000);
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(attempt * 3000);
    }
  }
  throw lastErr;
}

async function readCrawlDelayMs() {
  try {
    const robots = await fetchText(`${BASE_URL}/robots.txt`, 2);
    const m = /^crawl-delay\s*:\s*(\d+(?:\.\d+)?)/im.exec(robots);
    if (m) {
      const sec = Number(m[1]);
      if (Number.isFinite(sec) && sec > 0) return Math.ceil(sec * 1000);
    }
  } catch (err) {
    console.warn(`[scrape] Could not read robots.txt (${err.message}); defaulting to 10s delay.`);
  }
  return 10000;
}

async function loadExistingIndex() {
  try {
    const raw = await fs.readFile(path.join(DATA_DIR, 'index.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return { schemaVersion: 1, updatedAt: '', source: BASE_URL, shows: {} };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const delayMs = args.delayMs ?? (await readCrawlDelayMs());
  console.log(`[scrape] Starting crawl (delay=${delayMs}ms)`);

  await fs.mkdir(SHOWS_DIR, { recursive: true });

  const existingIndex = await loadExistingIndex();
  const indexShows = args.only ? { ...(existingIndex.shows || {}) } : {};

  let targets;
  if (args.only) {
    targets = args.only.map((slug) => ({ slug, title: slug }));
  } else {
    const indexHtml = await fetchText(`${BASE_URL}/shows`);
    targets = parseShowIndex(indexHtml);
    console.log(`[scrape] Found ${targets.length} shows in /shows index`);
    if (args.limit) targets = targets.slice(0, args.limit);
  }

  const nowIso = new Date().toISOString();
  let okCount = 0;
  let failCount = 0;

  for (let i = 0; i < targets.length; i++) {
    const { slug, title: indexTitle } = targets[i];
    if (i > 0 && delayMs > 0) await sleep(delayMs);

    const url = `${BASE_URL}/shows/${encodeURIComponent(slug)}`;
    try {
      const html = await fetchText(url);
      const parsed = parseShowPage(html, slug);
      const resolvedTitle = parsed.title || indexTitle || slug;

      if (parsed.episodeCount === 0) {
        console.warn(`[scrape] Skipping empty show: ${slug}`);
        continue;
      }

      if (parsed.warnings.length > 0) {
        console.warn(`[scrape] ${slug}: ${parsed.warnings.join('; ')}`);
      }

      const showPayload = {
        slug,
        title: resolvedTitle,
        sourceUrl: url,
        updatedAt: nowIso,
        episodeCount: parsed.episodeCount,
        fillerCount: parsed.fillerNumbers.length,
        fillerRanges: parsed.fillerRanges,
        animeCanonRanges: parsed.animeCanonRanges,
        episodes: parsed.episodes,
      };

      await fs.writeFile(
        path.join(SHOWS_DIR, `${slug}.json`),
        JSON.stringify(showPayload, null, 2) + '\n',
        'utf8'
      );

      indexShows[slug] = {
        title: resolvedTitle,
        episodeCount: parsed.episodeCount,
        fillerCount: parsed.fillerNumbers.length,
        fillerRanges: parsed.fillerRanges,
        ...(parsed.animeCanonRanges.length > 0 ? { animeCanonRanges: parsed.animeCanonRanges } : {}),
      };

      okCount++;
      if (okCount % 25 === 0 || i === targets.length - 1) {
        console.log(`[scrape] Progress: ${i + 1}/${targets.length} (ok=${okCount}, fail=${failCount})`);
      }
    } catch (err) {
      failCount++;
      console.error(`[scrape] Failed ${slug}: ${err.message}`);
      // Keep previous entry on transient error instead of silently deleting it
      if (existingIndex.shows && existingIndex.shows[slug]) {
        indexShows[slug] = existingIndex.shows[slug];
      }
    }
  }

  // Sort keys alphabetically for clean git diffs
  const sortedShows = {};
  for (const key of Object.keys(indexShows).sort()) {
    sortedShows[key] = indexShows[key];
  }

  const nextIndex = {
    schemaVersion: 1,
    updatedAt: nowIso,
    source: BASE_URL,
    showCount: Object.keys(sortedShows).length,
    shows: sortedShows,
  };

  await fs.writeFile(
    path.join(DATA_DIR, 'index.json'),
    JSON.stringify(nextIndex, null, 2) + '\n',
    'utf8'
  );

  console.log(`[scrape] Done: ${okCount} updated, ${failCount} failed, ${nextIndex.showCount} total shows in data/index.json`);
  if (okCount === 0) process.exit(1);
}

main().catch((err) => {
  console.error('[scrape] Fatal error:', err);
  process.exit(1);
});
