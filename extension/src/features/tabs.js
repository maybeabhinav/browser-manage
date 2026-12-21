// @ts-check
// Tab listing, open/close/group, and the memory scan (getTabs, getTabsWithMemory, closeTabs, openTabs, createGroup,
// addToGroup). Tab-level only: nothing here runs in a page, except the memory scan's debugger reads.
import { LIMITS, MEMORY_SCAN_CONCURRENCY } from '../gen/contract.js';
import { mapLimit } from '../core/async.js';
import { fail, isDebuggerUnavailable, messageOf, noDebugger, toFailure, unavailableReason } from '../core/errors.js';
import { hogReason } from '../core/classifier.js';
import { MIB, TENTHS, clampTo } from '../core/numbers.js';
import { currentUrl, isBrowserPage } from '../core/urls.js';
import { HAS_DEBUGGER, withDebugger } from '../platform/cdp.js';
import {
  createTab, focusTab, getTab, getWindows, groupTabs, queryGroups, queryTabs, removeTabs, updateGroup, waitForComplete,
} from '../platform/tabs.js';

/** @typedef {Record<string, any>} Row */
/** @typedef {import('../gen/contract.js').CloseTabsPayload} CloseTabsPayload */
/** @typedef {import('../gen/contract.js').OpenTabsPayload} OpenTabsPayload */
/** @typedef {import('../gen/contract.js').CreateGroupPayload} CreateGroupPayload */
/** @typedef {import('../gen/contract.js').AddToGroupPayload} AddToGroupPayload */
/** @typedef {{ mark: (ids: number[]) => void, unmark: (ids: number[]) => void }} Closing */

// A measured JS heap above this flags the tab as a hog, like a known memory-heavy URL (core/classifier.js) does
const HIGH_MEMORY_MB = 100;
// Results round MB to tenths and GB to hundredths
const HUNDREDTHS = 100;
// Tracking's marks for closes the extension makes (registry.js wires the tracking feature's): none by default
const NO_CLOSING = Object.freeze({ mark: () => {}, unmark: () => {} });

/** @param {number} x */
const tenths = x => Math.round(x * TENTHS) / TENTHS;

/**
 * The tabs of normal windows as getTabs lists them (registry.js adds each row's handle).
 * @returns {Promise<Row[]>}
 */
export async function listTabs() {
  const windows = await getWindows({});
  const normal = new Set(windows.filter(w => w.type === 'normal').map(w => w.id));
  const tabs = await queryTabs({});
  const groups = await queryGroups({});
  /** @type {Record<number, { title?: string, color: string }>} */
  const groupMap = {};
  for (const g of groups) groupMap[g.id] = { title: g.title, color: g.color };
  return tabs.filter(t => normal.has(t.windowId)).map(t => ({
    id: t.id,
    windowId: t.windowId,
    title: t.title,
    // A tab that's still loading its first page has no url yet, only pendingUrl
    url: currentUrl(t),
    groupId: t.groupId,
    groupInfo: t.groupId !== -1 ? groupMap[t.groupId] : null,
    // Callers must not close or wake these by accident: the tab in front, pinned ones, and unloaded ones
    active: t.active,
    pinned: t.pinned,
    discarded: t.discarded,
    // unloaded: restored at browser start but never loaded (or discarded); loading; complete
    status: t.status,
  }));
}

/**
 * The tab's JS heap in MB (tenths). keep=false: a whole-browser scan shouldn't leave every tab attached for the idle
 * window; dropFrames=false: nor remove another extension's frame from a tab no one named. Rejects when the tab can't
 * be measured (debugger refused or missing, DevTools open on it, a timeout): a failure is not 0 MB.
 * @param {number} tabId
 */
