import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findTargetEpisodeInSeasons,
  resolveAbsoluteEpisode,
  resolveAflSlug,
} from '../src/core/episode-matcher.js';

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

test('resolveAflSlug preserves parenthetical alt-title matching, spin-off separation, and first-match tie-break order', () => {
  const customIndex = {
    'ace-attorney': { title: 'Ace Attorney (Gyakuten Saiban)' },
    'ace-attorney-dup': { title: 'Ace Attorney' },
    'naruto-movie': { title: 'Naruto: The Movie' },
    'naruto-main': { title: 'Naruto' },
    'rock-lee-spinoff': { title: 'Rock Lee & His Ninja Pals' },
    'empty-entry': { title: '' },
  };

  // Parenthetical alt title stripped match + first-match tie-break wins over later entry
  assert.deepEqual(
    resolveAflSlug({
      seriesId: 'GNEW1',
      seriesTitle: 'Ace Attorney',
      mappings: { series: {} },
      indexShows: customIndex,
      manualOverrides: {},
    }),
    { slug: 'ace-attorney', matchSource: 'exact-title' }
  );

  // Full title with parenthetical also matches
  assert.deepEqual(
    resolveAflSlug({
      seriesId: 'GNEW2',
      seriesTitle: 'Ace Attorney (Gyakuten Saiban)',
      mappings: { series: {} },
      indexShows: customIndex,
      manualOverrides: {},
    }),
    { slug: 'ace-attorney', matchSource: 'exact-title' }
  );

  // Spin-off query matches spin-off entry, not main entry; main query matches main entry
  assert.deepEqual(
    resolveAflSlug({
      seriesId: 'GNEW3',
      seriesTitle: 'Naruto: The Movie',
      mappings: { series: {} },
      indexShows: customIndex,
      manualOverrides: {},
    }),
    { slug: 'naruto-movie', matchSource: 'exact-title' }
  );
  assert.deepEqual(
    resolveAflSlug({
      seriesId: 'GNEW4',
      seriesTitle: 'Naruto',
      mappings: { series: {} },
      indexShows: customIndex,
      manualOverrides: {},
    }),
    { slug: 'naruto-main', matchSource: 'exact-title' }
  );

  // Slug containing spinoff keyword ("rock-lee") is guarded against non-spinoff query
  assert.deepEqual(
    resolveAflSlug({
      seriesId: 'GNEW5',
      seriesTitle: 'Rock Lee & His Ninja Pals',
      mappings: { series: {} },
      indexShows: customIndex,
      manualOverrides: {},
    }),
    { slug: 'rock-lee-spinoff', matchSource: 'exact-title' }
  );

  // Unmapped show returns null (also exercises memoized cache hit path)
  assert.equal(
    resolveAflSlug({
      seriesId: 'GNEW6',
      seriesTitle: 'Nonexistent Anime Title',
      mappings: { series: {} },
      indexShows: customIndex,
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

  // Shifted by title-only fingerprint (no air date!)
  const shiftedTitleOnly = resolveAbsoluteEpisode({
    currentMeta: { id: 'S2E2_TITLE', episodeNumber: 2, seasonId: 'S2', title: "That's the Idea, Ochaco", aired: '' },
    orderedSeasons,
    showDetails,
  });
  assert.equal(shiftedTitleOnly.epNum, 14);
  assert.equal(shiftedTitleOnly.verified, true);
  assert.equal(shiftedTitleOnly.reason, 'fingerprinted-by-title');

  // Unverifiable season reset (mismatched title & no air date) -> verified: false (refuses to blindly skip!)
  const unverified = resolveAbsoluteEpisode({
    currentMeta: { id: 'S2E1_WEIRD', episodeNumber: 1, seasonId: 'S2', title: 'Completely Unrelated Recap Title', aired: '' },
    orderedSeasons,
    showDetails,
  });
  assert.equal(unverified.verified, false);
  assert.equal(unverified.epNum, 14);
  assert.equal(unverified.reason, 'season-reset-unverified');
});

test('resolveAbsoluteEpisode ignores movie/OVA seasons and handles continuous & localized fallback', () => {
  const orderedSeasons = [
    {
      id: 'S1',
      seasonNumber: 1,
      title: 'Season 1',
      episodes: Array.from({ length: 12 }, (_, i) => ({
        id: `S1E${i + 1}`,
        episodeNumber: i + 1,
        seasonId: 'S1',
        title: `Episode ${i + 1}`,
        aired: `2020-01-${String(i + 1).padStart(2, '0')}`,
      })),
    },
    {
      id: 'MOV1',
      seasonNumber: 2,
      title: 'The Movie: Heroes Rising',
      episodes: [
        { id: 'MOV_E1', episodeNumber: 1, seasonId: 'MOV1', title: 'Movie Part 1', aired: '2020-02-01' },
        { id: 'MOV_E2', episodeNumber: 2, seasonId: 'MOV1', title: 'Movie Part 2', aired: '2020-02-02' },
      ],
    },
    {
      id: 'OVA1',
      seasonNumber: 3,
      title: 'Special OVA Collection',
      episodes: [{ id: 'OVA_E1', episodeNumber: 1, seasonId: 'OVA1', title: 'OVA 1', aired: '2020-02-10' }],
    },
    {
      id: 'S2',
      seasonNumber: 4,
      title: 'Season 2',
      episodes: [
        { id: 'S2E1', episodeNumber: 1, seasonId: 'S2', title: 'New Beginning', aired: '2020-04-01' },
        { id: 'S2E2', episodeNumber: 2, seasonId: 'S2', title: 'Rising Storm', aired: '2020-04-08' },
      ],
    },
  ];

  const showDetails = {
    episodes: [
      ...Array.from({ length: 12 }, (_, i) => ({
        ep: i + 1,
        type: 'manga_canon',
        title: `Episode ${i + 1}`,
        aired: `2020-01-${String(i + 1).padStart(2, '0')}`,
      })),
      { ep: 13, type: 'filler', title: 'New Beginning', aired: '2020-04-01' },
      { ep: 14, type: 'manga_canon', title: 'Rising Storm', aired: '2020-04-08' },
    ],
  };

  // Movie & OVA seasons are excluded from prior count -> S2 E1 is Abs Ep 13 (not 16)
  const s2e1 = resolveAbsoluteEpisode({
    currentMeta: orderedSeasons[3].episodes[0],
    orderedSeasons,
    showDetails,
  });
  assert.equal(s2e1.epNum, 13);
  assert.equal(s2e1.verified, true);
  assert.equal(s2e1.reason, 'verified-by-airdate');

  // Localized continuous Season 1 episode with no date falls back safely to continuous numbering
  const localizedS1 = resolveAbsoluteEpisode({
    currentMeta: { id: 'S1E5_JP', episodeNumber: 5, seasonId: 'S1', title: '第5話 ローカライズ', aired: '' },
    orderedSeasons,
    showDetails,
  });
  assert.equal(localizedS1.epNum, 5);
  assert.equal(localizedS1.verified, true);
  assert.equal(localizedS1.reason, 'continuous-fallback');
});

test('findTargetEpisodeInSeasons handles continuous, reset, shifted-special, movie/OVA, localized, and duplicate-number seasons', () => {
  // 1. Multi-season continuous show (e.g. Naruto Shippuden / continuous One Piece)
  const continuousSeasons = [
    {
      id: 'C_S1',
      seasonNumber: 1,
      title: 'Season 1',
      episodes: Array.from({ length: 52 }, (_, i) => ({
        id: `C1_${i + 1}`,
        episodeNumber: i + 1,
        seasonId: 'C_S1',
        title: `Continuous Ep ${i + 1}`,
        aired: '',
      })),
    },
    {
      id: 'C_S2',
      seasonNumber: 2,
      title: 'Season 2',
      episodes: Array.from({ length: 50 }, (_, i) => ({
        id: `C2_${53 + i}`,
        episodeNumber: 53 + i,
        seasonId: 'C_S2',
        title: `Continuous Ep ${53 + i}`,
        aired: '',
      })),
    },
  ];
  const continuousDetails = {
    episodes: Array.from({ length: 102 }, (_, i) => ({
      ep: i + 1,
      type: 'manga_canon',
      title: `Continuous Ep ${i + 1}`,
      aired: '',
    })),
  };

  assert.equal(
    findTargetEpisodeInSeasons({
      orderedSeasons: continuousSeasons,
      targetAbsoluteEp: 75,
      showDetails: continuousDetails,
    })?.id,
    'C2_75'
  );
  // Cached repeat lookup returns identical result
  assert.equal(
    findTargetEpisodeInSeasons({
      orderedSeasons: continuousSeasons,
      targetAbsoluteEp: 75,
      showDetails: continuousDetails,
    })?.id,
    'C2_75'
  );
  // Works without showDetails
  assert.equal(
    findTargetEpisodeInSeasons({
      orderedSeasons: continuousSeasons,
      targetAbsoluteEp: 53,
      showDetails: null,
    })?.id,
    'C2_53'
  );

  // 2. Reset-numbered multi-season show with Movie/OVA season + duplicate episodeNumber (Ep 1 in every season!)
  const resetSeasons = [
    {
      id: 'R_S1',
      seasonNumber: 1,
      title: 'Season 1',
      episodes: Array.from({ length: 24 }, (_, i) => ({
        id: `R1_E${i + 1}`,
        episodeNumber: i + 1,
        seasonId: 'R_S1',
        title: `Alpha Story ${i + 1}`,
        aired: `2021-01-${String(i + 1).padStart(2, '0')}`,
      })),
    },
    {
      id: 'R_MOV',
      seasonNumber: 2,
      title: 'Spin-Off Film',
      episodes: [{ id: 'R_MOV_E1', episodeNumber: 1, seasonId: 'R_MOV', title: 'Movie Special', aired: '2021-02-01' }],
    },
    {
      id: 'R_S2',
      seasonNumber: 3,
      title: 'Season 2',
      episodes: Array.from({ length: 24 }, (_, i) => ({
        id: `R2_E${i + 1}`,
        episodeNumber: i + 1,
        seasonId: 'R_S2',
        title: `Beta Story ${25 + i}`,
        aired: `2021-03-${String(i + 1).padStart(2, '0')}`,
      })),
    },
    {
      id: 'R_S3',
      seasonNumber: 4,
      title: 'Season 3',
      episodes: Array.from({ length: 12 }, (_, i) => ({
        id: `R3_E${i + 1}`,
        episodeNumber: i + 1,
        seasonId: 'R_S3',
        title: `Gamma Story ${49 + i}`,
        aired: `2021-05-${String(i + 1).padStart(2, '0')}`,
      })),
    },
  ];
  const resetDetails = {
    episodes: [
      ...Array.from({ length: 24 }, (_, i) => ({
        ep: i + 1,
        type: 'manga_canon',
        title: `Alpha Story ${i + 1}`,
        aired: `2021-01-${String(i + 1).padStart(2, '0')}`,
      })),
      ...Array.from({ length: 24 }, (_, i) => ({
        ep: 25 + i,
        type: 'manga_canon',
        title: `Beta Story ${25 + i}`,
        aired: `2021-03-${String(i + 1).padStart(2, '0')}`,
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        ep: 49 + i,
        type: 'manga_canon',
        title: `Gamma Story ${49 + i}`,
        aired: `2021-05-${String(i + 1).padStart(2, '0')}`,
      })),
    ],
  };

  // Episode 1 exists in S1, Movie, S2, S3 -> must resolve S1 E1!
  assert.equal(
    findTargetEpisodeInSeasons({ orderedSeasons: resetSeasons, targetAbsoluteEp: 1, showDetails: resetDetails })?.id,
    'R1_E1'
  );
  // Target Ep 25 -> S2 E1 (ignoring Movie season!)
  assert.equal(
    findTargetEpisodeInSeasons({ orderedSeasons: resetSeasons, targetAbsoluteEp: 25, showDetails: resetDetails })?.id,
    'R2_E1'
  );
  // Target Ep 55 -> S3 E7
  assert.equal(
    findTargetEpisodeInSeasons({ orderedSeasons: resetSeasons, targetAbsoluteEp: 55, showDetails: resetDetails })?.id,
    'R3_E7'
  );
  // Nonexistent target -> null
  assert.equal(
    findTargetEpisodeInSeasons({ orderedSeasons: resetSeasons, targetAbsoluteEp: 999, showDetails: resetDetails }),
    null
  );
  assert.equal(
    findTargetEpisodeInSeasons({ orderedSeasons: resetSeasons, targetAbsoluteEp: 0, showDetails: resetDetails }),
    null
  );

  // 3. Shifted-special show (S2 has an extra recap episode shifting S2 E2 -> AFL Ep 14, S2 E3 -> AFL Ep 15)
  const shiftedSeasons = [
    {
      id: 'SH_S1',
      seasonNumber: 1,
      title: 'Season 1',
      episodes: Array.from({ length: 13 }, (_, i) => ({
        id: `SH1_E${i + 1}`,
        episodeNumber: i + 1,
        seasonId: 'SH_S1',
        title: `First Arc ${i + 1}`,
        aired: `2016-04-${String(i + 1).padStart(2, '0')}`,
      })),
    },
    {
      id: 'SH_S2',
      seasonNumber: 2,
      title: 'Season 2',
      episodes: [
        { id: 'SH2_E1_RECAP', episodeNumber: 1, seasonId: 'SH_S2', title: 'Hero Notebook Recap', aired: '2017-03-25' },
        { id: 'SH2_E2_OCHACO', episodeNumber: 2, seasonId: 'SH_S2', title: "That's the Idea, Ochaco", aired: '2017-04-01' },
        { id: 'SH2_E3_FESTIVAL', episodeNumber: 3, seasonId: 'SH_S2', title: 'Roaring Sports Festival', aired: '' },
      ],
    },
  ];
  const shiftedDetails = {
    episodes: [
      ...Array.from({ length: 13 }, (_, i) => ({
        ep: i + 1,
        type: 'manga_canon',
        title: `First Arc ${i + 1}`,
        aired: `2016-04-${String(i + 1).padStart(2, '0')}`,
      })),
      { ep: 14, type: 'filler', title: "That's the Idea, Ochaco", aired: '2017-04-01' },
      { ep: 15, type: 'manga_canon', title: 'Roaring Sports Festival', aired: '2017-04-08' },
    ],
  };

  // Target Ep 15: S2 E2 (candidateEp 15) fingerprints to Ep 14, so Tier 3 must find S2 E3 via title token!
  assert.equal(
    findTargetEpisodeInSeasons({
      orderedSeasons: shiftedSeasons,
      targetAbsoluteEp: 15,
      showDetails: shiftedDetails,
    })?.id,
    'SH2_E3_FESTIVAL'
  );

  // 4. Localized / unmatched titles with missing air dates on reset seasons
  const localizedResetSeasons = [
    {
      id: 'L_S1',
      seasonNumber: 1,
      title: 'Season 1',
      episodes: Array.from({ length: 10 }, (_, i) => ({
        id: `L1_E${i + 1}`,
        episodeNumber: i + 1,
        seasonId: 'L_S1',
        title: `エピソード ${i + 1}`,
        aired: '',
      })),
    },
    {
      id: 'L_S2',
      seasonNumber: 2,
      title: 'Season 2',
      episodes: Array.from({ length: 10 }, (_, i) => ({
        id: `L2_E${i + 1}`,
        episodeNumber: i + 1,
        seasonId: 'L_S2',
        title: `第2期 エピソード ${i + 1}`,
        aired: '',
      })),
    },
  ];
  const localizedDetails = {
    episodes: Array.from({ length: 20 }, (_, i) => ({
      ep: i + 1,
      type: 'manga_canon',
      title: `English Title ${i + 1}`,
      aired: `2022-01-${String(i + 1).padStart(2, '0')}`,
    })),
  };

  assert.equal(
    findTargetEpisodeInSeasons({
      orderedSeasons: localizedResetSeasons,
      targetAbsoluteEp: 16,
      showDetails: localizedDetails,
    })?.id,
    'L2_E6'
  );
});

