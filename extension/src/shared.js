// Shared by the worker (tabs.js, tracking.js) and the popup (preview.js, loaded as a module): pure constants and
// functions only. No chrome.* and nothing that runs at import, so the popup can load it.
// NEW_TAB_URLS and FEATURE_KEYS stay one-line JSON-compatible literals: the MCP server's tests parse them from this
// file (test_analysis, test_classifier), which is why FEATURE_KEYS is a line past 140 chars.

// Memory-heavy apps by URL substring: flagged as hogs before (popup) or alongside (worker) measured memory. Pattern ->
// what it is, in the order the patterns are tried
export const HOG_REASONS = {
  "console.cloud.google.com/logs": "GCP Logs Explorer", "console.cloud.google.com/bigquery": "BigQuery",
  "console.cloud.google.com/sql": "Cloud SQL Studio", "console.cloud.google.com/kubernetes": "GKE Workloads",
  "vscode.dev": "VS Code Web", "github.dev": "GitHub Codespace", "colab.research.google.com": "Google Colab", "sentry.io": "Sentry",
  "app.datadoghq.com": "Datadog", "one.newrelic.com": "New Relic", "grafana.com": "Grafana", "figma.com/design": "Figma Design",
  "stackblitz.com": "StackBlitz", "replit.com": "Replit", "idx.google.com": "Project IDX",
};
export const HOG_URL_PATTERNS = Object.keys(HOG_REASONS);

// Why a URL is a known memory hog, or null
export function hogReason(url) {
  const pattern = HOG_URL_PATTERNS.find(p => (url || '').includes(p));
  return pattern ? HOG_REASONS[pattern] : null;
}

// New tab pages (by prefix): Close Duplicates closes every one of them
export const NEW_TAB_URLS = ["edge://newtab/", "chrome://newtab/", "about:newtab", "about:blank"];

// Tabs are duplicates when this matches: the exact full URL (query and hash included), and those are always closed
export const duplicateKey = url => url;

// The script allowlist (run_script, and download's fetches) when the user never set one in the popup: every site. The
// one definition, read by the worker and the popup alike, so tightening the default is one edit, not four
export const SCRIPT_ALLOWLIST_DEFAULT = Object.freeze(['*']);

// The dispose classifier, as the popup and the MCP server (analysis.py, test_extension_drift checks) both run it: no
// prediction before this many closed + kept decisions, and a tab predicted over DISPOSE_THRESHOLD is disposable
export const COLD_START_DECISIONS = 30;
// Nor before each outcome has MIN_PER_OUTCOME decisions: every close logs 'closed', but 'kept' comes only from
// browser_record_cleanup, and an empty class's centroid is all zeros, so every tab older than the closed ones looked disposable
export const MIN_PER_OUTCOME = 1;
export const DISPOSE_THRESHOLD = 0.6;

// The dispose classifier's numeric features (the popup's nearest-centroid model reads these from the decision log)
export const FEATURE_KEYS = ["ageMinutes", "idleMinutes", "activationCount", "avgGapMinutes", "maxGapMinutes", "totalFocusMs", "avgFocusPerVisit", "sessionCount", "domainTabCount", "redirectCount"];

// Average and longest gap between a tab's activations, in minutes (0 with fewer than two activations)
export function activationGaps(ts = []) {
  if (ts.length < 2) return { avg: 0, max: 0 };
  const gaps = [];
  for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
  return { avg: gaps.reduce((a, b) => a + b, 0) / gaps.length / 60000, max: Math.max(...gaps) / 60000 };
}

// A tab's FEATURE_KEYS values from its tracking entry, unrounded. tracking: every tab's entry (for the domain
// count); focusMs: its focus time (the worker adds a focus that is still running)
export function tabFeatures(entry, tracking, now, focusMs = entry.totalFocusMs || 0) {
  const activations = entry.activationCount || 0;
  const gaps = activationGaps(entry.activationTimestamps || []);
  return {
    ageMinutes: (now - entry.createdAt) / 60000,
    idleMinutes: (now - entry.lastVisitedAt) / 60000,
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

// Mean feature vector of logged decisions (missing features count as 0)
export function centroid(decisions) {
  const c = {};
  for (const k of FEATURE_KEYS) c[k] = 0;
  for (const d of decisions) for (const k of FEATURE_KEYS) c[k] += (d.features?.[k] || 0);
  const n = decisions.length || 1;
  for (const k of FEATURE_KEYS) c[k] /= n;
  return c;
}

// Euclidean distance over FEATURE_KEYS
export function distance(a, b) {
  return Math.sqrt(FEATURE_KEYS.reduce((s, k) => s + (a[k] - b[k]) ** 2, 0));
}
