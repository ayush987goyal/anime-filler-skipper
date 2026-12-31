import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createCrunchyrollController, normalizeCmsEpisode } from '../src/adapters/crunchyroll/adapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MAIN_WORLD_SRC = fs.readFileSync(
  path.join(ROOT, 'src', 'adapters', 'crunchyroll', 'main-world.js'),
  'utf8'
);

const ORIGIN = 'https://www.crunchyroll.com';

function createMockBrowserEnv({ withMessageChannel = true } = {}) {
  const windowListeners = new Set();
  const postedWindowMessages = [];
  let cloneCalls = 0;
  let fetchResponder = async () => ({
    ok: true,
    clone() {
      cloneCalls++;
      return { json: async () => ({ data: [] }) };
    },
    json: async () => ({ data: [] }),
  });

  class MockXHR {
    open(method, url) {
      this._method = method;
      this._url = url;
    }
    setRequestHeader(name, value) {
      this._headers = this._headers || [];
      this._headers.push([name, value]);
    }
  }

  const locationObj = {
    origin: ORIGIN,
    href: `${ORIGIN}/watch/EP143/tonton-im-counting-on-you`,
    pathname: '/watch/EP143/tonton-im-counting-on-you',
  };

  const mockWindow = {
    location: locationObj,
    XMLHttpRequest: MockXHR,
    Headers,
    URL,
    history: {
      pushState(_state, _title, nextUrl) {
        if (nextUrl) {
          locationObj.href = nextUrl.startsWith('http') ? nextUrl : `${ORIGIN}${nextUrl}`;
          locationObj.pathname = new URL(locationObj.href).pathname;
        }
      },
      replaceState(_state, _title, nextUrl) {
        if (nextUrl) {
          locationObj.href = nextUrl.startsWith('http') ? nextUrl : `${ORIGIN}${nextUrl}`;
          locationObj.pathname = new URL(locationObj.href).pathname;
        }
      },
    },
    fetch(input, init) {
      return fetchResponder(input, init);
    },
    addEventListener(type, fn) {
      if (type === 'message') windowListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') windowListeners.delete(fn);
    },
    postMessage(data, targetOrigin, transfer = []) {
      postedWindowMessages.push({ data, targetOrigin, transfer });
      const ports = Array.isArray(transfer) ? transfer : [];
      queueMicrotask(() => {
        for (const fn of Array.from(windowListeners)) {
          fn({ origin: ORIGIN, source: mockWindow, data, ports });
        }
      });
    },
  };

  const RealMessageChannel = globalThis.MessageChannel;
  const createdChannels = [];
  if (withMessageChannel) {
    mockWindow.MessageChannel = function TrackedMessageChannel() {
      const ch = new RealMessageChannel();
      createdChannels.push(ch);
      return ch;
    };
  }

  const context = vm.createContext({
    window: mockWindow,
    Headers,
    URL,
    MessageChannel: withMessageChannel ? mockWindow.MessageChannel : undefined,
    WeakSet,
    setTimeout,
    clearTimeout,
  });

  return {
    mockWindow,
    windowListeners,
    postedWindowMessages,
    getCloneCalls: () => cloneCalls,
    resetCloneCalls: () => {
      cloneCalls = 0;
    },
    setFetchResponder(fn) {
      fetchResponder = fn;
    },
    installMainWorld() {
      vm.runInContext(MAIN_WORLD_SRC, context);
    },
    makeJsonResponse(payload, ok = true) {
      return {
        ok,
        clone() {
          cloneCalls++;
          return { json: async () => payload };
        },
        json: async () => payload,
      };
    },
    cleanup() {
      for (const ch of createdChannels) {
        try {
          ch.port1.close();
          ch.port2.close();
        } catch (_) {}
      }
      createdChannels.length = 0;
    },
  };
}

async function flushAsync(ms = 25) {
  await new Promise((r) => setTimeout(r, ms));
}

function connectViaMessageChannel(mockWindow) {
  const ch = new MessageChannel();
  const received = [];
  ch.port1.onmessage = (e) => received.push(e.data);
  mockWindow.postMessage({ source: 'afs-cr-isolated', type: 'handshake' }, ORIGIN, [ch.port2]);
  return { ch, received };
}

