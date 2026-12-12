"""analysis/classifier.py, the close-or-keep predictor: features (CL2), cold start (CL1), direction, confidence, top features, odd data. Run: cd mcp-server && uv run python3 tests/unit/test_classifier.py"""

# Pure functions on literal decision logs; the tools that use them (browser_get_predictions, browser_smart_cleanup) replay
# as goldens in tests/component/test_tool_goldens.py
import json
import os
import sys
from typing import Any

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

from browser_manage.analysis import classifier  # noqa: E402
from browser_manage.analysis.classifier import NUMERIC_FEATURES, compute_centroid, predict_dispose_probability, tab_features  # noqa: E402
from browser_manage.shared.contract import RULES  # noqa: E402

NOW_MS = 600000
FIXTURE = os.path.join(kit.ROOT, "extension", "test", "unit", "features.fixture.json")


def decisions(outcome: str, n: int, **features: Any) -> list[dict[str, Any]]:
    """n logged decisions with one outcome; each feature value may be a function of the index."""
    return [{"outcome": outcome, "features": {k: v(i) if callable(v) else v for k, v in features.items()}} for i in range(n)]


def closed(n: int) -> list[dict[str, Any]]:
    """Tabs closed after a long idle, rarely visited."""
    return decisions("closed", n, ageMinutes=lambda i: 600 + i, idleMinutes=lambda i: 600 + i, activationCount=lambda i: i % 2)


def kept(n: int) -> list[dict[str, Any]]:
    """Tabs kept: as old, but recently visited, often."""
    return decisions("kept", n, ageMinutes=lambda i: 600 + i, idleMinutes=lambda i: 5 + i % 10, activationCount=lambda i: 10 + i % 10)


def predict(log: list[dict[str, Any]], stats: dict[str, Any] | None = None, **features: Any) -> dict[str, Any]:
    """predict_dispose_probability for a feature dict."""
    return predict_dispose_probability(dict(features), log, stats or {})


def check_fixture_parity() -> None:
    """[CL2] features.fixture.json: the server computes the extension's vector; the contract's featureKeys are its keys, in order."""
    # The same tracking entry gives the same features on both sides (extension/test/unit/core-classifier.test.mjs checks
    # core/classifier.js tabFeatures against this file)
    with open(FIXTURE, encoding="utf-8") as f:
        fx = json.load(f)
    feats = tab_features({"url": "https://www.a.com/x", "groupId": -1}, fx["tracking"][fx["tab"]], fx["tracking"], fx["now"])
    assert {k: feats[k] for k in fx["expected"]} == fx["expected"], feats
    keys = RULES["featureKeys"]
    assert keys == list(fx["expected"]) and set(keys) <= set(NUMERIC_FEATURES) and set(keys) <= set(feats), keys
    print("PASS [CL2] features match the extension's on the shared fixture; the contract's featureKeys are a subset of the classifier's features")


def check_rules_from_contract() -> None:
    """[CL1] the cold start, per-outcome minimum, threshold and high-confidence count are the contract's, BASE's numbers."""
    assert (classifier.COLD_START_DECISIONS, classifier.MIN_PER_OUTCOME) == (RULES["coldStart"]["decisions"], RULES["coldStart"]["minPerOutcome"]) == (30, 1)
    assert (classifier.DISPOSE_THRESHOLD, classifier.HIGH_CONFIDENCE_DECISIONS) == (RULES["disposeThreshold"], RULES["highConfidenceDecisions"]) == (0.6, 100)
    assert classifier.cold_start(20, 9) and not classifier.cold_start(20, 10) and classifier.cold_start(40, 0) and classifier.cold_start(0, 40)
    assert not classifier.cold_start(29, 1)
    print("PASS [CL1] cold start (30 decisions, 1 per outcome), threshold 0.6 and high confidence from 100 come from the contract's rules")


def check_server_side_features() -> None:
    """Server-side features: URL domain fallback (only a leading www. dropped), grouped, opener, duplicate domain, empty tracking."""
    f = tab_features({"url": "https://www.b.com/p", "groupId": 3}, {"openerTabId": 9, "createdAt": 0},
                     {"1": {"domain": "b.com"}, "2": {"domain": "b.com"}, "3": "junk"}, NOW_MS)
    assert (f["domain"], f["isGrouped"], f["hasOpener"], f["domainTabCount"], f["isDuplicate"]) == ("b.com", True, True, 2, True), f
    assert (f["ageMinutes"], f["idleMinutes"], f["avgFocusPerVisit"], f["sessionCount"]) == (10, 0, 0, 1), f
    f = tab_features({}, {}, {}, NOW_MS)
    assert (f["domain"], f["domainTabCount"], f["isDuplicate"], f["isGrouped"], f["ageMinutes"]) == ("", 1, False, False, 0), f
    # Only a leading www. goes (as core/urls.js does): awww.com and a.www.b.com keep theirs
    for url, domain in (("https://awww.com/x", "awww.com"), ("https://a.www.b.com/", "a.www.b.com"), ("https://www.c.com/", "c.com")):
        assert tab_features({"url": url}, {}, {}, NOW_MS)["domain"] == domain, url
    print("PASS server-side features: URL domain fallback (only a leading www. dropped), grouped, opener, duplicate domain, empty tracking")


