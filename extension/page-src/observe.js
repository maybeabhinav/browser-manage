// In-page functions for change reports and settle waits (observe.js)
import { isRendered, shadowRoots } from './lib/dom.js';
import { INTERACTIVE_SEL, firstIn, focusNews, openDialogs, pageNotes, targetState } from './lib/state.js';

// The change report's snapshot (browser_action, upload): url, title, open dialogs, notices (alerts, status and live
// regions, invalid-field messages, h1-h3), the target element's state, the focused element, how many interactive
// elements are shown and the text length; open shadow roots included. Shown means rendered (checkVisibility), not
// aria-hidden: a modal hides the page behind it that way, and that page didn't disappear
export function pageState(targetSel) {
  try {
    const roots = shadowRoots();
    const all = q => roots.flatMap(r => [...r.querySelectorAll(q)]);
    const targetEl = targetSel ? firstIn(roots, targetSel) : null;
    return {
      url: location.href, title: document.title, dialogs: openDialogs(all), notes: pageNotes(all),
      target: targetEl ? targetState(targetEl) : null, focus: focusNews(targetEl),
      elements: all(INTERACTIVE_SEL).filter(isRendered).length,
      text: document.body ? document.body.innerText.length : 0,
    };
  } catch (e) {
    return { error: `page snapshot failed: ${e && e.message}` };
  }
}

// settle's probe, cheap enough to poll: element count and text length
export function domSize() {
  return [document.getElementsByTagName('*').length, document.body ? document.body.textContent.length : 0];
}
