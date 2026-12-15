// @ts-check
// The wait after a navigation (navigate, back/forward, reload, or a click/key/upload that started one): the page's
// load, then its DOM settling, within the action's timeout_ms. Not finishing in time is a warning, not an error.
import { LIMITS } from '../gen/contract.js';
import { sleep } from '../core/async.js';
import { clampTo } from '../core/numbers.js';
import { targetUrl } from '../core/urls.js';
import { getTab, tabUrl } from '../platform/tabs.js';
import { waitLoaded } from './paint.js';

// Right after the request the status can still read 'complete' for the page being left
const NAV_COMMIT_MS = 300;

/**
 * An action's timeout_ms (load + expect), clamped into its contract range.
 * @param {{ timeoutMs?: unknown }} p
 */
export const actionTimeout = p => clampTo(p.timeoutMs, LIMITS.ACTION_TIMEOUT_MS);

/**
 * The fields a result gets when its page was still loading after waiting ms for it (the url may not be final yet).
 * @param {number} ms
 */
export const stillLoading = ms => ({
  loading: true, warning: `the page was still loading after ${ms / 1000}s; read it again before relying on it`,
});

/**
 * After a navigation, wait_until=load (default): wait for the page to load, then for its DOM to settle (a hidden tab
 * gets screencast frames meanwhile unless paint=false), all within timeout_ms; wait_until=none returns at once. Says
 * where the tab ended up and whether it had finished loading.
 * @param {number} tabId
 * @param {{ waitUntil?: unknown, timeoutMs?: unknown, paint?: unknown }} p
 * @returns {Promise<Record<string, any>>}
 */
export async function afterNavigation(tabId, p) {
  if (p.waitUntil === 'none') {
    const t = await getTab(tabId);
    if (!t) return { ok: true, url: null, tabClosed: true };
    return { ok: true, url: targetUrl(t), ready: t.status === 'complete' ? 'complete' : 'loading' };
  }
  return loadWait(tabId, p, actionTimeout(p));
}

/**
 * afterNavigation's wait for the load and the settle, within exactly timeoutMs.
 * @param {number} tabId
 * @param {{ paint?: unknown }} p
 * @param {number} timeoutMs
 * @returns {Promise<Record<string, any>>}
 */
async function loadWait(tabId, p, timeoutMs) {
  const end = Date.now() + timeoutMs;
  await sleep(Math.min(NAV_COMMIT_MS, timeoutMs));
  /** @type {{ loaded: boolean, settled_ms?: number, painted?: boolean }} */
  const w = await waitLoaded(tabId, { timeoutMs: end - Date.now(), paint: p.paint });
  const url = await tabUrl(tabId);
  if (url === null) return { ok: true, url, tabClosed: true };
  const out = {
    ok: true, url, ready: w.loaded ? 'complete' : 'loading',
    ...(w.loaded ? { settled_ms: w.settled_ms, painted: w.painted } : {}),
  };
  return w.loaded ? out : { ...out, ...stillLoading(timeoutMs) };
}

/**
 * A click, key, dialog answer or upload that started a navigation: out with that load waited for the way navigate
 * waits, until deadline (its ready, settle and paint keys; its warning joined to out's with "; "). What is left is
 * used as it is, not clamped up to timeout_ms's minimum (that overshot the deadline); nothing left: out as it is.
 * @param {number} tabId
 * @param {Record<string, unknown>} p
 * @param {Record<string, any>} out
 * @param {number} deadline
 */
export async function followNavigation(tabId, p, out, deadline) {
  if (p.waitUntil === 'none') return follow(out, await afterNavigation(tabId, p));
  const left = Math.min(deadline - Date.now(), LIMITS.ACTION_TIMEOUT_MS.max);
  return left > 0 ? follow(out, await loadWait(tabId, p, left)) : out;
}

/**
 * out with a navigation's wait result: its keys after out's, its warning joined to out's with "; ".
 * @param {Record<string, any>} out
 * @param {Record<string, any>} waited
 */
function follow(out, waited) {
  const { ok, url, warning, ...loaded } = waited;
  return { ...out, ...loaded, ...(warning ? { warning: out.warning ? `${out.warning}; ${warning}` : warning } : {}) };
}
