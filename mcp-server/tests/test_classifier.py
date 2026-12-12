"""The close-or-keep predictor (analysis.py): features, cold start, direction, confidence, top features, the tools. Run: cd mcp-server && uv run python3 tests/test_classifier.py"""

import asyncio
import json
import os
import re
import sys
import types

SERVER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(SERVER_DIR)
sys.path.insert(0, SERVER_DIR)

import analysis  # noqa: E402
import server  # noqa: E402,F401  (registers every tool)
import ipc  # noqa: E402
from tools import Failed, dispatch  # noqa: E402

NOW_MS = 600000


def at(now_ms):
    """Freeze analysis.py's clock (only its own reference to time) at now_ms."""
    analysis.time = types.SimpleNamespace(time=lambda: now_ms / 1000)


def decisions(outcome, n, **features):
    """n logged decisions with one outcome; each feature value may be a function of the index."""
    return [{"outcome": outcome, "features": {k: v(i) if callable(v) else v for k, v in features.items()}} for i in range(n)]


def closed(n):
    """Tabs closed after a long idle, rarely visited."""
    return decisions("closed", n, ageMinutes=lambda i: 600 + i, idleMinutes=lambda i: 600 + i, activationCount=lambda i: i % 2)


def kept(n):
    """Tabs kept: as old, but recently visited, often."""
    return decisions("kept", n, ageMinutes=lambda i: 600 + i, idleMinutes=lambda i: 5 + i % 10, activationCount=lambda i: 10 + i % 10)


def predict(log, stats=None, **features):
    """predict_dispose_probability for a feature dict."""
    return analysis.predict_dispose_probability(dict(features), log, stats or {})


