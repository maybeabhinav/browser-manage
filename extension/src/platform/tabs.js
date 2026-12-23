// @ts-check
// The only module that touches chrome.tabs, chrome.windows and chrome.tabGroups. Focus changes happen only in
// focusTab (dispatch gates every path to it: architecture.md §3.6); no other export sets a tab active or a window
// focused.
import { sleep } from '../core/async.js';
import { currentUrl } from '../core/urls.js';

/** @typedef {chrome.tabs.Tab} Tab */
/** @typedef {'created' | 'updated' | 'removed' | 'replaced' | 'activated'} TabEvent */

// The browser refuses tab edits while the user drags a tab: retried this often, this many times (~5 s in all)
const DRAG_RETRY_MS = 500;
const DRAG_RETRIES = 10;
// waitForComplete's poll
const LOAD_POLL_MS = 150;

/**
 * The tab, or null when it's gone (closed, or an id from before a browser restart).
 * @param {number} tabId
 * @returns {Promise<Tab | null>}
 */
export const getTab = tabId => chrome.tabs.get(tabId).catch(() => null); // swallow: gone is the answer

/**
 * The tab; rejects with Chrome's own "No tab with id: N." when it's gone (dispatch turns that into the gone answer).
 * @param {number} tabId
 * @returns {Promise<Tab>}
 */
export const requireTab = tabId => chrome.tabs.get(tabId);

/**
 * The tab's url (else pendingUrl, else ''), or null once it's gone: an action that closed its own tab still worked.
 * @param {number} tabId
 * @returns {Promise<string | null>}
 */
export const tabUrl = tabId => getTab(tabId).then(t => (t ? currentUrl(t) : null));

/**
 * @param {chrome.tabs.QueryInfo} [query]
 * @returns {Promise<Tab[]>}
 */
export const queryTabs = (query = {}) => chrome.tabs.query(query);

/**
 * The browser refuses tab edits while the user drags a tab ("Tabs cannot be edited right now (user may be dragging a
 * tab)"); the drag ends within seconds, so fn is retried for up to ~5 s instead of failing. Any other error is thrown.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {number} [tries]
 * @returns {Promise<T>}
 */
export async function editTabs(fn, tries = DRAG_RETRIES) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || !/cannot be edited right now/i.test(/** @type {any} */ (e)?.message || '')) throw e;
      await sleep(DRAG_RETRY_MS);
    }
  }
}

/**
 * Whether a tab paints frames of its own, i.e. the user can see it: only the active tab of the focused window surely
 * does (an active tab in a window behind other apps is occluded). The one rule for input and for pumping frames.
 * @param {Tab} tab
 */
export const isPainting = async tab => !!tab.active && !!(await chrome.windows.get(tab.windowId)).focused;

/**
 * Poll until the tab's page has loaded: true, or false when ms ran out or the tab is gone (the caller's next tab call
 * reports a closed tab).
 * @param {number} tabId
 * @param {number} ms
 */
export async function waitForComplete(tabId, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const t = await getTab(tabId);
    if (!t) return false;
    if (t.status === 'complete') return true;
    await sleep(LOAD_POLL_MS);
  }
  return false;
}

/**
 * Bring a tab to the front of its window, and that window to the front (window: false leaves the window as it is).
 * The only call that sets a tab active or a window focused: callers must have passed dispatch's focus gate.
 * @param {number} tabId
 * @param {{ window?: boolean }} [opts]
 * @returns {Promise<Tab>}
 */
export async function focusTab(tabId, { window = true } = {}) {
  const t = await editTabs(() => chrome.tabs.update(tabId, { active: true }));
  if (window && t) await chrome.windows.update(t.windowId, { focused: true });
  return /** @type {Tab} */ (t);
}

/**
 * Open a tab in the background.
 * @param {{ url: string, windowId?: number }} props
 * @returns {Promise<Tab>}
 */
export const createTab = ({ url, windowId }) =>
  editTabs(() => chrome.tabs.create({ url, active: false, ...(windowId != null ? { windowId } : {}) }));

