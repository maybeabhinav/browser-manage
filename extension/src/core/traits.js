// @ts-check
// An action's contract traits applied to one call (contract/actions.json, sub_actions.json): whether it works inside
// the tab's page, and the focus gate. Dispatch and the action pipeline read them here, so no handler can skip them.
// Pure.
import { ACTIONS, SUB_ACTIONS } from '../gen/contract.js';
import { fail } from './errors.js';

/**
 * Whether a browser_action sub-action acts on the tab itself through chrome.tabs (no page script, no debugger).
 * @param {unknown} subAction
 */
export const isTabLevel = subAction =>
  typeof subAction === 'string' && Object.hasOwn(SUB_ACTIONS, subAction) && SUB_ACTIONS[subAction].tabLevel === true;

/**
 * Whether a call works inside a tab's page (page scripts or the debugger), from its action's inPage trait: dispatch
 * refuses a browser page and loads an unloaded tab only for these. Needs a numeric tabId; false for unknown actions.
 * @param {string} action
 * @param {Record<string, unknown>} payload
 */
export function inPageCall(action, payload) {
  // The trait first: an action that never works in a page reads no tabId it doesn't declare (CT4)
  if (!Object.hasOwn(ACTIONS, action) || ACTIONS[action].inPage === false) return false;
  if (typeof payload?.tabId !== 'number') return false;
  return inPageWhen(ACTIONS[action].inPage, payload);
}

/**
 * @param {unknown} trait true | false | {anyKey: [...]} | {equals: {k: v}} | {subAction: 'notTabLevel'}
 * @param {Record<string, unknown>} p
 */
function inPageWhen(trait, p) {
  if (typeof trait === 'boolean') return trait;
  const t = /** @type {Record<string, any>} */ (trait);
  // BASE's truthiness test: ref 0 and text "" don't count
  if (t.anyKey) return t.anyKey.some((/** @type {string} */ k) => !!p[k]);
  if (t.equals) return Object.entries(t.equals).every(([k, v]) => p[k] === v);
  if (t.subAction === 'notTabLevel') return !isTabLevel(p.action);
  throw new TypeError(`unknown inPage trait ${JSON.stringify(trait)}`);
}

/**
 * Whether a call would take focus, from its trait: an action's focus ({whenKey: k}: when payload[k] is truthy), or a
 * browser_action sub-action's (focus: true).
 * @param {string} action
 * @param {Record<string, unknown>} payload
 */
export function wantsFocus(action, payload) {
  if (action === 'action') {
    const sub = payload?.action;
    return typeof sub === 'string' && Object.hasOwn(SUB_ACTIONS, sub) && SUB_ACTIONS[sub].focus === true;
  }
  const focus = Object.hasOwn(ACTIONS, action) ? ACTIONS[action].focus : null;
  return !!focus && !!payload?.[focus.whenKey];
}

/**
 * Agents (native callers) must opt in to anything that pulls the user's window or tab into focus: the failure to
 * answer, or null when allowed. Popup calls are a human, always allowed. what names the call in the refusal.
 * @param {Record<string, unknown>} payload
 * @param {{ source?: string } | undefined} ctx
 * @param {string} what
 */
export function focusBlocked(payload, ctx, what) {
  if (ctx?.source !== 'native' || payload?.allowFocus === true) return null;
  return fail(`${what} would take focus of the user's browser window; pass allow_focus=true to do it anyway`);
}
