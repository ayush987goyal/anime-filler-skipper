import test from 'node:test';
import assert from 'node:assert/strict';
import { createCrunchyrollController } from '../src/adapters/crunchyroll/adapter.js';
import { SESSION_SEASONS_KEY } from '../src/core/storage.js';
import { removeToast } from '../src/ui/toast.js';

function createMockEnv(initialPath = '/watch/EP144/wanderer') {
  const sessionMap = new Map();
  const listeners = new Map();
  const replacedUrls = [];
  const assignedUrls = [];
  const elementsById = new Map();
  const videos = [{ paused: false, pauseCount: 0, pause() { this.paused = true; this.pauseCount++; } }];

  const makeEl = (tag) => {
    const attrs = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      title: '',
      style: {},
      children: [],
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) || null; },
      appendChild(child) {
        this.children.push(child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      },
      remove() {
        if (this.id) elementsById.delete(this.id);
      },
      addEventListener() {},
      removeEventListener() {},
      click() {},
    };
    return el;
  };

  const origin = 'https://www.crunchyroll.com';
  const locationObj = {
    origin,
    pathname: initialPath,
    get href() { return `${origin}${this.pathname}`; },
    replace(url) {
      replacedUrls.push(url);
      this.pathname = url.startsWith('http') ? new URL(url).pathname : url;
    },
    assign(url) {
      assignedUrls.push(url);
      this.pathname = url.startsWith('http') ? new URL(url).pathname : url;
    },
  };

  const win = {
    location: locationObj,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    postMessage() {},
    dispatchMessage(data) {
      for (const fn of listeners.get('message') || []) {
        fn({ origin, data });
      }
    },
  };

  const body = makeEl('body');
  const doc = {
    readyState: 'complete',
    title: '',
    body,
    documentElement: makeEl('html'),
    fullscreenElement: null,
    getElementById(id) { return elementsById.get(id) || null; },
    createElement(tag) { return makeEl(tag); },
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === 'video') return videos;
      return [];
    },
    addEventListener() {},
  };

  const sessionStorageObj = {
    getItem(k) { return sessionMap.has(k) ? sessionMap.get(k) : null; },
    setItem(k, v) { sessionMap.set(k, String(v)); },
    removeItem(k) { sessionMap.delete(k); },
    clear() { sessionMap.clear(); },
  };

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    sessionStorage: globalThis.sessionStorage,
    fetch: globalThis.fetch,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.sessionStorage = sessionStorageObj;
  globalThis.requestAnimationFrame = (cb) => cb();

  const restore = () => {
    try {
      removeToast();
    } catch (_) {}
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.fetch = prev.fetch;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
  };

  return {
    win,
    doc,
    locationObj,
    sessionStorageObj,
    sessionMap,
    replacedUrls,
    assignedUrls,
    videos,
    setFetch(fn) { globalThis.fetch = fn; },
    restore,
  };
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    async get(k, fb = null) { return map.has(k) ? map.get(k) : fb; },
    async set(k, v) { map.set(k, v); },
    async remove(k) { map.delete(k); },
  };
}

/**
 * Build a 17-season Naruto Shippuden-like fixture:
 *   S1..S17, 25 eps each (Ep 1..425), with S7 holding Ep 141..165.
 *   Ep 144..151 are pure filler; Ep 152 is manga_canon (intra-season S7).
 *   For cross-season testing, optionally mark Ep 144..175 as filler so nextWatchableEp is Ep 176 (S8).
 */