async function tabMemoryMb(tabId) {
  const result = await withDebugger(tabId, async cmd => {
    await cmd('Performance.enable');
    return cmd('Performance.getMetrics');
  }, { keep: false, dropFrames: false });
  const heap = result.metrics.find((/** @type {{ name: string }} */ m) => m.name === 'JSHeapUsedSize');
  return tenths(heap ? heap.value / MIB : 0);
}

/**
 * Not measured: browser pages and other extensions' pages refuse the debugger; a discarded tab holds no memory, and
 * attaching would reload it; a restored, never-loaded tab has no page, and attaching to several of those stalled the
 * browser (services/loader.js).
 * @param {Row} tab
 */
const unmeasurable = tab => tab.discarded || tab.status === 'unloaded' || isBrowserPage(tab.url)
  || tab.url.startsWith('chrome-extension://');

/**
 * One tab of the memory scan, with memory_mb (null with memory_error when it failed: DevTools open on it, another
 * extension's frame, a timeout, so it isn't counted, sorted or flagged as a measured 0 MB), hog and hog_reason. The
 * scan's totals count it as it finishes.
 * @param {Row} tab
 * @param {{ mb: number, unmeasured: number }} totals
 */
async function measured(tab, totals) {
  if (unmeasurable(tab)) return { ...tab, memory_mb: 0, hog: false, hog_reason: null };
  const knownHog = hogReason(tab.url);
  let memoryMb;
  try {
    memoryMb = await tabMemoryMb(tab.id);
  } catch (e) {
    // swallow: the row says why it wasn't measured
    totals.unmeasured++;
    const memoryError = isDebuggerUnavailable(e) ? unavailableReason(e) : messageOf(e);
    return { ...tab, memory_mb: null, memory_error: memoryError, hog: !!knownHog, hog_reason: knownHog };
  }
  totals.mb += memoryMb;
  const high = memoryMb > HIGH_MEMORY_MB;
  const reason = knownHog || (high ? `High memory: ${memoryMb}MB` : null);
  return { ...tab, memory_mb: memoryMb, hog: !!knownHog || high, hog_reason: reason };
}

/**
 * getTabsWithMemory: every tab with its JS heap, at most MEMORY_SCAN_CONCURRENCY attaches at once (100+ at once stall
 * the browser), heaviest first, unmeasured last. No debugger in this browser: known memory-heavy URLs are all there is.
 */
export async function getTabsWithMemory() {
  const tabs = await listTabs();
  if (!HAS_DEBUGGER) {
    const listed = tabs.map(t => ({ ...t, memory_mb: null, hog: !!hogReason(t.url), hog_reason: hogReason(t.url) }));
    return noDebugger('Measuring tab memory', { tabs: listed, hog_count: listed.filter(t => t.hog).length });
  }
  const totals = { mb: 0, unmeasured: 0 };
  const rows = await mapLimit(tabs, MEMORY_SCAN_CONCURRENCY, t => measured(t, totals));
  rows.sort((a, b) => (b.memory_mb ?? -1) - (a.memory_mb ?? -1));
  return {
    tabs: rows,
    total_memory_mb: tenths(totals.mb),
    total_memory_gb: Math.round(totals.mb / 1024 * HUNDREDTHS) / HUNDREDTHS,
    hog_count: rows.filter(t => t.hog).length,
    ...(totals.unmeasured ? { unmeasured_count: totals.unmeasured } : {}),
  };
}

/**
 * closeTabs: ids already gone (closed meanwhile, or from before a browser restart) aren't an error: they're listed as
 * alreadyClosed and only the open ones are removed (TB2). closing: tracking's marks, so these closes are logged as the
 * extension's, not the user's.
 * @param {CloseTabsPayload} p
 * @param {unknown} [_ctx]
 * @param {Closing} [closing]
 */
