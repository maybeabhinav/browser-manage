// --- What an action targets: a ref or selector (the selector it stands for, and what the agent hears when it isn't on
// the page), and click text=... found by its visible text and marked for the selector path ---
import { inPage } from './cdp.js';
import { markByText, unmarkText } from './page.js';

// read_page refs are data-bm-ref attributes; accept "ref_12", "12" or 12
export function refSelector(ref) {
  const n = String(ref).replace(/\D/g, '');
  return n ? `[data-bm-ref="${n}"]` : null;
}

// The selector a call targets: its ref's, else its own selector (null for a ref without digits)
export const targetSelector = p => (p.ref != null ? refSelector(p.ref) : p.selector);
// What the agent hears when that target isn't on the page
export const notFound = p => (p.ref != null ? `ref ${p.ref} not found (page changed? read the page again)`
  : p.byText ? `the element with text "${p.text}" disappeared before the click (the page changed); try again`
    : `selector not found: ${p.selector}`);

const noop = () => {};

// click text=... (no selector, ref or x/y): mark the element with an attribute of this call's own, so the input
// clicks it through the selector path; release() removes the mark (not awaited: the click may have started a
// navigation, and the answer doesn't depend on it). Any other action goes on as it is. { q, release } or { error }
export async function resolveTarget(tabId, q) {
  if (q.action !== 'click' || q.selector != null || q.x != null) return { q, release: noop };
  const mark = `data-bm-text-${crypto.randomUUID().slice(0, 8)}`;
  let m;
  try {
    m = await inPage(tabId, markByText, [q.text, mark]);
  } catch (e) {
    return { error: e.message };
  }
  if (!m || m.error) return { error: m?.error || `no element with text "${q.text}"` };
  return {
    q: { ...q, selector: m.selector, textMatches: m.matches, byText: true },
    release: () => { inPage(tabId, unmarkText, [mark]).catch(() => {}); },
  };
}
