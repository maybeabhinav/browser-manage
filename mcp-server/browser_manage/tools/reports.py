"""Read-only tab reports: browser_tab_report (one kind per call) and the old hidden tools that each make one kind."""

# Each kind's function returns the report's data (or Failed); only the @tool wrappers serialize it. browser_tab_report
# keys its tab rows tab_id; the old hidden tools (browser_smart_cleanup, browser_get_stale_tabs...) return the data as
# is
from collections.abc import Callable, Iterator, Mapping, Sequence
from typing import Any, Literal

from browser_manage.analysis.classifier import (COLD_START_DECISIONS, DISPOSE_THRESHOLD, HIGH_CONFIDENCE_DECISIONS,
                                                predict_dispose_probability, tab_features)
from browser_manage.analysis.cleanup import COUNTED, SAFE_TO_CLOSE, categorize_tabs
from browser_manage.analysis.prs import UNKNOWN, pr_slug
from browser_manage.core.numbers import MS_PER_S
from browser_manage.core.reply import ExtFailure
from browser_manage.core.results import Args, Content, Failed, as_json, fail, text_of
from browser_manage.gen.contract_types import GetDecisionLogPayload, GetStaleTabsPayload
from browser_manage.shared.contract import DECISION_LOG_CAP, RULES

from .context import ToolContext, ask, ask_raw, checked
from .registry import tool
from .schemas import schema
from .shapes import tab_list

# Tabs not visited for this long are stale (the extension's getStaleTabs falls back to the same)
STALE_HOURS: float = RULES["staleHours"]
TITLE_CHARS = 60
URL_CHARS = 80
# A report's data, or Failed
Report = Any
Learned = tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any]]
# (tab, its features, its prediction)
Prediction = tuple[Mapping[str, Any], dict[str, Any], dict[str, Any]]
# The reads _read makes: actions that take no payload
Read = Literal["getDecisionLog", "getDomainStats", "getTabTracking", "getTabActivity"]


def unwrap(value: Any, kind: type) -> Any:
    """Extension learning endpoints answer {data: ...}: the inner value, or an empty `kind` when it isn't one."""
    if isinstance(value, dict) and 'data' in value:
        value = value['data']
    if not isinstance(value, kind) or (isinstance(value, dict) and 'error' in value):
        return kind()
    return value


def _read(ctx: ToolContext, action: Read, args: Args) -> Report:
    """One read-only extension call without a payload: its answer as the report's data, or Failed."""
    # (the empty payload is each of these actions' TypedDict: they have no keys)
    empty: GetDecisionLogPayload = {}
    return checked(ask_raw(ctx, action, empty, args), object)


def learning_data(ctx: ToolContext, args: Args) -> Learned | Failed:
    """Decision log, domain stats and tab tracking, unwrapped from the extension's {data: ...}; Failed if a read did."""
    # A failed read is an error, never empty data: that would pass for a cold start. Each stops the next (a hung
    # extension would cost every one its whole wait)
    decisions = _read(ctx, "getDecisionLog", args)
    if isinstance(decisions, Failed):
        return decisions
    domain_stats = _read(ctx, "getDomainStats", args)
    if isinstance(domain_stats, Failed):
        return domain_stats
    tab_tracking = _read(ctx, "getTabTracking", args)
    if isinstance(tab_tracking, Failed):
        return tab_tracking
    log = [d for d in unwrap(decisions, list) if isinstance(d, dict)]
    return log, unwrap(domain_stats, dict), unwrap(tab_tracking, dict)


def predict_tabs(ctx: ToolContext, tabs: Sequence[Mapping[str, Any]], learned: Learned) -> Iterator[Prediction]:
    """(tab, features, prediction) for each tab."""
    decision_log, domain_stats, tab_tracking = learned
    now_ms = ctx.clock.time() * MS_PER_S
    for t in tabs:
        tracking = tab_tracking.get(str(t.get('id')))
        tracking = tracking if isinstance(tracking, dict) else {}
        features = tab_features(t, tracking, tab_tracking, now_ms)
        yield t, features, predict_dispose_probability(features, decision_log, domain_stats)


def _confidence(n: int) -> str:
    """The prediction stats' confidence for a log of n decisions."""
    return 'cold_start' if n < COLD_START_DECISIONS else ('low' if n < HIGH_CONFIDENCE_DECISIONS else 'high')