test('main-world.js strictly filters CMS URLs to episode endpoints and never clones non-episode payloads', async () => {
  const env = createMockBrowserEnv();
  env.installMainWorld();
  const { ch, received } = connectViaMessageChannel(env.mockWindow);
  await flushAsync();

  const ignoredUrls = [
    '/content/v2/cms/browse?n=50',
    '/content/v2/cms/home_feed?locale=en-US',
    '/content/v2/cms/recommendations?n=20',
    '/content/v2/cms/buckets?locale=en-US',
    '/content/v2/cms/series/GY9PJ5KWR',
    '/content/v2/cms/series/GY9PJ5KWR/seasons',
    '/content/v2/cms/seasons/S1_NARUTO',
    '/foo?next=/content/v2/cms/objects/EP143',
    'https://evil.example/content/v2/cms/objects/EP143',
    '//evil.example/content/v2/cms/objects/EP143',
    'https://www.crunchyroll.com.evil.example/content/v2/cms/objects/EP143',
  ];

  env.setFetchResponder(async () =>
    env.makeJsonResponse({
      data: [{ id: 'EP143', type: 'episode', episode_number: 143, title: 'Ignored' }],
    })
  );

  for (const url of ignoredUrls) {
    await env.mockWindow.fetch(url);
  }
  await flushAsync();

  assert.equal(env.getCloneCalls(), 0, 'Non-episode or cross-origin CMS URLs must never trigger res.clone()');
  assert.equal(
    received.filter((m) => m.type === 'cms').length,
    0,
    'No CMS messages should be posted for ignored URLs'
  );

  const allowedUrls = [
    '/content/v2/cms/objects/EP143?locale=en-US',
    `${ORIGIN}/content/v2/cms/episodes/EP144?locale=en-US`,
    '/content/v2/cms/seasons/S1_NARUTO/episodes?locale=en-US',
    new URL(`${ORIGIN}/content/v2/cms/objects/EP145?locale=en-US`),
    { url: `${ORIGIN}/content/v2/cms/episodes/EP146`, headers: { Authorization: 'Bearer req-token-1' } },
  ];

  for (const input of allowedUrls) {
    await env.mockWindow.fetch(input);
  }
  await flushAsync();

  assert.equal(env.getCloneCalls(), allowedUrls.length);
  const cmsMsgs = received.filter((m) => m.type === 'cms');
  assert.equal(cmsMsgs.length, allowedUrls.length);
  assert.ok(
    received.some((m) => m.type === 'auth' && m.token === 'Bearer req-token-1'),
    'Request-like input.headers Bearer token should be captured'
  );

  ch.port1.close();
});

test('main-world.js projects only the 11 slim episode fields and drops non-episode items', async () => {
  const env = createMockBrowserEnv();
  env.installMainWorld();
  const { ch, received } = connectViaMessageChannel(env.mockWindow);
  await flushAsync();

  const bloatedObjectPayload = {
    data: [
      {
        id: 'GY9PJ5KWR',
        type: 'series',
        title: 'Naruto',
        description: 'A'.repeat(5000),
      },
      {
        id: 'EP143',
        type: 'episode',
        title: "Tonton! I'm Counting on You!",
        slug_title: 'tonton-im-counting-on-you',
        description: 'X'.repeat(20000),
        images: { thumbnail: [[{ source: 'https://img.example/huge.jpg', width: 1920 }]] },
        streams_link: '/streams/huge',
        episode_metadata: {
          series_id: 'GY9PJ5KWR',
          series_title: 'Naruto',
          season_id: 'S1_NARUTO',
          season_title: 'Naruto Season 1',
          season_number: 1,
          audio_locale: 'ja-JP',
          episode_number: 143,
          episode_air_date: '2005-07-13',
          versions: [{ guid: 'V1', audio_locale: 'en-US' }],
          subtitle_locales: ['en-US', 'es-419', 'fr-FR'],
        },
      },
      {
        id: 'SP1',
        type: 'episode',
        title: 'Special OVA',
        episode_metadata: {
          series_id: 'GY9PJ5KWR',
          episode_number: null,
          episode: 'SP1',
        },
      },
    ],
  };

  env.setFetchResponder(async () => env.makeJsonResponse(bloatedObjectPayload));
  await env.mockWindow.fetch('/content/v2/cms/objects/EP143');
  await flushAsync();

  const cmsMsgs = received.filter((m) => m.type === 'cms');
  assert.equal(cmsMsgs.length, 1);
  assert.equal(cmsMsgs[0].data.data.length, 1, 'Only the valid integer-numbered episode should survive');

  const slim = cmsMsgs[0].data.data[0];
  assert.deepEqual(Object.keys(slim).sort(), [
    'audio_locale',
    'episode_air_date',
    'episode_number',
    'id',
    'season_id',
    'season_number',
    'season_title',
    'series_id',
    'series_title',
    'slug_title',
    'title',
  ]);
  assert.deepEqual(normalizeCmsEpisode(slim), normalizeCmsEpisode(bloatedObjectPayload.data[1]));

  // Non-episode-only payload on /cms/objects/<seriesId> must NOT post any message
  env.setFetchResponder(async () =>
    env.makeJsonResponse({
      data: [{ id: 'GY9PJ5KWR', type: 'series', title: 'Naruto' }],
    })
  );
  await env.mockWindow.fetch('/content/v2/cms/objects/GY9PJ5KWR');
  await flushAsync();
  assert.equal(received.filter((m) => m.type === 'cms').length, 1);

  ch.port1.close();
});

