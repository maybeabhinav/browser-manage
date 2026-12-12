// @ts-check
// What an action changed: page snapshots before and after it (diffed by core/diff.js), plus the tabs it opened, the
// navigation it started and the JS dialog it raised. Snapshots run in the isolated world (chrome.scripting): no
// debugger, so they work on hidden tabs and where another extension's frame blocks the debugger, and never flash the
// infobar. A snapshot that fails (a frozen tab, a page mid-navigation) never fails the action: the report says unknown.
import { SNAPSHOT_MS } from '../gen/contract.js';
import { diffState } from '../core/diff.js';
import { isNotScriptable, isTimeout, messageOf } from '../core/errors.js';
import { currentUrl, isBrowserPage, targetUrl } from '../core/urls.js';
import { getDialog, onDebuggerEvent } from '../platform/cdp.js';
import { runInPage } from '../platform/scripting.js';
import { getTab, onTabEvent, requireTab } from '../platform/tabs.js';
import { pageState } from '../gen/page.js';

/** @typedef {import('../core/diff.js').Snapshot} Snapshot */
/** @typedef {chrome.tabs.Tab} Tab */
/**
 * @typedef {{ seen: { newTabs: number[], navigated: boolean, jsDialog: { type: string, message?: string } | null },
 *   stop: () => void, changes: (opts?: { loading?: boolean }) => Promise<{ tab: Tab | null,
 *   changed?: Record<string, unknown> }> }} Watch
 */

// A page that takes no scripts (a browser page): reported as empty, so what the next page shows counts as appeared
const EMPTY = Object.freeze({ dialogs: [], notes: [], target: null, focus: null, elements: 0, text: 0 });

// tabId -> { dialog, before }: the page as it was before a reported action that raised the JS dialog still open (its
// own report could take no second look). Answering that same dialog diffs against it
/** @type {Map<number, { dialog: unknown, before: Snapshot }>} */
const beforeDialog = new Map();

/**
 * The page as the change report sees it: pageState's answer, or { url, title, failed } when it couldn't be had.
 * Never rejects.
 * @param {number} tabId
 * @param {Tab} tab the tab now (its url and title stand in when the page doesn't answer)
 * @param {string | null} [target] the action's target selector, whose state the snapshot includes
 * @returns {Promise<Snapshot>}
 */
export async function snapshot(tabId, tab, target) {
  const base = { url: currentUrl(tab), title: tab.title || '' };
  if (isBrowserPage(base.url)) return { ...base, ...EMPTY };
  const blocked = dialogSnapshot(tabId, base);
  if (blocked) return blocked;
  try {
    const s = await runInPage(tabId, pageState, [target ?? null], { ms: SNAPSHOT_MS, world: 'ISOLATED' });
    return asSnapshot(s, base);
  } catch (e) {
    // swallow: a failed snapshot never fails the action; the report says unknown, and why
    return { ...base, failed: snapshotFailure(e) };
  }
}

/**
 * An open JS dialog blocks the page: a script would only time out behind it. The page before the action that raised
 * it stands in, when known; null when no dialog is open.
 * @param {number} tabId
 * @param {{ url: string, title: string }} base
 * @returns {Snapshot | null}
 */
function dialogSnapshot(tabId, base) {
  const dialog = getDialog(tabId), kept = beforeDialog.get(tabId);
  if (kept?.dialog !== dialog) beforeDialog.delete(tabId);
  if (!dialog) return null;
  if (kept?.dialog === dialog) return kept.before;
  return { ...base, failed: 'a JS dialog blocked the page', dialogBlocked: true };
}

/**
 * pageState's answer as a snapshot, or what it said went wrong.
 * @param {any} s
 * @param {{ url: string, title: string }} base
 * @returns {Snapshot}
 */
function asSnapshot(s, base) {
  if (s && typeof s === 'object' && !s.error) return s;
  return { ...base, failed: s?.error || 'the page could not be scripted' };
}

/** @param {unknown} e */
function snapshotFailure(e) {
  if (isNotScriptable(e)) return 'the page could not be scripted';
  if (isTimeout(e)) return `the page did not answer within ${SNAPSHOT_MS}ms (a frozen or busy tab)`;
  return messageOf(e);
}

/**
 * Watch a tab around an action: the snapshot before (report=true), then the tabs it opens (openerTabId), whether it
 * starts a navigation, and a JS dialog it raises. changes() takes the second snapshot and diffs the two (the tab may
 * be gone by then: the click closed it); stop() ends the watching. Rejects (watching nothing) when the tab is gone.
 * @param {number} tabId
 * @param {{ report?: boolean, target?: string | null }} [opts]
 * @returns {Promise<Watch>}
 */
export async function watchTab(tabId, { report = true, target = null } = {}) {
  const tab = await requireTab(tabId);
  const before = report ? await snapshot(tabId, tab, target) : null;
  /** @type {Watch['seen']} */
  const seen = { newTabs: [], navigated: false, jsDialog: null };
  const offs = [
    onTabEvent('created', (/** @type {Tab} */ t) => {
      if (t.openerTabId === tabId && t.id != null) seen.newTabs.push(t.id);
    }),
    onTabEvent('updated', (/** @type {number} */ id, /** @type {{ status?: string, url?: string }} */ info) => {
      if (id === tabId && (info.status === 'loading' || info.url)) seen.navigated = true;
    }),
    onDebuggerEvent(({ tabId: t }, method, params) => {
      if (t !== tabId || method !== 'Page.javascriptDialogOpening') return;
      seen.jsDialog = { type: params.type, message: params.message };
    }),
  ];
  return {
    seen,
    stop: () => { for (const off of offs) off(); },
    changes: opts => changesSince(tabId, before, seen, target, opts),
  };
}

/**
 * The tab now (null once it's gone) and, when there was a snapshot before, what changed. loading: the navigation the
 * action waited for hasn't finished, so there is no new page to snapshot yet (the old one may not answer either).
 * @param {number} tabId
 * @param {Snapshot | null} before
 * @param {Watch['seen']} seen
 * @param {string | null} target
 * @param {{ loading?: boolean }} [opts]
 */
async function changesSince(tabId, before, seen, target, { loading = false } = {}) {
  const now = await getTab(tabId);
  if (!before) return { tab: now };
  const newTabs = await Promise.all(seen.newTabs.map(id => getTab(id)
    .then(t => ({ tab_id: id, url: t ? currentUrl(t) : '' }))));
  const extras = { jsDialog: seen.jsDialog, newTabs, closed: !now };
  if (!now) return { tab: null, changed: diffState(before, null, extras) };
  // A dialog still open blocks the page: no second snapshot, the page as it was under the tab's url and title (kept
  // for the action that answers the dialog, without this action's target element)
  const dialog = getDialog(tabId);
  if (dialog && !before.failed) beforeDialog.set(tabId, { dialog, before: { ...before, target: null } });
  const after = loading ? { url: targetUrl(now), title: now.title, failed: 'the page is still loading' }
    : dialog ? { ...before, url: now.url, title: now.title } : await snapshot(tabId, now, target);
  return { tab: now, changed: diffState(before, after, extras) };
}

/**
 * run(watch) with the tab watched (watchTab); the watching ends with it, however it ends.
 * @template T
 * @param {number} tabId
 * @param {{ report?: boolean, target?: string | null }} opts
 * @param {(watch: Watch) => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function observeAround(tabId, opts, run) {
  const watch = await watchTab(tabId, opts);
  try {
    return await run(watch);
  } finally {
    watch.stop();
  }
}