def _kept_predictions(ctx: ToolContext, keep: list[Any], learned: Learned) -> dict[str, Any]:
    """The cleanup report's predictions for kept tabs: the likely disposable ones and the stats (none: {})."""
    decision_log = learned[0]
    predictions = [
        {'id': t['id'], 'title': t.get('title', '')[:TITLE_CHARS], 'domain': f.get('domain', ''),
         'dispose_probability': p['probability'], 'confidence': p['confidence']}
        for t, f, p in predict_tabs(ctx, keep, learned) if p.get('probability') is not None
    ]
    if not predictions:
        return {}
    predictions.sort(key=lambda x: x['dispose_probability'], reverse=True)
    return {'predicted_disposable': [p for p in predictions if p['dispose_probability'] > DISPOSE_THRESHOLD],
            'prediction_stats': {'total_decisions': len(decision_log), 'confidence': _confidence(len(decision_log))}}


def cleanup_report(ctx: ToolContext, args: Args) -> Report:
    """Report kind=cleanup: tabs by category with the ids safe to close, and predictions for the kept ones."""
    tabs = ask(ctx, "getTabs", {}, args, expect=list)
    if isinstance(tabs, Failed):
        return tabs
    tabs = tab_list(tabs)
    learned = learning_data(ctx, args)
    cats = categorize_tabs(tabs, ctx.prs if args.get("check_prs", True) else None)
    report: dict[str, Any] = {"total": len(tabs)}
    warnings = []
    # The categories don't need the learning data; without it the report only lacks predictions, and says so
    if isinstance(learned, Failed):
        warnings.append(f"no predictions: {text_of(learned)}")
        learned = ([], {}, {})
    # A PR gh couldn't tell counts as open (never offered for closing): a partial result names what failed (§3.1).
    # Only tabs with a PR number: gh is never asked about /pull/new/<branch> (GitHub's "open a pull request" page)
    if (unknown := sum(1 for t in cats["open_prs"] if t.get("pr_status") == UNKNOWN and pr_slug(t.get("url", "")))):
        warnings.append(f"PR status unknown for {unknown} tab(s): gh missing, logged out or timed out")
    if warnings:
        report["warnings"] = warnings
    safe_to_close = []
    for cat in SAFE_TO_CLOSE:
        if (items := cats[cat]):
            report[cat] = [{"id": t["id"], "title": t.get("title", "")[:TITLE_CHARS],
                            "url": t.get("url", "")[:URL_CHARS]} for t in items]
            safe_to_close.extend([t["id"] for t in items])
    report["safe_to_close_ids"] = safe_to_close
    report["safe_to_close_count"] = len(safe_to_close)
    for cat in COUNTED:
        if cats[cat]:
            report[f"{cat}_count"] = len(cats[cat])
    if learned[0]:
        report.update(_kept_predictions(ctx, cats.get('keep', []), learned))
    return report


def predictions_report(ctx: ToolContext, args: Args) -> Report:
    """Report kind=predictions: every tab's dispose probability, most disposable first."""
    tabs = ask(ctx, "getTabs", {}, args, expect=list)
    if isinstance(tabs, Failed):
        return tabs
    learned = learning_data(ctx, args)
    if isinstance(learned, Failed):
        return learned
    predictions = [
        {'id': t['id'], 'title': t.get('title', '')[:TITLE_CHARS], 'domain': f.get('domain', ''),
         'dispose_probability': p.get('probability'), 'confidence': p.get('confidence'),
         'total_decisions': p.get('total_decisions'), 'top_features': p.get('top_features')}
        for t, f, p in predict_tabs(ctx, tab_list(tabs), learned)
    ]
    predictions.sort(key=lambda x: x.get('dispose_probability') or 0, reverse=True)
    return predictions


def memory_report(ctx: ToolContext, args: Args) -> Report:
    """Report kind=memory: per-tab JS heap with hogs, sorted by memory."""
    reply = ask_raw(ctx, "getTabsWithMemory", {}, args)
    # A partial answer (some tabs measured, then an error) is still worth returning
    if isinstance(reply, ExtFailure) and reply.fields.get("tabs"):
        return reply.wire()
    return checked(reply, object)


def activity_report(ctx: ToolContext, args: Args) -> Report:
    """Report kind=activity: open time, last visit and idle time per tab."""
    return _read(ctx, "getTabActivity", args)


def stale_report(ctx: ToolContext, args: Args) -> Report:
    """Report kind=stale: tabs not visited for threshold_hours."""
    payload: GetStaleTabsPayload = {"thresholdHours": args.get("threshold_hours", STALE_HOURS)}
    return checked(ask_raw(ctx, "getStaleTabs", payload, args), object)


def decisions_report(ctx: ToolContext, args: Args) -> Report:
    """Report kind=decisions: the extension's decision log as is."""
    return _read(ctx, "getDecisionLog", args)


