// @ts-check
// Tab events that keep the tracking entries (created, activated, removed, url changes), and their load at worker start.
// The listeners are registered synchronously at import (MV3 delivers the event that woke the worker before any async
// init), and each waits for the load first (TK1): a tab event is often what wakes the worker, and handled before the
// load it made a fresh entry that replaced the stored one (history lost).
import { domainOf } from '../../core/urls.js';
import { bootId } from '../../platform/store.js';
import { onTabEvent, queryTabs } from '../../platform/tabs.js';
import {
  entries, extractFeatures, newTrackingEntry, persistTracking, recordDecision, state, trackedDomain,
} from './state.js';

/** @typedef {import('./state.js').Entry} Entry */

// Activations kept per entry, and the gap between two that starts a new session
const ACTIVATIONS_KEPT = 20;
const SESSION_GAP_MINUTES = 30;
const MS_PER_MINUTE = 60000;
const SESSION_GAP_MS = SESSION_GAP_MINUTES * MS_PER_MINUTE;

let initialized = false; // once the load is done, listeners run synchronously

/**
 * Skip internal/noise pages from decision logging.
 * @param {string | undefined} domain
 */
function isTrackableDomain(domain) {
  if (!domain) return false;
  if (domain === 'newtab' || domain === 'extensions') return false;
  // Extension ids (32-char lowercase alpha strings)
  return !/^[a-z]{32}$/.test(domain);
}

/**
 * Worker start: stored entries, then entries for tabs that predate tracking, and old entries migrated. Stored entries
 * whose tab is gone are dropped. A browser restart renumbers tabs, so a stored id may now be another tab: entries
 * stored in this browser session (same boot id) keep their tab; any others (a restart, or an extension reload or
 * update, which change the boot id too while the tabs stay) only when that tab is still on the entry's domain (TK3),
 * and their focus still running is dropped. An entry an event made before this load is never replaced (TK2).
 */
async function initTracking() {
  /** @type {{ tabTracking: Record<string, Entry>, activeTabId: number | null, trackingBoot: string | null }} */
  const { tabTracking: stored, activeTabId: storedActive, trackingBoot } = /** @type {any} */ (await entries.get());
  // swallow: no session id means no same-session restore; tracking starts fresh
  const [tabs, boot] = await Promise.all([queryTabs({}), bootId().catch(() => null)]);
  state.boot = boot;
  const sameSession = !!boot && trackingBoot === boot;
  const domains = new Map(tabs.map(t => [String(t.id), trackedDomain(t)]));
  const theirs = (/** @type {string} */ id, /** @type {Entry} */ e) =>
    domains.has(id) && (sameSession || domains.get(id) === e?.domain);
  state.storedAtStart = sameSession ? stored : {};
  for (const [id, e] of Object.entries(stored)) if (theirs(id, e) && !state.tabTracking[id]) state.tabTracking[id] = e;
  restoreFocus(stored, sameSession ? storedActive : null);
  addLiveTabs(tabs);
  persistTracking();
}

/**
 * Every open tab gets an entry: a new one for a tab that predates tracking; an old entry gets the fields added since
 * it was stored, with a new entry's defaults.
 * @param {chrome.tabs.Tab[]} tabs
 */
function addLiveTabs(tabs) {
  for (const tab of tabs) {
    const id = /** @type {number} */ (tab.id);
    const e = state.tabTracking[id];
    if (!e) {
      state.tabTracking[id] = newTrackingEntry(tab);
      continue;
    }
    for (const [k, v] of Object.entries(newTrackingEntry(tab))) if (e[k] === undefined) e[k] = v;
  }
}

/**
 * A focus that was running when the worker stopped (focusStartedAt of the stored active tab) must end exactly once:
 * activeTabId comes back with it, so the next activation ends it. That includes an activation that came in before
 * this load (it is often what woke the worker): its listener read the clock before waiting for the load, so the focus
 * ends at that activation. Any other running focus in storage has no known end: dropped, since it would otherwise
 * count until the tab closes.
 * @param {Record<string, Entry>} stored
 * @param {number | null} storedActive
 */
