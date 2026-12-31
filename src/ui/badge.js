/**
 * Subtle on-page episode classification badge (Canon / Mixed / Anime Canon / Filler).
 * Auto-hides during HTML5 fullscreen playback and can be toggled off in settings.
 */

import { EPISODE_TYPE } from '../core/filler-engine.js';

const BADGE_ID = 'afs-episode-badge';
const BADGE_BG = 'rgba(20, 21, 25, 0.95)';

const BADGE_STYLES = {
  [EPISODE_TYPE.MANGA_CANON]: {
    label: 'CANON',
    accent: '#22c55e',
    bg: BADGE_BG,
  },
  [EPISODE_TYPE.CANON_OR_MIXED]: {
    label: 'CANON',
    accent: '#22c55e',
    bg: BADGE_BG,
  },
  [EPISODE_TYPE.MIXED]: {
    label: 'MIXED CANON',
    accent: '#f59e0b',
    bg: BADGE_BG,
  },
  [EPISODE_TYPE.ANIME_CANON]: {
    label: 'ANIME CANON',
    accent: '#3b82f6',
    bg: BADGE_BG,
  },
  [EPISODE_TYPE.FILLER]: {
    label: 'FILLER',
    accent: '#ef4444',
    bg: BADGE_BG,
  },
};

let badgeNodes = null;
let lastBadgeKey = null;
let badgeHidden = false;

function getConnectedBadgeNodes() {
  if (badgeNodes && badgeNodes.el && badgeNodes.el.isConnected) {
    return badgeNodes;
  }
  badgeNodes = null;
  lastBadgeKey = null;
  return null;
}

export function removeBadge() {
  lastBadgeKey = null;
  badgeHidden = false;
  const cachedEl = badgeNodes ? badgeNodes.el : null;
  badgeNodes = null;
  if (cachedEl && cachedEl.isConnected) {
    cachedEl.remove();
  }
  const el = document.getElementById(BADGE_ID);
  if (el) el.remove();
}

export function setBadgeHidden(hidden) {
  badgeHidden = Boolean(hidden);
  const cached = getConnectedBadgeNodes();
  const el = cached ? cached.el : document.getElementById(BADGE_ID);
  if (!el) return false;
  const targetDisplay = badgeHidden ? 'none' : 'inline-flex';
  if (el.style.display !== targetDisplay) {
    el.style.display = targetDisplay;
  }
  return true;
}

export function renderBadge({ type, showTitle, epNum, verified = true, skippedPaused = false }) {
  if (!document.body) return;
  const styleCfg = BADGE_STYLES[type];
  if (!styleCfg) {
    removeBadge();
    return;
  }

  const isHidden = Boolean(document.fullscreenElement) || badgeHidden;
  const targetDisplay = isHidden ? 'none' : 'inline-flex';
  const epKey = Number.isInteger(epNum) ? epNum : '';
  const nextKey = `${type}|${showTitle || ''}|${epKey}|${verified ? 1 : 0}|${skippedPaused ? 1 : 0}`;

  let nodes = getConnectedBadgeNodes();
  if (nodes && nextKey === lastBadgeKey) {
    if (nodes.el.style.display !== targetDisplay) {
      nodes.el.style.display = targetDisplay;
    }
    return;
  }

  if (!nodes) {
    const stale = document.getElementById(BADGE_ID);
    if (stale) stale.remove();

    const el = document.createElement('div');
    el.id = BADGE_ID;
    el.setAttribute('data-afs-badge', 'true');
    Object.assign(el.style, {
      position: 'fixed',
      bottom: '24px',
      left: '24px',
      zIndex: '2147483640',
      display: targetDisplay,
      alignItems: 'center',
      gap: '8px',
      padding: '6px 11px',
      borderRadius: '999px',
      fontFamily: 'Lato, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      fontSize: '12px',
      fontWeight: '700',
      color: '#ffffff',
      boxShadow: '0 6px 18px rgba(0, 0, 0, 0.4)',
      contain: 'layout style paint',
      userSelect: 'none',
      pointerEvents: 'auto',
      cursor: 'default',
    });

    const dotEl = document.createElement('span');
    Object.assign(dotEl.style, {
      width: '8px',
      height: '8px',
      borderRadius: '50%',
      display: 'inline-block',
      flexShrink: '0',
    });

    const labelEl = document.createElement('span');

    const metaEl = document.createElement('span');
    Object.assign(metaEl.style, {
      color: '#c7cad1',
      fontWeight: '500',
    });

    el.appendChild(dotEl);
    el.appendChild(labelEl);
    el.appendChild(metaEl);
    document.body.appendChild(el);

    nodes = { el, dotEl, labelEl, metaEl };
    badgeNodes = nodes;
  }

  const { el, dotEl, labelEl, metaEl } = nodes;
  if (el.style.display !== targetDisplay) {
    el.style.display = targetDisplay;
  }
  el.style.background = styleCfg.bg;
  el.style.border = `1px solid ${styleCfg.accent}`;
  el.setAttribute('data-afs-type', type);

  dotEl.style.background = styleCfg.accent;
  labelEl.textContent = styleCfg.label;

  const epTag = Number.isInteger(epNum) ? `Ep ${epNum}` : '';
  const suffix = !verified ? ' (unverified)' : skippedPaused ? ' (paused)' : '';
  if (epTag) {
    metaEl.textContent = `${epTag}${suffix}`;
    if (metaEl.style.display === 'none') metaEl.style.display = '';
  } else {
    metaEl.textContent = '';
    metaEl.style.display = 'none';
  }

  el.title = `${showTitle || 'Anime'} ${epTag} — ${styleCfg.label}${suffix}`;
  lastBadgeKey = nextKey;
}