/**
 * Load url in the tab.
 * @param {number} tabId
 * @param {string} url
 */
export const navigateTab = (tabId, url) => chrome.tabs.update(tabId, { url });

/**
 * Whether the browser may discard the tab to save memory.
 * @param {number} tabId
 * @param {boolean} autoDiscardable
 */
export const setAutoDiscardable = (tabId, autoDiscardable) => chrome.tabs.update(tabId, { autoDiscardable });

/**
 * @param {number} tabId
 * @param {chrome.tabs.ReloadProperties} [props]
 */
export const reloadTab = (tabId, props) =>
  (props ? chrome.tabs.reload(tabId, props) : chrome.tabs.reload(tabId));

/** @param {number | number[]} tabIds */
export const removeTabs = tabIds => editTabs(() => chrome.tabs.remove(/** @type {any} */ (tabIds)));

/**
 * The browser's back or forward button (step -1 or 1).
 * @param {number} tabId
 * @param {number} step
 */
export const goHistory = (tabId, step) => (step < 0 ? chrome.tabs.goBack(tabId) : chrome.tabs.goForward(tabId));

/**
 * @param {number} windowId
 * @param {chrome.extensionTypes.ImageDetails} opts
 * @returns {Promise<string>}
 */
export const captureVisibleTab = (windowId, opts) => chrome.tabs.captureVisibleTab(windowId, opts);

/**
 * What the tab shows, in the background too: tabs.captureTab, which only the Firefox family has (canCaptureTab). A
 * capture its own pixel ratio makes too big is tried once more at 1.
 * @param {number} tabId
 * @param {chrome.extensionTypes.ImageDetails} opts
 * @returns {Promise<string>}
 */
export function captureTab(tabId, opts) {
  const tabs = /** @type {any} */ (chrome.tabs);
  // swallow: the second try's own error is the one thrown
  return tabs.captureTab(tabId, opts).catch(() => tabs.captureTab(tabId, { ...opts, scale: 1 }));
}
export const canCaptureTab = () => typeof (/** @type {any} */ (chrome.tabs).captureTab) === 'function';

/** @param {number} windowId */
export const getWindow = windowId => chrome.windows.get(windowId);

/** @param {chrome.windows.QueryOptions} [query] */
export const getWindows = (query = {}) => chrome.windows.getAll(query);

// --- Tab groups ---

/**
 * Put tabs in a group (an existing groupId, else a new one, with createProperties): resolves the group id.
 * @param {{ tabIds: number | number[], groupId?: number, createProperties?: { windowId?: number } }} opts
 * @returns {Promise<number>}
 */
export const groupTabs = opts => editTabs(() => chrome.tabs.group(/** @type {any} */ (opts)));

/**
 * @param {number} groupId
 * @param {chrome.tabGroups.UpdateProperties} props
 */
export const updateGroup = (groupId, props) => editTabs(() => chrome.tabGroups.update(groupId, props));

/** @param {chrome.tabGroups.QueryInfo} [query] */
export const queryGroups = (query = {}) => chrome.tabGroups.query(query);

/**
 * The group, or null when there is none.
 * @param {number} groupId
 */
export const getGroup = groupId => chrome.tabGroups.get(groupId).catch(() => null); // swallow: gone is the answer

// --- Events ---

const EVENTS = /** @type {const} */ ({
  created: 'onCreated', updated: 'onUpdated', removed: 'onRemoved', replaced: 'onReplaced', activated: 'onActivated',
});

/**
 * Listen to a chrome.tabs event (created, updated, removed, replaced, activated): fn gets the event's own arguments.
 * Returns the unsubscribe.
 * @param {TabEvent} name
 * @param {(...args: any[]) => unknown} fn
 */
export function onTabEvent(name, fn) {
  const event = /** @type {chrome.events.Event<any>} */ (chrome.tabs[EVENTS[name]]);
  event.addListener(fn);
  return () => event.removeListener(fn);
}
