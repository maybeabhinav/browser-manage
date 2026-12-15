// @ts-check
// Tab tracking's state and its two storage writers: the per-tab entries (tabTracking + activeTabId + trackingBoot,
// written together, batched) and the decision log with domain stats (decisionLog + domainStats, one queued
// read-modify-write for every decision made since the last). Nothing else here writes storage.
import { DECISION_LOG_CAP } from '../../gen/contract.js';
import { serialQueue } from '../../core/async.js';
import { tabFeatures } from '../../core/classifier.js';
import { TENTHS } from '../../core/numbers.js';
import { STORAGE_KEYS } from '../../core/storage-keys.js';
import { domainOf, targetUrl } from '../../core/urls.js';
import { keys } from '../../platform/store.js';

/** @typedef {Record<string, any>} Entry */
/** @typedef {(log: any[], stats: Record<string, any>) => void} Op */

// Entry writes are batched: at most one per PERSIST_MS, at most PERSIST_MS after a change (a debounce that restarted
// on every change never wrote while tabs kept changing, and the worker could stop before it did)
const PERSIST_MS = 5000;
// Decision ops are flushed this long after the last one, or at once when this many are waiting: closing many tabs fires
// an onRemoved each, and one read-modify-write each lost entries (last write wins) and kept the worker too busy to
// reply
const FLUSH_DELAY_MS = 250;
const FLUSH_EAGER_AT = 200;
// While writes keep failing (quota), the queued ops wait for the next flush, up to this many (one per decision: its log
// entry and its domain's stats together, so a dropped decision leaves no half behind; one per survived count); past it
// the oldest are dropped, with a logged count
const PENDING_OPS_CAP = 2 * DECISION_LOG_CAP;

// All of tracking's mutable state
export const state = {
  /** @type {Record<string, Entry>} tabId -> tracking entry */
  tabTracking: {},
  /** @type {number | null} */
  activeTabId: null,
  /** @type {Set<number>} closes the extension makes: logged as 'extension', not as the user's 'manual' decisions */
  extensionClosing: new Set(),
  /** @type {ReturnType<typeof setTimeout> | null} */
  persistTimer: null,
  /** @type {Op[]} */
  pendingOps: [],
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  flushTimer: undefined,
  flushQueue: serialQueue(),
  /** @type {Record<string, Entry>} stored entries loaded at worker start: a close that woke the worker finds its tab */
  storedAtStart: {},
  /** @type {string | null} this browser session's id, stored with the entries: their tab ids hold only in it */
  boot: null,
  // One load of the stored entries succeeded: until then nothing writes them, since a write replaces the whole stored
  // history with what this worker holds
  loaded: false,
};

/** @param {unknown} v */
const isObject = v => !!v && typeof v === 'object';
// A corrupt stored value (tabTracking null) reads as none, so the load goes on and the next write repairs it
export const entries = keys([STORAGE_KEYS.tabTracking, 'activeTabId', 'trackingBoot'],
  { fallback: { tabTracking: {}, activeTabId: null, trackingBoot: null }, validate: { tabTracking: isObject } });
const decisions = keys([STORAGE_KEYS.decisionLog, 'domainStats'], {
  fallback: { decisionLog: [], domainStats: {} },
  // A malformed stored value must not make every later flush throw (and the queue grow without bound)
  validate: { decisionLog: Array.isArray, domainStats: isObject },
});

/**
 * A tab's domain as tracking sees it (where it is going while a navigation is pending).
 * @param {{ url?: string, pendingUrl?: string }} tab
 */
export const trackedDomain = tab => domainOf(targetUrl(tab) || '');

/**
 * A new tracking entry for a tab (its opener's domain from the opener's entry).
 * @param {{ url?: string, pendingUrl?: string, openerTabId?: number }} tab
 * @returns {Entry}
 */
export function newTrackingEntry(tab) {
  const now = Date.now();
  const openerDomain = tab.openerTabId ? (state.tabTracking[tab.openerTabId]?.domain || '') : '';
  return {
    createdAt: now, lastVisitedAt: now,
    totalFocusMs: 0, focusStartedAt: null,
    activationCount: 0, activationTimestamps: [],
    sessionCount: 1,
    openerTabId: tab.openerTabId || null,
    openerDomain,
    domain: trackedDomain(tab),
    redirectCount: 0, redirectedFrom: '',
  };
}

/**
 * Write the entries soon (batched, see PERSIST_MS), once they were loaded. A failed write (quota) is logged; the next
 * change writes again.
 */
export function persistTracking() {
  if (state.persistTimer || !state.loaded) return;
  state.persistTimer = setTimeout(() => {
    state.persistTimer = null;
    // activeTabId goes with the entries: a restarted worker must know whose focus (focusStartedAt) is still running
    entries.set({ tabTracking: state.tabTracking, activeTabId: state.activeTabId, trackingBoot: state.boot })
      .catch(e => console.error('tab tracking save failed', e));
  }, PERSIST_MS);
}

/**
 * Queue a change to the decision log and domain stats for the next flush.
 * @param {Op} op
 */
