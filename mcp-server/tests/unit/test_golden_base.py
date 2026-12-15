"""The goldens recorded on BASE (§4.2) against the contract (the rewrite replays them: tests/component/test_tool_goldens.py, extension/test/component/dispatch-goldens.test.mjs). Run: cd mcp-server && uv run python3 tests/unit/test_golden_base.py"""

import glob
import json
import os
import re
import sys
import traceback
import typing
from collections import Counter
from typing import Any

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.dirname(HERE)
ROOT = os.path.dirname(SERVER)
sys.path.insert(0, SERVER)
sys.path.insert(0, HERE)

from browser_manage.shared import contract as C  # noqa: E402

TOOL_GOLDENS = os.path.join(HERE, "golden", "tools")
EXT_GOLDENS = os.path.join(ROOT, "extension", "test", "golden")
FILES = {"actions": ("contract/actions.json", "actions"), "limits": ("contract/limits.json", "limits"), "rules": ("contract/rules.json", "rules")}
# BASE's timeout text names the wait it used: "<action> got no answer within <N>s, ..." (ipc._after_timeout)
NO_ANSWER = re.compile(r"\b(\w+) got no answer within (\d+)s")


def table_of(doc: dict[str, Any], kind: str) -> dict[str, Any]:
    """One contract file's entries, documentation keys left out."""
    inner = next((doc[k] for k in FILES[kind][1:] if isinstance(doc.get(k), dict)), doc)
    return {k: v for k, v in inner.items() if not k.startswith(("$", "_")) and k not in ("about", "doc", "description", "comment")}


def read(rel: str) -> Any:
    """A JSON file of the checkout."""
    with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
        return json.load(f)


ACTIONS, LIMITS, RULES = (table_of(read(FILES[k][0]), k) for k in ("actions", "limits", "rules"))


def max_timeout_s() -> float:
    """MAX_TIMEOUT_S from contract/limits.json."""
    e = LIMITS["MAX_TIMEOUT_S"]
    return float(e["value"] if isinstance(e, dict) else e)


def expand(v: Any) -> Any:
    """v with every {"$repeat", "times", "tail"} (a long repeated string, stored short) written out."""
    if isinstance(v, dict):
        if set(v) == {"$repeat", "times", "tail"}:
            return v["$repeat"] * v["times"] + v["tail"]
        return {k: expand(x) for k, x in v.items()}
    return [expand(x) for x in v] if isinstance(v, list) else v


def cases(path: str) -> list[dict[str, Any]]:
    """The goldens in one file: a single golden, a list of them, or {"cases": [...]}."""
    with open(path, encoding="utf-8") as f:
        doc = expand(json.load(f))
    if isinstance(doc, dict) and isinstance(doc.get("cases"), list):
        doc = doc["cases"]
    got = doc if isinstance(doc, list) else [doc]
    assert all(isinstance(g, dict) for g in got), f"{path}: a golden is not an object"
    return got


def load(dirname: str) -> list[tuple[str, dict[str, Any]]]:
    """(where, golden) for every golden under `dirname`."""
    out = []
    for path in sorted(glob.glob(os.path.join(dirname, "**", "*.json"), recursive=True)):
        out += [(f"{os.path.relpath(path, ROOT)}#{i}", g) for i, g in enumerate(cases(path))]
    return out


def expected(g: dict[str, Any]) -> dict[str, Any]:
    """The recorded outcome of a golden: beside its inputs, or under expect/expected/out."""
    return next((g[k] for k in ("expect", "expected", "out", "output") if isinstance(g.get(k), dict)), g)


def call_parts(call: Any) -> tuple[str, Any, Any]:
    """(action, payload, wait_s) of a recorded call: [action, payload, wait_s] or {action, payload, wait_s}."""
    if isinstance(call, dict):
        return call["action"], call["payload"], call["wait_s"]
    action, payload, wait_s = call
    return action, payload, wait_s


