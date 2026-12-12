// --- Tab time tracking, decision log, domain stats, periodic checkpoint ---
// tabs.js imports this module (its closes are logged as the extension's), so this one doesn't import tabs.js: the
// listing callers pass in the tabs (getTabs) themselves
import { getDomainFromUrl, serialQueue, sessionBootId } from './util.js';
import { tabFeatures } from './shared.js';

// All mutable module state lives here; storage writes go only through the Persistence section below
const state = {
  tabTracking: {}, // tabId -> tracking entry
  activeTabId: null,
  extensionClosing: new Set(),
  persistTimer: null,
  pendingOps: [], // (decisionLog, domainStats) => void
  flushTimer: null,
  flushQueue: serialQueue(),
  // Stored entries as loaded at worker start: a close that woke the worker still finds its tab's entry
  storedAtStart: {},
  boot: null, // this browser session's id (sessionBootId), stored with the entries: their tab ids hold only in it
  initialized: false, // listeners wait for initTracking only until it is done, then run synchronously
};

export const getTabTracking = () => state.tabTracking;

// Closes we initiate are logged as 'extension', not as the user's own 'manual' decisions
export function markExtensionClosing(tabIds) {
  tabIds.forEach(id => state.extensionClosing.add(id));
}

export function unmarkExtensionClosing(tabIds) {
  tabIds.forEach(id => state.extensionClosing.delete(id));
}

// Skip internal/noise pages from decision logging
function isTrackableDomain(domain) {
  if (!domain) return false;
  if (domain === 'newtab' || domain === 'extensions') return false;
  // Extension IDs (32-char lowercase alpha strings)
  if (/^[a-z]{32}$/.test(domain)) return false;
  return true;
}

function newTrackingEntry(tab) {
  const now = Date.now();
  const url = tab.pendingUrl || tab.url || '';
  const domain = getDomainFromUrl(url);
  const openerDomain = tab.openerTabId ? (state.tabTracking[tab.openerTabId]?.domain || '') : '';
  return {
    createdAt: now, lastVisitedAt: now,
    totalFocusMs: 0, focusStartedAt: null,
    activationCount: 0, activationTimestamps: [],
    sessionCount: 1,
    openerTabId: tab.openerTabId || null,
    openerDomain: openerDomain,
    domain: domain,
    redirectCount: 0, redirectedFrom: '',
  };
}

// --- Persistence: one writer per storage key ---
// 'tabTracking' + 'activeTabId' + 'trackingBoot' are written only by persistTracking; 'decisionLog' + 'domainStats' only by flushDecisions

function persistTracking() {
  // Batch writes: at most one per 5s, at most 5s after a change (a debounce that restarted on every change never
  // wrote while tabs kept changing, and the worker could stop before it did)
  if (state.persistTimer) return;
  state.persistTimer = setTimeout(() => {
    state.persistTimer = null;
    // activeTabId goes with the entries: a restarted worker must know whose focus (focusStartedAt) is still running.
    // A failed write (quota) is logged; the next change writes everything again
    Promise.resolve()
      .then(() => chrome.storage.local.set({ tabTracking: state.tabTracking, activeTabId: state.activeTabId, trackingBoot: state.boot }))
      .catch(e => console.error('tab tracking save failed', e));
  }, 5000);
}

// Decision log + domain stats writes go through one queue, applied in a single storage read-modify-write.
// Closing many tabs at once fires an onRemoved per tab; when each did its own concurrent read-modify-write,
// entries were lost (last write wins) and the worker got busy enough that the close reply timed out
const DECISION_LOG_CAP = 500;
const FLUSH_DELAY_MS = 250;
const FLUSH_EAGER_AT = 200;

function enqueue(op) {
  state.pendingOps.push(op);
  if (state.pendingOps.length >= FLUSH_EAGER_AT) { flushDecisions(); return; }
  clearTimeout(state.flushTimer);
  state.flushTimer = setTimeout(flushDecisions, FLUSH_DELAY_MS);
}

// Apply everything queued; serialized so two flushes never interleave their read-modify-writes
function flushDecisions() {
  clearTimeout(state.flushTimer);
  state.flushTimer = null;
  return state.flushQueue(async () => {
    if (!state.pendingOps.length) return;
    const ops = state.pendingOps.splice(0);
    try {
      const got = await chrome.storage.local.get(['decisionLog', 'domainStats']);
      // A malformed stored value must not make every later flush throw (and the queue grow without bound)
      const decisionLog = Array.isArray(got.decisionLog) ? got.decisionLog : [];
      const domainStats = got.domainStats && typeof got.domainStats === 'object' ? got.domainStats : {};
      for (const op of ops) op(decisionLog, domainStats);
      await chrome.storage.local.set({ decisionLog: decisionLog.slice(-DECISION_LOG_CAP), domainStats });
    } catch (e) {
      // Nothing was written: keep the ops (ahead of newer ones) for the next flush instead of dropping them
      state.pendingOps.unshift(...ops);
      throw e;
    }
  }).catch(e => console.error('decision flush failed', e));
}