function build17SeasonFixture({ crossSeason = false } = {}) {
  const seriesId = 'GYQ4MW246';
  const seasons = [];
  const episodesBySeason = new Map();
  const episodesById = new Map();
  const aflEpisodes = [];

  for (let s = 1; s <= 17; s++) {
    const seasonId = `S${s}_SHIPPUDEN`;
    seasons.push({
      id: seasonId,
      season_number: s,
      title: `Naruto Shippuden Season ${s}`,
      audio_locale: 'ja-JP',
    });

    const eps = [];
    const startEp = (s - 1) * 25 + 1;
    // Wait: S6 is 126..150, S7 is 151..175, or let's make S7 141..165 so Ep 144 & 152 are in S7!
    // Even simpler: 17 seasons of 20 eps each starting at 1 -> S8 is 141..160 (Ep 144 & 152 both in S8, Ep 176 in S9!)
    for (let j = 0; j < 20; j++) {
      const epNum = (s - 1) * 20 + j + 1;
      const id = `EP${epNum}`;
      const aired = new Date(Date.UTC(2007, 1, 15) + epNum * 7 * 86400000).toISOString().slice(0, 10);
      const title = `Shippuden Episode ${epNum} Unique Title`;
      const raw = {
        id,
        type: 'episode',
        title,
        slug_title: `shippuden-ep-${epNum}`,
        episode_metadata: {
          id,
          series_id: seriesId,
          series_title: 'Naruto Shippuden',
          season_id: seasonId,
          season_title: `Naruto Shippuden Season ${s}`,
          season_number: s,
          audio_locale: 'ja-JP',
          episode_number: epNum,
          episode_air_date: aired,
        },
      };
      eps.push(raw);
      episodesById.set(id, raw);

      const isFiller = crossSeason
        ? epNum >= 144 && epNum <= 175
        : epNum >= 144 && epNum <= 151;
      aflEpisodes.push({
        ep: epNum,
        type: isFiller ? 'filler' : 'manga_canon',
        title,
        aired,
      });
    }
    episodesBySeason.set(seasonId, eps);
  }

  const indexData = {
    shows: {
      'naruto-shippuden': {
        title: 'Naruto Shippuden',
        episodeCount: aflEpisodes.length,
        fillerRanges: crossSeason ? [[144, 175]] : [[144, 151]],
        animeCanonRanges: [],
      },
    },
  };
  const mappings = {
    series: {
      [seriesId]: { slug: 'naruto-shippuden', title: 'Naruto Shippuden' },
    },
  };
  const showDetails = {
    slug: 'naruto-shippuden',
    title: 'Naruto Shippuden',
    episodeCount: aflEpisodes.length,
    episodes: aflEpisodes,
  };

  return { seriesId, seasons, episodesBySeason, episodesById, indexData, mappings, showDetails };
}

