/**
 * Extension Toolbar Popup Controller (Chrome & Firefox MV3).
 * Bundled/copied into dist/<browser>/popup/popup.js.
 */

const extApi = typeof browser !== 'undefined' ? browser : typeof chrome !== 'undefined' ? chrome : null;
const SETTINGS_KEY = 'afs_settings_v1';
const CACHE_INDEX_KEY = 'afs_cache_index_v1';

const SUPPORTED_TAB_URL_RE = /^https?:\/\/(?:www\.crunchyroll\.com|127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i;

export function isSupportedTabUrl(url) {
  return typeof url === 'string' && SUPPORTED_TAB_URL_RE.test(url);
}

const DEFAULT_SETTINGS = {
  enabled: true,
  watchMode: 'pure_filler',
  showBadge: true,
  disabledSeries: {},
  manualOverrides: {},
};

function initPopup() {
  const el = {
    toggleEnabled: document.getElementById('toggle-enabled'),
    verdictPill: document.getElementById('verdict-pill'),
    showTitle: document.getElementById('show-title'),
    episodeMeta: document.getElementById('episode-meta'),
    perShowRow: document.getElementById('per-show-row'),
    toggleShowEnabled: document.getElementById('toggle-show-enabled'),
    watchMode: document.getElementById('watch-mode'),
    toggleBadge: document.getElementById('toggle-badge'),
    overrideCard: document.getElementById('override-card'),
    overrideSlug: document.getElementById('override-slug'),
    slugDatalist: document.getElementById('afl-slug-list'),
    btnSaveOverride: document.getElementById('btn-save-override'),
    btnResetOverride: document.getElementById('btn-reset-override'),
    btnClearAllowed: document.getElementById('btn-clear-allowed'),
    btnRefreshData: document.getElementById('btn-refresh-data'),
    btnCopyDebug: document.getElementById('btn-copy-debug'),
    feedback: document.getElementById('feedback'),
  };

  if (!el.toggleEnabled) return;

  let currentSettings = { ...DEFAULT_SETTINGS };
  let currentTab = null;
  let currentStatus = null;
  let datalistPopulated = false;
  let datalistLoading = null;

  function setFeedback(msg) {
    el.feedback.textContent = msg;
    if (msg) {
      setTimeout(() => {
        if (el.feedback.textContent === msg) el.feedback.textContent = '';
      }, 3000);
    }
  }

  async function getSettings() {
    const res = await extApi.storage.local.get(SETTINGS_KEY);
    const raw = res[SETTINGS_KEY] || {};
    return {
      ...DEFAULT_SETTINGS,
      ...raw,
      disabledSeries: { ...(raw.disabledSeries || {}) },
      manualOverrides: { ...(raw.manualOverrides || {}) },
    };
  }

  async function persistSettings(next) {
    currentSettings = next;
    await extApi.storage.local.set({ [SETTINGS_KEY]: next });
  }

  function renderVerdictPill(type, state) {
    el.verdictPill.className = 'pill';
    if (state === 'unmapped') {
      el.verdictPill.textContent = 'UNMAPPED';
      el.verdictPill.classList.add('pill-neutral');
      return;
    }
    switch (type) {
      case 'manga_canon':
      case 'canon_or_mixed':
        el.verdictPill.textContent = 'CANON';
        el.verdictPill.classList.add('pill-canon');
        break;
      case 'mixed_canon_filler':
        el.verdictPill.textContent = 'MIXED';
        el.verdictPill.classList.add('pill-mixed');
        break;
      case 'anime_canon':
        el.verdictPill.textContent = 'ANIME CANON';
        el.verdictPill.classList.add('pill-anime-canon');
        break;
      case 'filler':
        el.verdictPill.textContent = 'FILLER';
        el.verdictPill.classList.add('pill-filler');
        break;
      default:
        el.verdictPill.textContent = state === 'watching' ? 'ACTIVE' : 'IDLE';
        el.verdictPill.classList.add('pill-neutral');
    }
  }

  function renderStatus() {
    el.toggleEnabled.checked = currentSettings.enabled !== false;
    el.watchMode.value = currentSettings.watchMode || 'pure_filler';
    el.toggleBadge.checked = currentSettings.showBadge !== false;

    if (!currentStatus || currentStatus.state === 'not-watching' || currentStatus.state === 'idle') {
      renderVerdictPill('unknown', 'idle');
      el.showTitle.textContent = 'Open a Crunchyroll episode to start';
      el.episodeMeta.textContent = 'Auto-skip activates on crunchyroll.com/watch/*';
      el.perShowRow.classList.add('hidden');
      el.overrideCard.classList.add('hidden');
      return;
    }

    renderVerdictPill(currentStatus.episodeType, currentStatus.state);
    el.showTitle.textContent = currentStatus.seriesTitle || currentStatus.seriesId || 'Detected Crunchyroll Episode';

    const parts = [];
    if (currentStatus.absoluteEpisodeNumber) {
      if (
        currentStatus.rawEpisodeNumber &&
        currentStatus.rawEpisodeNumber !== currentStatus.absoluteEpisodeNumber
      ) {
        parts.push(`Season Ep ${currentStatus.rawEpisodeNumber} \u2192 Abs Ep ${currentStatus.absoluteEpisodeNumber}`);
      } else {
        parts.push(`Ep ${currentStatus.absoluteEpisodeNumber}`);
      }
    } else if (currentStatus.rawEpisodeNumber) {
      parts.push(`Ep ${currentStatus.rawEpisodeNumber}`);
    }
    if (currentStatus.aflSlug) parts.push(`AFL: ${currentStatus.aflSlug}`);
    if (currentStatus.detectionMode) parts.push(currentStatus.detectionMode.toUpperCase());
    el.episodeMeta.textContent = parts.join(' \u00b7 ') || 'Detecting metadata\u2026';

    if (currentStatus.seriesId) {
      const sid = currentStatus.seriesId.toUpperCase();
      el.perShowRow.classList.remove('hidden');
      el.toggleShowEnabled.checked = !currentSettings.disabledSeries[sid];

      el.overrideCard.classList.remove('hidden');
      el.overrideSlug.value = currentSettings.manualOverrides[sid] || currentStatus.aflSlug || '';
    } else {
      el.perShowRow.classList.add('hidden');
      el.overrideCard.classList.add('hidden');
    }
  }

  async function populateSlugDatalist() {
    if (datalistPopulated) return;
    if (datalistLoading) return datalistLoading;
    datalistLoading = (async () => {
      try {
        let indexShows = null;
        try {
          const bgRes = await extApi.runtime.sendMessage({
            type: 'AFS_CACHE_GET',
            key: CACHE_INDEX_KEY,
          });
          if (bgRes && bgRes.ok && bgRes.value?.value?.shows) {
            indexShows = bgRes.value.value.shows;
          }
        } catch (_) {}

        if (!indexShows) {
          const cached = await extApi.storage.local.get(CACHE_INDEX_KEY);
          indexShows = cached?.[CACHE_INDEX_KEY]?.value?.shows || {};
        }

        const slugs = Object.keys(indexShows).sort();
        const frag = document.createDocumentFragment();
        for (const slug of slugs) {
          const opt = document.createElement('option');
          opt.value = slug;
          opt.label = indexShows[slug]?.title || slug;
          frag.appendChild(opt);
        }
        el.slugDatalist.replaceChildren(frag);
        datalistPopulated = true;
      } catch (_) {
      } finally {
        datalistLoading = null;
      }
    })();
    return datalistLoading;
  }

  async function loadCurrentTabStatus() {
    const tabs = await extApi.tabs.query({ active: true, currentWindow: true });
    currentTab = tabs[0] || null;
    if (!currentTab?.id || !isSupportedTabUrl(currentTab.url)) return null;

    try {
      const direct = await extApi.tabs.sendMessage(currentTab.id, { type: 'AFS_GET_STATUS' });
      if (direct && direct.ok && direct.status) return direct.status;
    } catch (_) {}

    return null;
  }

  el.overrideSlug.addEventListener('pointerdown', () => {
    populateSlugDatalist();
  });

  el.overrideSlug.addEventListener('focus', () => {
    populateSlugDatalist();
  });

  el.toggleEnabled.addEventListener('change', async () => {
    await persistSettings({ ...currentSettings, enabled: el.toggleEnabled.checked });
    setFeedback(el.toggleEnabled.checked ? 'Auto-skip enabled' : 'Auto-skip paused');
  });

  el.toggleShowEnabled.addEventListener('change', async () => {
    if (!currentStatus?.seriesId) return;
    const sid = currentStatus.seriesId.toUpperCase();
    const nextDisabled = { ...currentSettings.disabledSeries };
    if (el.toggleShowEnabled.checked) {
      delete nextDisabled[sid];
    } else {
      nextDisabled[sid] = true;
    }
    await persistSettings({ ...currentSettings, disabledSeries: nextDisabled });
    setFeedback(el.toggleShowEnabled.checked ? 'Enabled for this show' : 'Paused for this show');
  });

  el.watchMode.addEventListener('change', async () => {
    await persistSettings({ ...currentSettings, watchMode: el.watchMode.value });
    setFeedback('Watch mode updated');
  });

  el.toggleBadge.addEventListener('change', async () => {
    await persistSettings({ ...currentSettings, showBadge: el.toggleBadge.checked });
    setFeedback(el.toggleBadge.checked ? 'Badge enabled' : 'Badge hidden');
  });

  el.btnSaveOverride.addEventListener('click', async () => {
    if (!currentStatus?.seriesId) return;
    const slug = el.overrideSlug.value.trim().toLowerCase();
    if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
      setFeedback('Enter a valid slug (e.g. naruto-shippuden)');
      return;
    }
    const sid = currentStatus.seriesId.toUpperCase();
    const nextOverrides = { ...currentSettings.manualOverrides, [sid]: slug };
    await persistSettings({ ...currentSettings, manualOverrides: nextOverrides });
    setFeedback(`Linked ${sid} \u2192 ${slug}`);
    setTimeout(async () => {
      currentStatus = await loadCurrentTabStatus();
      renderStatus();
    }, 400);
  });

  el.btnResetOverride.addEventListener('click', async () => {
    if (!currentStatus?.seriesId) return;
    const sid = currentStatus.seriesId.toUpperCase();
    const nextOverrides = { ...currentSettings.manualOverrides };
    delete nextOverrides[sid];
    await persistSettings({ ...currentSettings, manualOverrides: nextOverrides });
    setFeedback('Override cleared');
    setTimeout(async () => {
      currentStatus = await loadCurrentTabStatus();
      renderStatus();
    }, 400);
  });

  el.btnClearAllowed.addEventListener('click', async () => {
    if (currentTab?.id && isSupportedTabUrl(currentTab.url)) {
      try {
        await extApi.tabs.sendMessage(currentTab.id, { type: 'AFS_CLEAR_ALLOWLIST' });
        setFeedback('Cleared "Watch anyway" list for this tab');
        return;
      } catch (_) {}
    }
    setFeedback('Open a Crunchyroll watch tab first');
  });

  el.btnRefreshData.addEventListener('click', async () => {
    datalistPopulated = false;
    let handledByTab = false;
    if (currentTab?.id && isSupportedTabUrl(currentTab.url)) {
      try {
        const res = await extApi.tabs.sendMessage(currentTab.id, { type: 'AFS_REFRESH_DATA' });
        handledByTab = Boolean(res && res.ok);
      } catch (_) {}
    }
    if (!handledByTab) {
      try {
        await extApi.runtime.sendMessage({ type: 'AFS_CACHE_CLEAR' });
      } catch (_) {}
      try {
        const all = await extApi.storage.local.get(null);
        const legacyKeys = Object.keys(all || {}).filter((k) => k.startsWith('afs_cache_'));
        if (legacyKeys.length > 0) {
          await extApi.storage.local.remove(legacyKeys);
        }
      } catch (_) {}
    }
    setFeedback('Filler cache cleared & refreshing');
  });

  el.btnCopyDebug.addEventListener('click', async () => {
    const payload = {
      version: extApi.runtime.getManifest().version,
      settings: currentSettings,
      status: currentStatus,
    };
    const text = JSON.stringify(payload, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setFeedback('Debug info copied to clipboard!');
    } catch {
      setFeedback('Clipboard unavailable — check console');
      console.log('[Anime Filler Skipper Debug]', text);
    }
  });

  async function init() {
    const [settings, status] = await Promise.all([getSettings(), loadCurrentTabStatus()]);
    currentSettings = settings;
    currentStatus = status;
    renderStatus();
  }

  init();
}

if (typeof document !== 'undefined') {
  initPopup();
}
