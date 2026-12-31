/**
 * MAIN-world passive network & SPA route observer for Crunchyroll.
 *
 * In Manifest V3 extensions this runs in `"world": "MAIN"` at `document_start`,
 * avoiding any `unsafeWindow` hacks. It NEVER modifies Crunchyroll requests; it
 * only observes same-origin Bearer tokens and episode-specific `/content/v2/cms/`
 * JSON payloads, projects them to slim scalar episode records, and relays them
 * to the isolated content script over a dedicated `MessageChannel` `MessagePort`.
 */

(function installCrunchyrollMainWorldHook() {
  'use strict';

  if (window.__AFS_CR_HOOK_INSTALLED__) return;
  window.__AFS_CR_HOOK_INSTALLED__ = true;

  const MSG_SOURCE = 'afs-cr-main';
  const ISO_SOURCE = 'afs-cr-isolated';
  const MAX_PRE_HANDSHAKE_EPISODES = 50;
  const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
  const EPISODE_CMS_RE = /^\/content\/v2\/cms\/(?:objects\/[^/?#]+|episodes\/[^/?#]+|seasons\/[^/?#]+\/episodes)\/?$/;

  let lastAuthHeader = null;
  let isolatedPort = null;
  let handshakeDone = false;
  const preHandshakeCms = [];
  let preHandshakeEpisodeCount = 0;

  function isSameOriginUrl(url, origin) {
    if (!url) return false;
    const c0 = url.charCodeAt(0);
    if (c0 === 47 /* '/' */) {
      return url.charCodeAt(1) !== 47;
    }
    if (url.startsWith(origin)) {
      const next = url.charCodeAt(origin.length);
      return Number.isNaN(next) || next === 47 || next === 63 || next === 35;
    }
    if (c0 === 104 /* 'h' */ && (url.startsWith('https://') || url.startsWith('http://'))) {
      return false;
    }
    return !HAS_SCHEME_RE.test(url);
  }

  function extractFetchUrl(input) {
    if (typeof input === 'string') return input;
    if (!input || typeof input !== 'object') return '';
    if (typeof input.url === 'string') return input.url;
    if (typeof input.href === 'string') return input.href;
    return '';
  }

  function isEpisodeCmsUrl(url, origin) {
    const idx = url.indexOf('/content/v2/cms/');
    if (idx === -1) return false;
    if (idx !== 0 && !(idx === origin.length && url.startsWith(origin))) return false;
    let end = url.length;
    const q = url.indexOf('?', idx);
    if (q !== -1 && q < end) end = q;
    const h = url.indexOf('#', idx);
    if (h !== -1 && h < end) end = h;
    return EPISODE_CMS_RE.test(url.slice(idx, end));
  }

  function projectSlimEpisode(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const hasMeta = raw.episode_metadata && typeof raw.episode_metadata === 'object';
    if (raw.type && raw.type !== 'episode' && !hasMeta) return null;
    if (
      raw.type !== 'episode' &&
      !hasMeta &&
      raw.episode_number === undefined &&
      raw.episode === undefined &&
      raw.sequence_number === undefined
    ) {
      return null;
    }

    const meta = hasMeta ? raw.episode_metadata : raw;
    const id = raw.id || meta.id;
    if (!id) return null;

    const epNumRaw =
      meta.episode_number ??
      raw.episode_number ??
      meta.episode ??
      raw.episode ??
      meta.sequence_number ??
      raw.sequence_number;
    const epNum =
      typeof epNumRaw === 'number'
        ? epNumRaw
        : /^\d+$/.test(String(epNumRaw || '').trim())
          ? parseInt(String(epNumRaw).trim(), 10)
          : null;
    if (!Number.isInteger(epNum)) return null;

    return {
      id: String(id),
      slug_title: String(raw.slug_title || meta.slug_title || ''),
      title: String(raw.title || meta.title || ''),
      series_id: String(meta.series_id || raw.series_id || ''),
      series_title: String(meta.series_title || raw.series_title || ''),
      season_id: String(meta.season_id || raw.season_id || ''),
      season_title: String(meta.season_title || raw.season_title || ''),
      season_number: Number(meta.season_number ?? raw.season_number ?? 0) || 0,
      audio_locale: String(meta.audio_locale || raw.audio_locale || ''),
      episode_air_date: String(meta.episode_air_date || raw.episode_air_date || ''),
      episode_number: epNum,
    };
  }

  function extractSlimEpisodes(json) {
    if (!json || typeof json !== 'object') return [];
    const items = Array.isArray(json.data) ? json.data : json.data ? [json.data] : [];
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const slim = projectSlimEpisode(items[i]);
      if (slim) out.push(slim);
    }
    return out;
  }

  function postToIsolated(payload) {
    const message = { source: MSG_SOURCE, ...payload };
    try {
      if (isolatedPort) {
        isolatedPort.postMessage(message);
      } else {
        window.postMessage(message, window.location.origin);
      }
    } catch (_) {}
  }

  function recordAuth(auth) {
    if (!auth) return;
    const str = typeof auth === 'string' ? auth : String(auth);
    if (str === lastAuthHeader) return;
    if (!/^Bearer\s+/i.test(str)) return;
    lastAuthHeader = str;
    if (handshakeDone) {
      postToIsolated({ type: 'auth', token: str });
    }
  }

  function recordCms(url, json) {
    const episodes = extractSlimEpisodes(json);
    if (episodes.length === 0) return;

    if (handshakeDone) {
      postToIsolated({ type: 'cms', url, data: { data: episodes } });
      return;
    }

    const toStore =
      episodes.length > MAX_PRE_HANDSHAKE_EPISODES
        ? episodes.slice(0, MAX_PRE_HANDSHAKE_EPISODES)
        : episodes;

    while (preHandshakeEpisodeCount + toStore.length > MAX_PRE_HANDSHAKE_EPISODES && preHandshakeCms.length > 0) {
      const oldest = preHandshakeCms[0];
      const overflow = preHandshakeEpisodeCount + toStore.length - MAX_PRE_HANDSHAKE_EPISODES;
      if (oldest.episodes.length <= overflow) {
        preHandshakeCms.shift();
        preHandshakeEpisodeCount -= oldest.episodes.length;
      } else {
        oldest.episodes = oldest.episodes.slice(overflow);
        preHandshakeEpisodeCount -= overflow;
      }
    }

    preHandshakeCms.push({ url, episodes: toStore });
    preHandshakeEpisodeCount += toStore.length;
  }

  function inspectHeaders(headers) {
    if (!headers) return;
    const HeadersCtor = window.Headers || (typeof Headers !== 'undefined' ? Headers : null);
    if (HeadersCtor && headers instanceof HeadersCtor) {
      const auth = headers.get('authorization');
      if (auth) recordAuth(auth);
    } else if (Array.isArray(headers)) {
      for (let i = 0; i < headers.length; i++) {
        const pair = headers[i];
        if (!pair) continue;
        const k = pair[0];
        if (
          typeof k === 'string' &&
          k.length === 13 &&
          (k === 'Authorization' || k === 'authorization' || k.toLowerCase() === 'authorization')
        ) {
          recordAuth(pair[1]);
          return;
        }
      }
    } else if (typeof headers === 'object') {
      if (typeof headers.Authorization === 'string') {
        recordAuth(headers.Authorization);
        return;
      }
      if (typeof headers.authorization === 'string') {
        recordAuth(headers.authorization);
        return;
      }
      for (const k in headers) {
        if (k.length === 13 && k.toLowerCase() === 'authorization') {
          recordAuth(headers[k]);
          return;
        }
      }
    }
  }

  // Upgrade to dedicated MessagePort when isolated content script announces readiness,
  // replay bounded pre-handshake state, clear buffer, and remove window listener.
  function onHandshakeMessage(event) {
    if (event.origin !== window.location.origin) return;
    if (event.source && event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== ISO_SOURCE || msg.type !== 'handshake') return;

    const port = event.ports && event.ports[0];
    if (port) {
      isolatedPort = port;
    }
    handshakeDone = true;
    window.removeEventListener('message', onHandshakeMessage);

    if (isolatedPort) {
      postToIsolated({ type: 'handshake-ack' });
    }
    if (lastAuthHeader) {
      postToIsolated({ type: 'auth', token: lastAuthHeader });
    }
    if (preHandshakeCms.length > 0) {
      for (let i = 0; i < preHandshakeCms.length; i++) {
        const entry = preHandshakeCms[i];
        postToIsolated({ type: 'cms', url: entry.url, data: { data: entry.episodes } });
      }
      preHandshakeCms.length = 0;
      preHandshakeEpisodeCount = 0;
    }
  }

  window.addEventListener('message', onHandshakeMessage);

  // 1. Passive fetch hook (episode CMS endpoints only)
  try {
    const origFetch = window.fetch.bind(window);
    window.fetch = function afsPatchedFetch(input, init) {
      const origin = window.location.origin;
      const url = extractFetchUrl(input);
      const isSameOrigin = isSameOriginUrl(url, origin);
      if (isSameOrigin) {
        if (init && init.headers) inspectHeaders(init.headers);
        if (input && typeof input === 'object' && input.headers) inspectHeaders(input.headers);
      }

      const promise = origFetch(input, init);
      if (isSameOrigin && isEpisodeCmsUrl(url, origin)) {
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

  // 2. Passive XMLHttpRequest header hook (strictly scoped to same-origin XHRs)
  try {
    const XHRProto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (XHRProto && typeof XHRProto.open === 'function' && typeof XHRProto.setRequestHeader === 'function') {
      const sameOriginXhrs = new WeakSet();
      const origOpen = XHRProto.open;
      const origSetHeader = XHRProto.setRequestHeader;

      XHRProto.open = function afsPatchedXhrOpen(_method, url) {
        try {
          const urlStr = typeof url === 'string' ? url : url && typeof url.href === 'string' ? url.href : '';
          if (isSameOriginUrl(urlStr, window.location.origin)) {
            sameOriginXhrs.add(this);
          } else {
            sameOriginXhrs.delete(this);
          }
        } catch (_) {}
        return origOpen.apply(this, arguments);
      };

      XHRProto.setRequestHeader = function afsPatchedXhrSetRequestHeader(name, value) {
        if (
          sameOriginXhrs.has(this) &&
          typeof name === 'string' &&
          name.length === 13 &&
          (name === 'Authorization' || name === 'authorization' || name.toLowerCase() === 'authorization')
        ) {
          recordAuth(value);
        }
        return origSetHeader.apply(this, arguments);
      };
    }
  } catch (_) {}

  // 3. Passive SPA history navigation hook (only emit when href changes)
  try {
    const origPush = window.history && window.history.pushState;
    if (typeof origPush === 'function') {
      window.history.pushState = function afsPatchedPushState() {
        const prevHref = window.location.href;
        const ret = origPush.apply(this, arguments);
        const nextHref = window.location.href;
        if (nextHref !== prevHref && handshakeDone) {
          postToIsolated({ type: 'route', href: nextHref });
        }
        return ret;
      };
    }
    const origReplace = window.history && window.history.replaceState;
    if (typeof origReplace === 'function') {
      window.history.replaceState = function afsPatchedReplaceState() {
        const prevHref = window.location.href;
        const ret = origReplace.apply(this, arguments);
        const nextHref = window.location.href;
        if (nextHref !== prevHref && handshakeDone) {
          postToIsolated({ type: 'route', href: nextHref });
        }
        return ret;
      };
    }
  } catch (_) {}

  // Announce readiness in case the isolated content script loaded before main-world.js
  try {
    window.postMessage({ source: MSG_SOURCE, type: 'ready' }, window.location.origin);
  } catch (_) {}
})();