test('main-world.js caps pre-handshake buffer to 50 slim episodes, replays once, then clears and streams live payloads unclipped', async () => {
  const env = createMockBrowserEnv();
  env.installMainWorld();

  // Trigger 3 pre-handshake fetches totaling 90 episodes + Bearer token via URL object
  for (let batch = 0; batch < 3; batch++) {
    const eps = Array.from({ length: 30 }, (_, i) => ({
      id: `EP_${batch}_${i}`,
      episode_number: batch * 30 + i + 1,
      series_id: 'GY9PJ5KWR',
      title: `Episode ${batch * 30 + i + 1}`,
      description: 'Z'.repeat(5000),
    }));
    env.setFetchResponder(async () => env.makeJsonResponse({ data: eps }));
    await env.mockWindow.fetch(new URL(`${ORIGIN}/content/v2/cms/seasons/S${batch}/episodes`), {
      headers: { Authorization: 'Bearer pre-handshake-token' },
    });
  }
  await flushAsync();

  // Pre-handshake must NOT broadcast Bearer token over window.postMessage
  assert.equal(
    env.postedWindowMessages.some((m) => m.data && m.data.type === 'auth'),
    false,
    'Auth token must never leak via window.postMessage before MessagePort handshake'
  );

  // Now handshake
  const { ch, received } = connectViaMessageChannel(env.mockWindow);
  await flushAsync();

  assert.equal(env.windowListeners.size, 0, 'main-world.js must remove its window message listener after handshake');
  assert.equal(received[0].type, 'handshake-ack');
  assert.equal(received[1].type, 'auth');
  assert.equal(received[1].token, 'Bearer pre-handshake-token');

  const replayedEps = received
    .filter((m) => m.type === 'cms')
    .flatMap((m) => m.data.data);
  assert.equal(replayedEps.length, 50, 'Pre-handshake buffer must be capped at 50 slim episode records');
  assert.equal(replayedEps[replayedEps.length - 1].id, 'EP_2_29', 'Most recent episodes must be retained');

  // Post-handshake live fetch with 120 episodes should stream all 120 slim records immediately
  const liveEps = Array.from({ length: 120 }, (_, i) => ({
    id: `LIVE_${i}`,
    episode_number: i + 1,
    series_id: 'GY9PJ5KWR',
    title: `Live ${i + 1}`,
  }));
  env.setFetchResponder(async () => env.makeJsonResponse({ data: liveEps }));
  await env.mockWindow.fetch('/content/v2/cms/seasons/S_LIVE/episodes');
  await flushAsync();

  const liveMsg = received[received.length - 1];
  assert.equal(liveMsg.type, 'cms');
  assert.equal(liveMsg.data.data.length, 120);

  ch.port1.close();
});

