"""Tab analysis: cleanup categories, the duplicate rule, PR status (via gh, cached) and the nearest-centroid dispose classifier."""

import math
import re
import subprocess
import time
from collections.abc import Iterable, Mapping, Sequence
from typing import Any
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlparse


# --- Personalized cleanup patterns ---
# One-time tabs: usually opened, used once, forgotten
ONE_TIME_PATTERNS = [
    'slack.com/files',         # slack file downloads
    'mail.google.com',         # email opened in browser
]

# Sign-in / auth pages, by URL only: a title like "Sign in fails on Safari" (an issue, a doc) doesn't make one. signin and
# oauth count as whole words after a slash, as a path part or a host: /signin?next=..., /signin.html, /signin-oidc and
# signin.ebay.com are sign-in pages, /signing-commits is not
SIGNIN_URL_RE = re.compile(r'accounts\.google\.com|/(signin|oauth)(?![A-Za-z0-9])')

# New-tab pages, matched as URL prefixes (find_duplicates closes them all); the popup keeps the same list (extension/src/shared.js)
NEW_TAB_URLS = ['edge://newtab/', 'chrome://newtab/', 'about:newtab', 'about:blank']


def duplicate_key(url: str) -> str:
    """What makes tabs duplicates: the exact full URL, query and hash included (shared.js duplicateKey, drift-tested)."""
    return url


def find_duplicates(tabs: Sequence[Mapping[str, Any]]) -> list[int]:
    """Ids to close for Close Duplicates: every new-tab page, plus each tab of a URL after its first (the popup's rule)."""
    same_key: dict[str, list[Mapping[str, Any]]] = {}
    for t in tabs:
        same_key.setdefault(duplicate_key(t.get('url') or ''), []).append(t)
    to_close: list[int] = []
    for same in same_key.values():
        if (same[0].get('url') or '').startswith(tuple(NEW_TAB_URLS)):
            to_close.extend(t['id'] for t in same)
        elif len(same) > 1:
            to_close.extend(t['id'] for t in same[1:])
    return to_close


PR_STATE_TTL_S = 600
_pr_state_cache: dict[str, tuple[str, float]] = {}  # 'owner/repo/pull/N' -> (state, fetched_at); merged/closed are final, open is rechecked after the TTL


def _pr_slug(url: str) -> str | None:
    """'owner/repo/pull/N' for a GitHub PR URL, else None."""
    match = re.search(r'github\.com/([^/]+/[^/]+)/pull/(\d+)', url)
    return f"{match.group(1)}/pull/{match.group(2)}" if match else None


def check_pr_status(url: str) -> str:
    """Check if a GitHub PR is merged/closed/open via gh CLI (cached per PR)."""
    slug = _pr_slug(url)
    if not slug:
        return 'unknown'
    cached = _pr_state_cache.get(slug)
    if cached and (cached[0] in ('merged', 'closed') or time.time() - cached[1] < PR_STATE_TTL_S):
        return cached[0]
    try:
        result = subprocess.run(
            ['gh', 'pr', 'view', f'https://github.com/{slug}',
             '--json', 'state', '-q', '.state'],
            capture_output=True, text=True, timeout=10
        )
        state = result.stdout.strip().lower() or 'unknown'
    except (OSError, subprocess.SubprocessError):
        return 'unknown'  # gh missing, or it timed out
    if state != 'unknown':
        _pr_state_cache[slug] = (state, time.time())
    return state


def prefetch_pr_statuses(urls: Iterable[str]) -> None:
    """Warm the PR state cache: one gh call per unique PR, in parallel (sequential gh calls are ~0.7s each)."""
    slugs = {s: u for u in urls if (s := _pr_slug(u))}
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(check_pr_status, slugs.values()))


# --- Data-driven prediction (nearest-centroid classifier) ---
# The classifier needs this many decisions before it predicts, and calls itself confident past HIGH_CONFIDENCE_DECISIONS
COLD_START_DECISIONS = 30
HIGH_CONFIDENCE_DECISIONS = 100
# Nor before each outcome has MIN_PER_OUTCOME decisions: every close logs 'closed', but 'kept' comes only from
# browser_record_cleanup, and an empty class's centroid is all zeros, so every tab older than the closed ones looked disposable
MIN_PER_OUTCOME = 1
# A kept tab predicted above this is listed as likely disposable
DISPOSE_THRESHOLD = 0.6

NUMERIC_FEATURES = [
    'ageMinutes', 'idleMinutes', 'activationCount', 'avgGapMinutes',
    'maxGapMinutes', 'totalFocusMs', 'avgFocusPerVisit', 'sessionCount',
    'domainTabCount', 'redirectCount', 'domainKeptRate', 'domainAvgLifespan',
    'domainTotalDecisions', 'hasOpener', 'isDuplicate', 'isGrouped',
]


