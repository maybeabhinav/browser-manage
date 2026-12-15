// @ts-check
// browser_action's arguments: checked before anything else runs (snapshot, attach, page script), so a call refused
// here changed nothing (AC1); the first problem found is the one named. Then normalized for the steps after. Pure.
import { MAX_COORD, MAX_WAIT_MS, SCROLL_DELTA_Y, SETTLE_MS, SUB_ACTIONS } from '../../gen/contract.js';
import { messageOf } from '../../core/errors.js';
import { keyEvent } from '../../core/keys.js';
import { badRef, refSelector } from '../../services/targets.js';

/** @typedef {import('../../gen/contract.js').ActionPayload} Payload */
/**
 * The payload as the steps after validation read it (normalizeAction): a ref as its selector, the defaults filled in;
 * a click text=... target adds its match count (services/targets.js)
 * @typedef {Payload & { wait: number, deltaX: number, deltaY: number, textMatches?: number, byText?: boolean }} Query
 */

/**
 * A number in lo..hi (false for NaN and for anything that isn't a number).
 * @param {unknown} v
 * @param {number} lo
 * @param {number} hi
 */
const within = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi;

/**
 * What's wrong with an action's arguments, or null.
 * @param {unknown} tabId
 * @param {Payload} p
 */
export function validateAction(tabId, p) {
  if (typeof tabId !== 'number') return 'tabId (number) required';
  if (!Object.hasOwn(SUB_ACTIONS, p.action)) return `unknown action: ${p.action}`;
  return badNumbers(p) || badKey(p) || badTarget(p);
}

/**
 * What's wrong with the numbers an action was given, or null: absurd ones would reach CDP input events or hold the
 * call open.
 * @param {Payload} p
 */
function badNumbers(p) {
  for (const k of /** @type {const} */ (['x', 'y'])) {
    if (p[k] != null && !within(p[k], 0, MAX_COORD)) return `${k} must be a number of CSS px in 0..${MAX_COORD}`;
  }
  for (const k of /** @type {const} */ (['deltaX', 'deltaY'])) {
    if (p[k] != null && !within(p[k], -MAX_COORD, MAX_COORD)) return `${k} must be a number of px within ±${MAX_COORD}`;
  }
  if (p.wait != null && !within(p.wait, 0, MAX_WAIT_MS)) return `wait must be 0..${MAX_WAIT_MS} ms`;
  return null;
}

/**
 * What's wrong with a key action's key, or null: checked before anything is sent, since key with a selector focuses
 * that element first, and an unknown key name or modifier would then fail after the focus had already moved.
 * @param {Payload} p
 */
function badKey(p) {
  if (p.action !== 'key') return null;
  if (!p.key) return 'key needs key (e.g. Enter, Tab, Escape, ArrowDown, Shift+Tab, Meta+a)';
  try {
    keyEvent(p.key);
    return null;
  } catch (e) {
    return messageOf(e);
  }
}

/**
 * What's wrong with what the action goes to (its ref, a url, a click's target, type's text), or null.
 * @param {Payload} p
 */
const badTarget = p => badRef(p) || badUrl(p) || badClickTarget(p) || badText(p);

/** @param {Payload} p */
const badUrl = p => (p.action === 'navigate' && !/^https?:\/\//.test(p.url || '')
  ? 'navigate needs an http(s) url' : null);

/**
 * A click without a selector or ref needs text or x,y: without a target the click would go to document.activeElement
 * (<body>) and report ok for nothing.
 * @param {Payload} p
 */
function badClickTarget(p) {
  if (p.action !== 'click' || p.selector != null || p.ref != null) return null;
  const text = typeof p.text === 'string' && p.text.trim();
  if (p.x == null && !text) return 'click needs a target: selector, ref, text or x/y';
  if (p.x != null && p.y == null) return 'click needs x,y, selector or ref';
  return null;
}

/** @param {Payload} p */
const badText = p => (p.action === 'type' && typeof p.text !== 'string' ? 'type needs text' : null);

/**
 * The action as the steps after validation read it: a ref as its selector, the defaults filled in (p unchanged).
 * @param {Payload} p
 * @returns {Query}
 */
export const normalizeAction = p => ({
  ...p, selector: p.ref != null ? refSelector(p.ref) : p.selector, wait: p.wait ?? SETTLE_MS,
  deltaX: p.deltaX || 0, deltaY: p.deltaY ?? SCROLL_DELTA_Y,
});
