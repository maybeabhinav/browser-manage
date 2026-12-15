// @ts-check
// Unloaded tabs, loaded before an in-page action. A tab the browser restored at startup but never loaded (status
// 'unloaded') has no page yet, and neither has one it discarded to save memory. Attaching the debugger to several of
// those at once stalled the whole browser for minutes (every profile's extension went silent), and attaching to a
// discarded one reloads it as a side effect. So such a tab is loaded the way a click on it would, one tab at a time
// browser-wide, and the page waited for (the Nth such tab waits for the ones before it: deliberate, it's what avoids
// the stall). Dispatch does this for every in-page call, so a discarded tab behaves the same for all of them. The
// server's wait counts one load (LOAD_WAIT_S), the queue wait included: a call's own load gets only what other tabs'
// loads left of it, and one whose turn comes after all of it was already answered as timed out (acting then would act
// twice once the agent retries), so it is refused (retryable) without loading or acting.
import { LOAD_WAIT_MS } from '../gen/contract.js';
import { serialQueue } from '../core/async.js';
import { fail } from '../core/errors.js';
import { inPageCall } from '../core/traits.js';
import { getTab, reloadTab, requireTab, waitForComplete } from '../platform/tabs.js';

const loadQueue = serialQueue();
const LOAD_WAIT_S = LOAD_WAIT_MS / 1000;
const DISCARDED = 'the tab was discarded (the browser unloaded it to save memory)';
const NEVER_LOADED = 'the tab had not loaded since the browser restarted';

/**
 * Load the tab first when it is discarded or was never loaded, within LOAD_WAIT_MS from the call (the queue wait
 * included): the note the result's `loaded` carries, or null when it had its page already (or is gone: the action
 * itself then fails on it with a clear message); a retryable Failure when other tabs' loads took all of LOAD_WAIT_MS
 * (nothing loaded, nothing done).
 * @param {number} tabId
 * @returns {Promise<string | null | import('../core/errors.js').Failure>}
 */
export async function ensureLoaded(tabId) {
  const tab = await getTab(tabId);
  if (!tab || (!tab.discarded && tab.status !== 'unloaded')) return null;
  const queuedAt = Date.now();
  const loaded = await loadQueue(async () => {
    const left = LOAD_WAIT_MS - (Date.now() - queuedAt);
    if (left <= 0) return null;
    const t = await requireTab(tabId);
    if (t.discarded || t.status === 'unloaded') await reloadTab(tabId);
    return waitForComplete(tabId, left);
  });
  if (loaded === null) {
    return fail(`${tab.discarded ? DISCARDED : NEVER_LOADED}, and other tabs were loading first (one at a time) for `
      + `over ${LOAD_WAIT_S}s: nothing was done, call it again`, { retryable: true });
  }
  if (tab.discarded) {
    return loaded ? `${DISCARDED}, so it was reloaded first`
      : `${DISCARDED}; it was reloaded but was still loading after ${LOAD_WAIT_S}s`;
  }
  return loaded ? `${NEVER_LOADED}, so it was loaded first`
    : `${NEVER_LOADED}; it was reloaded but was still loading after ${LOAD_WAIT_S}s`;
}

/**
 * ensureLoaded for a call, only when its action's inPage trait holds for its payload (contract/actions.json): reads of
 * the extension's own state (a capture's status, url_contains) never wake a tab. The note, null, or the refusal.
 * @param {string} action
 * @param {Record<string, unknown>} payload
 */
export const ensureLoadedFor = (action, payload) =>
  (inPageCall(action, payload) ? ensureLoaded(/** @type {number} */ (payload.tabId)) : Promise.resolve(null));