function restoreFocus(stored, storedActive) {
  for (const [id, e] of Object.entries(stored)) {
    if (state.tabTracking[id] !== e || !e.focusStartedAt) continue; // a live entry won, or no focus was running
    if (Number(id) === storedActive) state.activeTabId = storedActive;
    else e.focusStartedAt = null;
  }
}

// swallow: logged; tracking then starts from the live tabs' events
export const ready = initTracking().catch(e => console.error('tab tracking init failed', e))
  .finally(() => { initialized = true; });

onTabEvent('created', async (/** @type {chrome.tabs.Tab} */ tab) => {
  if (!initialized) await ready;
  state.tabTracking[/** @type {number} */ (tab.id)] = newTrackingEntry(tab);
  persistTracking();
});

onTabEvent('activated', async (/** @type {{ tabId: number }} */ activeInfo) => {
  const now = Date.now();
  if (!initialized) await ready;
  endFocus(now);
  startFocus(activeInfo.tabId, now);
  state.activeTabId = activeInfo.tabId;
  persistTracking();
});

/**
 * The previous active tab's focus ends now.
 * @param {number} now
 */
function endFocus(now) {
  const prev = state.activeTabId ? state.tabTracking[state.activeTabId] : undefined;
  if (prev?.focusStartedAt) {
    prev.totalFocusMs += now - prev.focusStartedAt;
    prev.focusStartedAt = null;
  }
}

/**
 * The tab's focus starts now: a visit, and a new session after a long gap.
 * @param {number} tabId
 * @param {number} now
 */
function startFocus(tabId, now) {
  const entry = state.tabTracking[tabId];
  if (!entry) {
    const fresh = newTrackingEntry({ url: '' });
    state.tabTracking[tabId] = { ...fresh, focusStartedAt: now, activationCount: 1, activationTimestamps: [now] };
    return;
  }
  entry.lastVisitedAt = now;
  entry.activationCount++;
  entry.activationTimestamps.push(now);
  if (entry.activationTimestamps.length > ACTIVATIONS_KEPT) entry.activationTimestamps.shift();
  const ts = entry.activationTimestamps;
  if (ts.length >= 2 && (ts[ts.length - 1] - ts[ts.length - 2]) > SESSION_GAP_MS) entry.sessionCount++;
  entry.focusStartedAt = now;
}

onTabEvent('removed', async (/** @type {number} */ tabId) => {
  if (!initialized) await ready;
  // A tab closed while its close woke the worker is gone from the startup query: use its stored entry
  if (!state.tabTracking[tabId] && state.storedAtStart[tabId]) state.tabTracking[tabId] = state.storedAtStart[tabId];
  delete state.storedAtStart[tabId];
  const entry = state.tabTracking[tabId];
  const source = state.extensionClosing.has(tabId) ? 'extension' : 'manual';
  // Dropped for every closed tab, logged or not: a mark left behind would make a later tab with this id ours
  state.extensionClosing.delete(tabId);
  if (entry && isTrackableDomain(entry.domain)) recordDecision(extractFeatures(tabId), 'closed', source, entry.domain);
  delete state.tabTracking[tabId];
  persistTracking();
});

// Redirects: a domain change within the same tab
onTabEvent('updated', async (/** @type {number} */ tabId, /** @type {{ url?: string }} */ changeInfo) => {
  if (!initialized) await ready;
  const entry = state.tabTracking[tabId];
  if (!changeInfo.url || !entry) return;
  const newDomain = domainOf(changeInfo.url);
  const oldDomain = entry.domain;
  if (oldDomain && newDomain && oldDomain !== newDomain) {
    entry.redirectCount++;
    entry.redirectedFrom = oldDomain;
  }
  entry.domain = newDomain;
  persistTracking();
});