function makeMockFetchFromFixture(fixture, { delayMs = 0, onRequest = null, blackholePaths = null } = {}) {
  let inFlight = 0;
  let maxConcurrency = 0;
  const requests = [];

  const mockFetch = (url, opts = {}) => {
    const u = new URL(url);
    const pathname = u.pathname;
    requests.push(pathname);
    if (onRequest) onRequest(pathname, opts);

    if (blackholePaths && blackholePaths(pathname)) {
      return new Promise((_, reject) => {
        if (opts.signal?.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        opts.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    }

    inFlight++;
    if (inFlight > maxConcurrency) maxConcurrency = inFlight;

    return new Promise((resolve, reject) => {
      const done = () => {
        inFlight--;
        if (opts.signal?.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        if (pathname.startsWith('/content/v2/cms/objects/')) {
          const epId = decodeURIComponent(pathname.split('/').pop());
          const ep = fixture.episodesById.get(epId);
          resolve({
            ok: Boolean(ep),
            status: ep ? 200 : 404,
            json: async () => ({ data: ep ? [ep] : [] }),
          });
          return;
        }
        if (pathname === `/content/v2/cms/series/${fixture.seriesId}/seasons`) {
          resolve({
            ok: true,
            status: 200,
            json: async () => ({ data: fixture.seasons }),
          });
          return;
        }
        const m = pathname.match(/^\/content\/v2\/cms\/seasons\/([^/]+)\/episodes$/);
        if (m) {
          const sid = decodeURIComponent(m[1]);
          const eps = fixture.episodesBySeason.get(sid);
          resolve({
            ok: Boolean(eps),
            status: eps ? 200 : 404,
            json: async () => ({ data: eps || [] }),
          });
          return;
        }
        resolve({ ok: false, status: 404, json: async () => ({}) });
      };

      if (delayMs <= 0) {
        queueMicrotask(done);
        return;
      }

      const timer = setTimeout(done, delayMs);
      opts.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          inFlight--;
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        },
        { once: true }
      );
    });
  };

  return { mockFetch, requests, getMaxConcurrency: () => maxConcurrency };
}

test('canon episode with verified title/air-date makes 0 season CMS fetches', async () => {
  const fixture = build17SeasonFixture();
  const env = createMockEnv('/watch/EP152/shippuden-ep-152');
  const { mockFetch, requests } = makeMockFetchFromFixture(fixture);
  env.setFetch(mockFetch);

  const controller = createCrunchyrollController({
    storage: createMemoryStorage(),
    dataClient: {
      getIndex: async () => fixture.indexData,
      getCrunchyrollMappings: async () => fixture.mappings,
      getShowDetails: async () => fixture.showDetails,
    },
  });

  try {
    controller.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    await controller.evaluate(true);

    const status = controller.getStatus();
    assert.equal(status.state, 'watching');
    assert.equal(status.absoluteEpisodeNumber, 152);
    assert.equal(status.episodeType, 'manga_canon');
    assert.equal(status.verified, true);

    const seasonReqs = requests.filter((p) => p.includes('/seasons'));
    assert.equal(seasonReqs.length, 0, `Expected 0 season CMS fetches for canon Ep 152, got: ${seasonReqs}`);
    assert.equal(env.replacedUrls.length, 0);
  } finally {
    controller.stop();
    env.restore();
  }
});

test('S2 E1 per-season reset verifies accurately and NEVER misclassifies as Ep 1', async () => {
  const seriesId = 'G6NQ5DWZ6';
  const s1Eps = Array.from({ length: 13 }, (_, i) => ({
    id: `S1E${i + 1}`,
    type: 'episode',
    title: `Season 1 Episode ${i + 1}`,
    slug_title: `s1-ep-${i + 1}`,
    episode_metadata: {
      id: `S1E${i + 1}`,
      series_id: seriesId,
      series_title: 'My Hero Academia',
      season_id: 'S1_MHA',
      season_number: 1,
      audio_locale: 'ja-JP',
      episode_number: i + 1,
      episode_air_date: `2016-04-${String(i + 1).padStart(2, '0')}`,
    },
  }));
  const s2Eps = [
    {
      id: 'S2E1UNMATCHED',
      type: 'episode',
      title: 'Localized Unknown Title',
      slug_title: 's2-ep-1-unmatched',
      episode_metadata: {
        id: 'S2E1UNMATCHED',
        series_id: seriesId,
        series_title: 'My Hero Academia',
        season_id: 'S2_MHA',
        season_number: 2,
        audio_locale: 'ja-JP',
        episode_number: 1,
        episode_air_date: '',
      },
    },
    {
      id: 'S2E1MATCHED',
      type: 'episode',
      title: "That's the Idea, Ochaco",
      slug_title: 'thats-the-idea-ochaco',
      episode_metadata: {
        id: 'S2E1MATCHED',
        series_id: seriesId,
        series_title: 'My Hero Academia',
        season_id: 'S2_MHA',
        season_number: 2,
        audio_locale: 'ja-JP',
        episode_number: 1,
        episode_air_date: '2017-04-01',
      },
    },
  ];

  const fixture = {
    seriesId,
    seasons: [
      { id: 'S1_MHA', season_number: 1, title: 'Season 1', audio_locale: 'ja-JP' },
      { id: 'S2_MHA', season_number: 2, title: 'Season 2', audio_locale: 'ja-JP' },
    ],
    episodesBySeason: new Map([
      ['S1_MHA', s1Eps],
      ['S2_MHA', s2Eps],
    ]),
    episodesById: new Map([...s1Eps, ...s2Eps].map((e) => [e.id, e])),
    indexData: {
      shows: {
        'my-hero-academia': { title: 'My Hero Academia', episodeCount: 25, fillerRanges: [[1, 1], [14, 14]] },
      },
    },
    mappings: { series: { [seriesId]: { slug: 'my-hero-academia' } } },
    showDetails: {
      slug: 'my-hero-academia',
      title: 'My Hero Academia',
      episodeCount: 25,
      episodes: [
        { ep: 1, type: 'filler', title: 'Izuku Midoriya: Origin', aired: '2016-04-03' },
        { ep: 14, type: 'filler', title: "That's the Idea, Ochaco", aired: '2017-04-01' },
        { ep: 15, type: 'manga_canon', title: 'Roaring Sports Festival', aired: '2017-04-08' },
      ],
    },
  };

  // Case A: S2 E1 with unmatched localized title & no airdate -> MUST load seasons, resolve Ep 14 (unverified), NEVER Ep 1!
  const env = createMockEnv('/watch/S2E1UNMATCHED/s2-ep-1-unmatched');
  const { mockFetch, requests } = makeMockFetchFromFixture(fixture);
  env.setFetch(mockFetch);

  const controller = createCrunchyrollController({
    storage: createMemoryStorage(),
    dataClient: {
      getIndex: async () => fixture.indexData,
      getCrunchyrollMappings: async () => fixture.mappings,
      getShowDetails: async () => fixture.showDetails,
    },
  });

  try {
    controller.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    await controller.evaluate(true);

    const status = controller.getStatus();
    assert.equal(status.absoluteEpisodeNumber, 14, 'S2 E1 must resolve to Ep 14, never Ep 1');
    assert.equal(status.verified, false, 'Unmatched S2 E1 must remain unverified and not blindly skip');
    assert.equal(status.verifyReason, 'season-reset-unverified');
    assert.equal(env.replacedUrls.length, 0);
    assert.ok(
      requests.some((p) => p.includes(`/series/${seriesId}/seasons`)),
      'Unverified S2 E1 must load seasons to compute season offset'
    );
  } finally {
    controller.stop();
    env.restore();
  }

  // Case B: S2 E1 with matching title/air-date -> fingerprints to Ep 14 immediately
  const env2 = createMockEnv('/watch/S2E1MATCHED/thats-the-idea-ochaco');
  const mock2 = makeMockFetchFromFixture(fixture);
  env2.setFetch(mock2.mockFetch);

  const controller2 = createCrunchyrollController({
    storage: createMemoryStorage({ afs_settings_v1: { enabled: false, showBadge: true } }),
    dataClient: {
      getIndex: async () => fixture.indexData,
      getCrunchyrollMappings: async () => fixture.mappings,
      getShowDetails: async () => fixture.showDetails,
    },
  });

  try {
    controller2.start();
    env2.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    await controller2.evaluate(true);

    const status2 = controller2.getStatus();
    assert.equal(status2.absoluteEpisodeNumber, 14);
    assert.equal(status2.verified, true);
    assert.equal(status2.verifyReason, 'fingerprinted-by-airdate');
    assert.equal(
      mock2.requests.filter((p) => p.includes('/seasons')).length,
      0,
      'Airdate-fingerprinted S2 E1 when not skipping should need 0 season fetches'
    );
  } finally {
    controller2.stop();
    env2.restore();
  }
});

test('intra-season 1-hop filler skip fetches only 1 season (currentSeasonId) and pre-pauses video', async () => {
  const fixture = build17SeasonFixture({ crossSeason: false });
  const env = createMockEnv('/watch/EP144/shippuden-ep-144');
  let videoPausedBeforeSeasonFetch = false;

  const { mockFetch, requests } = makeMockFetchFromFixture(fixture, {
    onRequest(pathname) {
      if (pathname.includes('/seasons/')) {
        videoPausedBeforeSeasonFetch = env.videos[0].paused;
      }
    },
  });
  env.setFetch(mockFetch);

  const controller = createCrunchyrollController({
    storage: createMemoryStorage(),
    dataClient: {
      getIndex: async () => fixture.indexData,
      getCrunchyrollMappings: async () => fixture.mappings,
      getShowDetails: async () => fixture.showDetails,
    },
  });

  try {
    controller.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    await controller.evaluate(true);

    assert.equal(env.replacedUrls.length, 1);
    assert.equal(env.replacedUrls[0], '/watch/EP152/shippuden-ep-152');
    assert.equal(videoPausedBeforeSeasonFetch, true, 'Video must be paused before fetching 1-hop season metadata');

    const seriesSeasonsReqs = requests.filter((p) => p.endsWith('/seasons'));
    const seasonEpReqs = requests.filter((p) => p.includes('/seasons/') && p.endsWith('/episodes'));
    assert.equal(seriesSeasonsReqs.length, 0, 'Intra-season skip must not fetch /series/.../seasons');
    assert.deepEqual(seasonEpReqs, ['/content/v2/cms/seasons/S8_SHIPPUDEN/episodes']);
  } finally {
    controller.stop();
    env.restore();
  }
});

test('cross-season 1-hop filler skip fetches seasons in parallel with bounded concurrency and skips duplicate current season', async () => {
  const fixture = build17SeasonFixture({ crossSeason: true });
  const env = createMockEnv('/watch/EP144/shippuden-ep-144');
  const { mockFetch, requests, getMaxConcurrency } = makeMockFetchFromFixture(fixture, { delayMs: 25 });
  env.setFetch(mockFetch);

  const controller = createCrunchyrollController({
    storage: createMemoryStorage(),
    seasonConcurrency: 6,
    dataClient: {
      getIndex: async () => fixture.indexData,
      getCrunchyrollMappings: async () => fixture.mappings,
      getShowDetails: async () => fixture.showDetails,
    },
  });

  try {
    controller.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    const t0 = performance.now();
    await controller.evaluate(true);
    const elapsedMs = performance.now() - t0;

    assert.equal(env.replacedUrls.length, 1);
    assert.equal(env.replacedUrls[0], '/watch/EP176/shippuden-ep-176');

    // Bounded concurrency: > 1 (actually parallel!) and <= 6
    const maxConc = getMaxConcurrency();
    assert.ok(maxConc >= 4 && maxConc <= 6, `Expected bounded concurrency 4..6, got ${maxConc}`);
    // Serial 17 seasons * 25ms would take >= 450ms; parallel concurrency 6 takes ~5 RTTs (~125-200ms)
    assert.ok(elapsedMs < 350, `Expected parallel cross-season skip < 350ms, got ${elapsedMs.toFixed(1)}ms`);

    // Current season S8_SHIPPUDEN should only be fetched ONCE (reused from seasonEpisodesCache in Step B!)
    const s8Reqs = requests.filter((p) => p === '/content/v2/cms/seasons/S8_SHIPPUDEN/episodes');
    assert.equal(s8Reqs.length, 1, 'Current season must not be fetched twice during cross-season fallback');
  } finally {
    controller.stop();
    env.restore();
  }
});

test('unmatched audioLocale with 40 dub seasons does not fetch all 40 dubs', async () => {
  const fixture = build17SeasonFixture({ crossSeason: true });
  // Add 35 extra dub seasons across 7 languages (5 seasons each)
  const extraLocales = ['en-US', 'es-419', 'fr-FR', 'de-DE', 'it-IT', 'ar-ME', 'ru-RU'];
  const allSeasons = [...fixture.seasons];
  for (const loc of extraLocales) {
    for (let s = 1; s <= 5; s++) {
      const sid = `DUB_${loc}_S${s}`;
      allSeasons.push({ id: sid, season_number: s, title: `Dub ${loc} S${s}`, audio_locale: loc });
      fixture.episodesBySeason.set(sid, []);
    }
  }
  fixture.seasons = allSeasons;
  // Simulate current episode reporting an unmatched audioLocale ('pt-BR'), while its seasonId belongs to ja-JP
  fixture.episodesById.get('EP144').episode_metadata.audio_locale = 'pt-BR';

  const env = createMockEnv('/watch/EP144/shippuden-ep-144');
  const { mockFetch, requests } = makeMockFetchFromFixture(fixture);
  env.setFetch(mockFetch);

  const controller = createCrunchyrollController({
    storage: createMemoryStorage(),
    dataClient: {
      getIndex: async () => fixture.indexData,
      getCrunchyrollMappings: async () => fixture.mappings,
      getShowDetails: async () => fixture.showDetails,
    },
  });

  try {
    controller.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    await controller.evaluate(true);

    const dubReqs = requests.filter((p) => p.includes('DUB_'));
    assert.equal(dubReqs.length, 0, `Should not fetch unrelated dub seasons, fetched: ${dubReqs.length}`);
    assert.equal(env.replacedUrls[0], '/watch/EP176/shippuden-ep-176');
  } finally {
    controller.stop();
    env.restore();
  }
});

test('sessionStorage cache survives document reload and avoids re-fetching seasons on destination page', async () => {
  const fixture = build17SeasonFixture({ crossSeason: true });
  const env = createMockEnv('/watch/EP144/shippuden-ep-144');
  const { mockFetch, requests } = makeMockFetchFromFixture(fixture);
  env.setFetch(mockFetch);

  const dataClient = {
    getIndex: async () => fixture.indexData,
    getCrunchyrollMappings: async () => fixture.mappings,
    getShowDetails: async () => fixture.showDetails,
  };

  // Leg 1: Cross-season jump loads 17 seasons & persists to sessionStorage
  const controller1 = createCrunchyrollController({ storage: createMemoryStorage(), dataClient });
  try {
    controller1.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    await controller1.evaluate(true);
    assert.equal(env.replacedUrls[0], '/watch/EP176/shippuden-ep-176');
    assert.ok(env.sessionStorageObj.getItem(SESSION_SEASONS_KEY), 'Seasons must be persisted in sessionStorage');
  } finally {
    controller1.stop();
  }

  // Simulate full document reload -> brand new controller instance (empty in-memory Maps), same sessionStorage!
  // Also make EP176 have no title/airdate so WITHOUT sessionStorage it would have to re-fetch all 17 seasons!
  const ep176 = fixture.episodesById.get('EP176');
  ep176.title = 'Localized Title No Match';
  ep176.episode_metadata.episode_air_date = '';

  const reqCountBeforeLeg2 = requests.length;
  env.locationObj.pathname = '/watch/EP176/shippuden-ep-176';
  const controller2 = createCrunchyrollController({ storage: createMemoryStorage(), dataClient });
  try {
    controller2.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    await controller2.evaluate(true);

    const leg2Requests = requests.slice(reqCountBeforeLeg2);
    const leg2SeasonReqs = leg2Requests.filter((p) => p.includes('/seasons'));
    assert.equal(leg2SeasonReqs.length, 0, `Leg 2 should hit sessionStorage with 0 season fetches, got: ${leg2SeasonReqs}`);
    assert.equal(controller2.getStatus().state, 'watching');
    assert.equal(controller2.getStatus().absoluteEpisodeNumber, 176);
  } finally {
    controller2.stop();
    env.restore();
  }
});

test('blackholed CMS request times out cleanly without deadlocking future navigations', async () => {
  const fixture = build17SeasonFixture();
  const env = createMockEnv('/watch/EP144/shippuden-ep-144');
  let blackholeActive = true;
  const { mockFetch } = makeMockFetchFromFixture(fixture, {
    blackholePaths: () => blackholeActive,
  });
  env.setFetch(mockFetch);

  const controller = createCrunchyrollController({
    storage: createMemoryStorage(),
    cmsTimeoutMs: 80,
    dataClient: {
      getIndex: async () => fixture.indexData,
      getCrunchyrollMappings: async () => fixture.mappings,
      getShowDetails: async () => fixture.showDetails,
    },
  });

  try {
    controller.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });

    const t0 = performance.now();
    await controller.evaluate(true);
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 400, `Blackholed CMS should time out quickly (~80ms), took ${elapsed.toFixed(1)}ms`);
    assert.equal(controller.getStatus().state, 'waiting-for-metadata');

    // Now CMS recovers and user navigates to canon EP152 -> must NOT be deadlocked!
    blackholeActive = false;
    env.locationObj.pathname = '/watch/EP152/shippuden-ep-152';
    await controller.evaluate(false);
    assert.equal(controller.getStatus().state, 'watching');
    assert.equal(controller.getStatus().absoluteEpisodeNumber, 152);
  } finally {
    controller.stop();
    env.restore();
  }
});

