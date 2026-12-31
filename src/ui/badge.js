/**
 * Subtle on-page episode classification badge (Canon / Mixed / Anime Canon / Filler).
 * Auto-hides during HTML5 fullscreen playback and can be toggled off in settings.
 */

import { EPISODE_TYPE } from '../core/filler-engine.js';

const BADGE_ID = 'afs-episode-badge';

const BADGE_STYLES = {
  [EPISODE_TYPE.MANGA_CANON]: {
    label: 'CANON',
    accent: '#22c55e',
    bg: 'rgba(20, 21, 25, 0.92)',
  },
  [EPISODE_TYPE.CANON_OR_MIXED]: {
    label: 'CANON',
    accent: '#22c55e',
    bg: 'rgba(20, 21, 25, 0.92)',
  },
  [EPISODE_TYPE.MIXED]: {
    label: 'MIXED CANON',
    accent: '#f59e0b',
    bg: 'rgba(20, 21, 25, 0.92)',
  },
  [EPISODE_TYPE.ANIME_CANON]: {
    label: 'ANIME CANON',
    accent: '#3b82f6',
    bg: 'rgba(20, 21, 25, 0.92)',
  },
  [EPISODE_TYPE.FILLER]: {
    label: 'FILLER',
    accent: '#ef4444',
    bg: 'rgba(20, 21, 25, 0.92)',
  },
};

export function removeBadge() {
  const el = document.getElementById(BADGE_ID);
  if (el) el.remove();
}

export function renderBadge({ type, showTitle, epNum, verified = true, skippedPaused = false }) {
  if (!document.body) return;
  const styleCfg = BADGE_STYLES[type];
  if (!styleCfg) {
    removeBadge();
    return;
  }

  // Hide while watching in fullscreen so it never distracts
  if (document.fullscreenElement) {
    removeBadge();
    return;
  }

  let el = document.getElementById(BADGE_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = BADGE_ID;
    el.setAttribute('data-afs-badge', 'true');
    Object.assign(el.style, {
      position: 'fixed',
      bottom: '24px',
      left: '24px',
      zIndex: '2147483640',
      display: 'inline-flex',
      alignItems: 'center',
      gap: '8px',
      padding: '6px 11px',
      borderRadius: '999px',
      fontFamily: 'Lato, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      fontSize: '12px',
      fontWeight: '700',
      color: '#ffffff',
      boxShadow: '0 6px 18px rgba(0, 0, 0, 0.4)',
      backdropFilter: 'blur(6px)',
      userSelect: 'none',
      pointerEvents: 'auto',
      cursor: 'default',
    });
    document.body.appendChild(el);
  }

  el.style.background = styleCfg.bg;
  el.style.border = `1px solid ${styleCfg.accent}`;
  el.setAttribute('data-afs-type', type);

  const epTag = Number.isInteger(epNum) ? `Ep ${epNum}` : '';
  const suffix = !verified ? ' (unverified)' : skippedPaused ? ' (paused)' : '';

  el.textContent = '';

  const dotEl = document.createElement('span');
  Object.assign(dotEl.style, {
    width: '8px',
    height: '8px',
    borderRadius: '50%',
    background: styleCfg.accent,
    display: 'inline-block',
  });
  el.appendChild(dotEl);

  const labelEl = document.createElement('span');
  labelEl.textContent = styleCfg.label;
  el.appendChild(labelEl);

  if (epTag) {
    const epEl = document.createElement('span');
    epEl.style.color = '#c7cad1';
    epEl.style.fontWeight = '500';
    epEl.textContent = `${epTag}${suffix}`;
    el.appendChild(epEl);
  }

  el.title = `${showTitle || 'Anime'} ${epTag} — ${styleCfg.label}${suffix}`;
}
