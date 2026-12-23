// @ts-check
// The popup's one door to the browser: requests to the worker (the same dispatch, guards and handlers as native
// calls, ctx.source 'popup'), the storage keys the popup reads, the script allowlist it alone writes, a human's tab
// switch, and favicon URLs from the browser's own cache. Storage and focus go through their owners in platform/, as
// the worker's do (the key names from core/storage-keys.js, both sides'). The rest of popup/ is pure (state.js,
// views.js) or DOM (main.js).
import { SCRIPT_ALLOWLIST_DEFAULT } from '../src/core/allowlist.js';
import { STORAGE_KEYS } from '../src/core/storage-keys.js';
import { browserBrand } from '../src/platform/runtime.js';
import { key, keys } from '../src/platform/store.js';
import { focusTab } from '../src/platform/tabs.js';

// The worker's storage, read fresh each time (the worker writes these while the popup is open)
const FRESH = Object.freeze({ fresh: true });
const identity = keys([STORAGE_KEYS.profileId, STORAGE_KEYS.profileName], FRESH);
const trackingKeys = keys([STORAGE_KEYS.tabTracking, STORAGE_KEYS.decisionLog], FRESH);
const allowlistKey = key(STORAGE_KEYS.scriptAllowlist, FRESH);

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
 * result). The payload is the action's contract type (CT7).
 * @template {keyof import('../src/gen/contract.js').Payloads} A
 * @param {A} action
 * @param {import('../src/gen/contract.js').Payloads[A]} [payload]
 * @returns {Promise<any>}
 */
export async function call(action, payload) {
  /** @type {Record<string, unknown>} */
  const message = { action, ...payload };
  const r = await chrome.runtime.sendMessage(message);
  if (r?.error) throw new ReplyError(r);
  return r;
}

/**
 * This browser's name, and this profile's id and name as the worker stored them (null when unset).
 * @returns {Promise<{ browser: string, profileId: string | null, profileName: string | null }>}
 */
export async function profileInfo() {
  const data = /** @type {{ profileId?: string, profileName?: string }} */ (await identity.get());
  return { browser: await browserBrand(), profileId: data.profileId || null, profileName: data.profileName || null };
}

/**
 * The tracking feature's data: every tab's tracking entry and the decision log.
 * @returns {Promise<{ tracking: Record<string, any>, decisions: Array<Record<string, any>> }>}
 */
export async function trackingData() {
  const store = /** @type {{ tabTracking?: Record<string, any>, decisionLog?: Array<Record<string, any>> }} */ (
    await trackingKeys.get());
  return { tracking: store.tabTracking || {}, decisions: store.decisionLog || [] };
}

// The script allowlist is written only here (spec PU4), never by an action the MCP side can reach. Unset means the
// default (every site), the one the worker applies too; a stored value that isn't a list (corrupted) allows nothing in
// the worker (hostAllowed), so it reads as empty here as well
/**
 * The stored allowlist as the popup shows it.
 * @param {unknown} stored
 * @returns {string[]}
 */
const listOf = stored => {
  if (stored === undefined) return [...SCRIPT_ALLOWLIST_DEFAULT];
  return Array.isArray(stored) ? stored : [];
};

/** @returns {Promise<string[]>} */
export const allowlist = async () => listOf(await allowlistKey.get());

/**
 * Change the allowlist: fn gets the current list and returns the new one. The key's read-modify-writes run one at a
 * time (platform/store.js), so two quick clicks never drop each other's edit. Resolves with the list written.
 * @param {(list: string[]) => string[]} fn
 * @returns {Promise<string[]>}
 */
export const updateAllowlist = fn => allowlistKey.update(stored => fn(listOf(stored)));

/**
 * Bring a tab to the front, and its window: a human's click in the popup (agents go through dispatch's focus gate).
 * @param {number} tabId
 */
export async function activateTab(tabId) {
  await focusTab(tabId);
}

/**
 * Where the browser serves a page's cached favicon (the favicon permission's _favicon page): showing it requests
 * nothing from the site (a tab's favIconUrl would be fetched from it, with its cookies) or from a favicon service.
 * @returns {string}
 */
export const faviconBase = () => chrome.runtime.getURL('/_favicon/');
