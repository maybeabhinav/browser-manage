// @ts-check
// What tracking answers: the raw entries, the decision log and domain stats, the cleanup feedback, each open tab's
// activity and the stale ones, the periodic checkpoint; and the marks for closes the extension itself makes. Each one
// that reads the entries waits for their load first, as the listeners do (TK1): a report asked for while it runs (the
// first one after a browser start or an extension reload) would answer from an empty state. While that load keeps
// failing (a storage error), they refuse (retryable) rather than answer from the events since the worker started.
import { RULES } from '../../gen/contract.js';
import { fail } from '../../core/errors.js';
import { MS_PER_HOUR, MS_PER_MINUTE } from '../../core/numbers.js';
import { STORAGE_KEYS } from '../../core/storage-keys.js';
import { key } from '../../platform/store.js';
import { queryTabs } from '../../platform/tabs.js';
import { extractFeatures, flushDecisions, recordDecision, recordSurvived, state } from './state.js';
import { loadAgain, ready } from './listeners.js';

/** @typedef {Record<string, any>} Row */
/** @typedef {import('../../gen/contract.js').RecordCleanupResultPayload} RecordCleanupResultPayload */

const decisionLog = key(STORAGE_KEYS.decisionLog);
const domainStats = key('domainStats');

/**
 * The stored entries' load: null once one succeeded, else a retryable refusal (every load so far failed: the entries
 * hold only what events recorded since the worker started, so every tab would read as opened then and never idle).
 * After a failed load the report tries one itself, rather than wait for the retry's back-off: storage may be back.
 */
async function notLoaded() {
  await ready();
  if (!state.loaded) await loadAgain();
  if (state.loaded) return null;
  return fail('tab tracking history not loaded yet (a storage error; it is tried again in the background): '
    + 'call it again', { retryable: true });
}

/** getTabTracking: every tab's entry. */
export async function getTabTracking() {
  return await notLoaded() ?? { data: state.tabTracking };
}

// Closes the extension makes (closeTabs): their onRemoved logs them as 'extension', not as the user's 'manual' ones
export const closing = Object.freeze({
  /** @param {number[]} tabIds */
  mark: tabIds => { for (const id of tabIds) state.extensionClosing.add(id); },
  /** @param {number[]} tabIds */
  unmark: tabIds => { for (const id of tabIds) state.extensionClosing.delete(id); },
});

/** getDecisionLog: every queued decision written first, then the log as stored. */
export async function getDecisionLog() {
  await flushDecisions();
  return { data: (await decisionLog.get()) || [] };
}

/** getDomainStats: every queued decision written first, then the stats as stored. */
export async function getDomainStats() {
  await flushDecisions();
  return { data: (await domainStats.get()) || {} };
}

/**
 * recordCleanupResult: the tabs a cleanup kept are logged as 'kept' decisions (closed ones were logged as they closed).
 * @param {RecordCleanupResultPayload} p
 */
export async function recordCleanupResult(p) {
  const refused = await notLoaded();
  if (refused) return refused;
  const kept = p.kept || [], closed = p.closed || [];
  for (const item of kept) {
    const features = extractFeatures(item.tabId);
    if (Object.keys(features).length) recordDecision(features, 'kept', 'cleanup', item.domain || '');
  }
  await flushDecisions();
  return { data: { recorded: true, kept: kept.length, closed: closed.length } };
}

/**
 * Each open tab (getTabs' rows) with when it was opened and last visited, and for how long, in minutes.
 * @param {Row[]} tabs
 */
export async function tabActivity(tabs) {
  return await notLoaded() ?? activityRows(tabs, Date.now());
}

/**
 * The activity rows at now.
 * @param {Row[]} tabs
 * @param {number} now
 * @returns {Row[]}
 */
function activityRows(tabs, now) {
  return tabs.map(t => {
    const tracking = state.tabTracking[t.id] || { createdAt: now, lastVisitedAt: now };
    return {
      ...t,
      created_at: tracking.createdAt,
      last_visited_at: tracking.lastVisitedAt,
      open_duration_mins: Math.round((now - tracking.createdAt) / MS_PER_MINUTE),
      idle_duration_mins: Math.round((now - tracking.lastVisitedAt) / MS_PER_MINUTE),
    };
  });
}

/**
 * The open tabs (getTabs' rows) not visited for thresholdHours (default rules.staleHours), with their activity.
 * @param {Row[]} tabs
 * @param {unknown} thresholdHours
 */
export async function staleTabs(tabs, thresholdHours) {
  const refused = await notLoaded();
  if (refused) return refused;
  const thresholdMs = Number(thresholdHours || RULES.staleHours) * MS_PER_HOUR;
  const now = Date.now();
  return activityRows(tabs, now).filter(t => now - (state.tabTracking[t.id]?.lastVisitedAt || now) > thresholdMs);
}

/** Periodic checkpoint: tabs still open count as survived for their domain; one write for all of it. */
export async function runCheckpoint() {
  await ready();
  const tabs = await queryTabs({});
  for (const tab of tabs) {
    const entry = state.tabTracking[/** @type {number} */ (tab.id)];
    if (entry?.domain) recordSurvived(entry.domain);
  }
  await flushDecisions();
}