def split_top(t: str) -> list[str]:
    """The alternatives of a type, split on | outside list<...>."""
    parts, depth, cur = [], 0, ""
    for ch in t:
        depth += (ch == "<") - (ch == ">")
        if ch == "|" and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    return [p.strip() for p in parts + [cur]]


def fits(v: Any, t: str) -> bool:
    """Whether v has type t of the contract's mini-language (int num str bool obj list<T> any, a|b; a trailing ? allows null)."""
    t = t.strip()
    if t.endswith("?"):
        return v is None or fits(v, t[:-1])
    alts = split_top(t)
    if len(alts) > 1:
        return any(fits(v, a) for a in alts)
    if t.startswith("list<") and t.endswith(">"):
        return isinstance(v, list) and all(fits(x, t[5:-1]) for x in v)
    checks = {"null": lambda: v is None, "int": lambda: isinstance(v, int) and not isinstance(v, bool), "str": lambda: isinstance(v, str),
              "num": lambda: isinstance(v, (int, float)) and not isinstance(v, bool), "bool": lambda: isinstance(v, bool),
              "obj": lambda: isinstance(v, dict), "any": lambda: True}
    assert t in checks, f"type {t!r} is outside the contract's mini-language"
    return checks[t]()


def payload_errors(action: str, payload: Any) -> list[str]:
    """Why `payload` doesn't fit `action`'s declared payload (unknown key, missing required key, wrong type)."""
    declared = ACTIONS[action]["payload"]
    if not isinstance(payload, dict):
        return [f"payload {payload!r} is not an object"]
    errs = [f"undeclared key {k}" for k in payload if k not in declared]
    errs += [f"required key {k} missing" for k, t in declared.items() if not t.strip().endswith("?") and k not in payload]
    errs += [f"{k}={payload[k]!r} is not {t}" for k, t in declared.items() if k in payload and not fits(payload[k], t)]
    return errs


TOOLS = load(TOOL_GOLDENS)
EXTS = load(EXT_GOLDENS)


def check_tool_shape() -> None:
    """§4.2 every tool golden has tool, args, replies, clock -> content, is_error, calls."""
    assert TOOLS, f"no tool goldens under {os.path.relpath(TOOL_GOLDENS, ROOT)}"
    for where, g in TOOLS:
        out = expected(g)
        assert isinstance(g.get("tool"), str) and isinstance(g.get("args"), dict), where
        assert isinstance(g.get("replies"), list) and all(isinstance(r, dict) and "action" in r and "reply" in r for r in g["replies"]), where
        assert "clock" in g, f"{where}: no clock"
        assert isinstance(out.get("content"), list) and isinstance(out.get("is_error"), bool) and isinstance(out.get("calls"), list), where
        for c in out["calls"]:
            call_parts(c)
    print(f"PASS §4.2 tool goldens: all {len(TOOLS)} have tool, args, replies, clock -> content, is_error, calls")


def check_calls_in_contract() -> None:
    """[CT3] every action BASE sent in a tool golden is an ActionName of the generated contract."""
    names = set(typing.get_args(C.ActionName))
    bad = sorted({f"{where}: {call_parts(c)[0]}" for where, g in TOOLS for c in expected(g)["calls"] if call_parts(c)[0] not in names})
    assert not bad, "actions BASE sent that the contract lacks:\n" + "\n".join(bad[:20])
    print("PASS [CT3] every action BASE sent in a tool golden is an ActionName of the generated contract")


def check_payloads() -> None:
    """[CT4] every payload BASE sent fits its action's declared payload (keys, required keys, types)."""
    bad, n = [], 0
    for where, g in TOOLS:
        for c in expected(g)["calls"]:
            action, payload, _ = call_parts(c)
            if action in ACTIONS:
                n += 1
                bad += [f"{where} {action}: {e}" for e in payload_errors(action, payload)]
    assert n, "no recorded calls"
    assert not bad, f"{len(bad)} recorded payloads don't fit contract/actions.json (a key dropped or mistyped?):\n" + "\n".join(bad[:30])
    print(f"PASS [CT4] all {n} payloads BASE sent fit their action's declared payload (keys, required keys, types)")