def domains_report(ctx: ToolContext, args: Args) -> Report:
    """Report kind=domains: the extension's per-domain stats as is."""
    return _read(ctx, "getDomainStats", args)


# kind -> the function that makes that report
KINDS: dict[str, Callable[[ToolContext, Args], Report]] = {
    "cleanup": cleanup_report,
    "stale": stale_report,
    "activity": activity_report,
    "memory": memory_report,
    "predictions": predictions_report,
    "decisions": decisions_report,
    "domains": domains_report,
}
# Arguments that only one kind takes
KIND_OPTIONS = {"check_prs": "cleanup", "threshold_hours": "stale"}


def serialized(data: Report) -> Content:
    """A report's data as JSON content (Failed as it is)."""
    return data if isinstance(data, Failed) else as_json(data)


def tab_ids(value: Any) -> Any:
    """value with every tab row ({id, url or title, ...}) keyed tab_id instead of id, tab_id first; the rest as is."""
    if isinstance(value, list):
        return [tab_ids(v) for v in value]
    if not isinstance(value, dict):
        return value
    out = {k: tab_ids(v) for k, v in value.items()}
    tab_id = value.get("id")
    if isinstance(tab_id, int) and not isinstance(tab_id, bool) and ("url" in value or "title" in value):
        out = {"tab_id": out.pop("id"), **out}
    return out


@tool("browser_tab_report", "Read-only tab reports, kind: cleanup (merged/closed PRs, duplicates, "
      "sign-in/search/new-tab pages; safe_to_close_ids), stale (idle over threshold_hours), activity, memory (JS "
      "heap, hogs), predictions, decisions (close/keep log), domains.", schema({
          "kind": {"type": "string", "enum": list(KINDS)},
          "check_prs": {"type": "boolean", "default": True, "description": "cleanup only: PR status via gh"},
          "threshold_hours": {"type": "number", "default": STALE_HOURS, "description": "stale only"},
      }, ["kind"]))
def tab_report(args: Args, ctx: ToolContext) -> Content:
    kind = args.get("kind")
    if kind not in KINDS:
        return fail(f"Error: kind must be one of {', '.join(KINDS)}")
    for option, only in KIND_OPTIONS.items():
        if option in args and kind != only:
            return fail(f"Error: {option} only applies to kind={only}")
    data = KINDS[kind](ctx, {k: v for k, v in args.items() if k != "kind"})
    return data if isinstance(data, Failed) else as_json(tab_ids(data))


@tool("browser_smart_cleanup", "Auto-categorize tabs: checks GitHub PR merge status, finds duplicates, "
      "sign-in pages, search results, one-time tabs. Returns categorized report with tab IDs ready for closing.",
      schema({
          "check_prs": {"type": "boolean", "description": "Check GitHub PR statuses via gh CLI (slower but accurate)",
                        "default": True},
      }), hidden=True)
def smart_cleanup(args: Args, ctx: ToolContext) -> Content:
    return serialized(cleanup_report(ctx, args))


@tool("browser_get_memory", "Get memory usage per tab with memory hog detection. Returns tabs sorted by memory.",
      schema(), hidden=True)
def get_memory(args: Args, ctx: ToolContext) -> Content:
    return serialized(memory_report(ctx, args))


@tool("browser_get_tab_activity", "Get tab activity data: open duration, last visited, idle time for each tab.",
      schema(), hidden=True)
def get_tab_activity(args: Args, ctx: ToolContext) -> Content:
    return serialized(activity_report(ctx, args))


@tool("browser_get_stale_tabs", "Find tabs not visited in X hours. Default threshold is 2 hours.", schema({
    "threshold_hours": {"type": "number", "description": "Hours of inactivity to consider stale",
                        "default": STALE_HOURS},
}), hidden=True)
def get_stale_tabs(args: Args, ctx: ToolContext) -> Content:
    return serialized(stale_report(ctx, args))


@tool("browser_get_decision_log", f"Get raw decision log (last {DECISION_LOG_CAP} tab close/keep decisions with "
      "features).", schema(), hidden=True)
def get_decision_log(args: Args, ctx: ToolContext) -> Content:
    return serialized(decisions_report(ctx, args))


@tool("browser_get_domain_stats", "Get per-domain aggregates: close rate, avg lifespan, avg activations.", schema(),
      hidden=True)
def get_domain_stats(args: Args, ctx: ToolContext) -> Content:
    return serialized(domains_report(ctx, args))


@tool("browser_get_predictions", "Get dispose probability for all current tabs. Shows which tabs the model predicts "
      "you'll close.", schema(), hidden=True)
def get_predictions(args: Args, ctx: ToolContext) -> Content:
    return serialized(predictions_report(ctx, args))
