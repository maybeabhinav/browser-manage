// @ts-check
// The only module that touches chrome.scripting: page functions run in a tab without the debugger, in its main world
// or the extension's isolated one. No infobar, and it works where another extension's frame blocks the debugger.
import { CDP_MS } from '../gen/contract.js';
import { withTimeout } from '../core/async.js';
import { NOT_SCRIPTABLE, PageScriptError } from '../core/errors.js';

/** @typedef {{ ms?: number, world?: 'MAIN' | 'ISOLATED' }} RunOpts */

// A page function that only reads the page, run in the extension's isolated world (the page's own globals can't
// change what it sees) within the CDP budget
export const ISOLATED = Object.freeze({ ms: CDP_MS, world: /** @type {const} */ ('ISOLATED') });

/**
 * fn(...args) in the tab's top frame: the page's answer as it came (undefined or null when nothing came back: a page
 * that takes no scripts, or a function that returned nothing). Rejects with a TimeoutError after ms (default CDP_MS).
 * @param {number} tabId
 * @param {Function} fn
 * @param {unknown[]} [args]
 * @param {RunOpts} [opts]
 * @returns {Promise<any>}
 */
export async function runInPageMaybe(tabId, fn, args = [], { ms = CDP_MS, world = 'MAIN' } = {}) {
  const injected = chrome.scripting.executeScript({ target: { tabId }, world, func: /** @type {any} */ (fn), args });
  const [r] = await withTimeout(injected, ms, 'executeScript');
  return r?.result;
}

/**
 * The same, for a function that always answers: no answer at all rejects with PageScriptError(NOT_SCRIPTABLE).
 * @param {number} tabId
 * @param {Function} fn
 * @param {unknown[]} [args]
 * @param {RunOpts} [opts]
 * @returns {Promise<any>}
 */
export async function runInPage(tabId, fn, args = [], opts = {}) {
  const value = await runInPageMaybe(tabId, fn, args, opts);
  if (value == null) throw new PageScriptError(NOT_SCRIPTABLE);
  return value;
}

/**
 * fn(...args) in every frame of the tab that takes scripts (iframes included), in its main world or the extension's
 * isolated one: one answer per frame. now: without waiting for each frame to finish loading (one that never does
 * would hold the whole call for its ms).
 * @param {number} tabId
 * @param {Function} fn
 * @param {unknown[]} [args]
 * @param {RunOpts & { now?: boolean }} [opts]
 * @returns {Promise<any[]>}
 */
export async function runInFrames(tabId, fn, args = [], { ms = CDP_MS, world = 'MAIN', now = false } = {}) {
  const target = { tabId, allFrames: true };
  const func = /** @type {any} */ (fn);
  const when = now ? { injectImmediately: true } : {};
  const injected = chrome.scripting.executeScript({ target, world, func, args, ...when });
  const rs = await withTimeout(injected, ms, 'executeScript');
  return rs.map(r => r?.result);
}