test('main-world.js scopes XHR Authorization capture to same-origin only and avoids cross-origin clobber', async () => {
  const env = createMockBrowserEnv();
  env.installMainWorld();
  const { ch, received } = connectViaMessageChannel(env.mockWindow);
  await flushAsync();

  const XHR = env.mockWindow.XMLHttpRequest;

  // Same-origin XHR captures Crunchyroll token
  const crXhr = new XHR();
  crXhr.open('GET', '/content/v2/cms/objects/EP143');
  crXhr.setRequestHeader('Content-Type', 'application/json');
  crXhr.setRequestHeader('Authorization', 'Bearer cr-valid-token');

  // Cross-origin XHR must NOT clobber Crunchyroll token
  const thirdPartyXhr = new XHR();
  thirdPartyXhr.open('POST', 'https://analytics.thirdparty.example/v1/events');
  thirdPartyXhr.setRequestHeader('Authorization', 'Bearer third-party-secret');

  // Reused XHR switched from same-origin to cross-origin must NOT capture
  crXhr.open('POST', 'https://cdn.other.example/metrics');
  crXhr.setRequestHeader('Authorization', 'Bearer reused-cross-origin-token');

  // Same-origin XHR with URL object DOES capture
  const urlXhr = new XHR();
  urlXhr.open('GET', new URL(`${ORIGIN}/auth/v1/token`));
  urlXhr.setRequestHeader('authorization', 'Bearer cr-refreshed-token');

  await flushAsync();

  const authTokens = received.filter((m) => m.type === 'auth').map((m) => m.token);
  assert.deepEqual(authTokens, ['Bearer cr-valid-token', 'Bearer cr-refreshed-token']);

  ch.port1.close();
});

test('main-world.js only emits route messages when window.location.href actually changes', async () => {
  const env = createMockBrowserEnv();
  env.installMainWorld();
  const { ch, received } = connectViaMessageChannel(env.mockWindow);
  await flushAsync();

  // No-op pushState / replaceState (same URL or no URL) -> no route message
  env.mockWindow.history.pushState({ a: 1 }, '');
  env.mockWindow.history.replaceState({ a: 2 }, '', '/watch/EP143/tonton-im-counting-on-you');
  // Actual URL change -> route message
  env.mockWindow.history.pushState({ a: 3 }, '', '/watch/EP220/departure');
  env.mockWindow.history.replaceState({ a: 4 }, '', '/watch/EP220/departure');
  env.mockWindow.history.replaceState({ a: 5 }, '', '/watch/EP221/homecoming');
  await flushAsync();

  const routes = received.filter((m) => m.type === 'route').map((m) => m.href);
  assert.deepEqual(routes, [
    `${ORIGIN}/watch/EP220/departure`,
    `${ORIGIN}/watch/EP221/homecoming`,
  ]);

  ch.port1.close();
});

