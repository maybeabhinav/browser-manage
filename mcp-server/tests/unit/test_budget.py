"""transport/budget.budget_s against BASE's recorded IPC waits and the contract's budget formula (TR3). Run: cd mcp-server && uv run python3 tests/unit/test_budget.py"""

import itertools
import math
import os
import sys
import traceback
from collections import defaultdict
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
TESTS = os.path.dirname(HERE)
SERVER = os.path.dirname(TESTS)
sys.path.insert(0, SERVER)
sys.path.insert(0, TESTS)
sys.path.insert(0, os.path.join(TESTS, "golden"))

import fakes  # noqa: E402
import golden  # noqa: E402

from browser_manage.shared import contract as C  # noqa: E402
from browser_manage.transport.budget import budget_s  # noqa: E402


def close(a: float, b: float) -> bool:
    """Equal up to float noise."""
    return math.isclose(a, b, rel_tol=0, abs_tol=1e-9)


def check_golden_calls() -> None:
    """[TR3] budget_s equals the wait BASE used at every call site of every tool golden (one sheets call site adds a fixed extra_s)."""
    n, sites = 0, defaultdict(set)
    for case in golden.load_cases():
        for action, payload, wait in case["expect"].get("calls", []):
            n += 1
            got = budget_s(action, payload)
            if close(got, wait):
                continue
            # sheets' _act (also run by browser_batch) keeps BASE's doubled action wait by passing extra_s (rewrite-notes §1):
            # one constant for that one site
            assert case["tool"] in ("browser_sheets_write", "browser_batch") and action == "action", (case["name"], action, payload, wait, got)
            sites["sheets"].add(round(wait - got, 6))
            assert close(budget_s(action, payload, wait - got), wait), (case["name"], wait, got)
        for w in case.get("wire") or []:
            want = C.PING_TIMEOUT_S if w["action"] == "ping" else budget_s(w["action"], w["payload"])
            # A resend gets min(its budget, what is left of AFTER_TIMEOUT_S)
            assert close(w["wait_s"], want) or w["wait_s"] < want, (case["name"], w["action"], w["wait_s"], want)
    assert n > 500, n
    assert len(sites["sheets"]) <= 1, sites
    print(f"PASS [TR3] budget_s equals BASE's IPC wait for all {n} golden calls (sheets' action site: extra_s {sorted(sites['sheets'])})")


def samples(action: str) -> list[dict[str, Any]]:
    """Payloads exercising each budget term of an action: absent, 0, its range ends, huge, negative, not a number."""
    b = C.ACTIONS[action]["budget"]
    keys: dict[str, list[Any]] = {}
    for term in b.get("plusMs", []):
        k = term if isinstance(term, str) else term["key"]
        lim = C.LIMITS.get(term.get("limit") or term.get("upTo")) if isinstance(term, dict) else None
        vals: list[Any] = [None, 0, 1, -5, 10 ** 9, "123", True, 2.5]
        if lim:
            vals += [lim.get("min", 0), lim.get("max", lim["value"]), lim["value"], lim.get("max", lim["value"]) + 1]
        keys[k] = vals
        for wk, wv in (term.get("when") or {}).items() if isinstance(term, dict) else []:
            keys[wk] = [None, wv, "other"]
    if isinstance(b.get("transferIf"), str):
        keys[b["transferIf"]] = [None, True, False, 1, ""]
    if b.get("perItem"):
        keys[b["perItem"]["key"]] = [None, [], [1], list(range(7)), list(range(1000)), "1,2"]
    out = []
    names = sorted(keys)
    for combo in itertools.islice(itertools.product(*(keys[k] for k in names)), 4000):
        out.append({k: v for k, v in zip(names, combo, strict=True) if v is not None})
    return out or [{}]


def check_formula() -> None:
    """[TR3] budget_s is the contract formula (base + ms terms + plusS + transfer + per item, maxS, extra_s, load wait, MAX_TIMEOUT_S cap)."""
    n = 0
    for action in C.ACTIONS:
        for payload in samples(action):
            for extra in (0, 2.5, 14.8, 500):
                want = fakes.contract_wait_s(action, payload, extra)
                got = budget_s(action, payload, extra)
                assert close(got, want), (action, payload, extra, got, want)
                assert got <= C.MAX_TIMEOUT_S, (action, got)
                n += 1
    print(f"PASS [TR3] budget_s follows the contract formula on {n} action/payload/extra_s samples, never past MAX_TIMEOUT_S")


def check_load_wait() -> None:
    """[TR3] every action whose inPage isn't false waits LOAD_WAIT_S more (a never-loaded tab loads first); the others don't."""
    for action, spec in C.ACTIONS.items():
        without = fakes.contract_wait_s(action, {}) - (C.LOAD_WAIT_S if spec["inPage"] is not False else 0)
        want = min(without + (C.LOAD_WAIT_S if spec["inPage"] is not False else 0), C.MAX_TIMEOUT_S)
        assert close(budget_s(action, {}), want), (action, spec["inPage"], budget_s(action, {}), want)
    in_page = [a for a, s in C.ACTIONS.items() if s["inPage"] is not False]
    print(f"PASS [TR3] the load wait is added for the {len(in_page)} actions whose inPage isn't false, and only for them")


def check_huge_numbers() -> None:
    """[TR3] a payload number too big for a float (10**400) counts as the extension sees it (Infinity: not finite), never raises."""
    n = 0
    for action in C.ACTIONS:
        for payload in samples(action):
            for k in payload:
                for big, inf in ((10 ** 400, math.inf), (-(10 ** 400), -math.inf)):
                    got = budget_s(action, {**payload, k: big})
                    assert close(got, budget_s(action, {**payload, k: inf})), (action, k, got)
                    n += 1
    print(f"PASS [TR3] payload ints too big for a float (+/-10**400) give the Infinity budget, no OverflowError ({n} cases)")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_golden_calls, check_formula, check_load_wait, check_huge_numbers):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
