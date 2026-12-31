import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAbsoluteEpisode, resolveAflSlug } from '../src/core/episode-matcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mappings = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'mappings', 'crunchyroll.json'), 'utf8'));
const seedIndex = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'index.json'), 'utf8'));

test('resolveAflSlug prioritizes manual override > curated seriesId > exact title and avoids spin-offs', () => {
  // Curated ID lookup (even if title is localized!)
  assert.deepEqual(
    resolveAflSlug({
      seriesId: 'GY9PJ5KWR',
      seriesTitle: 'ナルト',
      mappings,
      indexShows: seedIndex.shows,
      manualOverrides: {},
    }),
    { slug: 'naruto', matchSource: 'curated-id' }
  );

  // Manual override wins over curated ID
  assert.deepEqual(
    resolveAflSlug({
      seriesId: 'GY9PJ5KWR',
      seriesTitle: 'Naruto',
      mappings,
      indexShows: seedIndex.shows,
      manualOverrides: { GY9PJ5KWR: 'naruto-shippuden' },
    }),
    { slug: 'naruto-shippuden', matchSource: 'manual' }
  );

  // Exact normalized title works for unmapped IDs
  assert.deepEqual(
    resolveAflSlug({
      seriesId: 'GUNKNOWN99',
      seriesTitle: 'Watch Bleach - Crunchyroll',
      mappings,
      indexShows: seedIndex.shows,
      manualOverrides: {},
    }),
    { slug: 'bleach', matchSource: 'exact-title' }
  );

  // Movies & spin-offs must NOT falsely match main series
  assert.equal(
    resolveAflSlug({
      seriesId: 'G69V1WKEY',
      seriesTitle: 'Naruto Shippuden the Movie: The Will of Fire',
      mappings,
      indexShows: seedIndex.shows,
      manualOverrides: {},
    }),
    null
  );
  assert.equal(
    resolveAflSlug({
      seriesId: 'GR9PV4ED6',
      seriesTitle: 'NARUTO Spin-Off: Rock Lee & His Ninja Pals',
      mappings,
      indexShows: seedIndex.shows,
      manualOverrides: {},
    }),
    null
  );
});

test('resolveAbsoluteEpisode handles per-season S2 E1 resets with title & air-date verification', () => {
  const orderedSeasons = [
    {
      id: 'S1',
      seasonNumber: 1,
      title: 'Season 1',
      episodes: Array.from({ length: 13 }, (_, i) => ({
        id: `S1E${i + 1}`,
        episodeNumber: i + 1,
        seasonId: 'S1',
        title: `Episode ${i + 1}`,
      })),
    },
    {
      id: 'S2',
      seasonNumber: 2,
      title: 'Season 2',
      episodes: [
        { id: 'S2E1', episodeNumber: 1, seasonId: 'S2', title: "That's the Idea, Ochaco", aired: '2017-04-01' },
        { id: 'S2E2', episodeNumber: 2, seasonId: 'S2', title: 'Roaring Sports Festival', aired: '2017-04-08' },
      ],
    },
  ];

  const showDetails = {
    episodes: [
      { ep: 14, type: 'filler', title: "That's the Idea, Ochaco", aired: '2017-04-01' },
      { ep: 15, type: 'manga_canon', title: 'Roaring Sports Festival', aired: '2017-04-08' },
    ],
  };

  // S2 E1 -> Abs Ep 14 (verified by air date + title)
  const res1 = resolveAbsoluteEpisode({
    currentMeta: orderedSeasons[1].episodes[0],
    orderedSeasons,
    showDetails,
  });
  assert.equal(res1.epNum, 14);
  assert.equal(res1.verified, true);

  // Shifted by +1 special (Crunchyroll calls it S2 E2, but its air date & title match AFL Ep 14!)
  const shifted = resolveAbsoluteEpisode({
    currentMeta: { id: 'S2E2_SHIFTED', episodeNumber: 2, seasonId: 'S2', title: "That's the Idea, Ochaco", aired: '2017-04-01' },
    orderedSeasons,
    showDetails,
  });
  assert.equal(shifted.epNum, 14);
  assert.equal(shifted.verified, true);
  assert.equal(shifted.reason, 'fingerprinted-by-airdate');

  // Unverifiable season reset (mismatched title & no air date) -> verified: false (refuses to blindly skip!)
  const unverified = resolveAbsoluteEpisode({
    currentMeta: { id: 'S2E1_WEIRD', episodeNumber: 1, seasonId: 'S2', title: 'Completely Unrelated Recap Title', aired: '' },
    orderedSeasons,
    showDetails,
  });
  assert.equal(unverified.verified, false);
});