test('stale navigation race: navigating from slow filler EP144 to canon EP1 cancels EP144 and NEVER hijacks EP1', async () => {
  const fixture = build17SeasonFixture({ crossSeason: false });
  const env = createMockEnv('/watch/EP144/shippuden-ep-144');
  let abortedCount = 0;

  const { mockFetch } = makeMockFetchFromFixture(fixture, {
    delayMs: 120,
    onRequest(pathname, opts) {
      if (pathname.includes('/seasons/S8_SHIPPUDEN/episodes')) {
        opts.signal?.addEventListener('abort', () => { abortedCount++; }, { once: true });
      }
    },
  });
  env.setFetch(mockFetch);

  const controller = createCrunchyrollController({
    storage: createMemoryStorage(),
    dataClient: {
      getIndex: async () => fixture.indexData,
      getCrunchyrollMappings: async () => fixture.mappings,
      getShowDetails: async () => fixture.showDetails,
    },
  });

  try {
    controller.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    // Pre-ingest EP144 and EP1 so EP144 immediately enters slow season fetch, then user SPA-navigates to EP1
    env.win.dispatchMessage({
      source: 'afs-cr-main',
      type: 'cms',
      url: '/content/v2/cms/objects/EP144',
      data: { data: [fixture.episodesById.get('EP144')] },
    });
    env.win.dispatchMessage({
      source: 'afs-cr-main',
      type: 'cms',
      url: '/content/v2/cms/objects/EP1',
      data: { data: [fixture.episodesById.get('EP1')] },
    });

    // Start slow filler evaluation on EP144
    const p144 = controller.evaluate(true);
    // Let EP144 enter the slow season fetch
    await new Promise((r) => setTimeout(r, 30));

    // User SPA-navigates to canon EP1 while EP144 is still awaiting CMS!
    env.locationObj.pathname = '/watch/EP1/shippuden-ep-1';
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'route', href: env.locationObj.href });
    const p1 = controller.evaluate(false);

    await Promise.all([p144, p1]);
    // Wait past the original slow delay to confirm EP144 never fires late
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(env.replacedUrls.length, 0, `Stale EP144 must NEVER hijack EP1, replaced: ${env.replacedUrls}`);
    assert.equal(env.locationObj.pathname, '/watch/EP1/shippuden-ep-1');
    assert.equal(controller.getStatus().episodeId, 'EP1');
    assert.equal(controller.getStatus().state, 'watching');
    assert.equal(controller.getStatus().episodeType, 'manga_canon');
    assert.ok(abortedCount >= 1, 'In-flight season fetch for EP144 should have been aborted');
  } finally {
    controller.stop();
    env.restore();
  }
});

