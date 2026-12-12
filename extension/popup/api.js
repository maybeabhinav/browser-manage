// @ts-check
// The popup's one door to the browser: requests to the worker (the same dispatch, guards and handlers as native
// calls, ctx.source 'popup'), the storage keys the popup reads, the script allowlist it alone writes, a human's tab
// switch, and favicon URLs from the browser's own cache. The rest of popup/ is pure (state.js, views.js) or DOM
// (main.js).
import { SCRIPT_ALLOWLIST_DEFAULT } from '../src/core/allowlist.js';

/** A failure reply from the worker ({ error, ...fields }) as an Error: message is its error text, reply the reply */
export class ReplyError extends Error {
  /** @param {Record<string, any>} reply */
  constructor(reply) {
    super(String(reply.error));
    this.name = 'ReplyError';
    this.reply = reply;
  }
}

/**
 * One request to the worker: its reply, or a ReplyError when the handler failed (so a failure never reads as an empty
 * result).
 * @param {string} action
 * @param {Record<string, unknown>} [payload]
 * @returns {Promise<any>}
 */
export async function call(action, payload = {}) {
  const r = await chrome.runtime.sendMessage({ action, ...payload });
  if (r?.error) throw new ReplyError(r);
  return r;
}

/**
 * This profile's id and name as the worker stored them (null when unset).
 * @returns {Promise<{ profileId: string | null, profileName: string | null }>}
 */
export async function profileInfo() {
  const data = /** @type {{ profileId?: string, profileName?: string }} */ (
    await chrome.storage.local.get(['profileId', 'profileName']));
  return { profileId: data.profileId || null, profileName: data.profileName || null };
}

/**
 * The tracking feature's data: every tab's tracking entry and the decision log.
 * @returns {Promise<{ tracking: Record<string, any>, decisions: Array<Record<string, any>> }>}
 */
export async function trackingData() {
  const store = /** @type {{ tabTracking?: Record<string, any>, decisionLog?: Array<Record<string, any>> }} */ (
    await chrome.storage.local.get(['tabTracking', 'decisionLog']));
  return { tracking: store.tabTracking || {}, decisions: store.decisionLog || [] };
}

// The script allowlist is written only here (spec PU4), never by an action the MCP side can reach. Unset means the
// default (every site), the one the worker applies too; a stored value that isn't a list (corrupted) allows nothing in
// the worker (hostAllowed), so it reads as empty here as well
/** @returns {Promise<string[]>} */
export async function allowlist() {
  const { scriptAllowlist } = await chrome.storage.local.get('scriptAllowlist');
  if (scriptAllowlist === undefined) return [...SCRIPT_ALLOWLIST_DEFAULT];
  return Array.isArray(scriptAllowlist) ? scriptAllowlist : [];
}

let allowlistTail = Promise.resolve();

/**
 * Change the allowlist: fn gets the current list and returns the new one. This popup's changes run one at a time, so
 * two quick clicks never drop each other's edit. Resolves with the list written.
 * @param {(list: string[]) => string[]} fn
 * @returns {Promise<string[]>}
 */
export function updateAllowlist(fn) {
  const run = allowlistTail.then(async () => {
    const next = fn(await allowlist());
    await chrome.storage.local.set({ scriptAllowlist: next });
    return next;
  });
  // swallow: the caller gets run's own rejection; the queue only has to go on to the next change
  allowlistTail = run.then(() => {}, () => {});
  return run;
}

/**
 * Bring a tab to the front, and its window: a human's click in the popup (agents go through dispatch's focus gate).
 * @param {number} tabId
 * @param {number} [windowId]
 */
export async function activateTab(tabId, windowId) {
  await chrome.tabs.update(tabId, { active: true });
  if (windowId != null) await chrome.windows.update(windowId, { focused: true });
}

/**
 * Where the browser serves a page's cached favicon (the favicon permission's _favicon page): showing it requests
 * nothing from the site (a tab's favIconUrl would be fetched from it, with its cookies) or from a favicon service.
 * @returns {string}
 */
export const faviconBase = () => chrome.runtime.getURL('/_favicon/');
