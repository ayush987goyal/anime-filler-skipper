import test from 'node:test';
import assert from 'node:assert/strict';
import { EPISODE_TYPE } from '../src/core/filler-engine.js';
import { renderBadge, removeBadge, setBadgeHidden } from '../src/ui/badge.js';
import { showToast, removeToast } from '../src/ui/toast.js';
import {
  clickNextEpisodeFallback,
  createCrunchyrollController,
  createEvaluationScheduler,
  detectFromDom,
} from '../src/adapters/crunchyroll/adapter.js';

/**
 * Lightweight mock DOM for Node unit tests (zero external dependencies).
 */
function createMockDom(initialHref = 'https://www.crunchyroll.com/watch/EP143/naruto') {
  class MockEventTarget {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, fn, opts = {}) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push({ fn, once: Boolean(opts && opts.once) });
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      this._listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn)
      );
    }
    dispatchEvent(event) {
      const list = (this._listeners.get(event.type) || []).slice();
      for (const entry of list) {
        if (entry.once) this.removeEventListener(event.type, entry.fn);
        entry.fn(event);
      }
      return true;
    }
    listenerCount(type) {
      return (this._listeners.get(type) || []).length;
    }
  }

  class MockElement extends MockEventTarget {
    constructor(tagName) {
      super();
      this.nodeType = 1;
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.id = '';
      this.className = '';
      this.title = '';
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this._textContent = '';
      this.innerHTMLWrites = 0;
      this.textWrites = 0;
      this.clicks = 0;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement || cur === doc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get parentElement() {
      return this.parentNode;
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this.textWrites += 1;
      this._textContent = String(val ?? '');
    }
    get innerHTML() {
      return this._textContent;
    }
    set innerHTML(val) {
      this.innerHTMLWrites += 1;
      this._textContent = String(val ?? '');
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    click() {
      this.clicks += 1;
      this.dispatchEvent({ type: 'click', target: this });
    }
    matches(sel) {
      return matchesSelector(this, sel);
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(sel) {
      return queryAll(this, sel)[0] || null;
    }
    querySelectorAll(sel) {
      return queryAll(this, sel);
    }
  }

  function matchesSimple(el, raw) {
    const s = raw.trim();
    if (!s) return false;
    // Support simple tag, #id, .class, [attr], [attr='val'], [attr*='val' i]
    let rem = s;
    const tagMatch = rem.match(/^([a-z0-9]+)/i);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rem = rem.slice(tagMatch[0].length);
    }
    const idMatch = rem.match(/#([a-zA-Z0-9_-]+)/);
    if (idMatch) {
      if (el.id !== idMatch[1]) return false;
      rem = rem.replace(idMatch[0], '');
    }
    const classMatches = [...rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
    for (const cm of classMatches) {
      const classes = String(el.className || '').split(/\s+/);
      if (!classes.includes(cm[1])) return false;
      rem = rem.replace(cm[0], '');
    }
    const attrMatches = [...rem.matchAll(/\[([a-zA-Z0-9_-]+)(?:(\*?=)['"]([^'"]*)['"](\s*i)?)?\]/g)];
    for (const am of attrMatches) {
      const [, attr, op, val, ci] = am;
      const actual = el.getAttribute(attr);
      if (actual === null) return false;
      if (op === '=') {
        if (ci ? actual.toLowerCase() !== val.toLowerCase() : actual !== val) return false;
      } else if (op === '*=') {
        if (ci ? !actual.toLowerCase().includes(val.toLowerCase()) : !actual.includes(val)) return false;
      }
    }
    return true;
  }

  function matchesChain(el, chain) {
    const parts = chain.trim().split(/\s+/);
    if (!matchesSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      let found = false;
      while (cur) {
        if (matchesSimple(cur, parts[i])) {
          found = true;
          cur = cur.parentNode;
          break;
        }
        cur = cur.parentNode;
      }
      if (!found) return false;
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return selector.split(',').some((part) => matchesChain(el, part));
  }

  function walk(node, out) {
    for (const child of node.children) {
      out.push(child);
      walk(child, out);
    }
  }

  function queryAll(root, selector) {
    const all = [];
    walk(root, all);
    return all.filter((el) => matchesSelector(el, selector));
  }

  const doc = new MockEventTarget();
  doc.documentElement = new MockElement('html');
  doc.head = new MockElement('head');
  doc.body = new MockElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.title = '';
  doc.readyState = 'complete';
  doc.hidden = false;
  doc.fullscreenElement = null;
  doc.createElement = (tag) => new MockElement(tag);
  doc.getElementById = (id) => {
    const all = [];
    walk(doc.documentElement, all);
    return all.find((el) => el.id === id) || null;
  };
  doc.querySelector = (sel) => queryAll(doc.documentElement, sel)[0] || null;
  doc.querySelectorAll = (sel) => queryAll(doc.documentElement, sel);

  const urlObj = new URL(initialHref);
  const win = new MockEventTarget();
  win.location = {
    get href() {
      return urlObj.href;
    },
    set href(v) {
      const next = new URL(v, urlObj.origin);
      urlObj.href = next.href;
    },
    get origin() {
      return urlObj.origin;
    },
    get pathname() {
      return urlObj.pathname;
    },
    replace(v) {
      this.replacedWith = v;
      const next = new URL(v, urlObj.origin);
      urlObj.href = next.href;
    },
    assign(v) {
      this.assignedWith = v;
    },
  };
  win.navigation = new MockEventTarget();
  win.postMessage = () => {};

  const observers = [];
  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.connected = false;
      this.target = null;
      this.observeCalls = 0;
      this.disconnectCalls = 0;
      observers.push(this);
    }
    observe(target) {
      this.connected = true;
      this.target = target;
      this.observeCalls += 1;
    }
    disconnect() {
      this.connected = false;
      this.disconnectCalls += 1;
    }
    trigger(records = [{ target: doc.body, addedNodes: [new MockElement('span')], removedNodes: [] }]) {
      if (this.connected) this.cb(records, this);
    }
  }

  const sessionMap = new Map();
  const mockSessionStorage = {
    getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
    setItem: (k, v) => sessionMap.set(k, String(v)),
    removeItem: (k) => sessionMap.delete(k),
  };

  return { doc, win, observers, MockMutationObserver, mockSessionStorage, MockElement };
}

function withMockEnv(initialHref, fn) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    sessionStorage: globalThis.sessionStorage,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    fetch: globalThis.fetch,
  };
  const env = createMockDom(initialHref);
  globalThis.window = env.win;
  globalThis.document = env.doc;
  globalThis.MutationObserver = env.MockMutationObserver;
  globalThis.sessionStorage = env.mockSessionStorage;

  const restore = () => {
    try {
      removeBadge();
      removeToast();
    } catch (_) {}
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.MutationObserver = prev.MutationObserver;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.fetch = prev.fetch;
  };

  try {
    const res = fn(env);
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('createEvaluationScheduler prevents 60Hz MutationObserver starvation and allows CMS preemption', () => {
  let clock = 1000;
  let nextId = 1;
  const activeTimers = new Map();
  const runs = [];

  const scheduler = createEvaluationScheduler(
    (force) => {
      runs.push({ at: clock, force });
    },
    {
      maxWaitMs: 500,
      now: () => clock,
      setTimer: (fn, ms) => {
        const id = nextId++;
        activeTimers.set(id, { fn, fireAt: clock + ms });
        return id;
      },
      clearTimer: (id) => {
        activeTimers.delete(id);
      },
    }
  );

  const advanceTo = (target) => {
    while (true) {
      let earliestId = null;
      let earliest = Infinity;
      for (const [id, t] of activeTimers.entries()) {
        if (t.fireAt <= target && t.fireAt < earliest) {
          earliest = t.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const timer = activeTimers.get(earliestId);
      activeTimers.delete(earliestId);
      clock = timer.fireAt;
      timer.fn();
    }
    clock = target;
  };

  // Simulate 60Hz MutationObserver (every 16ms) + CMS arriving at +150ms
  scheduler.schedule(350); // t=1000 -> armed for t=1350
  for (let t = 1016; t < 1150; t += 16) {
    advanceTo(t);
    scheduler.schedule(350); // must NOT push back t=1350
  }
  assert.equal(activeTimers.size, 1);

  // CMS arrives at t=1150 with delay=120 -> MUST preempt to t=1270!
  advanceTo(1150);
  scheduler.schedule(120);
  for (let t = 1166; t <= 1266; t += 16) {
    advanceTo(t);
    scheduler.schedule(350); // 60Hz MO must NOT push back t=1270!
  }
  assert.equal(runs.length, 0);

  advanceTo(1270);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].at, 1270);
  assert.equal(runs[0].force, false);

  // Force upgrade without pushing deadline back
  advanceTo(2000);
  scheduler.schedule(180, false); // armed for 2180
  advanceTo(2050);
  scheduler.schedule(350, true); // upgrades force=true, keeps 2180
  advanceTo(2180);
  assert.equal(runs.length, 2);
  assert.equal(runs[1].at, 2180);
  assert.equal(runs[1].force, true);

  // Backoff delay (1400ms) is respected until preempted by shorter CMS delay
  advanceTo(3000);
  scheduler.schedule(1400);
  advanceTo(3500);
  assert.equal(runs.length, 2);
  scheduler.schedule(120); // preempts to 3620
  advanceTo(3620);
  assert.equal(runs.length, 3);
  assert.equal(runs[2].at, 3620);

  // Cancel clears pending timer cleanly
  advanceTo(4000);
  scheduler.schedule(200);
  assert.equal(scheduler.isPending(), true);
  scheduler.cancel();
  assert.equal(scheduler.isPending(), false);
  advanceTo(5000);
  assert.equal(runs.length, 3);
});

test('badge.js dirty-checks identical props, avoids innerHTML/XSS, removes backdropFilter, and toggles cleanly on fullscreen', () => {
  withMockEnv('https://www.crunchyroll.com/watch/EP220/departure', ({ doc }) => {
    renderBadge({
      type: EPISODE_TYPE.MIXED,
      showTitle: '<img src=x onerror=alert(1)>',
      epNum: 220,
      verified: true,
      skippedPaused: false,
    });

    const el = doc.getElementById('afs-episode-badge');
    assert.ok(el);
    assert.equal(el.innerHTMLWrites, 0, 'badge must never use innerHTML');
    assert.equal(el.style.backdropFilter, undefined, 'backdropFilter blur must be removed');
    assert.equal(el.style.contain, 'layout style paint');
    assert.equal(el.style.background, 'rgba(20, 21, 25, 0.95)');
    assert.equal(el.children.length, 3);
    assert.equal(el.children[1].textContent, 'MIXED CANON');
    assert.equal(el.children[2].textContent, 'Ep 220');

    const initialTextWrites = el.children[1].textWrites + el.children[2].textWrites;

    // 200 identical calls must be O(1) no-ops with zero DOM writes
    for (let i = 0; i < 200; i++) {
      renderBadge({
        type: EPISODE_TYPE.MIXED,
        showTitle: '<img src=x onerror=alert(1)>',
        epNum: 220,
        verified: true,
        skippedPaused: false,
      });
    }
    assert.equal(
      el.children[1].textWrites + el.children[2].textWrites,
      initialTextWrites,
      'identical renderBadge calls must not rewrite child textContent'
    );

    // Fullscreen toggle hides/shows without removing DOM node
    assert.equal(setBadgeHidden(true), true);
    assert.equal(el.style.display, 'none');
    assert.equal(doc.getElementById('afs-episode-badge'), el);

    assert.equal(setBadgeHidden(false), true);
    assert.equal(el.style.display, 'inline-flex');
    assert.equal(doc.getElementById('afs-episode-badge'), el);

    removeBadge();
    assert.equal(doc.getElementById('afs-episode-badge'), null);
    assert.equal(setBadgeHidden(false), false);
  });
});

test('toast.js prevents mouseleave timer leaks, Toast A->B fade-out race, and duplicate pre-DOMContentLoaded listeners', async () => {
  await withMockEnv('https://www.crunchyroll.com/watch/EP220/departure', async ({ doc, win }) => {
    // 1. Pre-DOMContentLoaded deduplication
    const savedBody = doc.body;
    doc.body = null;
    showToast({ title: 'First', durationMs: 5000 });
    showToast({ title: 'Second', durationMs: 5000 });
    showToast({ title: 'Latest', durationMs: 5000 });
    assert.equal(win.listenerCount('DOMContentLoaded'), 1, 'should register only one DOMContentLoaded listener');

    doc.body = savedBody;
    win.dispatchEvent({ type: 'DOMContentLoaded' });
    const mounted = doc.getElementById('afs-skip-toast');
    assert.ok(mounted);
    assert.equal(mounted.querySelector('.afs-toast-title').textContent, 'Latest');
    assert.equal(mounted.style.backdropFilter, undefined);
    assert.equal(mounted.style.contain, 'layout style paint');
    removeToast();

    // 2. Track real timer creation/cancellation across mouseleave bursts
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const liveTimers = new Set();
    globalThis.setTimeout = (fn, ms) => {
      const id = origSetTimeout(() => {
        liveTimers.delete(id);
        fn();
      }, ms);
      liveTimers.add(id);
      return id;
    };
    globalThis.clearTimeout = (id) => {
      liveTimers.delete(id);
      return origClearTimeout(id);
    };

    try {
      showToast({ title: 'Hover Test', durationMs: 5000 });
      const host = doc.getElementById('afs-skip-toast');
      for (let i = 0; i < 50; i++) {
        host.dispatchEvent({ type: 'mouseleave' });
      }
      assert.equal(liveTimers.size, 1, 'repeated mouseleave must never leak timers');
      removeToast();
      assert.equal(liveTimers.size, 0, 'removeToast must clear all pending timers');

      // 3. Toast A -> B fade-out race: Toast A starts 200ms fade-out, Toast B appears 40ms later
      showToast({ title: 'Toast A', durationMs: 30 });
      await new Promise((r) => origSetTimeout(r, 60)); // Toast A is now mid-fade (fadeTimer pending)
      showToast({ title: 'Toast B', durationMs: 5000 });
      await new Promise((r) => origSetTimeout(r, 240)); // Past Toast A's 200ms fade deadline

      const surviving = doc.getElementById('afs-skip-toast');
      assert.ok(surviving, 'Toast B must survive past Toast A fade-out deadline');
      assert.equal(surviving.querySelector('.afs-toast-title').textContent, 'Toast B');

      removeToast();
      assert.equal(liveTimers.size, 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});

test('controller negative-caches non-episodic OVA (episode_number: null), disconnects observer on safe/non-watch pages, and supports clean start/stop', async () => {
  await withMockEnv('https://www.crunchyroll.com/watch/G9SPECIAL1/ova-special', async ({ doc, win, observers }) => {
    let cmsFetchCount = 0;
    const statusUpdates = [];

    globalThis.fetch = async (url) => {
      cmsFetchCount += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: [
              {
                id: 'G9SPECIAL1',
                type: 'episode',
                title: 'Special OVA',
                episode_metadata: {
                  id: 'G9SPECIAL1',
                  series_id: 'GY9PJ5KWR',
                  series_title: 'Naruto',
                  episode_number: null,
                },
              },
            ],
          };
        },
      };
    };

    const storage = {
      async get() {
        return {};
      },
      async set() {},
    };
    const dataClient = {
      async getIndex() {
        return { shows: {} };
      },
      async getCrunchyrollMappings() {
        return {};
      },
      async getShowDetails() {
        return null;
      },
    };

    const controller = createCrunchyrollController({
      storage,
      dataClient,
      onStatusChange: (s) => statusUpdates.push(s),
    });

    // Idempotent start()
    controller.start();
    controller.start();
    assert.equal(win.listenerCount('message'), 1, 'idempotent start must not duplicate message listeners');
    assert.equal(win.listenerCount('fullscreenchange'), 1);

    // Provide Bearer auth token via MAIN-world message
    win.dispatchEvent({
      type: 'message',
      origin: win.location.origin,
      data: { source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' },
    });

    // Wait for initial evaluation (120ms)
    await new Promise((r) => setTimeout(r, 250));

    assert.equal(cmsFetchCount, 1, 'non-episodic OVA should fetch CMS at most once');
    assert.equal(statusUpdates.length, 1, 'should publish non-episodic status once');
    assert.equal(statusUpdates[0].verifyReason, 'non-episodic');
    assert.equal(
      observers.every((o) => !o.connected),
      true,
      'MutationObserver must be disconnected once OVA is marked non-episodic'
    );

    // Simulate 10 subtitle mutations — must trigger 0 extra CMS fetches and 0 extra IPCs
    for (let i = 0; i < 10; i++) {
      for (const o of observers) o.trigger();
    }
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(cmsFetchCount, 1, 'subtitle mutations must not trigger extra CMS fetches on OVA');
    assert.equal(statusUpdates.length, 1, 'subtitle mutations must not trigger extra status IPCs');

    // Navigate to non-watch /series/ page -> observer stays disconnected
    win.location.href = 'https://www.crunchyroll.com/series/GY9PJ5KWR/naruto';
    win.navigation.dispatchEvent({ type: 'currententrychange' });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      observers.every((o) => !o.connected),
      true,
      'MutationObserver must stay disconnected on /series/* pages'
    );

    // Clean stop() removes all listeners
    controller.stop();
    assert.equal(win.listenerCount('message'), 0);
    assert.equal(win.listenerCount('popstate'), 0);
    assert.equal(win.listenerCount('fullscreenchange'), 0);
    assert.equal(win.navigation.listenerCount('currententrychange'), 0);
  });
});

test('detectFromDom and clickNextEpisodeFallback use fast targeted selectors', () => {
  withMockEnv('https://www.crunchyroll.com/watch/EP143/naruto', ({ doc }) => {
    const info = doc.createElement('div');
    info.className = 'erc-current-media-info';
    const link = doc.createElement('a');
    link.setAttribute('href', '/series/GY9PJ5KWR/naruto');
    link.textContent = 'Naruto';
    const h1 = doc.createElement('h1');
    h1.textContent = 'E143 - Tonton! I am Counting on You!';
    info.appendChild(link);
    info.appendChild(h1);
    doc.body.appendChild(info);

    const nextBtn = doc.createElement('button');
    nextBtn.setAttribute('aria-label', 'Next Episode');
    doc.body.appendChild(nextBtn);

    const meta = detectFromDom();
    assert.equal(meta.seriesId, 'GY9PJ5KWR');
    assert.equal(meta.seriesTitle, 'Naruto');
    assert.equal(meta.episodeNumber, 143);

    const clicked = clickNextEpisodeFallback();
    assert.equal(clicked, true);
    assert.equal(nextBtn.clicks, 1);
  });
});

test('controller negative-caches double-404 episodes and handles fullscreenchange without re-evaluating', async () => {
  await withMockEnv('https://www.crunchyroll.com/watch/G9MISSING404/trailer', async ({ doc, win, observers }) => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return { ok: false, status: 404, async json() { return { data: [] }; } };
    };

    const storage = { async get() { return {}; }, async set() {} };
    const dataClient = {
      async getIndex() { return { shows: {} }; },
      async getCrunchyrollMappings() { return {}; },
      async getShowDetails() { return null; },
    };

    const statusEvents = [];
    const controller = createCrunchyrollController({
      storage,
      dataClient,
      onStatusChange: (s) => statusEvents.push(s),
    });
    controller.start();

    win.dispatchEvent({
      type: 'message',
      origin: win.location.origin,
      data: { source: 'afs-cr-main', type: 'auth', token: 'Bearer test-token' },
    });

    await new Promise((r) => setTimeout(r, 250));
    assert.equal(fetchCalls, 2, 'double-404 should try /objects and /episodes once each');
    assert.equal(observers.every((o) => !o.connected), true, 'observer must disconnect after double-404 negative cache');

    // Render a badge and toggle fullscreen 5x -> must NOT trigger any re-evaluation or status IPC
    renderBadge({ type: EPISODE_TYPE.MANGA_CANON, showTitle: 'Naruto', epNum: 1 });
    const badge = doc.getElementById('afs-episode-badge');
    const statusCountBefore = statusEvents.length;
    const fetchCountBefore = fetchCalls;

    for (let i = 0; i < 5; i++) {
      doc.fullscreenElement = doc.body;
      win.dispatchEvent({ type: 'fullscreenchange' });
      assert.equal(badge.style.display, 'none');

      doc.fullscreenElement = null;
      win.dispatchEvent({ type: 'fullscreenchange' });
      assert.equal(badge.style.display, 'inline-flex');
    }

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(statusEvents.length, statusCountBefore, 'fullscreenchange must not trigger status IPCs');
    assert.equal(fetchCalls, fetchCountBefore, 'fullscreenchange must not trigger CMS fetches');

    controller.stop();
  });
});

