/**
 * MV3 Background Service Worker (Chrome & Firefox).
 *
 * Handles:
 *  - Scoped static JSON fetches from jsDelivr CDN (no remote code execution)
 *
 * Note: Per-tab live status is queried directly from the active Crunchyroll tab's
 * content script via `tabs.sendMessage(tabId, { type: 'AFS_GET_STATUS' })` so the
 * service worker never wakes up on unrelated tab closes, SPA browsing, or popup opens.
 */

const extApi = typeof browser !== 'undefined' ? browser : chrome;

const ALLOWED_FETCH_HOSTS = new Set(['cdn.jsdelivr.net', 'raw.githubusercontent.com']);

async function fetchAllowedJson(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return { ok: false, error: 'invalid-url' };
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_FETCH_HOSTS.has(parsed.hostname)) {
    return { ok: false, error: 'disallowed-host' };
  }
  try {
    const res = await fetch(parsed.toString(), {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

extApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'AFS_FETCH_JSON') {
    fetchAllowedJson(message.url).then(sendResponse);
    return true;
  }

  if (message.type === 'AFS_GET_TAB_STATUS') {
    sendResponse({ ok: true, status: null });
    return false;
  }

  return false;
});