def check_cold_start() -> None:
    """[CL1] cold start below 30 decisions, or without both a closed and a kept one; other outcomes don't count."""
    r = predict(closed(20) + kept(9), idleMinutes=600)
    assert r == {"probability": None, "confidence": "cold_start", "total_decisions": 29}, r
    assert predict(closed(20) + kept(9) + decisions("skipped", 50))["total_decisions"] == 29
    # One outcome only predicts nothing: every close logs 'closed', but 'kept' comes only from browser_record_cleanup, and
    # the empty class's centroid (all zeros) made every tab older than the closed ones look disposable. One of each is enough
    for log in (closed(40), kept(40)):
        r = predict(log, ageMinutes=700, idleMinutes=60, activationCount=3)
        assert r == {"probability": None, "confidence": "cold_start", "total_decisions": 40}, r
    assert predict(closed(39) + kept(1), ageMinutes=610, idleMinutes=640, activationCount=0)["probability"] > 0.9
    print("PASS [CL1] cold start below 30 decisions, or without both a closed and a kept decision; skipped ones don't count")


def check_direction_and_confidence() -> None:
    """Direction: closed-like > 0.9, kept-like < 0.1, midpoint 0.5, identical centroids 0.5; confidence low under 100, high from 100."""
    log = closed(20) + kept(20)
    hi, lo = predict(log, ageMinutes=610, idleMinutes=640, activationCount=0), predict(log, ageMinutes=610, idleMinutes=8, activationCount=14)
    assert hi["probability"] > 0.9 and lo["probability"] < 0.1 and hi["confidence"] == lo["confidence"] == "low", (hi, lo)
    c_closed, c_kept = compute_centroid(closed(20), NUMERIC_FEATURES), compute_centroid(kept(20), NUMERIC_FEATURES)
    mid = {k: (c_closed[k] + c_kept[k]) / 2 for k in ("ageMinutes", "idleMinutes", "activationCount")}
    assert abs(predict(log, **mid)["probability"] - 0.5) < 1e-9, predict(log, **mid)
    assert predict(decisions("closed", 15) + decisions("kept", 15))["probability"] == 0.5  # identical centroids: no signal
    assert predict(closed(60) + kept(40), idleMinutes=640)["confidence"] == "high"
    assert predict(closed(60) + kept(39), idleMinutes=640)["confidence"] == "low"
    print("PASS direction: closed-like > 0.9, kept-like < 0.1, midpoint 0.5; confidence low under 100 decisions, high from 100")


def check_top_features() -> None:
    """top_features: at most 5 real feature names, strongest first; the two that separate the classes lead."""
    top = predict(closed(20) + kept(20), ageMinutes=610, idleMinutes=640, activationCount=0)["top_features"]
    assert 0 < len(top) <= 5 and set(top) <= set(NUMERIC_FEATURES), top
    assert list(top.values()) == sorted(top.values(), reverse=True) and set(list(top)[:2]) == {"idleMinutes", "activationCount"}, top
    print("PASS top_features: <= 5, sorted, led by idleMinutes and activationCount")


def check_domain_history_and_flags() -> None:
    """Domain history is added to the features (in place), and booleans count as 0/1."""
    feats: dict[str, Any] = {"domain": "a.com", "hasOpener": True, "isDuplicate": False}
    predict_dispose_probability(feats, [], {"a.com": {"totalClosed": 3, "totalKept": 1, "avgLifespanMinutes": 42}})
    assert (feats["domainKeptRate"], feats["domainAvgLifespan"], feats["domainTotalDecisions"]) == (0.25, 42, 4), feats
    assert (feats["hasOpener"], feats["isDuplicate"], feats["isGrouped"]) == (1, 0, 0), feats
    print("PASS domain history and boolean features")


def check_odd_data() -> None:
    """Odd shapes in the extension's data (a hand-edited store, an older version) count as missing, never raise."""
    junk = closed(20) + kept(20) + [{"outcome": "closed", "features": "junk"}, {"outcome": "kept", "features": {"idleMinutes": "9", "ageMinutes": None}}]
    r = predict_dispose_probability({"domain": "a.com", "idleMinutes": 640}, junk, {"a.com": "junk"})
    assert r["total_decisions"] == 42 and 0 <= r["probability"] <= 1, r
    r = predict_dispose_probability({"domain": "a.com"}, [], {"a.com": {"totalKept": "3", "totalClosed": None, "avgLifespanMinutes": [1]}})
    assert r["confidence"] == "cold_start", r
    f = tab_features({"url": "https://c.com/"}, {"activationTimestamps": 5, "createdAt": "x", "lastVisitedAt": None, "totalFocusMs": "1",
                                                 "activationCount": [2], "domain": 7}, {}, NOW_MS)
    assert (f["domain"], f["ageMinutes"], f["avgGapMinutes"], f["totalFocusMs"], f["activationCount"]) == ("c.com", 0, 0, 0, 0), f
    f = tab_features({}, {"activationTimestamps": [0, "x", 60000, 180000], "activationCount": 3, "totalFocusMs": 300}, {}, NOW_MS)
    assert (f["avgGapMinutes"], f["maxGapMinutes"], f["avgFocusPerVisit"]) == (1.5, 2, 100), f
    print("PASS odd extension data (non-dict stats or features, non-list timestamps, non-numbers) counts as missing")


def main() -> None:
    """Run every check."""
    kit.checks(check_fixture_parity, check_rules_from_contract, check_server_side_features, check_cold_start, check_direction_and_confidence,
               check_top_features, check_domain_history_and_flags, check_odd_data)


if __name__ == "__main__":
    main()
