// @ts-check
// The popup's one state object, and everything it derives from it: pure (no DOM, no chrome.*; api.js has those). The
// hog list, new-tab URLs, duplicate rule and dispose classifier are core/classifier.js's, the stale hours the
// contract's, so the popup, the worker and the server apply one rule each.
import { RULES } from '../src/gen/contract.js';
import { DISPOSE_THRESHOLD, NEW_TAB_URLS, centroid, coldStart, disposeProbability } from '../src/core/classifier.js';
import { duplicateKey, hogReason, tabFeatures } from '../src/core/classifier.js';
import { MS_PER_HOUR, MS_PER_MINUTE } from '../src/core/numbers.js';
// Idle minutes up to which a tab is hot (2 h), warm (a day), cold (a week); frozen beyond
const HOT_MINS = 120;
const WARM_MINS = 1440;
const COLD_MINS = 10080;

/**
 * @typedef {{ id: number, url?: string, title?: string, windowId?: number, groupId?: number,
 *   groupInfo?: { title?: string, color?: string } | null }} Tab
 * @typedef {Record<string, any> & { createdAt?: number, lastVisitedAt?: number, domain?: string }} TrackingEntry
 * @typedef {Record<string, any> & { outcome?: string, features?: Record<string, unknown> }} Decision
 * @typedef {Tab & { idle_mins: number }} StaleTab
 * @typedef {Tab & { dispose_probability: number, domain: string }} DisposableTab
 * @typedef {Tab & { hog?: boolean, memory_mb?: number }} MemoryTab
 * @typedef {Record<string, any> & { tabs?: MemoryTab[], total_memory_gb?: number }} Memory
 * @typedef {'all' | 'hogs' | 'stale' | 'disposable'} View
 * @typedef {object} PopupState
 * @property {Tab[]} tabs the open tabs (getTabs)
 * @property {Memory | null} memory the last memory scan (getTabsWithMemory); null until measured on demand
 * @property {StaleTab[]} stale tabs idle longer than the stale hours
 * @property {DisposableTab[]} disposable tabs the classifier would close
 * @property {Record<string, TrackingEntry>} tracking every tab's tracking entry, by tab id
 * @property {number | null} decisions how many decisions the log holds (null until read)
 * @property {View} view the list shown
 */

/** @returns {PopupState} */
export function createState() {
  return { tabs: [], memory: null, stale: [], disposable: [], tracking: {}, decisions: null, view: 'all' };
}

/**
 * Tabs idle longer than `hours` (the contract's stale hours), with their idle minutes; untracked tabs aren't stale.
 * @param {Tab[]} tabs
 * @param {Record<string, TrackingEntry>} tracking
 * @param {number} now
 * @param {number} [hours]
 * @returns {StaleTab[]}
 */
export function findStale(tabs, tracking, now, hours = RULES.staleHours) {
  const idle = /** @param {Tab} t */ t => now - Number(tracking[t.id]?.lastVisitedAt);
  return tabs.filter(t => tracking[t.id] && idle(t) > hours * MS_PER_HOUR)
    .map(t => ({ ...t, idle_mins: Math.round(idle(t) / MS_PER_MINUTE) }));
}

/**
 * Tabs the dispose classifier would close (over its threshold), most likely first: nearer the centroid of past
 * closed tabs than of kept ones. None during the cold start (the server's predictions use the same rule).
 * @param {Tab[]} tabs
 * @param {Record<string, TrackingEntry>} tracking
 * @param {Decision[]} log
 * @param {number} now
 * @returns {DisposableTab[]}
 */
export function computeDisposable(tabs, tracking, log, now) {
  if (coldStart(log)) return [];
  const closedC = centroid(log.filter(d => d.outcome === 'closed'));
  const keptC = centroid(log.filter(d => d.outcome === 'kept'));
  /** @type {DisposableTab[]} */
  const results = [];
  for (const t of tabs) {
    const tr = tracking[t.id];
    if (!tr) continue;
    const prob = disposeProbability(tabFeatures(tr, tracking, now), closedC, keptC);
    results.push({ ...t, dispose_probability: prob, domain: tr.domain || '' });
  }
  return results.filter(t => t.dispose_probability > DISPOSE_THRESHOLD)
    .sort((a, b) => b.dispose_probability - a.dispose_probability);
}

