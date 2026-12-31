import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SETTINGS,
  EPISODE_TYPE,
  WATCH_MODES,
  classifyEpisode,
  computeSkipBlock,
  expandRangesToSet,
  isSeriesAutoSkipEnabled,
  shouldSkipType,
} from '../src/core/filler-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const seedIndex = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'index.json'), 'utf8'));

test('seed data has exact verified Naruto (90) and Shippuden (203) pure filler counts', () => {
  const narutoSet = expandRangesToSet(seedIndex.shows.naruto.fillerRanges);
  const shippudenSet = expandRangesToSet(seedIndex.shows['naruto-shippuden'].fillerRanges);

  assert.equal(narutoSet.size, 90);
  assert.equal(shippudenSet.size, 203);

  // Mixed canon episodes must NEVER be in pure filler set
  for (const ep of [1, 7, 14, 98, 100, 141, 142, 220]) {
    assert.equal(narutoSet.has(ep), false, `Naruto Ep ${ep} should be kept`);
  }
  for (const ep of [1, 19, 28, 56, 113, 451, 460, 461, 469, 484, 500]) {
    assert.equal(shippudenSet.has(ep), false, `Shippuden Ep ${ep} should be kept`);
  }
});

test('computeSkipBlock jumps entire Naruto 143-219 block straight to Ep 220', () => {
  const naruto = seedIndex.shows.naruto;
  assert.deepEqual(computeSkipBlock(naruto, null, 143, WATCH_MODES.PURE_FILLER), {
    start: 143,
    end: 219,
    nextWatchableEp: 220,
  });
  assert.equal(computeSkipBlock(naruto, null, 142, WATCH_MODES.PURE_FILLER), null);
  assert.equal(computeSkipBlock(naruto, null, 220, WATCH_MODES.PURE_FILLER), null);
});

test('watch modes respect Pure Filler vs Pure Filler + Anime Canon', () => {
  const shippuden = seedIndex.shows['naruto-shippuden'];
  const ep28 = classifyEpisode(shippuden, null, 28);
  assert.equal(ep28.type, EPISODE_TYPE.ANIME_CANON);

  assert.equal(shouldSkipType(ep28.type, WATCH_MODES.PURE_FILLER), false);
  assert.equal(shouldSkipType(ep28.type, WATCH_MODES.PURE_AND_ANIME_CANON), true);

  assert.equal(computeSkipBlock(shippuden, null, 28, WATCH_MODES.PURE_FILLER), null);
  assert.deepEqual(computeSkipBlock(shippuden, null, 28, WATCH_MODES.PURE_AND_ANIME_CANON), {
    start: 28,
    end: 28,
    nextWatchableEp: 29,
  });
});

test('per-show auto-skip toggle works independently of global toggle', () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    enabled: true,
    disabledSeries: { GYQ4MKDZ6: true }, // Gintama paused
  };
  assert.equal(isSeriesAutoSkipEnabled(settings, 'GY9PJ5KWR'), true);
  assert.equal(isSeriesAutoSkipEnabled(settings, 'GYQ4MKDZ6'), false);
  assert.equal(isSeriesAutoSkipEnabled({ ...settings, enabled: false }, 'GY9PJ5KWR'), false);
});