test('adapter.js and main-world.js remove ALL window message listeners after handshake in both load orders', async () => {
  async function runOrder(mainFirst) {
    const env = createMockBrowserEnv();
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevSetInterval = globalThis.setInterval;
    const prevMessageChannel = globalThis.MessageChannel;
    const intervals = [];

    globalThis.window = env.mockWindow;
    globalThis.MessageChannel = env.mockWindow.MessageChannel;
    globalThis.document = {
      readyState: 'complete',
      documentElement: null,
      addEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    globalThis.setInterval = (fn, ms) => {
      const id = prevSetInterval(fn, ms);
      intervals.push(id);
      return id;
    };

    try {
      const controller = createCrunchyrollController({
        storage: { get: async () => null, set: async () => {} },
        dataClient: {
          getIndex: async () => ({ shows: {} }),
          getCrunchyrollMappings: async () => ({}),
          getShowDetails: async () => null,
        },
        fetchImpl: async () => ({ ok: false }),
      });

      if (mainFirst) {
        env.installMainWorld();
        controller.start();
      } else {
        controller.start();
        await flushAsync(10);
        env.installMainWorld();
      }

      await flushAsync(40);
      assert.equal(
        env.windowListeners.size,
        0,
        `Both main-world.js and adapter.js must remove window message listeners (mainFirst=${mainFirst})`
      );
    } finally {
      env.cleanup();
      for (const id of intervals) clearInterval(id);
      globalThis.setInterval = prevSetInterval;
      globalThis.MessageChannel = prevMessageChannel;
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  }

  await runOrder(true);
  await runOrder(false);
});

test('adapter.js and main-world.js fall back cleanly when MessageChannel is unavailable', async () => {
  const env = createMockBrowserEnv({ withMessageChannel: false });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevSetInterval = globalThis.setInterval;
  const prevMessageChannel = globalThis.MessageChannel;
  const intervals = [];
  const fetchCalls = [];

  globalThis.window = env.mockWindow;
  globalThis.MessageChannel = undefined;
  globalThis.document = {
    readyState: 'complete',
    documentElement: null,
    addEventListener() {},
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  globalThis.setInterval = (fn, ms) => {
    const id = prevSetInterval(fn, ms);
    intervals.push(id);
    return id;
  };

  try {
    env.installMainWorld();
    const controller = createCrunchyrollController({
      storage: { get: async () => ({ enabled: false, showBadge: false, disabledSeries: {}, manualOverrides: {} }), set: async () => {} },
      dataClient: {
        getIndex: async () => ({ shows: {} }),
        getCrunchyrollMappings: async () => ({}),
        getShowDetails: async () => null,
      },
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url: String(url), auth: init?.headers?.Authorization });
        return { ok: false };
      },
    });
    controller.start();
    await flushAsync(25);

    const xhr = new env.mockWindow.XMLHttpRequest();
    xhr.open('GET', '/auth/v1/token');
    xhr.setRequestHeader('Authorization', 'Bearer fallback-token');
    await flushAsync(200);

    assert.ok(
      fetchCalls.some((c) => c.auth === 'Bearer fallback-token'),
      'Fallback window.postMessage IPC should still deliver auth header'
    );
  } finally {
    env.cleanup();
    for (const id of intervals) clearInterval(id);
    globalThis.setInterval = prevSetInterval;
    globalThis.MessageChannel = prevMessageChannel;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

test('createCrunchyrollController uses injected fetchImpl so userscript cmsGetJson never self-intercepts', async () => {
  const env = createMockBrowserEnv();
  const unpatchedFetchCalls = [];
  const patchedFetchCalls = [];

  const origFetch = async (url, init) => {
    unpatchedFetchCalls.push({ url: String(url), auth: init?.headers?.Authorization });
    return env.makeJsonResponse({
      data: [
        {
          id: 'EP143',
          type: 'episode',
          title: "Tonton! I'm Counting on You!",
          slug_title: 'tonton-im-counting-on-you',
          episode_metadata: {
            series_id: 'GY9PJ5KWR',
            series_title: 'Naruto',
            season_id: 'S1',
            season_number: 1,
            audio_locale: 'ja-JP',
            episode_number: 143,
            episode_air_date: '2005-07-13',
          },
        },
      ],
    });
  };
  env.setFetchResponder(async (input, init) => {
    patchedFetchCalls.push(String(input));
    return origFetch(input, init);
  });

  // Capture unpatched fetch BEFORE main-world.js patches window.fetch (just like scripts/build.mjs)
  const capturedUnpatchedFetch = origFetch;
  env.installMainWorld();

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevSetInterval = globalThis.setInterval;
  const prevMessageChannel = globalThis.MessageChannel;
  const intervals = [];

  globalThis.window = env.mockWindow;
  globalThis.MessageChannel = env.mockWindow.MessageChannel;
  globalThis.document = {
    readyState: 'complete',
    documentElement: null,
    addEventListener() {},
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  globalThis.setInterval = (fn, ms) => {
    const id = prevSetInterval(fn, ms);
    intervals.push(id);
    return id;
  };

  try {
    const controller = createCrunchyrollController({
      storage: { get: async () => ({ enabled: false, showBadge: false, disabledSeries: {}, manualOverrides: {} }), set: async () => {} },
      dataClient: {
        getIndex: async () => ({ shows: {} }),
        getCrunchyrollMappings: async () => ({}),
        getShowDetails: async () => null,
      },
      fetchImpl: capturedUnpatchedFetch,
    });

    controller.start();
    await flushAsync(30);

    // Deliver auth via same-origin XHR so controller has a Bearer token and runs cmsGetJson
    const xhr = new env.mockWindow.XMLHttpRequest();
    xhr.open('GET', '/auth/v1/token');
    xhr.setRequestHeader('Authorization', 'Bearer cr-session-token');

    await flushAsync(250);

    assert.ok(unpatchedFetchCalls.length >= 1, 'cmsGetJson should call the injected unpatched fetchImpl');
    assert.equal(patchedFetchCalls.length, 0, 'cmsGetJson must NOT invoke patched window.fetch');
    assert.equal(env.getCloneCalls(), 0, 'Zero self-interception res.clone() calls');
    assert.equal(env.mockWindow.__AFS_UNPATCHED_FETCH__, undefined, 'Unpatched fetch must never leak onto window');
  } finally {
    env.cleanup();
    for (const id of intervals) clearInterval(id);
    globalThis.setInterval = prevSetInterval;
    globalThis.MessageChannel = prevMessageChannel;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});
