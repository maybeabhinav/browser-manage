// @ts-check
// How an input action (click, type, key, scroll) answers: after its settle wait, with where the tab is; and the DOM
// fallback's answer as such a result.
import { sleep } from '../../core/async.js';
import { NOT_SCRIPTABLE, fail } from '../../core/errors.js';
import { tabUrl } from '../../platform/tabs.js';
import { notFound } from '../../services/targets.js';

/** @typedef {import('./validate.js').Query} Query */

// DOM-fallback results say so: untrusted events fill plain forms but editors ignore them, so ok alone isn't proof
export const SYNTHETIC_WARNING = 'synthetic DOM events, not real input: plain forms take them, but editors like Google '
  + 'Sheets/Docs and canvas apps ignore them. Read the result back; for editors focus with type/key + selector (real '
  + 'input, works on hidden tabs too)';

/**
 * An input action's success: after q.wait (the page reacts), with the tab's url (null, and tabClosed, once it's gone).
 * Several elements carried a clicked text: the visible one was clicked, and textMatches says so, so the caller can
 * check `hit`.
 * @param {number} tabId
 * @param {Query} q
 * @param {Record<string, unknown>} [extra]
 */
export async function settled(tabId, q, extra = {}) {
  await sleep(q.wait);
  const many = (q.textMatches ?? 0) > 1 ? { textMatches: q.textMatches } : {};
  const url = await tabUrl(tabId);
  return { ok: true, ...extra, ...many, url, ...(url === null ? { tabClosed: true } : {}) };
}

/**
 * The DOM fallback's answer ('ok', { ok, hit } or a reason) as the action's result; no answer at all is the page that
 * takes no script.
 * @param {number} tabId
 * @param {Query} q
 * @param {any} r
 * @param {string} mode
 */
export function domResult(tabId, q, r, mode) {
  if (r == null) return fail(NOT_SCRIPTABLE);
  if (r !== 'ok' && !r?.ok) return fail(r === 'no element' && q.selector ? notFound(q) : `${q.action} (${mode}): ${r}`);
  return settled(tabId, q, { mode, ...(r?.hit ? { hit: r.hit } : {}), warning: SYNTHETIC_WARNING });
}