test('long-lived session LRU caches stay bounded across 50 shows and 600+ episodes', async () => {
  const env = createMockEnv('/watch/SHOW000S2E1/ep-1');
  const indexShows = {};
  const mappingsSeries = {};
  const detailsBySlug = {};
  const allEpById = new Map();
  const seasonsBySeries = new Map();
  const epsBySeason = new Map();

  for (let showIdx = 0; showIdx < 50; showIdx++) {
    const sid = `SHOW${String(showIdx).padStart(3, '0')}`;
    const slug = `show-${showIdx}`;
    indexShows[slug] = { title: `Show ${showIdx}`, episodeCount: 15, fillerRanges: [[1, 1]], animeCanonRanges: [] };
    mappingsSeries[sid] = { slug, title: `Show ${showIdx}` };
    const seasonId = `${sid}S2`;
    seasonsBySeries.set(sid, [
      { id: `${sid}S1`, season_number: 1, title: 'S1', audio_locale: 'ja-JP' },
      { id: seasonId, season_number: 2, title: 'S2', audio_locale: 'ja-JP' },
    ]);
    const s1Eps = Array.from({ length: 12 }, (_, j) => {
      const id = `${sid}S1E${j + 1}`;
      const raw = {
        id,
        type: 'episode',
        title: `Show ${showIdx} Ep ${j + 1}`,
        slug_title: `ep-${j + 1}`,
        episode_metadata: {
          id,
          series_id: sid,
          series_title: `Show ${showIdx}`,
          season_id: `${sid}S1`,
          season_number: 1,
          audio_locale: 'ja-JP',
          episode_number: j + 1,
          episode_air_date: '',
        },
      };
      allEpById.set(id, raw);
      return raw;
    });
    const s2Ep = {
      id: `${sid}S2E1`,
      type: 'episode',
      title: `Unmatched Localized ${showIdx}`,
      slug_title: `s2-ep-1`,
      episode_metadata: {
        id: `${sid}S2E1`,
        series_id: sid,
        series_title: `Show ${showIdx}`,
        season_id: seasonId,
        season_number: 2,
        audio_locale: 'ja-JP',
        episode_number: 1,
        episode_air_date: '',
      },
    };
    allEpById.set(s2Ep.id, s2Ep);
    epsBySeason.set(`${sid}S1`, s1Eps);
    epsBySeason.set(seasonId, [s2Ep]);
    detailsBySlug[slug] = {
      slug,
      title: `Show ${showIdx}`,
      episodeCount: 15,
      episodes: Array.from({ length: 15 }, (_, j) => ({
        ep: j + 1,
        type: 'manga_canon',
        title: `Different AFL Title ${j + 1}`,
        aired: '',
      })),
    };
  }

  env.setFetch(async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.startsWith('/content/v2/cms/objects/')) {
      const epId = decodeURIComponent(pathname.split('/').pop());
      const ep = allEpById.get(epId);
      return { ok: Boolean(ep), json: async () => ({ data: ep ? [ep] : [] }) };
    }
    const sm = pathname.match(/^\/content\/v2\/cms\/series\/([^/]+)\/seasons$/);
    if (sm) {
      return { ok: true, json: async () => ({ data: seasonsBySeries.get(sm[1]) || [] }) };
    }
    const em = pathname.match(/^\/content\/v2\/cms\/seasons\/([^/]+)\/episodes$/);
    if (em) {
      return { ok: true, json: async () => ({ data: epsBySeason.get(em[1]) || [] }) };
    }
    return { ok: false, json: async () => ({}) };
  });

  const controller = createCrunchyrollController({
    storage: createMemoryStorage(),
    dataClient: {
      getIndex: async () => ({ shows: indexShows }),
      getCrunchyrollMappings: async () => ({ series: mappingsSeries }),
      getShowDetails: async (slug) => detailsBySlug[slug],
    },
  });

  try {
    controller.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });

    for (let showIdx = 0; showIdx < 50; showIdx++) {
      const sid = `SHOW${String(showIdx).padStart(3, '0')}`;
      env.locationObj.pathname = `/watch/${sid}S2E1/s2-ep-1`;
      await controller.evaluate(true);
    }

    const stats = controller.getCacheStats();
    assert.equal(stats.episodeMetaSize, 500, `episodeMetaCache should hit LRU cap 500, got: ${stats.episodeMetaSize}`);
    assert.equal(stats.seriesSeasonsSize, 5, `seriesSeasonsCache should hit LRU cap 5, got: ${stats.seriesSeasonsSize}`);
    assert.equal(stats.seasonEpisodesSize, 20, `seasonEpisodesCache should hit LRU cap 20, got: ${stats.seasonEpisodesSize}`);

    const stored = JSON.parse(env.sessionStorageObj.getItem(SESSION_SEASONS_KEY));
    assert.ok(Array.isArray(stored) && stored.length === 3, `sessionStorage seasons should cap at 3, got: ${stored?.length}`);
  } finally {
    controller.stop();
    env.restore();
  }
});

