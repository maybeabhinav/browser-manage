// @ts-check
// What an action targets: a ref or selector (the selector it stands for, and what the agent hears when it isn't on the
// page), and click text=... found by its visible text and marked for the selector path.
import { fail, isFailure, messageOf } from '../core/errors.js';
import { runInPageMaybe } from '../platform/scripting.js';
import { markByText, unmarkText } from '../gen/page.js';

/** @typedef {import('../core/errors.js').Failure} Failure */
/**
 * What these read of a call's target (browser_action's, get_page_text's, download's payload): a click text=... target
 * adds byText and textMatches
 * @typedef {{ action?: string, ref?: string | number | null, selector?: string | null, text?: string | null,
 *   x?: number | null, byText?: boolean, textMatches?: number }} Query
 */

// The random part of a text mark's attribute name
const MARK_ID_CHARS = 8;

/**
 * The selector of a read_page ref (a data-bm-ref attribute): accepts "ref_12", "12" or 12; null without digits.
 * @param {unknown} ref
 */
export function refSelector(ref) {
  const n = String(ref).replace(/\D/g, '');
  return n ? `[data-bm-ref="${n}"]` : null;
}

/**
 * What's wrong with a call's ref (`bad ref: <ref>`), or null.
 * @param {{ ref?: unknown }} p
 */
export const badRef = p => (p.ref != null && !refSelector(p.ref) ? `bad ref: ${String(p.ref)}` : null);

/**
 * The selector a call targets: its ref's, else its own selector (null for a ref without digits).
 * @param {{ ref?: unknown, selector?: string | null }} p
 */
export const targetSelector = p => (p.ref != null ? refSelector(p.ref) : p.selector);

/**
 * What the agent hears when that target isn't on the page.
 * @param {Query} p
 */
export const notFound = p => (p.ref != null ? `ref ${p.ref} not found (page changed? read the page again)`
  : p.byText ? `the element with text "${p.text}" disappeared before the click (the page changed); try again`
    : `selector not found: ${p.selector}`);

const noop = () => {};

/**
 * A text mark of a call's own (concurrent text targets never touch each other's marks, even on one element): its
 * attribute name, and release() removing it wherever it is (not awaited, best effort: the page may be gone).
 * @param {number} tabId
 */
export function textMark(tabId) {
  const mark = `data-bm-text-${crypto.randomUUID().slice(0, MARK_ID_CHARS)}`;
  const release = () => {
    runInPageMaybe(tabId, unmarkText, [mark]).catch(() => {}); // swallow: best effort, the page may be gone
  };
  return { mark, release };
}

/**
 * click text=... (no selector, ref or x/y): mark the element with an attribute of this call's own, so the input
 * clicks it through the selector path; release() removes the mark (not awaited: the click may have started a
 * navigation, and the answer doesn't depend on it). Any other action goes on as it is. { q, release }, or a Failure
 * (nothing was marked then).
 * @template {Query} Q
 * @param {number} tabId
 * @param {Q} q
 * @returns {Promise<{ q: Q, release: () => void } | Failure>}
 */
export async function resolveTextTarget(tabId, q) {
  if (q.action !== 'click' || q.selector != null || q.x != null) return { q, release: noop };
  const { mark, release } = textMark(tabId);
  let m;
  try {
    m = await runInPageMaybe(tabId, markByText, [q.text, mark]);
  } catch (e) {
    return fail(messageOf(e));
  }
  if (!m || m.error) return fail(m?.error || `no element with text "${q.text}"`);
  return { q: { ...q, selector: m.selector, textMatches: m.matches, byText: true }, release };
}

/**
 * fn(q) with the call's text target resolved, its mark released on every path (the answer, a failure, a throw).
 * @template {Query} Q
 * @template T
 * @param {number} tabId
 * @param {Q} q
 * @param {(q: Q) => Promise<T>} fn
 * @returns {Promise<T | Failure>}
 */
export async function withTextTarget(tabId, q, fn) {
  const t = await resolveTextTarget(tabId, q);
  if (isFailure(t)) return t;
  try {
    return await fn(t.q);
  } finally {
    t.release();
  }
}