chrome.tabs.onCreated.addListener(async (tab) => {
  if (!state.initialized) await ready;
  state.tabTracking[tab.id] = newTrackingEntry(tab);
  persistTracking();
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  const now = Date.now();
  if (!state.initialized) await ready;
  // End focus for previous tab
  if (state.activeTabId && state.tabTracking[state.activeTabId]) {
    const prev = state.tabTracking[state.activeTabId];
    if (prev.focusStartedAt) {
      prev.totalFocusMs += (now - prev.focusStartedAt);
      prev.focusStartedAt = null;
    }
  }
  // Start focus for new tab
  const entry = state.tabTracking[activeInfo.tabId];
  if (entry) {
    entry.lastVisitedAt = now;
    entry.activationCount++;
    entry.activationTimestamps.push(now);
    if (entry.activationTimestamps.length > 20) entry.activationTimestamps.shift();
    // Session detection: 30min gap = new session
    const ts = entry.activationTimestamps;
    if (ts.length >= 2 && (ts[ts.length - 1] - ts[ts.length - 2]) > 30 * 60 * 1000) {
      entry.sessionCount++;
    }
    entry.focusStartedAt = now;
  } else {
    const fresh = newTrackingEntry({ id: activeInfo.tabId, url: '' });
    state.tabTracking[activeInfo.tabId] = { ...fresh, focusStartedAt: now, activationCount: 1, activationTimestamps: [now] };
  }
  state.activeTabId = activeInfo.tabId;
  persistTracking();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (!state.initialized) await ready;
  // A tab closed while its close woke the worker is gone from the startup query: use its stored entry
  if (!state.tabTracking[tabId] && state.storedAtStart[tabId]) state.tabTracking[tabId] = state.storedAtStart[tabId];
  delete state.storedAtStart[tabId];
  const entry = state.tabTracking[tabId];
  const source = state.extensionClosing.has(tabId) ? 'extension' : 'manual';
  // Dropped for every closed tab, logged or not: a mark left behind would make a later tab with this id ours
  state.extensionClosing.delete(tabId);
  if (entry && isTrackableDomain(entry.domain)) {
    const features = extractFeatures(tabId);
    logDecision(features, 'closed', source, entry.domain);
    updateDomainStats(entry.domain, 'closed', features);
  }
  delete state.tabTracking[tabId];
  persistTracking();
});

// Detect redirects: domain change within same tab
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!state.initialized) await ready;
  if (changeInfo.url && state.tabTracking[tabId]) {
    const newDomain = getDomainFromUrl(changeInfo.url);
    const oldDomain = state.tabTracking[tabId].domain;
    if (oldDomain && newDomain && oldDomain !== newDomain) {
      state.tabTracking[tabId].redirectCount++;
      state.tabTracking[tabId].redirectedFrom = oldDomain;
    }
    state.tabTracking[tabId].domain = newDomain;
    persistTracking();
  }
});

// Startup: stored entries, then backfill existing tabs that predate tracking + migrate old entries. The listeners
// above await it: a tab event is often what wakes the worker, and handled before the load it made a fresh entry
// that replaced the stored one (history lost). Stored entries whose tab is gone are dropped. A browser restart
// renumbers tabs, so a stored id may now be another tab: entries stored in this browser session (same boot id) keep
// their tab; any others (a restart, or an extension reload or update, which change the boot id too while the tabs stay)
// only when that tab is still on the entry's domain, and their focus still running is dropped
async function initTracking() {
  const { tabTracking: stored = {}, activeTabId: storedActive = null, trackingBoot = null } =
    await chrome.storage.local.get(['tabTracking', 'activeTabId', 'trackingBoot']);
  const [tabs, boot] = await Promise.all([chrome.tabs.query({}), sessionBootId().catch(() => null)]);
  state.boot = boot;
  const sameSession = !!boot && trackingBoot === boot;
  const domains = new Map(tabs.map(t => [String(t.id), getDomainFromUrl(t.pendingUrl || t.url || '')]));
  const theirs = (id, e) => domains.has(id) && (sameSession || domains.get(id) === e?.domain);
  state.storedAtStart = sameSession ? stored : {};
  for (const [id, e] of Object.entries(stored)) if (theirs(id, e) && !state.tabTracking[id]) state.tabTracking[id] = e;
  restoreFocus(stored, sameSession ? storedActive : null);
  for (const tab of tabs) {
    if (!state.tabTracking[tab.id]) {
      state.tabTracking[tab.id] = newTrackingEntry(tab);
    } else {
      // Migrate old entries: fields added since they were stored get a new entry's defaults
      const e = state.tabTracking[tab.id];
      for (const [k, v] of Object.entries(newTrackingEntry(tab))) if (e[k] === undefined) e[k] = v;
    }
  }
  persistTracking();
}
const ready = initTracking().catch(e => console.error('tab tracking init failed', e)).finally(() => { state.initialized = true; });