def _num(value: object, default: float = 0) -> float:
    """value when it is a finite number (a bool as 0/1), else default: the extension's stored data is checked, not trusted."""
    if isinstance(value, bool):
        return int(value)
    return value if isinstance(value, (int, float)) and math.isfinite(value) else default


def _features(decision: dict[str, Any]) -> dict[str, Any]:
    """A logged decision's features, {} when they aren't a dict."""
    feats = decision.get('features')
    return feats if isinstance(feats, dict) else {}


def compute_centroid(decisions: list[dict[str, Any]], feature_keys: list[str]) -> dict[str, float]:
    """Compute average feature vector from decisions."""
    if not decisions:
        return {k: 0.0 for k in feature_keys}
    centroid = {k: 0.0 for k in feature_keys}
    for d in decisions:
        feats = _features(d)
        for k in feature_keys:
            centroid[k] += float(_num(feats.get(k)))
    n = len(decisions)
    return {k: centroid[k] / n for k in feature_keys}


def compute_std(decisions: list[dict[str, Any]], feature_keys: list[str], centroid: dict[str, float]) -> dict[str, float]:
    """Compute per-feature standard deviation."""
    if len(decisions) < 2:
        return {k: 1.0 for k in feature_keys}
    variance = {k: 0.0 for k in feature_keys}
    for d in decisions:
        feats = _features(d)
        for k in feature_keys:
            diff = float(_num(feats.get(k))) - centroid[k]
            variance[k] += diff * diff
    n = len(decisions)
    return {k: math.sqrt(variance[k] / n) or 1.0 for k in feature_keys}


def euclidean_distance(vec: dict[str, Any], centroid: dict[str, float], feature_keys: list[str]) -> float:
    """Euclidean distance between feature vector and centroid."""
    total = 0.0
    for k in feature_keys:
        diff = float(_num(vec.get(k))) - centroid.get(k, 0)
        total += diff * diff
    return math.sqrt(total)


def predict_dispose_probability(features: dict[str, Any], decision_log: list[dict[str, Any]], domain_stats: dict[str, Any]) -> dict[str, Any]:
    """Nearest-centroid classifier for tab dispose probability."""
    # Enrich with domain historical data
    domain = features.get('domain', '')
    ds = domain_stats.get(domain)
    ds = ds if isinstance(ds, dict) else {}
    total_d = _num(ds.get('totalClosed')) + _num(ds.get('totalKept'))
    features['domainKeptRate'] = _num(ds.get('totalKept')) / max(total_d, 1)
    features['domainAvgLifespan'] = _num(ds.get('avgLifespanMinutes'))
    features['domainTotalDecisions'] = total_d
    # Bool to numeric
    for k in ['hasOpener', 'isDuplicate', 'isGrouped']:
        features[k] = 1 if features.get(k) else 0

    closed = [d for d in decision_log if d.get('outcome') == 'closed']
    kept = [d for d in decision_log if d.get('outcome') == 'kept']
    total = len(closed) + len(kept)

    if total < COLD_START_DECISIONS or min(len(closed), len(kept)) < MIN_PER_OUTCOME:
        return {'probability': None, 'confidence': 'cold_start', 'total_decisions': total}

    closed_centroid = compute_centroid(closed, NUMERIC_FEATURES)
    kept_centroid = compute_centroid(kept, NUMERIC_FEATURES)
    dist_closed = euclidean_distance(features, closed_centroid, NUMERIC_FEATURES)
    dist_kept = euclidean_distance(features, kept_centroid, NUMERIC_FEATURES)
    denom = dist_closed + dist_kept
    probability = dist_kept / denom if denom > 0 else 0.5

    # Feature importance
    overall_centroid = compute_centroid(decision_log, NUMERIC_FEATURES)
    std = compute_std(decision_log, NUMERIC_FEATURES, overall_centroid)
    importance = {}
    for k in NUMERIC_FEATURES:
        diff = abs(kept_centroid.get(k, 0) - closed_centroid.get(k, 0))
        importance[k] = round(diff / std.get(k, 1.0), 2)
    top_features = dict(sorted(importance.items(), key=lambda x: -x[1])[:5])

    return {
        'probability': round(probability, 3),
        'confidence': 'low' if total < HIGH_CONFIDENCE_DECISIONS else 'high',
        'total_decisions': total,
        'top_features': top_features,
    }


