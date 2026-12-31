/**
 * MAIN-world passive network & SPA route observer for Crunchyroll.
 *
 * In Manifest V3 extensions this runs in `"world": "MAIN"` at `document_start`,
 * avoiding any `unsafeWindow` hacks. It NEVER modifies Crunchyroll requests; it
 * only observes same-origin Bearer tokens and `/content/v2/cms/` JSON payloads
 * and relays them to the isolated content script via `window.postMessage`.
 */

(function installCrunchyrollMainWorldHook() {
  'use strict';

  if (window.__AFS_CR_HOOK_INSTALLED__) return;
  window.__AFS_CR_HOOK_INSTALLED__ = true;

  const MSG_SOURCE = 'afs-cr-main';
  const ISO_SOURCE = 'afs-cr-isolated';

  let lastAuthHeader = null;
  const recentCmsPayloads = [];
  const MAX_RECENT_PAYLOADS = 12;

  function postToIsolated(payload) {
    try {
      window.postMessage({ source: MSG_SOURCE, ...payload }, window.location.origin);
    } catch (_) {}
  }

  function recordAuth(auth) {
    if (!auth || !/^Bearer\s+/i.test(String(auth))) return;
    const str = String(auth);
    if (str !== lastAuthHeader) {
      lastAuthHeader = str;
      postToIsolated({ type: 'auth', token: str });
    }
  }

  function recordCms(url, data) {
    const entry = { type: 'cms', url, data };
    recentCmsPayloads.push(entry);
    if (recentCmsPayloads.length > MAX_RECENT_PAYLOADS) recentCmsPayloads.shift();
    postToIsolated(entry);
  }

  function inspectHeaders(headers) {
    if (!headers) return;
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
      recordAuth(headers.get('authorization') || headers.get('Authorization'));
    } else if (Array.isArray(headers)) {
      for (const [k, v] of headers) {
        if (String(k).toLowerCase() === 'authorization') recordAuth(v);
      }
    } else if (typeof headers === 'object') {
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === 'authorization') recordAuth(headers[k]);
      }
    }
  }

  // Replay captured state when isolated content script announces readiness
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.source !== ISO_SOURCE || msg.type !== 'handshake') return;
    if (lastAuthHeader) postToIsolated({ type: 'auth', token: lastAuthHeader });
    for (const entry of recentCmsPayloads) postToIsolated(entry);
  });

  // 1. Passive fetch hook
  try {
    const origFetch = window.fetch.bind(window);
    window.fetch = function afsPatchedFetch(input, init) {
      const url = typeof input === 'string' ? input : input && input.url ? input.url : '';
      const isSameOrigin = url.startsWith('/') || url.startsWith(window.location.origin);
      if (isSameOrigin) {
        if (init && init.headers) inspectHeaders(init.headers);
        if (input && typeof input === 'object' && input.headers) inspectHeaders(input.headers);
      }

      const promise = origFetch(input, init);
      if (isSameOrigin && url.includes('/content/v2/cms/')) {
        promise
          .then((res) => {
            if (!res || !res.ok) return;
            return res
              .clone()
              .json()
              .then((json) => recordCms(url, json))
              .catch(() => {});
          })
          .catch(() => {});
      }
      return promise;
    };
  } catch (_) {}

  // 2. Passive XMLHttpRequest header hook
  try {
    const origSetHeader = window.XMLHttpRequest.prototype.setRequestHeader;
    window.XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      if (String(name).toLowerCase() === 'authorization') recordAuth(value);
      return origSetHeader.apply(this, arguments);
    };
  } catch (_) {}

  // 3. Passive SPA history navigation hook
  try {
    const origPush = window.history.pushState;
    window.history.pushState = function () {
      const ret = origPush.apply(this, arguments);
      postToIsolated({ type: 'route', href: window.location.href });
      return ret;
    };
    const origReplace = window.history.replaceState;
    window.history.replaceState = function () {
      const ret = origReplace.apply(this, arguments);
      postToIsolated({ type: 'route', href: window.location.href });
      return ret;
    };
  } catch (_) {}
})();
