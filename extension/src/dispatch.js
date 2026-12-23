// @ts-check
// One dispatch for every caller (the native host's agents and the popup's human), with the guards every action gets
// from its contract traits, in BASE's order: unknown action → source (a popup-only action refused from native) →
// browser page (inPage) → focus (the action's focus trait) → load an unloaded tab first (inPage; refused when its turn
// came too late) → run → the wire value
// (a Failure as {error, ...fields} with the gone-tab rewrite; `loaded` after an object result's fields; anything thrown
// through classify). It never rejects (DI1), and a success with a top-level error key is a contract violation (DI2).
import {
  classify, fail, goneFields, isFailure, isStrictFailures, toFailure, toWire, withFields,
} from './core/errors.js';
import { focusBlocked, inPageCall, wantsFocus } from './core/traits.js';
import { currentUrl, isBrowserPage, isGeckoPage } from './core/urls.js';
import { HAS_DEBUGGER } from './platform/cdp.js';
import { getTab } from './platform/tabs.js';
import { ensureLoadedFor } from './services/loader.js';
import { ACTIONS } from './registry.js';

/** @typedef {import('./registry.js').Action} Action */
/** @typedef {import('./registry.js').Ctx} Ctx */
/** @typedef {import('./core/errors.js').Failure} Failure */

// How the focus refusal names an action (a sub-action's gate is the action pipeline's: features/action)
const FOCUS_LABELS = Object.freeze({ openTabs: 'open_tabs active=true' });
// How much of a browser page's url the refusal quotes
const URL_QUOTE = 80;

/**
 * The refusal for an in-page call on a page the browser keeps extensions out of, or null.
 * @param {string} action
 * @param {Record<string, unknown>} payload
 */
async function browserPageError(action, payload) {
  if (!inPageCall(action, payload)) return null;
  const url = currentUrl(await getTab(/** @type {number} */ (payload.tabId)));
  // Only the Firefox family has no debugger API
  if (!isBrowserPage(url) && (HAS_DEBUGGER || !isGeckoPage(url))) return null;
  return fail(`${url.slice(0, URL_QUOTE)} is a browser page: browsers let no extension read, screenshot or click their `
    + 'own pages (settings, new tab, web store). Ask the user to do it there, set it by browser policy, or navigate '
    + 'the tab elsewhere.', { browserPage: true });
}

/**
 * The focus gate of the action's own trait (contract focus {whenKey}, read by core/traits.js): agents need
 * allow_focus=true; or null. browser_action's sub-actions have theirs in the action pipeline (AC4), after validation.
 * @param {Action} entry
 * @param {Record<string, unknown>} payload
 * @param {Ctx} ctx
 */
function focusRefusal(entry, payload, ctx) {
  if (!entry.focus || !wantsFocus(entry.name, payload)) return null;
  const label = /** @type {Record<string, string>} */ (FOCUS_LABELS)[entry.name] ?? entry.name;
  return focusBlocked(payload, ctx, label);
}

/** @param {unknown} x */
const isRecord = x => !!x && typeof x === 'object' && !Array.isArray(x);

/**
 * A handler's answer as the wire value: a Failure with its gone rewrite (then without `loaded`), else with `loaded`
 * after its fields; an object result with `loaded` after its fields; anything else as it is.
 * @param {string} action
 * @param {unknown} out
 * @param {string | null} loaded
 */
function normalize(action, out, loaded) {
  if (isRecord(out) && !isFailure(out) && /** @type {any} */ (out).error !== undefined) {
    return normalize(action, violation(action, /** @type {Record<string, unknown>} */ (out)), loaded);
  }
  if (isFailure(out)) {
    if (goneFields(out.error) || !loaded) return toWire(out);
    return toWire(withFields(out, { loaded }));
  }
  return loaded && isRecord(out) ? { .../** @type {object} */ (out), loaded } : out;
}

/**
 * DI2: a handler answered a success with a top-level error key (it should have returned fail()). Logged; answered as
 * the failure it describes, or (strict, in tests) as the violation itself, so a test sees it.
 * @param {string} action
 * @param {Record<string, unknown>} out
 * @returns {Failure}
 */
function violation(action, out) {
  const what = `contract violation: ${action} answered a success with an error key (handlers fail() instead)`;
  console.error(what);
  return isStrictFailures() ? fail(what) : toFailure(out);
}

/**
 * The guards an action's traits give it, in order: a popup-only action from another caller, a browser page, focus.
 * The refusal, or null.
 * @param {Action} entry
 * @param {Record<string, unknown>} payload
 * @param {Ctx} ctx
 */
async function guards(entry, payload, ctx) {
  if (entry.source === 'popup' && ctx?.source !== 'popup') {
    return fail(`${entry.name} can only be called from the extension's popup: it is the user's call, not an agent's`);
  }
  return await browserPageError(entry.name, payload) ?? focusRefusal(entry, payload, ctx);
}

/**
 * What comes before the handler: the refusal (unknown action, the trait guards, a load turn that came too late), or
 * the load note (null when nothing was loaded).
 * @param {Action | null} entry
 * @param {string} action
 * @param {Record<string, unknown>} payload
 * @param {Ctx} caller
 * @returns {Promise<{ refused?: Failure, loaded: string | null }>}
 */
async function admit(entry, action, payload, caller) {
  const refused = entry ? await guards(entry, payload, caller) : fail(`Unknown action: ${action}`);
  if (refused) return { refused, loaded: null };
  const loaded = await ensureLoadedFor(action, payload);
  return isFailure(loaded) ? { refused: loaded, loaded: null } : { loaded };
}

/**
 * The dispatch over a table of actions (registry.js ACTIONS; tests may give their own).
 * @param {Readonly<Record<string, Action>>} actions
 */
export function createDispatch(actions) {
  /**
   * @param {string} action
   * @param {Record<string, unknown>} [payload]
   * @param {Ctx} [ctx]
   * @returns {Promise<unknown>}
   */
  return async function dispatch(action, payload = {}, ctx = { source: 'native' }) {
    try {
      // Fail closed: a caller that isn't the popup gets every agent gate, whatever else its ctx says
      const caller = ctx?.source === 'popup' ? ctx : { ...ctx, source: 'native' };
      const entry = Object.hasOwn(actions, action) ? actions[action] : null;
      const { refused, loaded } = await admit(entry, action, payload, caller);
      if (refused || !entry) return toWire(refused);
      return normalize(action, await entry.run(payload, caller), loaded);
    } catch (err) {
      return toWire(classify(err, action));
    }
  };
}

export const dispatch = createDispatch(ACTIONS);