def extract_features_server_side(tab: Mapping[str, Any], tracking: dict[str, Any], all_tracking: dict[str, Any]) -> dict[str, Any]:
    """Extract features from tab + tracking data on server side."""
    now = time.time() * 1000
    created = _num(tracking.get('createdAt'), now)
    last_visited = _num(tracking.get('lastVisitedAt'), now)
    domain = tracking.get('domain') if isinstance(tracking.get('domain'), str) else ''
    # Fallback: extract domain from tab URL if tracking has none
    if not domain:
        tab_url = tab.get('url', '')
        if tab_url:
            domain = urlparse(tab_url).hostname or ''
            # Only a leading www. (util.js does the same): awww.com stays awww.com
            domain = domain.removeprefix('www.')
    domain_count = sum(1 for t in all_tracking.values() if isinstance(t, dict) and t.get('domain') == domain) if domain else 1
    stamps = tracking.get('activationTimestamps')
    ts = [t for t in stamps if isinstance(t, (int, float)) and not isinstance(t, bool) and math.isfinite(t)] if isinstance(stamps, list) else []
    gaps = [ts[i] - ts[i-1] for i in range(1, len(ts))] if len(ts) > 1 else []
    avg_gap = (sum(gaps) / len(gaps) / 60000) if gaps else 0
    max_gap = (max(gaps) / 60000) if gaps else 0
    total_focus = _num(tracking.get('totalFocusMs'))
    act_count = _num(tracking.get('activationCount'))
    return {
        'ageMinutes': round((now - created) / 60000, 1),
        'idleMinutes': round((now - last_visited) / 60000, 1),
        'activationCount': act_count,
        'avgGapMinutes': round(avg_gap, 1),
        'maxGapMinutes': round(max_gap, 1),
        'totalFocusMs': round(total_focus),
        'avgFocusPerVisit': round(total_focus / act_count) if act_count > 0 else 0,
        'sessionCount': _num(tracking.get('sessionCount'), 1),
        'hasOpener': tracking.get('openerTabId') is not None,
        'openerDomain': tracking.get('openerDomain') if isinstance(tracking.get('openerDomain'), str) else '',
        'domainTabCount': domain_count,
        # Another tab on the same domain (the decision log's name for it), not the exact-URL duplicate rule
        'isDuplicate': domain_count > 1,
        'redirectCount': _num(tracking.get('redirectCount')),
        'isGrouped': tab.get('groupId', -1) != -1,
        'domain': domain,
    }


def categorize_tabs(tabs: Sequence[Mapping[str, Any]], check_prs: bool = True) -> dict[str, list[Mapping[str, Any]]]:
    """Categorize tabs into actionable groups."""
    categories: dict[str, list[Mapping[str, Any]]] = {
        'merged_prs': [],      # safe to close
        'closed_prs': [],      # safe to close
        'open_prs': [],        # keep
        'signin_pages': [],    # safe to close
        'new_tabs': [],        # safe to close
        'one_time': [],        # suggest close
        'search_results': [],  # suggest close
        'grouped': [],         # skip
        'duplicates': [],      # close extras
        'keep': [],            # remaining
    }

    if check_prs:
        # Ungrouped PR tabs are the ones the loop below checks; fetch them all up front
        prefetch_pr_statuses(t.get('url', '') for t in tabs if t.get('groupId', -1) == -1 and '/pull/' in t.get('url', ''))

    seen_urls = set()
    for t in tabs:
        url = t.get('url', '')
        is_grouped = t.get('groupId', -1) != -1

        # Grouped tabs — skip
        if is_grouped:
            categories['grouped'].append(t)
            continue

        # GitHub PRs
        if 'github.com' in url and '/pull/' in url:
            if check_prs:
                status = check_pr_status(url)
                # A copy: the caller's tab list stays as it was
                t = {**t, 'pr_status': status}
                if status == 'merged':
                    categories['merged_prs'].append(t)
                elif status == 'closed':
                    categories['closed_prs'].append(t)
                else:
                    categories['open_prs'].append(t)
            else:
                categories['open_prs'].append(t)
            continue

        # Sign-in / auth pages
        if SIGNIN_URL_RE.search(url):
            categories['signin_pages'].append(t)
            continue

        # New tabs
        if url.startswith(tuple(NEW_TAB_URLS)):
            categories['new_tabs'].append(t)
            continue

        # Search results
        if 'google.com/search' in url or 'bing.com/search' in url:
            categories['search_results'].append(t)
            continue

        # One-time tabs
        if any(p in url for p in ONE_TIME_PATTERNS):
            categories['one_time'].append(t)
            continue

        # Duplicates: the exact full URL, as browser_close_duplicates and the popup count them
        # (GCP console tabs for ?project=a and ?project=b are different pages)
        if duplicate_key(url) in seen_urls:
            categories['duplicates'].append(t)
            continue
        seen_urls.add(duplicate_key(url))

        categories['keep'].append(t)

    return categories