function enqueue(op) {
  state.pendingOps.push(op);
  if (state.pendingOps.length >= FLUSH_EAGER_AT) {
    flushDecisions();
    return;
  }
  clearTimeout(state.flushTimer);
  state.flushTimer = setTimeout(flushDecisions, FLUSH_DELAY_MS);
}

/**
 * Apply everything queued in one read-modify-write (the log capped at DECISION_LOG_CAP); never rejects (logged). A
 * failed write keeps the ops for the next flush, at most PENDING_OPS_CAP of them.
 */
export function flushDecisions() {
  clearTimeout(state.flushTimer);
  state.flushTimer = undefined;
  return state.flushQueue(async () => {
    if (!state.pendingOps.length) return;
    const ops = state.pendingOps.splice(0);
    try {
      await decisions.update(v => {
        for (const op of ops) op(v.decisionLog, v.domainStats);
        return { decisionLog: v.decisionLog.slice(-DECISION_LOG_CAP), domainStats: v.domainStats };
      });
    } catch (e) {
      // Nothing was written: keep the ops (ahead of newer ones) for the next flush instead of dropping them
      state.pendingOps.unshift(...ops);
      const over = state.pendingOps.length - PENDING_OPS_CAP;
      if (over > 0) {
        state.pendingOps.splice(0, over);
        console.error(`decision writes keep failing: dropped the ${over} oldest queued changes`);
      }
      throw e;
    }
  }).catch(e => console.error('decision flush failed', e));
}

/**
 * Full feature vector of a tab, as logged with each decision: the shared features (the popup's classifier reads them
 * back) rounded, plus a few logged-only fields; {} for a tab without an entry.
 * @param {number | string} tabId
 */
export function extractFeatures(tabId) {
  const entry = state.tabTracking[tabId];
  if (!entry) return {};
  const now = Date.now();
  // A focus still running counts too
  const focusMs = (entry.totalFocusMs || 0) + (entry.focusStartedAt ? now - entry.focusStartedAt : 0);
  const f = tabFeatures(entry, state.tabTracking, now, focusMs);
  const tenth = (/** @type {number} */ x) => Math.round(x * TENTHS) / TENTHS;
  return {
    ageMinutes: tenth(f.ageMinutes),
    idleMinutes: tenth(f.idleMinutes),
    activationCount: f.activationCount,
    avgGapMinutes: tenth(f.avgGapMinutes),
    maxGapMinutes: tenth(f.maxGapMinutes),
    totalFocusMs: Math.round(f.totalFocusMs),
    avgFocusPerVisit: Math.round(f.avgFocusPerVisit),
    sessionCount: f.sessionCount,
    hasOpener: entry.openerTabId !== null,
    openerDomain: entry.openerDomain || '',
    domainTabCount: f.domainTabCount,
    // Another tab on the same domain is open: not the exact-URL duplicate rule (core/classifier.js duplicateKey). The
    // stored key keeps its old name, since logged decisions and the server's analysis read it
    isDuplicate: f.domainTabCount > 1,
    redirectCount: f.redirectCount,
    // Not tracked: always false in logged decisions (the server fills it from the live tab instead)
    isGrouped: false,
  };
}

/**
 * Log a decision (closed or kept) about a tab, and count it in its domain's stats.
 * @param {Record<string, unknown>} features
 * @param {'closed' | 'kept'} outcome
 * @param {string} source
 * @param {string} domain
 */
export function recordDecision(features, outcome, source, domain) {
  const entry = { features, outcome, source, domain, timestamp: Date.now() };
  enqueue((log, stats) => {
    log.push(entry);
    if (!domain) return;
    const s = domainStats(stats, domain);
    if (outcome === 'closed') s.totalClosed++;
    else s.totalKept++;
    s.decisionCount++;
    const n = s.decisionCount;
    s.avgLifespanMinutes += (Number(features.ageMinutes || 0) - s.avgLifespanMinutes) / n;
    s.avgActivations += (Number(features.activationCount || 0) - s.avgActivations) / n;
    s.avgFocusMs += (Number(features.totalFocusMs || 0) - s.avgFocusMs) / n;
  });
}

/**
 * A tab still open at a checkpoint: its domain's tabs survived once more.
 * @param {string} domain
 */
export function recordSurvived(domain) {
  if (!domain) return;
  enqueue((_, stats) => { domainStats(stats, domain).totalOpened++; });
}

/**
 * The domain's stats, made empty when it has none yet.
 * @param {Record<string, any>} stats
 * @param {string} domain
 */
function domainStats(stats, domain) {
  // An own entry even for a host named like an Object.prototype key (`__proto__`), never the shared prototype
  if (!Object.hasOwn(stats, domain)) {
    const empty = {
      totalClosed: 0, totalKept: 0, totalOpened: 0, avgLifespanMinutes: 0, avgActivations: 0, avgFocusMs: 0,
      decisionCount: 0,
    };
    Object.defineProperty(stats, domain, { value: empty, enumerable: true, writable: true, configurable: true });
  }
  return stats[domain];
}