test('S2 per-season reset partial lookup never jumps to wrong episode when target lacks title/airdate', async () => {
  const seriesId = 'G6NQ5DWZ6';
  const s1Eps = Array.from({ length: 13 }, (_, i) => ({
    id: `MHS1E${i + 1}`,
    type: 'episode',
    title: `Season 1 Episode ${i + 1}`,
    slug_title: `s1-ep-${i + 1}`,
    episode_metadata: {
      id: `MHS1E${i + 1}`,
      series_id: seriesId,
      series_title: 'My Hero Academia',
      season_id: 'S1_MHA',
      season_number: 1,
      audio_locale: 'ja-JP',
      episode_number: i + 1,
      episode_air_date: `2016-04-${String(i + 1).padStart(2, '0')}`,
    },
  }));
  // S2 resets to E1..E16 (Abs 14..29). S2 E1 matches Abs 14 by airdate (filler).
  // Next watchable is Abs 15 (S2 E2), which has a localized title and NO airdate!
  // Meanwhile S2 E15 (Abs 28) has raw episode_number === 15 and NO airdate!
  // Partial S2 lookup MUST reject S2 E15 and load S1+S2 so it jumps accurately to S2 E2!
  const s2Eps = Array.from({ length: 16 }, (_, i) => {
    const num = i + 1;
    const isEp1 = num === 1;
    return {
      id: `MHS2E${num}`,
      type: 'episode',
      title: isEp1 ? "That's the Idea, Ochaco" : `Localized S2 Title ${num}`,
      slug_title: `s2-ep-${num}`,
      episode_metadata: {
        id: `MHS2E${num}`,
        series_id: seriesId,
        series_title: 'My Hero Academia',
        season_id: 'S2_MHA',
        season_number: 2,
        audio_locale: 'ja-JP',
        episode_number: num,
        episode_air_date: isEp1 ? '2017-04-01' : '',
      },
    };
  });

  const fixture = {
    seriesId,
    seasons: [
      { id: 'S1_MHA', season_number: 1, title: 'Season 1', audio_locale: 'ja-JP' },
      { id: 'S2_MHA', season_number: 2, title: 'Season 2', audio_locale: 'ja-JP' },
    ],
    episodesBySeason: new Map([
      ['S1_MHA', s1Eps],
      ['S2_MHA', s2Eps],
    ]),
    episodesById: new Map([...s1Eps, ...s2Eps].map((e) => [e.id, e])),
    indexData: {
      shows: {
        'my-hero-academia': { title: 'My Hero Academia', episodeCount: 30, fillerRanges: [[14, 14]] },
      },
    },
    mappings: { series: { [seriesId]: { slug: 'my-hero-academia' } } },
    showDetails: {
      slug: 'my-hero-academia',
      title: 'My Hero Academia',
      episodeCount: 30,
      episodes: [
        { ep: 14, type: 'filler', title: "That's the Idea, Ochaco", aired: '2017-04-01' },
        { ep: 15, type: 'manga_canon', title: 'Roaring Sports Festival', aired: '2017-04-08' },
      ],
    },
  };

  const env = createMockEnv('/watch/MHS2E1/s2-ep-1');
  const { mockFetch } = makeMockFetchFromFixture(fixture);
  env.setFetch(mockFetch);

  const controller = createCrunchyrollController({
    storage: createMemoryStorage(),
    dataClient: {
      getIndex: async () => fixture.indexData,
      getCrunchyrollMappings: async () => fixture.mappings,
      getShowDetails: async () => fixture.showDetails,
    },
  });

  try {
    controller.start();
    env.win.dispatchMessage({ source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' });
    await controller.evaluate(true);

    assert.equal(env.replacedUrls.length, 1);
    assert.equal(
      env.replacedUrls[0],
      '/watch/MHS2E2/s2-ep-2',
      'Must jump to S2 E2 (Abs 15), NOT S2 E15 (Abs 28)!'
    );
  } finally {
    controller.stop();
    env.restore();
  }
});
