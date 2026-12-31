/**
 * MV3 Background Service Worker (Chrome & Firefox).
 *
 * Handles:
 *  - Scoped static JSON fetches from jsDelivr CDN (no remote code execution)
 *  - Per-tab live status tracking for the toolbar popup
 */

const extApi = typeof browser !== 'undefined' ? browser : chrome;

const ALLOWED_FETCH_PREFIX =
  'https://cdn.jsdelivr.net/gh/ayush987goyal/anime-filler-skipper@main/';
const TAB_STATUS_PREFIX = 'afs_tab_status_';
const memoryTabStatus = new Map();

async function setTabStatus(tabId, status) {
  if (tabId === undefined || tabId === null) return;
  memoryTabStatus.set(tabId, status);
  try {
    if (extApi.storage && extApi.storage.session) {
      await extApi.storage.session.set({ [`${TAB_STATUS_PREFIX}${tabId}`]: status });
    }
  } catch (_) {}
}

async function getTabStatus(tabId) {
  if (tabId === undefined || tabId === null) return null;
  if (memoryTabStatus.has(tabId)) return memoryTabStatus.get(tabId);
  try {
    if (extApi.storage && extApi.storage.session) {
      const key = `${TAB_STATUS_PREFIX}${tabId}`;
      const res = await extApi.storage.session.get(key);
      return res[key] || null;
    }
  } catch (_) {}
  return null;
}

async function fetchAllowedJson(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return { ok: false, error: 'invalid-url' };
  }
  const normalized = parsed.toString();
  if (parsed.protocol !== 'https:' || !normalized.startsWith(ALLOWED_FETCH_PREFIX)) {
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

extApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'AFS_FETCH_JSON') {
    fetchAllowedJson(message.url).then(sendResponse);
    return true;
  }

  if (message.type === 'AFS_REPORT_STATUS') {
    const tabId = sender?.tab?.id;
    setTabStatus(tabId, message.status).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === 'AFS_GET_TAB_STATUS') {
    getTabStatus(message.tabId).then((status) => sendResponse({ ok: true, status }));
    return true;
  }

  return false;
});

if (extApi.tabs && extApi.tabs.onRemoved) {
  extApi.tabs.onRemoved.addListener((tabId) => {
    memoryTabStatus.delete(tabId);
    try {
      if (extApi.storage && extApi.storage.session) {
        extApi.storage.session.remove(`${TAB_STATUS_PREFIX}${tabId}`);
      }
    } catch (_) {}
  });
}
