import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { createDataClient } from '../src/core/data-client.js';
import { isStatusSemanticallyEqual, createCrunchyrollController } from '../src/adapters/crunchyroll/adapter.js';
import { isSupportedTabUrl } from '../src/extension/popup/popup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key, fallback = null) {
      return store.has(key) ? store.get(key) : fallback;
    },
    async set(key, value) {
      store.set(key, value);
    },
    async remove(key) {
      store.delete(key);
    },
  };
}

test('createDataClient invokes lazy bundled getters only on offline fallback and supports plain objects', async () => {
  let indexGetterCalls = 0;
  let mappingsGetterCalls = 0;

  const freshStorage = createMemoryStorage({
    afs_cache_index_v1: { fetchedAt: Date.now(), value: { shows: { naruto: { title: 'Naruto' } } } },
    afs_cache_mappings_v1: { fetchedAt: Date.now(), value: { series: { GY9PJ5KWR: { slug: 'naruto' } } } },
  });

  const cachedClient = createDataClient({
    storage: freshStorage,
    fetchJson: async () => {
      throw new Error('should not fetch when cache is fresh');
    },
    bundledIndex: () => {
      indexGetterCalls++;
      return { shows: { fallback: { title: 'Fallback' } } };
    },
    bundledMappings: () => {
      mappingsGetterCalls++;
      return { series: {} };
    },
  });

  const idx = await cachedClient.getIndex();
  const map = await cachedClient.getCrunchyrollMappings();
  assert.equal(idx.shows.naruto.title, 'Naruto');
  assert.equal(map.series.GY9PJ5KWR.slug, 'naruto');
  assert.equal(indexGetterCalls, 0, 'lazy index getter must not run when cache is fresh');
  assert.equal(mappingsGetterCalls, 0, 'lazy mappings getter must not run when cache is fresh');

  // Offline fallback invokes lazy getters
  const offlineClient = createDataClient({
    storage: createMemoryStorage(),
    fetchJson: async () => {
      throw new Error('offline');
    },
    bundledIndex: () => {
      indexGetterCalls++;
      return { shows: { naruto: { title: 'Bundled Naruto' } } };
    },
    bundledMappings: () => {
      mappingsGetterCalls++;
      return { series: { GY9PJ5KWR: { slug: 'naruto' } } };
    },
  });

  const fallbackIdx = await offlineClient.getIndex();
  const fallbackMap = await offlineClient.getCrunchyrollMappings();
  assert.equal(fallbackIdx.shows.naruto.title, 'Bundled Naruto');
  assert.equal(fallbackMap.series.GY9PJ5KWR.slug, 'naruto');
  assert.equal(indexGetterCalls, 1);
  assert.equal(mappingsGetterCalls, 1);

  // Backwards compatibility with plain object fallbacks
  const plainClient = createDataClient({
    storage: createMemoryStorage(),
    fetchJson: async () => {
      throw new Error('offline');
    },
    bundledIndex: { shows: { bleach: { title: 'BLEACH' } } },
    bundledMappings: { series: { G63VGG2NY: { slug: 'bleach' } } },
  });
  assert.equal((await plainClient.getIndex()).shows.bleach.title, 'BLEACH');
  assert.equal((await plainClient.getCrunchyrollMappings()).series.G63VGG2NY.slug, 'bleach');
});

