"""The dispose classifier: a tab's features from its tracking entry, and a nearest-centroid probability over the log."""

# The cold-start rule and the threshold are the contract's (rules.coldStart, disposeThreshold), the popup's too
# (extension/src/core/classifier.js coldStart): CL1. tab_features gives the popup's tabFeatures values (CL2)
import math
from collections.abc import Mapping
from typing import Any
from urllib.parse import urlparse

from browser_manage.shared.contract import RULES

# The classifier needs this many decisions before it predicts, and calls itself confident past HIGH_CONFIDENCE_DECISIONS
COLD_START_DECISIONS: int = RULES["coldStart"]["decisions"]
HIGH_CONFIDENCE_DECISIONS: int = RULES["highConfidenceDecisions"]
# Nor before each outcome has MIN_PER_OUTCOME decisions: every close logs 'closed', but 'kept' comes only from
# browser_record_cleanup, and an empty class's centroid is all zeros, so every tab older than the closed ones looked
# disposable
MIN_PER_OUTCOME: int = RULES["coldStart"]["minPerOutcome"]
# A kept tab predicted above this is listed as likely disposable
DISPOSE_THRESHOLD: float = RULES["disposeThreshold"]
# The popup's features (the contract's featureKeys), then the server's domain and flag features
NUMERIC_FEATURES: list[str] = [*RULES["featureKeys"], 'domainKeptRate', 'domainAvgLifespan', 'domainTotalDecisions',
                               'hasOpener', 'isDuplicate', 'isGrouped']
FLAG_FEATURES = ('hasOpener', 'isDuplicate', 'isGrouped')
TOP_FEATURES = 5
MS_PER_MINUTE = 60000
UNDECIDED = 0.5
PROBABILITY_DIGITS = 3
NO_GROUP = -1


def _num(value: object, default: float = 0) -> float:
    """value when it is a finite number (a bool as 0/1), else default: the extension's stored data is checked."""
    if isinstance(value, bool):
        return int(value)
    return value if isinstance(value, (int, float)) and math.isfinite(value) else default


def _features(decision: Mapping[str, Any]) -> dict[str, Any]:
    """A logged decision's features, {} when they aren't a dict."""
    feats = decision.get('features')
    return feats if isinstance(feats, dict) else {}


def cold_start(closed: int, kept: int) -> bool:
    """Whether a log with this many closed and kept decisions is still too small to predict from (the popup's rule)."""
    return closed + kept < COLD_START_DECISIONS or min(closed, kept) < MIN_PER_OUTCOME


def compute_centroid(decisions: list[dict[str, Any]], feature_keys: list[str]) -> dict[str, float]:
    """Average feature vector of decisions (all zeros for none)."""
    centroid = {k: 0.0 for k in feature_keys}
    if not decisions:
        return centroid
    for d in decisions:
        feats = _features(d)
        for k in feature_keys:
            centroid[k] += float(_num(feats.get(k)))
    n = len(decisions)
    return {k: centroid[k] / n for k in feature_keys}


def compute_std(decisions: list[dict[str, Any]], feature_keys: list[str],
                centroid: dict[str, float]) -> dict[str, float]:
    """Per-feature standard deviation (1 where it is 0, or with fewer than two decisions)."""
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


def euclidean_distance(vec: Mapping[str, Any], centroid: dict[str, float], feature_keys: list[str]) -> float:
    """Euclidean distance between a feature vector and a centroid."""
    total = 0.0
    for k in feature_keys:
        diff = float(_num(vec.get(k))) - centroid.get(k, 0)
        total += diff * diff
    return math.sqrt(total)


def _enrich(features: dict[str, Any], domain_stats: Mapping[str, Any]) -> None:
    """Add the domain's history (kept rate, lifespan, decisions) and the flags as 0/1 to features, in place."""
    ds = domain_stats.get(features.get('domain', ''))
    ds = ds if isinstance(ds, dict) else {}
    total_d = _num(ds.get('totalClosed')) + _num(ds.get('totalKept'))
    features['domainKeptRate'] = _num(ds.get('totalKept')) / max(total_d, 1)
    features['domainAvgLifespan'] = _num(ds.get('avgLifespanMinutes'))
    features['domainTotalDecisions'] = total_d
    for k in FLAG_FEATURES:
        features[k] = 1 if features.get(k) else 0


