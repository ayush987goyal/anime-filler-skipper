import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CATEGORY,
  compressRanges,
  expandRanges,
  expandRangesDetailed,
  normaliseCategory,
  parseShowIndex,
  parseShowPage,
} from '../scraper/parse-afl.js';
import { checkRegression } from '../scraper/check-regression.js';

test('normaliseCategory handles all AFL class & label variants', () => {
  assert.equal(normaliseCategory('manga_canon odd'), CATEGORY.MANGA_CANON);
  assert.equal(normaliseCategory('Manga Canon'), CATEGORY.MANGA_CANON);
  assert.equal(normaliseCategory('mixed_canon/filler even'), CATEGORY.MIXED);
  assert.equal(normaliseCategory('Mixed Canon/Filler'), CATEGORY.MIXED);
  assert.equal(normaliseCategory('anime_canon odd'), CATEGORY.ANIME_CANON);
  assert.equal(normaliseCategory('Anime Canon'), CATEGORY.ANIME_CANON);
  assert.equal(normaliseCategory('filler even'), CATEGORY.FILLER);
  assert.equal(normaliseCategory('Filler'), CATEGORY.FILLER);
  assert.equal(normaliseCategory('unknown_class'), null);
});

test('expandRanges & compressRanges round-trip cleanly', () => {
  const expanded = expandRanges('26, 97, 101-106, 136–140, 143 to 145');
  assert.deepEqual(expanded, [26, 97, 101, 102, 103, 104, 105, 106, 136, 137, 138, 139, 140, 143, 144, 145]);
  assert.deepEqual(compressRanges(expanded), [
    [26, 26],
    [97, 97],
    [101, 106],
    [136, 140],
    [143, 145],
  ]);

  const detailed = expandRangesDetailed('1, bogus, 3-4');
  assert.deepEqual(detailed.numbers, [1, 3, 4]);
  assert.deepEqual(detailed.skipped, ['bogus']);
});

test('parseShowIndex extracts slugs and decoded titles', () => {
  const html = `
    <div id="ShowList">
      <div class="Group">
        <ul>
          <li><a href="/shows/naruto">Naruto</a></li>
          <li><a href="/shows/naruto-shippuden">Naruto Shippuden</a></li>
          <li><a href="/shows/naruto/26">Episode Link Should Be Ignored</a></li>
          <li><a href="/shows/one-piece">One Piece &amp; Crew</a></li>
        </ul>
      </div>
    </div>
  `;
  const shows = parseShowIndex(html);
  assert.deepEqual(shows, [
    { slug: 'naruto', title: 'Naruto' },
    { slug: 'naruto-shippuden', title: 'Naruto Shippuden' },
    { slug: 'one-piece', title: 'One Piece & Crew' },
  ]);
});

test('parseShowPage keeps all 4 categories, titles, air dates, and detects agreement', () => {
  const html = `
    <h1>Naruto Filler List</h1>
    <div id="Condensed">
      <div class="manga_canon"><span class="Label">Manga Canon Episodes:</span><span class="Episodes">1, 2</span></div>
      <div class="mixed_canon/filler"><span class="Label">Mixed Canon/Filler Episodes:</span><span class="Episodes">7, 141-142</span></div>
      <div class="anime_canon"><span class="Label">Anime Canon Episodes:</span><span class="Episodes">28</span></div>
      <div class="filler"><span class="Label">Filler Episodes:</span><span class="Episodes">26, 101-102</span></div>
    </div>
    <table class="EpisodeList">
      <tr class="manga_canon odd"><td class="Number">1</td><td class="Title"><a href="/shows/naruto/1">Enter: Naruto Uzumaki!</a></td><td class="Type"><span>Manga Canon</span></td><td class="Date">2002-10-03</td></tr>
      <tr class="manga_canon even"><td class="Number">2</td><td class="Title">My Name is Konohamaru!</td><td class="Type"><span>Manga Canon</span></td><td class="Date">2002-10-10</td></tr>
      <tr class="mixed_canon/filler odd"><td class="Number">7</td><td class="Title">The Assassin of the Mist!</td><td class="Type"><span>Mixed Canon/Filler</span></td><td class="Date">2002-11-14</td></tr>
      <tr class="filler even"><td class="Number">26</td><td class="Title">Special Report: Live from the Forest of Death!</td><td class="Type"><span>Filler</span></td><td class="Date">2003-04-02</td></tr>
      <tr class="anime_canon odd"><td class="Number">28</td><td class="Title">Beasts! Alive Again!</td><td class="Type"><span>Anime Canon</span></td><td class="Date">2007-09-13</td></tr>
      <tr class="filler even"><td class="Number">101-102</td><td class="Title">Kakashi&#39;s True Face &amp; Land of Tea</td><td class="Type"><span>Filler</span></td><td class="Date">2004-09-15</td></tr>
      <tr class="mixed_canon/filler odd"><td class="Number">141</td><td class="Title">Sakura&#39;s Determination</td><td class="Type"><span>Mixed Canon/Filler</span></td><td class="Date">2005-06-29</td></tr>
      <tr class="mixed_canon/filler even"><td class="Number">142</td><td class="Title">The Three Villains</td><td class="Type"><span>Mixed Canon/Filler</span></td><td class="Date">2005-07-06</td></tr>
    </table>
  `;

  const parsed = parseShowPage(html, 'naruto');
  assert.equal(parsed.title, 'Naruto');
  assert.equal(parsed.disagreement, null);
  assert.deepEqual(parsed.fillerNumbers, [26, 101, 102]);
  assert.deepEqual(parsed.fillerRanges, [
    [26, 26],
    [101, 102],
  ]);
  assert.deepEqual(parsed.animeCanonRanges, [[28, 28]]);
  assert.equal(parsed.episodeCount, 142);

  const ep101 = parsed.episodes.find((e) => e.ep === 101);
  assert.equal(ep101.title, "Kakashi's True Face & Land of Tea");
  assert.equal(ep101.type, CATEGORY.FILLER);
  assert.equal(ep101.aired, '2004-09-15');
});

test('checkRegression accepts healthy refresh and blocks truncated scrapes', () => {
  const healthy = {
    shows: {
      naruto: { episodeCount: 220, fillerCount: 90 },
      'naruto-shippuden': { episodeCount: 500, fillerCount: 203 },
    },
  };
  assert.deepEqual(checkRegression(healthy, healthy), []);

  const broken = {
    shows: {
      naruto: { episodeCount: 220, fillerCount: 5 },
    },
  };
  const errs = checkRegression(healthy, broken);
  assert.ok(errs.length >= 2);
});