test('manifests run main-world.js at document_start and content.js at document_idle', () => {
  const manifestPaths = [
    path.join(ROOT, 'src', 'extension', 'manifest.chrome.json'),
    path.join(ROOT, 'src', 'extension', 'manifest.firefox.json'),
    path.join(ROOT, 'dist', 'chrome', 'manifest.json'),
    path.join(ROOT, 'dist', 'firefox', 'manifest.json'),
  ];

  for (const mfPath of manifestPaths) {
    const manifest = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    const mainWorld = manifest.content_scripts.find((cs) => cs.js.includes('main-world.js'));
    const content = manifest.content_scripts.find((cs) => cs.js.includes('content.js'));
    assert.ok(mainWorld, `${mfPath} should declare main-world.js`);
    assert.ok(content, `${mfPath} should declare content.js`);
    assert.equal(mainWorld.run_at, 'document_start', `${mfPath} main-world.js must run at document_start`);
    assert.equal(mainWorld.world, 'MAIN', `${mfPath} main-world.js must run in MAIN world`);
    assert.equal(content.run_at, 'document_idle', `${mfPath} content.js must run at document_idle`);
  }
});

test('built bundles use lazy JSON.parse getters and userscript includes @noframes + iframe guard', () => {
  const chromeContent = fs.readFileSync(path.join(ROOT, 'dist', 'chrome', 'content.js'), 'utf8');
  const firefoxContent = fs.readFileSync(path.join(ROOT, 'dist', 'firefox', 'content.js'), 'utf8');
  const userscript = fs.readFileSync(path.join(ROOT, 'dist', 'anime-filler-skipper.user.js'), 'utf8');

  for (const [label, code] of [
    ['dist/chrome/content.js', chromeContent],
    ['dist/firefox/content.js', firefoxContent],
    ['dist/anime-filler-skipper.user.js', userscript],
  ]) {
    assert.match(code, /const __AFS_GET_BUNDLED_INDEX__ = \(\(\) => \{ let v; return \(\) => \(v \?\?= JSON\.parse\(/, `${label} should use lazy JSON.parse getter for index`);
    assert.match(code, /const __AFS_GET_BUNDLED_MAPPINGS__ = \(\(\) => \{ let v; return \(\) => \(v \?\?= JSON\.parse\(/, `${label} should use lazy JSON.parse getter for mappings`);
    assert.doesNotMatch(code, /const __AFS_BUNDLED_INDEX__\s*=\s*\{/, `${label} must not embed eager JS object literal for index`);
  }

  const headerEnd = userscript.indexOf('// ==/UserScript==');
  assert.ok(headerEnd > 0, 'userscript must contain metadata header');
  const header = userscript.slice(0, headerEnd);
  assert.match(header, /^\/\/ @noframes$/m, 'userscript metadata must declare // @noframes');

  // Verify defense-in-depth top-frame guard exits early in an iframe context
  let fetchPatched = false;
  const fakeWindow = {
    top: {},
    fetch() {},
    XMLHttpRequest: { prototype: { setRequestHeader() {} } },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    postMessage() {},
    location: { href: 'https://www.crunchyroll.com/embed', origin: 'https://www.crunchyroll.com', pathname: '/embed' },
  };
  fakeWindow.self = fakeWindow;
  const origFetch = fakeWindow.fetch;
  vm.runInNewContext(userscript, {
    window: fakeWindow,
    unsafeWindow: fakeWindow,
    document: { readyState: 'complete', addEventListener() {}, documentElement: null },
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => {
      throw new Error('userscript should not start timers inside an iframe');
    },
  });
  fetchPatched = fakeWindow.fetch !== origFetch;
  assert.equal(fetchPatched, false, 'userscript must not patch fetch or start controller inside an iframe');
});

test('background.js registers no tabs.onRemoved listener and performs zero storage.session ops', () => {
  const bgSource = fs.readFileSync(path.join(ROOT, 'src', 'extension', 'background.js'), 'utf8');
  let onRemovedAdded = 0;
  let sessionReads = 0;
  let sessionWrites = 0;
  let sessionRemoves = 0;
  let messageListener = null;

  const mockChrome = {
    runtime: {
      onMessage: {
        addListener(fn) {
          messageListener = fn;
        },
      },
    },
    tabs: {
      onRemoved: {
        addListener() {
          onRemovedAdded++;
        },
      },
    },
    storage: {
      session: {
        get() {
          sessionReads++;
          return Promise.resolve({});
        },
        set() {
          sessionWrites++;
          return Promise.resolve();
        },
        remove() {
          sessionRemoves++;
          return Promise.resolve();
        },
      },
    },
  };

  vm.runInNewContext(bgSource, { chrome: mockChrome, URL, Set, fetch: async () => ({ ok: false, status: 500 }) });

  assert.equal(onRemovedAdded, 0, 'background.js must not register tabs.onRemoved');
  assert.equal(typeof messageListener, 'function');

  // Harmless backwards-compat handler for AFS_GET_TAB_STATUS
  let response = null;
  const keepOpen = messageListener({ type: 'AFS_GET_TAB_STATUS', tabId: 42 }, {}, (res) => {
    response = res;
  });
  assert.equal(keepOpen, false);
  assert.deepEqual({ ...response }, { ok: true, status: null });
  assert.equal(sessionReads, 0);
  assert.equal(sessionWrites, 0);
  assert.equal(sessionRemoves, 0);
});

test('isStatusSemanticallyEqual & controller publishStatus deduplicate identical non-watching updates', async () => {
  const base = {
    state: 'not-watching',
    url: 'https://www.crunchyroll.com/browse',
    episodeId: null,
    seriesId: null,
    seriesTitle: '',
    rawEpisodeNumber: null,
    absoluteEpisodeNumber: null,
    aflSlug: null,
    matchSource: null,
    episodeType: 'unknown',
    verified: false,
    verifyReason: '',
    detectionMode: 'none',
    autoSkipEnabledForShow: true,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  assert.equal(
    isStatusSemanticallyEqual(base, {
      ...base,
      url: 'https://www.crunchyroll.com/discover',
      updatedAt: '2026-01-01T00:01:00.000Z',
    }),
    true
  );
  assert.equal(isStatusSemanticallyEqual(base, { ...base, state: 'watching', episodeId: 'EP220' }), false);
  assert.equal(isStatusSemanticallyEqual(base, { ...base, autoSkipEnabledForShow: false }), false);

  // Run controller across multiple non-watch SPA routes and confirm onStatusChange fires only ONCE
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  try {
    globalThis.window = {
      location: {
        href: 'https://www.crunchyroll.com/browse',
        pathname: '/browse',
        origin: 'https://www.crunchyroll.com',
      },
      addEventListener() {},
      postMessage() {},
    };
    globalThis.document = {
      readyState: 'complete',
      documentElement: null,
      getElementById() {
        return null;
      },
      addEventListener() {},
    };

    const emitted = [];
    const controller = createCrunchyrollController({
      storage: createMemoryStorage(),
      dataClient: createDataClient({ storage: createMemoryStorage(), bundledIndex: { shows: {} }, bundledMappings: { series: {} } }),
      onStatusChange: (s) => emitted.push(s),
    });

    controller.reevaluate();
    await new Promise((r) => setTimeout(r, 80));
    globalThis.window.location.href = 'https://www.crunchyroll.com/discover';
    globalThis.window.location.pathname = '/discover';
    controller.reevaluate();
    await new Promise((r) => setTimeout(r, 80));
    globalThis.window.location.href = 'https://www.crunchyroll.com/simulcasts';
    globalThis.window.location.pathname = '/simulcasts';
    controller.reevaluate();
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(emitted.length, 1, 'identical not-watching status across non-watch routes should emit once');
    assert.equal(emitted[0].state, 'not-watching');
    assert.equal(controller.getStatus().url, 'https://www.crunchyroll.com/simulcasts');
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

test('isSupportedTabUrl short-circuits non-Crunchyroll URLs and undefined tab URLs', () => {
  assert.equal(isSupportedTabUrl('https://www.crunchyroll.com/watch/EP143/slug'), true);
  assert.equal(isSupportedTabUrl('https://www.crunchyroll.com/browse'), true);
  assert.equal(isSupportedTabUrl('https://www.crunchyroll.com'), true);
  assert.equal(isSupportedTabUrl('http://127.0.0.1:45678/watch/EP143'), true);
  assert.equal(isSupportedTabUrl('http://localhost:3000/watch/EP143'), true);

  assert.equal(isSupportedTabUrl(undefined), false);
  assert.equal(isSupportedTabUrl(null), false);
  assert.equal(isSupportedTabUrl(''), false);
  assert.equal(isSupportedTabUrl('https://example.com/watch/EP143'), false);
  assert.equal(isSupportedTabUrl('https://www.crunchyroll.com.evil.com/watch/EP143'), false);
  assert.equal(isSupportedTabUrl('chrome://extensions/'), false);
  assert.equal(isSupportedTabUrl('about:blank'), false);
});

test('popup short-circuits non-CR tabs, lazy-populates datalist on focus, and avoids duplicate IPC/storage removals', async () => {
  const popupCode = fs
    .readFileSync(path.join(ROOT, 'src', 'extension', 'popup', 'popup.js'), 'utf8')
    .replace(/^export\s+/gm, '');

  function createPopupHarness(tab, tabMessageResponses = {}) {
    const elements = new Map();
    const makeEl = (id) => {
      const listeners = new Map();
      const classes = new Set();
      return {
        id,
        checked: false,
        value: '',
        textContent: '',
        className: '',
        children: [],
        replaceChildrenCalls: 0,
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          contains: (c) => classes.has(c),
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        async dispatch(type) {
          for (const fn of listeners.get(type) || []) {
            await fn();
          }
        },
        replaceChildren(frag) {
          this.replaceChildrenCalls++;
          this.children = frag ? [...frag.children] : [];
        },
      };
    };

    for (const id of [
      'toggle-enabled',
      'verdict-pill',
      'show-title',
      'episode-meta',
      'per-show-row',
      'toggle-show-enabled',
      'watch-mode',
      'toggle-badge',
      'override-card',
      'override-slug',
      'afl-slug-list',
      'btn-save-override',
      'btn-reset-override',
      'btn-clear-allowed',
      'btn-refresh-data',
      'btn-copy-debug',
      'feedback',
    ]) {
      elements.set(id, makeEl(id));
    }

    const calls = {
      tabsSendMessage: [],
      runtimeSendMessage: [],
      storageGet: [],
      storageSet: [],
      storageRemove: [],
    };

    const mockDocument = {
      getElementById: (id) => elements.get(id) || null,
      createDocumentFragment: () => ({
        children: [],
        appendChild(node) {
          this.children.push(node);
        },
      }),
      createElement: (tag) => ({ tag, value: '', label: '' }),
    };

    const mockChrome = {
      tabs: {
        async query() {
          return tab ? [tab] : [];
        },
        async sendMessage(tabId, msg) {
          calls.tabsSendMessage.push({ tabId, msg });
          if (msg.type in tabMessageResponses) return tabMessageResponses[msg.type];
          return { ok: true };
        },
      },
      runtime: {
        getManifest: () => ({ version: '0.1.0' }),
        async sendMessage(msg) {
          calls.runtimeSendMessage.push(msg);
          return { ok: true, status: null };
        },
      },
      storage: {
        local: {
          async get(key) {
            calls.storageGet.push(key);
            if (key === 'afs_cache_index_v1' || key === null) {
              return {
                afs_cache_index_v1: {
                  value: {
                    shows: {
                      naruto: { title: 'Naruto' },
                      bleach: { title: 'BLEACH' },
                    },
                  },
                },
              };
            }
            return {};
          },
          async set(obj) {
            calls.storageSet.push(obj);
          },
          async remove(keys) {
            calls.storageRemove.push(keys);
          },
        },
      },
    };

    vm.runInNewContext(popupCode, {
      chrome: mockChrome,
      document: mockDocument,
      navigator: { clipboard: { writeText: async () => {} } },
      console,
      setTimeout: () => 0,
      clearTimeout: () => {},
    });

    return { elements, calls };
  }

  // Case 1: Non-Crunchyroll tab (Chrome withholds tab.url -> undefined)
  const nonCr = createPopupHarness({ id: 99 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(nonCr.calls.tabsSendMessage.length, 0, 'non-CR tab must not call tabs.sendMessage');
  assert.equal(nonCr.calls.runtimeSendMessage.length, 0, 'non-CR tab must not wake SW via runtime.sendMessage');
  assert.equal(nonCr.elements.get('afl-slug-list').children.length, 0, 'datalist must not populate eagerly on open');

  // Refresh on non-CR tab falls back to storage.local.remove once
  await nonCr.elements.get('btn-refresh-data').dispatch('click');
  assert.equal(nonCr.calls.storageRemove.length, 1);

  // Case 2: Active Crunchyroll watch tab
  const cr = createPopupHarness(
    { id: 7, url: 'https://www.crunchyroll.com/watch/EP220/departure' },
    {
      AFS_GET_STATUS: {
        ok: true,
        status: {
          state: 'watching',
          seriesId: 'GY9PJ5KWR',
          seriesTitle: 'Naruto',
          absoluteEpisodeNumber: 220,
          aflSlug: 'naruto',
          episodeType: 'mixed_canon_filler',
          detectionMode: 'cms',
        },
      },
      AFS_REFRESH_DATA: { ok: true },
    }
  );
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(cr.calls.runtimeSendMessage.length, 0, 'CR tab must not wake SW');
  assert.equal(cr.calls.tabsSendMessage.length, 1);
  assert.equal(cr.calls.tabsSendMessage[0].msg.type, 'AFS_GET_STATUS');
  assert.equal(cr.elements.get('afl-slug-list').children.length, 0, 'datalist stays empty until override input focus');

  // Focus override input -> lazy populates once via DocumentFragment + replaceChildren
  await cr.elements.get('override-slug').dispatch('focus');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cr.elements.get('afl-slug-list').replaceChildrenCalls, 1);
  assert.deepEqual(
    cr.elements.get('afl-slug-list').children.map((o) => o.value),
    ['bleach', 'naruto']
  );

  // Toggling enabled writes storage.local.set without duplicate AFS_REEVALUATE
  cr.elements.get('toggle-enabled').checked = false;
  await cr.elements.get('toggle-enabled').dispatch('change');
  assert.equal(cr.calls.storageSet.length, 1);
  assert.equal(
    cr.calls.tabsSendMessage.filter((c) => c.msg.type === 'AFS_REEVALUATE').length,
    0,
    'persistSettings must not send duplicate AFS_REEVALUATE'
  );

  // Clicking Refresh Data delegates to content script without duplicate storage.local.remove
  await cr.elements.get('btn-refresh-data').dispatch('click');
  assert.equal(cr.calls.storageRemove.length, 0, 'popup must not duplicate storage.local.remove when tab handles AFS_REFRESH_DATA');
  assert.equal(
    cr.calls.tabsSendMessage.filter((c) => c.msg.type === 'AFS_REFRESH_DATA').length,
    1
  );
});

test('content.js skips /browse tabs and defers hidden /watch tabs until visibilitychange on settings change', async () => {
  const contentBundle = fs.readFileSync(path.join(ROOT, 'dist', 'chrome', 'content.js'), 'utf8');

  function runContentInTab({ pathname, hidden }) {
    let storageChangedListener = null;
    const docListeners = new Map();
    let storageGets = 0;
    let runtimeMessages = [];
    let isHidden = hidden;

    const mockDocument = {
      readyState: 'complete',
      get hidden() {
        return isHidden;
      },
      documentElement: null,
      title: 'Naruto Episode 220',
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };

    const mockChrome = {
      storage: {
        local: {
          async get() {
            storageGets++;
            return {};
          },
          async set() {},
          async remove() {},
        },
        onChanged: {
          addListener(fn) {
            storageChangedListener = fn;
          },
        },
      },
      runtime: {
        async sendMessage(msg) {
          runtimeMessages.push(msg);
          return { ok: true };
        },
        onMessage: { addListener() {} },
      },
    };

    const timeouts = [];
    vm.runInNewContext(contentBundle, {
      chrome: mockChrome,
      window: {
        location: {
          href: `https://www.crunchyroll.com${pathname}`,
          pathname,
          origin: 'https://www.crunchyroll.com',
        },
        addEventListener() {},
        postMessage() {},
      },
      document: mockDocument,
      console,
      setTimeout(fn, ms) {
        timeouts.push({ fn, ms });
        return timeouts.length;
      },
      clearTimeout() {},
      setInterval: () => 0,
      clearInterval() {},
      URL,
      Date,
      Map,
      Set,
      JSON,
      Object,
      Array,
      Promise,
    });

    return {
      triggerSettingsChange() {
        storageChangedListener({ afs_settings_v1: { newValue: { enabled: false } } }, 'local');
      },
      makeVisible() {
        isHidden = false;
        for (const fn of [...(docListeners.get('visibilitychange') || [])]) {
          fn();
        }
      },
      getScheduledCount: () => timeouts.length,
      getVisibilityListenerCount: () => (docListeners.get('visibilitychange') || new Set()).size,
      getRuntimeMessages: () => runtimeMessages,
      getStorageGets: () => storageGets,
    };
  }

  // 1. /browse tab: settings change schedules 0 reevaluations and registers 0 visibilitychange listeners
  const browseTab = runContentInTab({ pathname: '/browse', hidden: false });
  const browseBaselineTimers = browseTab.getScheduledCount();
  browseTab.triggerSettingsChange();
  assert.equal(browseTab.getScheduledCount(), browseBaselineTimers, '/browse must not reevaluate on settings change');
  assert.equal(browseTab.getVisibilityListenerCount(), 0);
  assert.equal(browseTab.getRuntimeMessages().length, 0);

  // 2. Hidden /watch tab: multiple settings changes schedule 0 immediate reevaluations and only 1 visibilitychange listener
  const hiddenWatchTab = runContentInTab({ pathname: '/watch/EP220/departure', hidden: true });
  const hiddenBaselineTimers = hiddenWatchTab.getScheduledCount();
  hiddenWatchTab.triggerSettingsChange();
  hiddenWatchTab.triggerSettingsChange();
  hiddenWatchTab.triggerSettingsChange();
  assert.equal(hiddenWatchTab.getScheduledCount(), hiddenBaselineTimers, 'hidden watch tab must defer reevaluation');
  assert.equal(hiddenWatchTab.getVisibilityListenerCount(), 1, 'should coalesce multiple hidden changes into 1 listener');

  // Becoming visible fires deferred reevaluation once and removes listener
  hiddenWatchTab.makeVisible();
  assert.equal(hiddenWatchTab.getScheduledCount(), hiddenBaselineTimers + 1, 'becoming visible must trigger deferred reevaluate once');
  assert.equal(hiddenWatchTab.getVisibilityListenerCount(), 0, 'visibilitychange listener must clean itself up');

  // 3. Visible /watch tab: settings change immediately schedules reevaluation
  const visibleWatchTab = runContentInTab({ pathname: '/watch/EP220/departure', hidden: false });
  const visibleBaselineTimers = visibleWatchTab.getScheduledCount();
  visibleWatchTab.triggerSettingsChange();
  assert.equal(visibleWatchTab.getScheduledCount(), visibleBaselineTimers + 1, 'visible watch tab must reevaluate immediately');
  assert.equal(visibleWatchTab.getVisibilityListenerCount(), 0);
});