export async function closeTabs(p, _ctx, closing = NO_CLOSING) {
  const tabIds = p.tabIds;
  const existing = new Set((await queryTabs({})).map(t => t.id));
  const ids = tabIds.filter(id => existing.has(id)), alreadyClosed = tabIds.filter(id => !existing.has(id));
  if (!ids.length) return { closed: 0, alreadyClosed };
  closing.mark(ids);
  try {
    await removeTabs(ids);
  } catch (e) {
    // Still open: a later close by the user is theirs, not ours. A remove that failed midway may have closed some:
    // those stay ours (their onRemoved may still be on its way)
    const open = await queryTabs({}).then(ts => new Set(ts.map(t => t.id)), () => null);
    closing.unmark(open ? ids.filter(id => open.has(id)) : ids);
    throw e;
  }
  return { closed: ids.length, alreadyClosed };
}

/**
 * Open urls in the focused normal window (else any normal one), in the background: { tabIds, tabs, failed }. A URL the
 * browser refuses doesn't stop the rest.
 * @param {string[]} urls
 */
async function openAll(urls) {
  const windows = await getWindows({ windowTypes: ['normal'] });
  const win = windows.find(w => w.focused) || windows[0];
  /** @type {number[]} */
  const tabIds = [];
  /** @type {Row[]} */
  const tabs = [], failed = [];
  for (const url of urls) {
    try {
      const tab = await createTab({ url, windowId: win?.id });
      tabIds.push(/** @type {number} */ (tab.id));
      // The requested URL: a just-created tab's own url is often still empty while it starts loading
      tabs.push({ tabId: tab.id, url, windowId: tab.windowId });
    } catch (e) {
      // swallow: listed under failed
      failed.push({ url, error: messageOf(e) || String(e) });
    }
  }
  return { tabIds, tabs, failed };
}

/**
 * openTabs: open urls in the background (active: the first one is brought to the front of its window; dispatch has
 * gated that). The tabs that did open are reported even when some failed (the caller has to know them to use or close
 * them); a failure only when none opened. waitUntil 'load' (default): the tabs load in parallel, within timeoutMs in
 * all (no painting: there can be many); 'none' returns at once. Each row says ready and its title.
 * @param {OpenTabsPayload} p
 */
export async function openTabs(p) {
  if (!p.urls || p.urls.length === 0) return fail('No URLs provided');
  const { tabIds, tabs, failed } = await openAll(p.urls);
  const out = { opened: tabIds.length, tabIds, tabs, ...(failed.length ? { failed } : {}) };
  if (!tabIds.length) {
    return toFailure({ ...out, error: `no tab opened: ${failed.map(f => `${f.url}: ${f.error}`).join('; ')}` });
  }
  if (p.waitUntil !== 'none') {
    const ms = clampTo(p.timeoutMs, LIMITS.OPEN_TIMEOUT_MS);
    await Promise.all(tabIds.map(id => waitForComplete(id, ms)));
  }
  await readiness(tabs);
  if (p.active) await focusTab(tabIds[0], { window: false });
  return out;
}

/**
 * Each opened tab's row gets ready ('complete' or 'loading') and its title.
 * @param {Row[]} rows
 */
async function readiness(rows) {
  for (const row of rows) {
    const t = await getTab(row.tabId);
    Object.assign(row, { ready: t?.status === 'complete' ? 'complete' : 'loading', title: t?.title || '' });
  }
}

/**
 * createGroup: a new group of tabIds, titled and coloured.
 * @param {CreateGroupPayload} p
 */
export async function createGroup(p) {
  const { name, color, tabIds } = p;
  if (!tabIds || tabIds.length === 0) return fail('No tab IDs provided');
  const groupId = await groupTabs({ tabIds });
  await updateGroup(groupId, { title: name, color: /** @type {any} */ (color || 'blue') });
  return { groupId, name, tabIds, success: true };
}

/**
 * addToGroup: tabIds join the group.
 * @param {AddToGroupPayload} p
 */
export async function addToGroup(p) {
  await groupTabs({ groupId: p.groupId, tabIds: p.tabIds });
  return { groupId: p.groupId, added: p.tabIds.length };
}
