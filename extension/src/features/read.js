// @ts-check
// Page reading (read_page, find, page text) and wait_for. Reading runs through chrome.scripting in the isolated world:
// no debugger needed, so it works on hidden tabs, on tabs where another extension's frame blocks the debugger, and
// never flashes the infobar.
import { CDP_MS, LIMITS, READ_PAGE_MAX_CHARS } from '../gen/contract.js';
import { NOT_SCRIPTABLE, fail, isTimeout, toFailure } from '../core/errors.js';
import { clampNumber, clampTo } from '../core/numbers.js';
import { runInPageMaybe } from '../platform/scripting.js';
import { notFound, targetSelector } from '../services/targets.js';
import { waitFor as waitUntil } from '../services/wait.js';
import { pageText, snapshotPage } from '../gen/page.js';

/** @typedef {import('../gen/contract.js').ReadPagePayload} ReadPagePayload */
/** @typedef {import('../gen/contract.js').FindInPagePayload} FindInPagePayload */
/** @typedef {import('../gen/contract.js').GetPageTextPayload} GetPageTextPayload */
/** @typedef {import('../gen/contract.js').WaitForPayload} WaitForPayload */

const ISOLATED = Object.freeze({ ms: CDP_MS, world: /** @type {const} */ ('ISOLATED') });

/**
 * A page function's answer as the action's: nothing at all is the not-scriptable failure, an answer with an error is
 * that failure (its other fields kept, in their order), anything else the answer.
 * @param {any} r
 */
const answered = r => (r == null ? fail(NOT_SCRIPTABLE) : typeof r.error === 'string' ? toFailure(r) : r);

/**
 * readPage (read_page): the accessibility-style tree of the page (filter 'interactive' or 'all'), or of a ref's
 * subtree.
 * @param {ReadPagePayload} p
 */
export async function readPage(p) {
  if (typeof p.tabId !== 'number') return fail('tabId (number) required');
  const filter = p.filter === 'all' ? 'all' : 'interactive';
  const opts = { mode: 'tree', filter, maxChars: p.maxChars || READ_PAGE_MAX_CHARS, ref: p.ref ?? null };
  return answered(await runInPageMaybe(p.tabId, snapshotPage, [opts], ISOLATED));
}

/**
 * findInPage (find): the elements matching a query.
 * @param {FindInPagePayload} p
 */
export async function findInPage(p) {
  if (typeof p.tabId !== 'number' || !p.query) return fail('tabId (number) and query required');
  return answered(await runInPageMaybe(p.tabId, snapshotPage, [{ mode: 'find', query: p.query }], ISOLATED));
}

/**
 * getPageText (get_page_text): the page's readable text; selector or ref scopes it, offset/maxChars page through it
 * (RD2: the page-text limits' range), timeoutMs bounds it (a big page can take long).
 * @param {GetPageTextPayload} p
 */
export async function getPageText(p) {
  if (typeof p.tabId !== 'number') return fail('tabId (number) required');
  const selector = targetSelector(p);
  if (p.ref != null && !selector) return fail(`bad ref: ${p.ref}`);
  const maxChars = Math.round(clampTo(p.maxChars, LIMITS.PAGE_TEXT_MAX_CHARS));
  const offset = Math.round(clampNumber(p.offset, 0, Number.MAX_SAFE_INTEGER, 0));
  const timeoutMs = clampTo(p.timeoutMs, LIMITS.PAGE_TEXT_TIMEOUT_MS);
  const scope = p.ref != null ? ` (ref ${p.ref})` : ' (selector)';
  let r;
  try {
    const opts = { selector, scope, offset, maxChars };
    r = await runInPageMaybe(p.tabId, pageText, [opts], { ms: timeoutMs, world: 'ISOLATED' });
  } catch (e) {
    if (!isTimeout(e)) throw e;
    return fail(`reading the page text timed out after ${timeoutMs}ms (a big or busy page); `
      + 'pass selector for a smaller part of it, or a larger timeout_ms');
  }
  if (r?.notFound) {
    return fail(p.ref != null ? notFound(p)
      : `selector not found: ${selector} (the page has ${r.pageChars} chars without a selector)`);
  }
  return answered(r);
}

/**
 * waitFor (wait_for): until the page shows (or, gone, no longer shows) a selector/ref and text and the URL contains
 * urlContains (services/wait.js).
 * @param {WaitForPayload} p
 */
export const waitFor = p => waitUntil(p.tabId, p);