def main():
    # Feature parity with the extension: the same tracking entry gives the same features (extension/features.fixture.json,
    # also checked against shared.js tabFeatures by extension/shared.test.mjs)
    with open(os.path.join(ROOT, "extension", "features.fixture.json")) as f:
        fx = json.load(f)
    at(fx["now"])
    feats = analysis.extract_features_server_side({"url": "https://www.a.com/x", "groupId": -1}, fx["tracking"][fx["tab"]], fx["tracking"])
    assert {k: feats[k] for k in fx["expected"]} == fx["expected"], feats
    with open(os.path.join(ROOT, "extension", "src", "shared.js")) as f:
        js_keys = json.loads(re.search(r"^export const FEATURE_KEYS = (\[.*\]);$", f.read(), re.M).group(1))
    assert js_keys == list(fx["expected"]) and set(js_keys) <= set(analysis.NUMERIC_FEATURES) and set(js_keys) <= set(feats), js_keys
    print("PASS features match the extension's on a shared fixture; FEATURE_KEYS is a subset of the classifier's features")

    # Server-side extras: domain from the URL when tracking has none (www. dropped), group, opener, duplicate domain
    at(NOW_MS)
    f = analysis.extract_features_server_side({"url": "https://www.b.com/p", "groupId": 3}, {"openerTabId": 9, "createdAt": 0},
                                              {"1": {"domain": "b.com"}, "2": {"domain": "b.com"}, "3": "junk"})
    assert (f["domain"], f["isGrouped"], f["hasOpener"], f["domainTabCount"], f["isDuplicate"]) == ("b.com", True, True, 2, True), f
    assert (f["ageMinutes"], f["idleMinutes"], f["avgFocusPerVisit"], f["sessionCount"]) == (10, 0, 0, 1), f
    f = analysis.extract_features_server_side({}, {}, {})
    assert (f["domain"], f["domainTabCount"], f["isDuplicate"], f["isGrouped"], f["ageMinutes"]) == ("", 1, False, False, 0), f
    # Only a leading www. goes (as util.js does): awww.com and a.www.b.com keep theirs
    for url, domain in (("https://awww.com/x", "awww.com"), ("https://a.www.b.com/", "a.www.b.com"), ("https://www.c.com/", "c.com")):
        assert analysis.extract_features_server_side({"url": url}, {}, {})["domain"] == domain, url
    print("PASS server-side features: URL domain fallback (only a leading www. dropped), grouped, opener, duplicate domain, empty tracking")

    # Cold start: under 30 decisions there is no prediction
    r = predict(closed(20) + kept(9), idleMinutes=600)
    assert r == {"probability": None, "confidence": "cold_start", "total_decisions": 29}, r
    # Decisions with other outcomes don't count
    assert predict(closed(20) + kept(9) + decisions("skipped", 50))["total_decisions"] == 29
    # One outcome only predicts nothing: every close logs 'closed', but 'kept' comes only from browser_record_cleanup, and
    # the empty class's centroid (all zeros) made every tab older than the closed ones look disposable. One of each is enough
    for log in (closed(40), kept(40)):
        r = predict(log, ageMinutes=700, idleMinutes=60, activationCount=3)
        assert r == {"probability": None, "confidence": "cold_start", "total_decisions": 40}, r
    assert predict(closed(39) + kept(1), ageMinutes=610, idleMinutes=640, activationCount=0)["probability"] > 0.9
    print("PASS cold start below 30 decisions, or without both a closed and a kept decision")

    # Direction: a tab like the closed ones scores high, one like the kept ones low; between them it's in the middle
    log = closed(20) + kept(20)
    hi, lo = predict(log, ageMinutes=610, idleMinutes=640, activationCount=0), predict(log, ageMinutes=610, idleMinutes=8, activationCount=14)
    assert hi["probability"] > 0.9 and lo["probability"] < 0.1 and hi["confidence"] == lo["confidence"] == "low", (hi, lo)
    c_closed = analysis.compute_centroid(closed(20), analysis.NUMERIC_FEATURES)
    c_kept = analysis.compute_centroid(kept(20), analysis.NUMERIC_FEATURES)
    mid = {k: (c_closed[k] + c_kept[k]) / 2 for k in ("ageMinutes", "idleMinutes", "activationCount")}
    assert abs(predict(log, **mid)["probability"] - 0.5) < 1e-9
    assert predict(decisions("closed", 15) + decisions("kept", 15))["probability"] == 0.5  # identical centroids: no signal
    assert predict(closed(60) + kept(40), idleMinutes=640)["confidence"] == "high"
    print("PASS direction: closed-like > 0.9, kept-like < 0.1, midpoint 0.5; confidence low under 100 decisions, high from 100")

    # Top features: at most 5, real feature names, strongest first; the two that separate the classes lead
    top = hi["top_features"]
    assert 0 < len(top) <= 5 and set(top) <= set(analysis.NUMERIC_FEATURES), top
    assert list(top.values()) == sorted(top.values(), reverse=True) and set(list(top)[:2]) == {"idleMinutes", "activationCount"}, top
    print("PASS top_features: <= 5, sorted, led by idleMinutes and activationCount")

    # Domain history is added to the features, and booleans count as 0/1
    feats = {"domain": "a.com", "hasOpener": True, "isDuplicate": False}
    analysis.predict_dispose_probability(feats, [], {"a.com": {"totalClosed": 3, "totalKept": 1, "avgLifespanMinutes": 42}})
    assert (feats["domainKeptRate"], feats["domainAvgLifespan"], feats["domainTotalDecisions"]) == (0.25, 42, 4), feats
    assert (feats["hasOpener"], feats["isDuplicate"], feats["isGrouped"]) == (1, 0, 0), feats
    print("PASS domain history and boolean features")

    # Odd shapes in the extension's data (a hand-edited store, an older version) count as missing, never raise
    junk = closed(20) + kept(20) + [{"outcome": "closed", "features": "junk"}, {"outcome": "kept", "features": {"idleMinutes": "9", "ageMinutes": None}}]
    r = analysis.predict_dispose_probability({"domain": "a.com", "idleMinutes": 640}, junk, {"a.com": "junk"})
    assert r["total_decisions"] == 42 and 0 <= r["probability"] <= 1, r
    r = analysis.predict_dispose_probability({"domain": "a.com"}, [], {"a.com": {"totalKept": "3", "totalClosed": None, "avgLifespanMinutes": [1]}})
    assert r["confidence"] == "cold_start", r
    at(NOW_MS)
    f = analysis.extract_features_server_side({"url": "https://c.com/"}, {"activationTimestamps": 5, "createdAt": "x", "lastVisitedAt": None,
                                                                         "totalFocusMs": "1", "activationCount": [2], "domain": 7}, {})
    assert (f["domain"], f["ageMinutes"], f["avgGapMinutes"], f["totalFocusMs"], f["activationCount"]) == ("c.com", 0, 0, 0, 0), f
    f = analysis.extract_features_server_side({}, {"activationTimestamps": [0, "x", 60000, 180000], "activationCount": 3, "totalFocusMs": 300}, {})
    assert (f["avgGapMinutes"], f["maxGapMinutes"], f["avgFocusPerVisit"]) == (1.5, 2, 100), f
    print("PASS odd extension data (non-dict stats or features, non-list timestamps, non-numbers) counts as missing")

    # The tools: predictions for every open tab, most disposable first; smart_cleanup flags only the confident ones
    tabs = [{"id": 1, "url": "https://a.com/1", "title": "A", "groupId": -1}, {"id": 2, "url": "https://b.com/2", "title": "B", "groupId": -1}]
    now = 640 * 60000
    tracking = {"1": {"createdAt": 0, "lastVisitedAt": 0, "activationCount": 0, "domain": "a.com"},
                "2": {"createdAt": 0, "lastVisitedAt": now - 5 * 60000, "activationCount": 15, "domain": "b.com"}}
    at(now)
    answers = {"getTabs": tabs, "getDecisionLog": {"data": log}, "getDomainStats": {"data": {}}, "getTabTracking": {"data": tracking}}
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: answers[action]
    preds = json.loads(asyncio.run(dispatch("browser_get_predictions", {"profile": "p"}))[0].text)
    assert [p["id"] for p in preds] == [1, 2] and preds[0]["dispose_probability"] > 0.6 > preds[1]["dispose_probability"], preds
    report = json.loads(asyncio.run(dispatch("browser_smart_cleanup", {"profile": "p", "check_prs": False}))[0].text)
    assert [p["id"] for p in report["predicted_disposable"]] == [1] and report["prediction_stats"]["confidence"] == "low", report
    answers["getDecisionLog"] = {"data": log[:10]}
    preds = json.loads(asyncio.run(dispatch("browser_get_predictions", {"profile": "p"}))[0].text)
    assert all(p["dispose_probability"] is None and p["confidence"] == "cold_start" for p in preds), preds
    print("PASS browser_get_predictions sorted by probability; smart_cleanup lists only > 0.6; cold start passes through")

    # A learning read that fails is never a quiet cold start: predictions fail with its error, cleanup says it has none
    answers["getDomainStats"] = {"error": "getDomainStats got no answer within 10s", "retryable": True}
    out = asyncio.run(dispatch("browser_get_predictions", {"profile": "p"}))
    assert isinstance(out, Failed) and out[0].text == "Error: getDomainStats got no answer within 10s", out
    assert json.loads(out[1].text) == {"retryable": True}, out
    report = json.loads(asyncio.run(dispatch("browser_smart_cleanup", {"profile": "p", "check_prs": False}))[0].text)
    assert report["warnings"] == ["no predictions: Error: getDomainStats got no answer within 10s"] and "predicted_disposable" not in report, report
    assert report["total"] == 2 and "safe_to_close_ids" in report, report
    print("PASS a failed learning read fails predictions and leaves cleanup without them, with a warning")


if __name__ == "__main__":
    main()
