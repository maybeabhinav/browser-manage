"""The IPC wait each extension call gets, from the contract's budget formula (contract/actions.json `budget`)."""

# The same formula as scripts/gen/contract.mjs budgetS (the validator checks BU1 against it) and tests/fakes
# contract_wait_s; TR3: it reproduces BASE's per-site timeouts for every golden call
import math
from typing import Any

from browser_manage.shared.contract import ACTIONS, LIMITS


def _finite(v: Any) -> bool:
    """A finite number that is not a bool (an int too big for a float is not: JSON would have made it Infinity)."""
    if not isinstance(v, (int, float)) or isinstance(v, bool):
        return False
    try:
        return math.isfinite(v)
    except OverflowError:
        return False


def _clamp(v: Any, lo: float, hi: float, default: float) -> float:
    """The extension's clampNumber: v within lo..hi when it is a finite number, else default."""
    return min(max(v, lo), hi) if _finite(v) else default


def _seconds(x: str | float) -> float:
    """A number of seconds, or the value of the limit it names."""
    return LIMITS[x]["value"] if isinstance(x, str) else x


def term_ms(term: str | dict[str, Any], payload: dict[str, Any]) -> float:
    """One plusMs term in ms: a key's value; {key, limit} clamped as the extension does; {key, upTo} within 0..limit."""
    if isinstance(term, str):
        v: Any = payload.get(term)
        return float(v) if _finite(v) else 0.0
    # `when`: the term counts only while every named payload key has that value (openTabs: waitUntil == "load")
    if any(payload.get(k) != want for k, want in (term.get("when") or {}).items()):
        return 0.0
    v = payload.get(term["key"])
    if "limit" in term:
        lim = LIMITS[term["limit"]]
        # nonPositive "default": a value <= 0 counts as the limit's value, as script.js clamps runScript's timeoutMs
        if term.get("nonPositive") == "default" and not (_finite(v) and v > 0):
            return lim["value"]
        return _clamp(v, lim["min"], lim["max"], lim["value"])
    if "upTo" in term:
        # Missing: 0 (BASE's `wait`), or the value of the limit `default` names
        missing = LIMITS[term["default"]]["value"] if "default" in term else 0
        return _clamp(v, 0, LIMITS[term["upTo"]]["value"], missing)
    return float(v) if _finite(v) else 0.0


def own_s(budget: dict[str, Any], payload: dict[str, Any]) -> float:
    """A budget's own seconds for a payload: base, ms terms, plusS, transfer, per item, capped at maxS."""
    s: float = _seconds(budget["base"]) if "base" in budget else 0
    for term in budget.get("plusMs", []):
        s += term_ms(term, payload) / 1000
    s += budget.get("plusS", 0)
    transfer = budget.get("transferIf")
    if transfer is True or (isinstance(transfer, str) and payload.get(transfer)):
        s += _seconds("TRANSFER_S")
    per = budget.get("perItem")
    if per and isinstance(payload.get(per["key"]), list):
        s += len(payload[per["key"]]) * _seconds(per["s"])
    if "maxS" in budget:
        s = min(s, _seconds(budget["maxS"]))
    return s


def budget_s(action: str, payload: dict[str, Any], extra_s: float = 0) -> float:
    """A call's effective IPC wait: its budget, extra_s, LOAD_WAIT_S unless inPage is false, at most MAX_TIMEOUT_S."""
    spec = ACTIONS.get(action)
    if spec is None:
        # An action the contract doesn't know (only tests send one: the extension refuses it) gets BASE's default wait
        return min(_seconds("DEFAULT_S") + extra_s, _seconds("MAX_TIMEOUT_S"))
    # An in-page action may first wait for a never-loaded tab to load; one whose inPage depends on the payload counts
    # too (an upper bound, never too short)
    load = 0 if spec["inPage"] is False else _seconds("LOAD_WAIT_S")
    return min(own_s(spec["budget"], payload) + extra_s + load, _seconds("MAX_TIMEOUT_S"))
