"""Cleanup categorization and the learning loop: decision log, domain stats, dispose predictions."""

from collections.abc import Iterator, Mapping, Sequence
from typing import Any

from analysis import (COLD_START_DECISIONS, DISPOSE_THRESHOLD, HIGH_CONFIDENCE_DECISIONS, categorize_tabs,
                      extract_features_server_side, predict_dispose_probability)
from tools.registry import tool
from tools.results import Args, Content, Failed, as_json, ext_call, ext_error, ext_result, ext_send, fail, text_of, unwrap
from tools.schemas import schema
from tools.shapes import tab_list

# The extension keeps this many decisions (tracking.js; test_extension_drift checks)
DECISION_LOG_CAP = 500


def learning_data(profile: str | None) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any]] | Failed:
    """Decision log, domain stats and tab tracking for a profile, unwrapped from the extension's {data: ...}; Failed if a read failed."""
    # A failed read is an error, never empty data: that would pass for a cold start. Each stops the next (a hung extension
    # would cost every one its whole timeout)
    decisions = ext_send("getDecisionLog", {}, profile)
    if (err := ext_error(decisions)):
        return fail(err, decisions)
    domain_stats = ext_send("getDomainStats", {}, profile)
    if (err := ext_error(domain_stats)):
        return fail(err, domain_stats)
    tab_tracking = ext_send("getTabTracking", {}, profile)
    if (err := ext_error(tab_tracking)):
        return fail(err, tab_tracking)
    return [d for d in unwrap(decisions, list) if isinstance(d, dict)], unwrap(domain_stats, dict), unwrap(tab_tracking, dict)


def predict_tabs(tabs: Sequence[Mapping[str, Any]], decision_log: list[dict[str, Any]], domain_stats: dict[str, Any],
                 tab_tracking: dict[str, Any]) -> Iterator[tuple[Mapping[str, Any], dict[str, Any], dict[str, Any]]]:
    """Yield (tab, features, prediction) for each tab."""
    for t in tabs:
        tracking = tab_tracking.get(str(t.get('id')))
        tracking = tracking if isinstance(tracking, dict) else {}
        features = extract_features_server_side(t, tracking, tab_tracking)
        yield t, features, predict_dispose_probability(features, decision_log, domain_stats)


def cleanup_report(args: Args) -> Content:
    """Report kind=cleanup: tabs by category with the ids safe to close, and predictions for the kept ones."""
    profile = args.get("profile")
    tabs = ext_call("getTabs", {}, args, expect=list)
    if isinstance(tabs, Failed):
        return tabs
    tabs = tab_list(tabs)
    learned = learning_data(profile)
    cats = categorize_tabs(tabs, check_prs=args.get("check_prs", True))
    # Build summary with IDs for easy closing
    safe_to_close = []
    report: dict[str, Any] = {"total": len(tabs)}
    # The categories don't need the learning data; without it the report only lacks predictions, and says so
    if isinstance(learned, Failed):
        report["warnings"] = [f"no predictions: {text_of(learned)}"]
    decision_log, domain_stats, tab_tracking = ([], {}, {}) if isinstance(learned, Failed) else learned
    for cat in ['merged_prs', 'closed_prs', 'signin_pages', 'new_tabs', 'search_results', 'one_time', 'duplicates']:
        items = cats[cat]
        if items:
            report[cat] = [{"id": t["id"], "title": t.get("title", "")[:60], "url": t.get("url", "")[:80]} for t in items]
            safe_to_close.extend([t["id"] for t in items])
    report["safe_to_close_ids"] = safe_to_close
    report["safe_to_close_count"] = len(safe_to_close)
    # Info sections
    for cat in ['open_prs', 'grouped', 'keep']:
        if cats[cat]:
            report[f"{cat}_count"] = len(cats[cat])
    # Add predictions for kept tabs
    if decision_log:
        predictions = [
            {'id': t['id'], 'title': t.get('title', '')[:60], 'domain': f.get('domain', ''),
             'dispose_probability': p['probability'], 'confidence': p['confidence']}
            for t, f, p in predict_tabs(cats.get('keep', []), decision_log, domain_stats, tab_tracking)
            if p.get('probability') is not None
        ]
        if predictions:
            predictions.sort(key=lambda x: x['dispose_probability'], reverse=True)
            report['predicted_disposable'] = [p for p in predictions if p['dispose_probability'] > DISPOSE_THRESHOLD]
            report['prediction_stats'] = {
                'total_decisions': len(decision_log),
                'confidence': 'cold_start' if len(decision_log) < COLD_START_DECISIONS else
                              ('low' if len(decision_log) < HIGH_CONFIDENCE_DECISIONS else 'high'),
            }
    return as_json(report)