/**
 * What Close Duplicates closes: every new tab page, and every tab of a URL after its first.
 * @param {Tab[]} tabs
 * @returns {number[]}
 */
export function findDuplicates(tabs) {
  /** @type {Map<string, Tab[]>} */
  const sameKey = new Map();
  for (const tab of tabs) {
    const key = duplicateKey(tab.url || '');
    if (!sameKey.has(key)) sameKey.set(key, []);
    sameKey.get(key)?.push(tab);
  }
  /** @type {number[]} */
  const toClose = [];
  for (const same of sameKey.values()) {
    const newTab = /** @param {string} nt */ nt => (same[0].url || '').startsWith(nt);
    if (NEW_TAB_URLS.some(newTab)) toClose.push(...same.map(t => t.id));
    else if (same.length > 1) toClose.push(...same.slice(1).map(t => t.id));
  }
  return toClose;
}

/**
 * Idle minutes as a temperature: hot up to 2 h, warm up to a day, cold up to a week, then frozen.
 * @param {number} idleMins
 */
export function temperature(idleMins) {
  if (idleMins > COLD_MINS) return 'frozen';
  if (idleMins > WARM_MINS) return 'cold';
  if (idleMins > HOT_MINS) return 'warm';
  return 'hot';
}

/**
 * The memory hogs: as measured, or before memory is measured the URL-pattern guess.
 * @param {PopupState} state
 * @returns {Tab[]}
 */
export function hogTabs(state) {
  if (state.memory?.tabs) return state.memory.tabs.filter(t => t.hog);
  return state.tabs.filter(t => hogReason(t.url));
}

/**
 * The tabs a view lists.
 * @param {PopupState} state
 * @param {View} [view]
 * @returns {Tab[]}
 */
export function viewTabs(state, view = state.view) {
  if (view === 'hogs') return hogTabs(state);
  if (view === 'stale') return state.stale;
  if (view === 'disposable') return state.disposable;
  return state.tabs;
}

/**
 * How many tabs each view lists (the nav buttons' counts).
 * @param {PopupState} state
 * @returns {Record<View, number>}
 */
export function viewCounts(state) {
  const { tabs, stale, disposable } = state;
  return { all: tabs.length, hogs: hogTabs(state).length, stale: stale.length, disposable: disposable.length };
}

/**
 * How many tab groups the open tabs are in.
 * @param {Tab[]} tabs
 */
export function groupCount(tabs) {
  return new Set(tabs.filter(t => t.groupId && t.groupId !== -1).map(t => t.groupId)).size;
}

/**
 * Take the tracking data in: the stale and disposable views, and the decision count.
 * @param {PopupState} state
 * @param {Record<string, TrackingEntry>} tracking
 * @param {Decision[]} log
 * @param {number} now
 */
export function setTracking(state, tracking, log, now) {
  state.tracking = tracking;
  state.stale = findStale(state.tabs, tracking, now);
  state.disposable = computeDisposable(state.tabs, tracking, log, now);
  state.decisions = log.length;
}

/**
 * Forget tabs closed from the popup in every view, so they don't linger until the next refresh.
 * @param {PopupState} state
 * @param {number[]} ids
 */
export function dropTabs(state, ids) {
  const keep = /** @param {Tab} t */ t => !ids.includes(t.id);
  state.tabs = state.tabs.filter(keep);
  state.stale = state.stale.filter(keep);
  state.disposable = state.disposable.filter(keep);
  if (state.memory?.tabs) state.memory.tabs = state.memory.tabs.filter(keep);
}

// What the allowlist takes: '*', a dotted domain name, localhost or an IPv4 address
const DOMAIN_RE = /^(\*|([a-z0-9-]+\.)+[a-z]{2,}|localhost|\d{1,3}(\.\d{1,3}){3})$/;

/**
 * What the user typed into the allowlist box as a domain (scheme, path, port and a leading www. dropped), or null
 * when it isn't one.
 * @param {string} input
 */
export function allowlistDomain(input) {
  const domain = input.trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/:]/)[0].replace(/^www\./, '');
  return DOMAIN_RE.test(domain) ? domain : null;
}