def check_replies_match_calls() -> None:
    """§4.2 every recorded call has a scripted reply for its action, and every scripted reply was used."""
    for where, g in TOOLS:
        sent = Counter(call_parts(c)[0] for c in expected(g)["calls"])
        scripted = Counter(r["action"] for r in g["replies"])
        assert set(sent) <= set(scripted), f"{where}: calls {sorted(set(sent) - set(scripted))} have no scripted reply"
        unused = {a: n - sent[a] for a, n in scripted.items() if n > sent[a]}
        assert not unused, f"{where}: scripted replies never asked for: {unused}"
    print("PASS §4.2 every recorded call has a scripted reply for its action, and every scripted reply was used")


def check_waits() -> None:
    """§4.2 every recorded IPC wait is positive and within MAX_TIMEOUT_S."""
    cap = max_timeout_s()
    for where, g in TOOLS:
        for c in expected(g)["calls"]:
            action, _, wait_s = call_parts(c)
            assert isinstance(wait_s, (int, float)) and 0 < wait_s <= cap, f"{where} {action}: wait_s {wait_s} (MAX_TIMEOUT_S {cap})"
    print(f"PASS §4.2 every recorded IPC wait is positive and within MAX_TIMEOUT_S ({cap:.0f}s)")


def texts(content: list[Any]) -> list[str]:
    """The text items of a golden's content (an image marker is not text)."""
    return [c if isinstance(c, str) else c.get("text", "") for c in content if isinstance(c, (str, dict))]


def check_timeout_texts() -> None:
    """[BU6] a timeout's error text names the wait its call actually used."""
    n = 0
    for where, g in TOOLS:
        out = expected(g)
        for m in (m for t in texts(out["content"]) for m in NO_ANSWER.finditer(t)):
            n += 1
            sent = [call_parts(c) for c in out["calls"]] + [(w["action"], w["payload"], w["wait_s"]) for w in g.get("wire", [])]
            waits = [f"{w:.0f}" for a, _, w in sent if a == m[1]]
            assert m[2] in waits, f"{where}: says {m[0]!r}, but {m[1]} waited {waits}"
    assert n, "no golden covers a timeout (\"got no answer within\"): §4.2 asks for the timeout/recovery paths"
    print(f"PASS [BU6] each of {n} timeout texts in the goldens names the wait its call actually used")


def check_ext_shape() -> None:
    """§4.2 every extension golden has action, payload, ctx, world -> result, calls; >= 3 per action."""
    assert EXTS, f"no extension goldens under {os.path.relpath(EXT_GOLDENS, ROOT)}"
    for where, g in EXTS:
        assert isinstance(g.get("action"), str) and "payload" in g and "ctx" in g and "world" in g, f"{where}: inputs"
        out = expected(g)
        assert "result" in out or "wire" in out, f"{where}: no wire result"
        assert isinstance(out.get("calls", out.get("chromeCalls")), list), f"{where}: no mutating call list"
    per = Counter(g["action"] for _, g in EXTS)
    thin = {a: per[a] for a in ACTIONS if per[a] < 3}
    assert not thin, f"actions with fewer than 3 goldens (happy, failure, odd input): {thin}"
    print(f"PASS §4.2 extension goldens: all {len(EXTS)} have action, payload, ctx, world -> result, calls; every action has >= 3")


def result_of(g: dict[str, Any]) -> Any:
    """An extension golden's wire result."""
    out = expected(g)
    return out["result"] if "result" in out else out["wire"]