@tool("browser_smart_cleanup", "Auto-categorize tabs: checks GitHub PR merge status, finds duplicates, "
      "sign-in pages, search results, one-time tabs. Returns categorized report with tab IDs ready for closing.", schema({
    "check_prs": {"type": "boolean", "description": "Check GitHub PR statuses via gh CLI (slower but accurate)", "default": True},
}), hidden=True)
async def smart_cleanup(args: Args) -> Content:
    return cleanup_report(args)


def decisions_report(args: Args) -> Content:
    """Report kind=decisions: the extension's decision log as is."""
    return ext_result(ext_send("getDecisionLog", {}, args.get("profile")))


@tool("browser_get_decision_log", f"Get raw decision log (last {DECISION_LOG_CAP} tab close/keep decisions with features).", schema(), hidden=True)
async def get_decision_log(args: Args) -> Content:
    return decisions_report(args)


def domains_report(args: Args) -> Content:
    """Report kind=domains: the extension's per-domain stats as is."""
    return ext_result(ext_send("getDomainStats", {}, args.get("profile")))


@tool("browser_get_domain_stats", "Get per-domain aggregates: close rate, avg lifespan, avg activations.", schema(), hidden=True)
async def get_domain_stats(args: Args) -> Content:
    return domains_report(args)


@tool("browser_record_cleanup", "Record cleanup results for learning: call AFTER closing tabs. The kept tabs are logged as "
      "'kept' decisions (closed tabs are already logged when they close, so `closed` is only counted).", schema({
    "kept": {"type": "array", "description": "Tabs that survived: [{tabId, domain}]", "items": {"type": "object"}},
    "closed": {"type": "array", "description": "Tabs that were closed: [{tabId, domain}] (counted only)", "items": {"type": "object"}},
}), hidden=True)
async def record_cleanup(args: Args) -> Content:
    payload = {"kept": args.get("kept", []), "closed": args.get("closed", [])}
    return ext_result(ext_send("recordCleanupResult", payload, args.get("profile")))


def predictions_report(args: Args) -> Content:
    """Report kind=predictions: every tab's dispose probability, most disposable first."""
    profile = args.get("profile")
    tabs = ext_call("getTabs", {}, args, expect=list)
    if isinstance(tabs, Failed):
        return tabs
    tabs = tab_list(tabs)
    learned = learning_data(profile)
    if isinstance(learned, Failed):
        return learned
    predictions = [
        {'id': t['id'], 'title': t.get('title', '')[:60], 'domain': f.get('domain', ''),
         'dispose_probability': p.get('probability'), 'confidence': p.get('confidence'),
         'total_decisions': p.get('total_decisions'), 'top_features': p.get('top_features')}
        for t, f, p in predict_tabs(tabs, *learned)
    ]
    predictions.sort(key=lambda x: x.get('dispose_probability') or 0, reverse=True)
    return as_json(predictions)


@tool("browser_get_predictions", "Get dispose probability for all current tabs. Shows which tabs the model predicts you'll close.", schema(), hidden=True)
async def get_predictions(args: Args) -> Content:
    return predictions_report(args)
