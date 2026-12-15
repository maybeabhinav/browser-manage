// In-page functions for fake visible mode (services/visible.js)

// Runs in every new document before the page's own scripts (and once in the live page's main frame; iframes that were
// already loaded aren't covered): visibilityState/hidden say visible, and the browser's own visibilitychange events are
// swallowed so the app never hears "hidden" (pagehide/blur still go through). Own properties on `document` shadow the
// prototype's getters, so turning the mode off just deletes them, in the main frame and in every iframe the script ran
// in while the mode was on
export function spoof() {
  if (window.__bmVisible) return 'already';
  const props = { visibilityState: 'visible', hidden: false, webkitVisibilityState: 'visible', webkitHidden: false };
  for (const [k, v] of Object.entries(props)) Object.defineProperty(document, k, { configurable: true, get: () => v });
  let allow = false;
  const swallow = e => { if (!allow) e.stopImmediatePropagation(); };
  window.addEventListener('visibilitychange', swallow, true);
  const wake = () => {
    if (!window.__bmVisible) return;
    allow = true;
    try {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    } finally {
      allow = false;
    }
  };
  window.__bmVisible = { off: () => {
    for (const k of Object.keys(props)) delete document[k];
    window.removeEventListener('visibilitychange', swallow, true);
    delete window.__bmVisible;
    document.dispatchEvent(new Event('visibilitychange'));
  } };
  // Apps that paused when the tab went hidden resume on this
  if (document.readyState !== 'loading') wake();
  else document.addEventListener('DOMContentLoaded', wake, { once: true });
  return 'on';
}

// Turn the spoof off in this document: 'off', or 'none' when it wasn't on
export function unspoof() {
  return window.__bmVisible ? (window.__bmVisible.off(), 'off') : 'none';
}