// A focus that was running when the worker stopped (focusStartedAt of the stored active tab) must end exactly once:
// activeTabId comes back with it, so the next activation ends it. That includes an activation that came in before
// this load (it is often what woke the worker): its listener read the clock before waiting for the load, so the focus
// ends at that activation. Any other running focus in storage has no known end: dropped, since it would otherwise
// count until the tab closes
function restoreFocus(stored, storedActive) {
  for (const [id, e] of Object.entries(stored)) {
    if (state.tabTracking[id] !== e || !e.focusStartedAt) continue; // a live entry won, or no focus was running
    if (Number(id) === storedActive) state.activeTabId = storedActive;
    else e.focusStartedAt = null;
  }
}

// Full feature vector of a tab, as logged with each decision: the shared features (the popup's classifier reads
// them back) rounded, plus a few logged-only fields
function extractFeatures(tabId) {
  const entry = state.tabTracking[tabId];
  if (!entry) return {};
  const now = Date.now();
  // A focus still running counts too
  const focusMs = (entry.totalFocusMs || 0) + (entry.focusStartedAt ? now - entry.focusStartedAt : 0);
  const f = tabFeatures(entry, state.tabTracking, now, focusMs);
  const tenth = x => Math.round(x * 10) / 10;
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
    // Another tab on the same domain is open: not the exact-URL duplicate rule (shared.js duplicateKey). The stored
    // key keeps its old name, since logged decisions and analysis.py read it
    isDuplicate: f.domainTabCount > 1,
    redirectCount: f.redirectCount,
    // Not tracked: always false in logged decisions (analysis.py fills it from the live tab instead)
    isGrouped: false,
  };
}

// Producers: queue changes for flushDecisions, never write storage directly
function logDecision(features, outcome, source, domain) {
  const entry = { features, outcome, source, domain, timestamp: Date.now() };
  enqueue(log => { log.push(entry); });
}

function emptyDomainStats() {
  return { totalClosed: 0, totalKept: 0, totalOpened: 0, avgLifespanMinutes: 0, avgActivations: 0, avgFocusMs: 0, decisionCount: 0 };
}

function updateDomainStats(domain, outcome, features) {
  if (!domain) return;
  enqueue((_, stats) => {
    if (!stats[domain]) stats[domain] = emptyDomainStats();
    const s = stats[domain];
    if (outcome === 'closed') s.totalClosed++;
    else if (outcome === 'kept') s.totalKept++;
    s.decisionCount++;
    const n = s.decisionCount;
    s.avgLifespanMinutes += ((features.ageMinutes || 0) - s.avgLifespanMinutes) / n;
    s.avgActivations += ((features.activationCount || 0) - s.avgActivations) / n;
    s.avgFocusMs += ((features.totalFocusMs || 0) - s.avgFocusMs) / n;
  });
}

function updateDomainStatsSurvived(domain) {
  if (!domain) return;
  enqueue((_, stats) => {
    if (!stats[domain]) stats[domain] = emptyDomainStats();
    stats[domain].totalOpened++;
  });
}

export async function getDecisionLog() {
  await flushDecisions();
  const data = await chrome.storage.local.get('decisionLog');
  return data.decisionLog || [];
}

export async function getDomainStats() {
  await flushDecisions();
  const data = await chrome.storage.local.get('domainStats');
  return data.domainStats || {};
}

export async function recordCleanupResult(kept = [], closed = []) {
  for (const item of kept) {
    const features = extractFeatures(item.tabId);
    if (features && Object.keys(features).length) {
      logDecision(features, 'kept', 'cleanup', item.domain || '');
      updateDomainStats(item.domain || '', 'kept', features);
    }
  }
  await flushDecisions();
  return { data: { recorded: true, kept: kept.length, closed: closed.length } };
}

// tabs: the open tabs as getTabs lists them
export function getTabActivity(tabs) {
  const now = Date.now();
  return tabs.map(t => {
    const tracking = state.tabTracking[t.id] || { createdAt: now, lastVisitedAt: now };
    return {
      ...t,
      created_at: tracking.createdAt,
      last_visited_at: tracking.lastVisitedAt,
      open_duration_mins: Math.round((now - tracking.createdAt) / 60000),
      idle_duration_mins: Math.round((now - tracking.lastVisitedAt) / 60000),
    };
  });
}

export function getStaleTabs(tabs, thresholdHours = 2) {
  const activity = getTabActivity(tabs);
  const thresholdMs = thresholdHours * 3600000;
  const now = Date.now();
  return activity.filter(t => {
    const lastVisited = state.tabTracking[t.id]?.lastVisitedAt || now;
    return (now - lastVisited) > thresholdMs;
  });
}

// Periodic checkpoint: tabs still alive = survived signal, trim the log
export async function runCheckpoint() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    const entry = state.tabTracking[tab.id];
    if (entry && entry.domain) updateDomainStatsSurvived(entry.domain);
  }
  // One write for all the survival bumps; the flush also trims the log
  await flushDecisions();
}
