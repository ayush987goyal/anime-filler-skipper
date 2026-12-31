/**
 * Non-intrusive Crunchyroll-styled toast notification with hover-pause timer
 * and optional action button (e.g. "Watch Ep X anyway").
 */

const TOAST_ID = 'afs-skip-toast';
let dismissTimer = null;
let fadeTimer = null;
let toastRafId = null;
let activeToastHost = null;
let pendingToastOptions = null;
let toastDomReadyAttached = false;

function clearToastDismissTimers() {
  if (dismissTimer !== null) {
    clearTimeout(dismissTimer);
    dismissTimer = null;
  }
  if (fadeTimer !== null) {
    clearTimeout(fadeTimer);
    fadeTimer = null;
  }
}

function clearAllToastTimers() {
  clearToastDismissTimers();
  if (toastRafId !== null) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(toastRafId);
    }
    toastRafId = null;
  }
}

export function removeToast() {
  clearAllToastTimers();
  pendingToastOptions = null;
  const currentHost = activeToastHost;
  activeToastHost = null;
  if (currentHost && currentHost.parentNode) {
    currentHost.remove();
  }
  const existing = document.getElementById(TOAST_ID);
  if (existing) existing.remove();
}

export function showToast({ title, subtitle = '', actionLabel = '', onAction = null, durationMs = 10000 }) {
  if (!document.body) {
    pendingToastOptions = { title, subtitle, actionLabel, onAction, durationMs };
    if (!toastDomReadyAttached) {
      toastDomReadyAttached = true;
      window.addEventListener(
        'DOMContentLoaded',
        () => {
          toastDomReadyAttached = false;
          const next = pendingToastOptions;
          pendingToastOptions = null;
          if (next) showToast(next);
        },
        { once: true }
      );
    }
    return;
  }

  removeToast();

  const host = document.createElement('div');
  host.id = TOAST_ID;
  host.setAttribute('role', 'status');
  host.setAttribute('data-afs-toast', 'true');
  Object.assign(host.style, {
    position: 'fixed',
    bottom: '24px',
    right: '24px',
    zIndex: '2147483647',
    maxWidth: '410px',
    background: 'rgba(20, 21, 25, 0.96)',
    color: '#ffffff',
    border: '1px solid rgba(244, 117, 33, 0.65)',
    borderLeft: '4px solid #f47521',
    borderRadius: '10px',
    padding: '14px 16px',
    boxShadow: '0 10px 30px rgba(0, 0, 0, 0.55)',
    fontFamily: 'Lato, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    fontSize: '13.5px',
    lineHeight: '1.4',
    contain: 'layout style paint',
    transition: 'opacity 0.2s ease, transform 0.2s ease',
    opacity: '0',
    transform: 'translateY(10px)',
  });

  const topRow = document.createElement('div');
  Object.assign(topRow.style, {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '12px',
  });

  const textCol = document.createElement('div');
  const titleEl = document.createElement('div');
  titleEl.className = 'afs-toast-title';
  titleEl.textContent = title;
  Object.assign(titleEl.style, {
    fontWeight: '700',
    fontSize: '14px',
    color: '#ffffff',
    marginBottom: subtitle ? '4px' : '0',
  });
  textCol.appendChild(titleEl);

  if (subtitle) {
    const subEl = document.createElement('div');
    subEl.className = 'afs-toast-subtitle';
    subEl.textContent = subtitle;
    Object.assign(subEl.style, {
      color: '#c7cad1',
      fontSize: '12.5px',
    });
    textCol.appendChild(subEl);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '\u00d7';
  closeBtn.setAttribute('aria-label', 'Dismiss');
  Object.assign(closeBtn.style, {
    background: 'transparent',
    border: 'none',
    color: '#9aa0a6',
    fontSize: '18px',
    lineHeight: '1',
    cursor: 'pointer',
    padding: '0 2px',
    flexShrink: '0',
  });
  closeBtn.addEventListener('click', removeToast);

  topRow.appendChild(textCol);
  topRow.appendChild(closeBtn);
  host.appendChild(topRow);

  if (actionLabel && typeof onAction === 'function') {
    const btnRow = document.createElement('div');
    Object.assign(btnRow.style, {
      marginTop: '10px',
      display: 'flex',
      gap: '8px',
    });

    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'afs-toast-action';
    actionBtn.textContent = actionLabel;
    Object.assign(actionBtn.style, {
      background: '#f47521',
      color: '#141519',
      border: 'none',
      borderRadius: '6px',
      padding: '6px 12px',
      fontSize: '12.5px',
      fontWeight: '700',
      cursor: 'pointer',
    });
    actionBtn.addEventListener('mouseenter', () => {
      actionBtn.style.background = '#ff8a3d';
    });
    actionBtn.addEventListener('mouseleave', () => {
      actionBtn.style.background = '#f47521';
    });
    actionBtn.addEventListener('click', () => {
      removeToast();
      onAction();
    });

    btnRow.appendChild(actionBtn);
    host.appendChild(btnRow);
  }

  activeToastHost = host;
  document.body.appendChild(host);

  if (typeof requestAnimationFrame === 'function') {
    toastRafId = requestAnimationFrame(() => {
      toastRafId = null;
      if (activeToastHost === host) {
        host.style.opacity = '1';
        host.style.transform = 'translateY(0)';
      }
    });
  } else {
    host.style.opacity = '1';
    host.style.transform = 'translateY(0)';
  }

  const startTimer = () => {
    if (activeToastHost !== host || !host.isConnected) return;
    clearToastDismissTimers();
    if (durationMs > 0) {
      dismissTimer = setTimeout(() => {
        dismissTimer = null;
        if (activeToastHost !== host) return;
        host.style.opacity = '0';
        host.style.transform = 'translateY(10px)';
        fadeTimer = setTimeout(() => {
          fadeTimer = null;
          if (activeToastHost === host) {
            removeToast();
          }
        }, 200);
      }, durationMs);
    }
  };

  host.addEventListener('mouseenter', () => {
    if (activeToastHost !== host) return;
    const wasFading = fadeTimer !== null;
    clearToastDismissTimers();
    if (wasFading) {
      host.style.opacity = '1';
      host.style.transform = 'translateY(0)';
    }
  });
  host.addEventListener('mouseleave', startTimer);
  startTimer();
}