def ext_results() -> list[tuple[str, str, Any, dict[str, Any]]]:
    """(where, action, wire result, golden) of every call in the extension goldens, the `then` calls after a first one included."""
    out = []
    for where, g in EXTS:
        out.append((where, g["action"], result_of(g), g))
        then_calls, then_results = g.get("then") or [], expected(g).get("then") or []
        assert len(then_results) == len(then_calls), f"{where}: {len(then_calls)} then-calls, {len(then_results)} results"
        out += [(f"{where} then#{i}", t["action"], r, g) for i, (t, r) in enumerate(zip(then_calls, then_results, strict=True))]
    return out


def stored_values(g: dict[str, Any]) -> list[Any]:
    """The values a golden's world put in chrome.storage (each area's keys)."""
    storage = g.get("world", {}).get("storage") or {}
    return [v for area in storage.values() if isinstance(area, dict) for v in area.values()]


def check_dispatch_guards() -> None:
    """§4.2 the extension goldens cover every BASE dispatch guard."""
    results = [(a, r) for _, a, r, _ in ext_results()]
    objs = [r for _, r in results if isinstance(r, dict)]
    guards = {
        "unknown action": any(a not in ACTIONS and isinstance(r, dict) and str(r.get("error", "")).startswith("Unknown action")
                              for a, r in results),
        "browser page refusal": any(r.get("browserPage") is True for r in objs),
        "gone tab rewrite": any(r.get("gone") is True for r in objs),
        "never-loaded tab loaded first": any("loaded" in r for r in objs),
        "no debugger": any(r.get("unsupported") is True for r in objs),
    }
    missing = [k for k, v in guards.items() if not v]
    assert not missing, f"no extension golden covers BASE's dispatch guard(s): {missing}"
    print(f"PASS §4.2 extension goldens cover every BASE dispatch guard ({', '.join(guards)})")


def check_failure_fields() -> None:
    """[CT2] rules.failureFields names every field BASE's extension failures carry."""
    allowed = set(RULES["failureFields"])
    failures = [r for _, _, r, _ in ext_results() if isinstance(r, dict) and "error" in r]
    assert failures, "no failing extension golden"
    extra = Counter(k for r in failures for k in r if k != "error" and k not in allowed)
    assert not extra, f"fields BASE's failures carry that rules.failureFields lacks: {dict(extra)}"
    print(f"PASS [CT2] rules.failureFields names every field of BASE's {len(failures)} extension failures")


def check_reply_specs() -> None:
    """[CT2] every successful BASE result fits its action's reply spec."""
    bad, n, echoed = [], 0, 0
    for where, action, r, g in ext_results():
        spec = ACTIONS.get(action, {}).get("reply")
        if not isinstance(spec, dict) or (isinstance(r, dict) and "error" in r):
            continue
        n += 1
        if isinstance(spec.get("is"), str) and not fits(r, spec["is"]):
            bad.append(f"{where} {action}: result {json.dumps(r)[:80]} is not {spec['is']}")
            continue
        for k, t in (spec.get("fields") or {}).items():
            if isinstance(r, dict) and k in r and not fits(r[k], t):
                # A corrupt stored value comes back as stored (BASE passes it through; the server drops wrong-typed fields)
                if r[k] in stored_values(g):
                    echoed += 1
                    continue
                bad.append(f"{where} {action}: {k}={json.dumps(r[k])[:60]} is not {t}")
    assert n, "no successful extension golden"
    assert not bad, f"{len(bad)} BASE results don't fit their action's reply spec:\n" + "\n".join(bad[:30])
    print(f"PASS [CT2] all {n} successful BASE results fit their action's reply spec (is, field types; {echoed} corrupt stored values "
          "echoed as stored)")


def main() -> None:
    failed = []
    for check in (check_tool_shape, check_calls_in_contract, check_payloads, check_replies_match_calls, check_waits, check_timeout_texts,
                  check_ext_shape, check_dispatch_guards, check_failure_fields, check_reply_specs):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