def _top_features(decision_log: list[dict[str, Any]], closed_c: dict[str, float],
                  kept_c: dict[str, float]) -> dict[str, float]:
    """The TOP_FEATURES features that tell closed from kept decisions most, in standard deviations."""
    overall = compute_centroid(decision_log, NUMERIC_FEATURES)
    std = compute_std(decision_log, NUMERIC_FEATURES, overall)
    importance = {k: round(abs(kept_c.get(k, 0) - closed_c.get(k, 0)) / std.get(k, 1.0), 2) for k in NUMERIC_FEATURES}
    return dict(sorted(importance.items(), key=lambda x: -x[1])[:TOP_FEATURES])


def predict_dispose_probability(features: dict[str, Any], decision_log: list[dict[str, Any]],
                                domain_stats: Mapping[str, Any]) -> dict[str, Any]:
    """Nearest-centroid dispose probability of a tab (features are enriched in place), or the cold start."""
    _enrich(features, domain_stats)
    closed = [d for d in decision_log if d.get('outcome') == 'closed']
    kept = [d for d in decision_log if d.get('outcome') == 'kept']
    total = len(closed) + len(kept)
    if cold_start(len(closed), len(kept)):
        return {'probability': None, 'confidence': 'cold_start', 'total_decisions': total}
    closed_c = compute_centroid(closed, NUMERIC_FEATURES)
    kept_c = compute_centroid(kept, NUMERIC_FEATURES)
    dist_closed = euclidean_distance(features, closed_c, NUMERIC_FEATURES)
    dist_kept = euclidean_distance(features, kept_c, NUMERIC_FEATURES)
    denom = dist_closed + dist_kept
    probability = dist_kept / denom if denom > 0 else UNDECIDED
    return {
        'probability': round(probability, PROBABILITY_DIGITS),
        'confidence': 'low' if total < HIGH_CONFIDENCE_DECISIONS else 'high',
        'total_decisions': total,
        'top_features': _top_features(decision_log, closed_c, kept_c),
    }


def _domain(tab: Mapping[str, Any], tracking: Mapping[str, Any]) -> str:
    """The tab's domain: its tracking entry's, else its URL's host without a leading www."""
    domain = tracking.get('domain') if isinstance(tracking.get('domain'), str) else ''
    if not domain and (tab_url := tab.get('url', '')):
        # Only a leading www. (core/urls.js domainOf does the same): awww.com stays awww.com
        domain = (urlparse(tab_url).hostname or '').removeprefix('www.')
    return str(domain)


def _gaps(tracking: Mapping[str, Any]) -> tuple[float, float]:
    """Average and longest gap between the tab's activations, in minutes (0, 0 with fewer than two)."""
    stamps = tracking.get('activationTimestamps')
    ts = [t for t in stamps if isinstance(t, (int, float)) and not isinstance(t, bool) and math.isfinite(t)] \
        if isinstance(stamps, list) else []
    gaps = [ts[i] - ts[i - 1] for i in range(1, len(ts))] if len(ts) > 1 else []
    return (sum(gaps) / len(gaps) / MS_PER_MINUTE, max(gaps) / MS_PER_MINUTE) if gaps else (0, 0)


def tab_features(tab: Mapping[str, Any], tracking: Mapping[str, Any], all_tracking: Mapping[str, Any],
                 now_ms: float) -> dict[str, Any]:
    """A tab's features from its tracking entry (every tab's entries for the domain count), at now_ms."""
    domain = _domain(tab, tracking)
    domain_count = sum(1 for t in all_tracking.values() if isinstance(t, dict) and t.get('domain') == domain) \
        if domain else 1
    avg_gap, max_gap = _gaps(tracking)
    total_focus = _num(tracking.get('totalFocusMs'))
    act_count = _num(tracking.get('activationCount'))
    return {
        'ageMinutes': round((now_ms - _num(tracking.get('createdAt'), now_ms)) / MS_PER_MINUTE, 1),
        'idleMinutes': round((now_ms - _num(tracking.get('lastVisitedAt'), now_ms)) / MS_PER_MINUTE, 1),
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
        'isGrouped': tab.get('groupId', NO_GROUP) != NO_GROUP,
        'domain': domain,
    }
