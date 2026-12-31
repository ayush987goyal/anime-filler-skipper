/**
 * Userscript network helper with deterministic timeouts and abort handling
 * for both GM_xmlhttpRequest and standard fetch fallback.
 */

export const USERSCRIPT_FETCH_TIMEOUT_MS = 8000;

export function createUserscriptFetcher({
  timeoutMs = USERSCRIPT_FETCH_TIMEOUT_MS,
  gmRequest = null,
  fetchImpl = null,
} = {}) {
  return function fetchJsonViaGM(url) {
    return new Promise((resolve, reject) => {
      const gm =
        typeof gmRequest === 'function'
          ? gmRequest
          : typeof GM_xmlhttpRequest === 'function'
            ? GM_xmlhttpRequest
            : null;

      if (gm) {
        gm({
          method: 'GET',
          url,
          timeout: timeoutMs,
          headers: { Accept: 'application/json' },
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              try {
                resolve(JSON.parse(res.responseText));
              } catch (err) {
                reject(err);
              }
            } else {
              const err = new Error(`HTTP ${res.status}`);
              err.status = res.status;
              reject(err);
            }
          },
          onerror: () => reject(new Error('network-error')),
          ontimeout: () => reject(new Error('timeout')),
          onabort: () => reject(new Error('aborted')),
        });
        return;
      }

      const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

      doFetch(url, controller ? { signal: controller.signal } : undefined)
        .then((r) => {
          if (r.ok) return r.json();
          const err = new Error(`HTTP ${r.status}`);
          err.status = r.status;
          return Promise.reject(err);
        })
        .then(
          (data) => {
            if (timer) clearTimeout(timer);
            resolve(data);
          },
          (err) => {
            if (timer) clearTimeout(timer);
            reject(err && err.name === 'AbortError' ? new Error('timeout') : err);
          }
        );
    });
  };
}
