// @ts-check
// Shared by the worker and the popup: memory-hog URLs, new-tab URLs, the duplicate rule, and the dispose classifier
// (features, centroids, the cold-start rule and the probability), all from contract/rules.json so the popup and the
// MCP server (analysis) apply the same rule and threshold. Pure: no chrome.*, nothing runs at import.
import { RULES } from '../gen/contract.js';
import { MS_PER_MINUTE } from './numbers.js';

export { SCRIPT_ALLOWLIST_DEFAULT } from './allowlist.js';

/** @typedef {Record<string, number>} FeatureVector */
/** @typedef {{ outcome?: string, features?: Record<string, unknown> }} Decision */

// The probability when a tab is as far from both centroids (both distances 0)
const UNDECIDED = 0.5;

// Memory-heavy apps by URL substring: flagged as hogs before (popup) or alongside (worker) measured memory. Pattern ->
// what it is, in the order the patterns are tried
export const HOG_REASONS = RULES.hogPatterns;
export const HOG_URL_PATTERNS = Object.freeze(Object.keys(HOG_REASONS));

/**
 * Why a URL is a known memory hog, or null.
 * @param {string | null | undefined} url
 * @returns {string | null}
 */
export function hogReason(url) {
  const pattern = HOG_URL_PATTERNS.find(p => (url || '').includes(p));
  return pattern ? /** @type {Record<string, string>} */ (HOG_REASONS)[pattern] : null;
}

// New tab pages (by prefix): Close Duplicates closes every one of them
export const NEW_TAB_URLS = RULES.newTabUrls;

/**
 * Tabs are duplicates when this matches: the exact full URL (query and hash included), and those are always closed.
 * @param {string} url
 */
export const duplicateKey = url => url;

// No prediction before this many closed + kept decisions, nor before each outcome has MIN_PER_OUTCOME of them: every
// close logs 'closed', but 'kept' comes only from browser_record_cleanup, and an empty class's centroid is all zeros,
// so every tab older than the closed ones looked disposable. A tab predicted over DISPOSE_THRESHOLD is disposable
export const COLD_START_DECISIONS = RULES.coldStart.decisions;
export const MIN_PER_OUTCOME = RULES.coldStart.minPerOutcome;
export const DISPOSE_THRESHOLD = RULES.disposeThreshold;

// The dispose classifier's numeric features (the popup's nearest-centroid model reads these from the decision log)
export const FEATURE_KEYS = RULES.featureKeys;

/**
 * Whether the decision log is still too small to predict from (the cold-start rule).
 * @param {readonly Decision[]} decisions
 */
export function coldStart(decisions) {
  const closed = decisions.filter(d => d.outcome === 'closed').length;
  const kept = decisions.filter(d => d.outcome === 'kept').length;
  return closed + kept < COLD_START_DECISIONS || Math.min(closed, kept) < MIN_PER_OUTCOME;
}

/**
 * Average and longest gap between a tab's activations, in minutes (0 with fewer than two activations).
 * @param {readonly number[]} [ts]
 */
export function activationGaps(ts = []) {
  if (ts.length < 2) return { avg: 0, max: 0 };
  const gaps = [];
  for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
  return { avg: gaps.reduce((a, b) => a + b, 0) / gaps.length / MS_PER_MINUTE, max: Math.max(...gaps) / MS_PER_MINUTE };
}

/**
 * A tab's FEATURE_KEYS values from its tracking entry, unrounded. tracking: every tab's entry (for the domain count);
 * focusMs: its focus time (the worker adds a focus that is still running).
 * @param {Record<string, any>} entry
 * @param {Record<string, { domain?: string }>} tracking
 * @param {number} now
 * @param {number} [focusMs]
 * @returns {FeatureVector}
 */
export function tabFeatures(entry, tracking, now, focusMs = entry.totalFocusMs || 0) {
  const activations = entry.activationCount || 0;
  const gaps = activationGaps(entry.activationTimestamps || []);
  return {
    ageMinutes: (now - entry.createdAt) / MS_PER_MINUTE,
    idleMinutes: (now - entry.lastVisitedAt) / MS_PER_MINUTE,
    activationCount: activations,
    avgGapMinutes: gaps.avg,
    maxGapMinutes: gaps.max,
    totalFocusMs: focusMs,
    avgFocusPerVisit: activations > 0 ? focusMs / activations : 0,
    sessionCount: entry.sessionCount || 1,
    domainTabCount: Object.values(tracking).filter(t => t.domain === entry.domain).length,
    redirectCount: entry.redirectCount || 0,
  };
}

/**
 * Mean feature vector of logged decisions (missing features count as 0).
 * @param {readonly Decision[]} decisions
 * @returns {FeatureVector}
 */
export function centroid(decisions) {
  /** @type {FeatureVector} */
  const c = {};
  for (const k of FEATURE_KEYS) c[k] = 0;
  for (const d of decisions) for (const k of FEATURE_KEYS) c[k] += Number(d.features?.[k] || 0);
  const n = decisions.length || 1;
  for (const k of FEATURE_KEYS) c[k] /= n;
  return c;
}

/**
 * Euclidean distance over FEATURE_KEYS.
 * @param {FeatureVector} a
 * @param {FeatureVector} b
 */
export function distance(a, b) {
  /** @type {(sum: number, k: string) => number} */
  const add = (sum, k) => sum + (a[k] - b[k]) ** 2;
  return Math.sqrt(FEATURE_KEYS.reduce(add, 0));
}

/**
 * Nearest centroid: how much closer a tab's features are to past closed tabs than to kept ones (0..1; over
 * DISPOSE_THRESHOLD is disposable). 0.5 when it is at both centroids.
 * @param {FeatureVector} features
 * @param {FeatureVector} closedCentroid
 * @param {FeatureVector} keptCentroid
 */
export function disposeProbability(features, closedCentroid, keptCentroid) {
  const dClosed = distance(features, closedCentroid), dKept = distance(features, keptCentroid);
  return dClosed + dKept > 0 ? dKept / (dClosed + dKept) : UNDECIDED;
}
