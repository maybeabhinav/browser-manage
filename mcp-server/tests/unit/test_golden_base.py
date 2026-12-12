"""The goldens recorded on BASE (§4.2) against the contract (the rewrite replays them: tests/component/test_tool_goldens.py, extension/test/component/dispatch-goldens.test.mjs). Run: cd mcp-server && uv run python3 tests/unit/test_golden_base.py"""

import asyncio
import base64
import copy
import glob
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import traceback
import types
import typing
from collections import Counter, defaultdict, deque
from typing import Any

# Must be set before BASE's ipc/tools import: they read it once
os.environ.setdefault("TAB_MANAGER_DIR", tempfile.mkdtemp(prefix="tm-golden-"))
# The goldens were recorded in UTC: BASE prints console/network times in local time
os.environ["TZ"] = "UTC"
time.tzset()
HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.dirname(HERE)
ROOT = os.path.dirname(SERVER)
sys.path.insert(0, SERVER)
sys.path.insert(0, HERE)

from browser_manage.shared import contract as C  # noqa: E402

# BASE's server (until the swap, WS7, deletes it): it replays its own goldens here
BASE = os.path.isfile(os.path.join(SERVER, "server.py")) and os.path.isfile(os.path.join(SERVER, "ipc.py"))
if BASE:
    import analysis  # noqa: E402
    import ipc  # noqa: E402
    import server as base_server  # noqa: E402  (imports every tool module: the registry)
    import tools.profiles  # noqa: E402
    import tools.record  # noqa: E402
    from tools import REGISTRY as BASE_REGISTRY  # noqa: E402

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


def check_tool_coverage() -> None:
    """§4.2 every tool BASE registers has goldens."""
    if not BASE:
        print("SKIP §4.2 tool coverage: BASE's registry is gone")
        return
    registered = set(base_registry())
    covered = Counter(g["tool"] for _, g in TOOLS)
    missing = sorted(registered - set(covered))
    assert not missing, f"tools with no golden: {missing}"
    print(f"PASS §4.2 every one of BASE's {len(registered)} tools has goldens (fewest: {min(covered[t] for t in registered)})")


def base_registry() -> list[str]:
    """BASE's registered tool names (server.py imports every tool module)."""
    return list(BASE_REGISTRY) if BASE else []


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


PLACEHOLDERS = ("<TMP>", "<ROOT>", "<HOME>")


class FakeTime:
    """`time` for BASE's modules during a replay: the case's clock; sleep moves it and waits for nothing."""

    def __init__(self, clock: dict[str, float]) -> None:
        """Start at the case's {time, monotonic}."""
        self.t, self.m = clock["time"], clock["monotonic"]

    def time(self) -> float:
        """Wall time on the case's clock."""
        return self.t

    def monotonic(self) -> float:
        """Monotonic time on the case's clock."""
        return self.m

    def sleep(self, s: float) -> None:
        """Move both clocks by s."""
        self.t += s
        self.m += s

    def __getattr__(self, name: str) -> Any:
        """Everything else from the real time module (strftime...)."""
        return getattr(time, name)


class FakeGh:
    """`subprocess` for analysis.py: `gh pr view` answers the case's gh states (others: unknown), nothing else runs."""

    SubprocessError = subprocess.SubprocessError

    def __init__(self, states: dict[str, str]) -> None:
        """The PR states this case scripted."""
        self.states = states

    def run(self, argv: list[str], **_: Any) -> subprocess.CompletedProcess[str]:
        """One `gh pr view https://github.com/<slug> ...`."""
        assert argv[:3] == ["gh", "pr", "view"], argv
        slug = argv[3].removeprefix("https://github.com/")
        return subprocess.CompletedProcess(argv, 0, stdout=self.states.get(slug, "").upper(), stderr="")


def replayable(g: dict[str, Any]) -> bool:
    """Whether the replay here covers this case: no socket-level wire, no files, no images, no scratch/repo/home paths."""
    text = json.dumps(g)
    return not ("wire" in g or "files" in g or "files" in expected(g) or any(p in text for p in PLACEHOLDERS)
                or any(isinstance(c, dict) for c in expected(g)["content"]))


def base_modules() -> list[types.ModuleType]:
    """BASE's own modules (server.py, ipc.py, analysis.py, tools/*), whose `time` a replay replaces."""
    return [m for m in list(sys.modules.values()) if getattr(m, "time", None) is time and (getattr(m, "__file__", None) or "").startswith(SERVER)
            and not (m.__file__ or "").startswith((HERE, os.path.join(SERVER, "browser_manage")))]


def replay(g: dict[str, Any]) -> dict[str, Any]:
    """BASE's answer to one golden: the extension port (ipc.send_extension_command, the profiles calls) answers the scripted replies."""
    run_dir = ipc.BASE_DIR
    profiles = json.loads(json.dumps(g.get("profiles", [])).replace("<RUN>", run_dir))
    queues: dict[str, deque[Any]] = defaultdict(deque)
    for r in g["replies"]:
        queues[r["action"]].append(r["reply"])
    last: dict[str, Any] = {}
    calls: list[list[Any]] = []

    def answer(action: str, payload: Any, wait_s: float) -> Any:
        """The next reply scripted for the action, the last one repeating."""
        calls.append([action, json.loads(json.dumps(payload)), wait_s])
        if queues[action]:
            last[action] = queues[action].popleft()
        assert action in last, f"no reply scripted for {action}"
        return copy.deepcopy(last[action])

    def send(action: str, payload: Any, timeout: float = ipc.DEFAULT_TIMEOUT_S, profile: str | None = None) -> Any:
        """BASE's send_extension_command at the port: the wait it would use (load wait for in-page actions, capped)."""
        return answer(action, payload, min(timeout + (ipc.LOAD_WAIT_S if action in ipc.IN_PAGE_ACTIONS else 0), ipc.MAX_TIMEOUT_S))

    def send_to(entry: Any, action: str, payload: Any, timeout: float = ipc.DEFAULT_TIMEOUT_S, transfer: float | None = None) -> Any:
        """BASE's send_to_entry, used by the profile tools."""
        return answer(action, payload, timeout)

    fake_time = FakeTime(g["clock"])
    saved = [(ipc, "send_extension_command", send), (tools.profiles, "send_to_entry", send_to),
             (tools.profiles, "get_active_profiles", lambda entries=None: copy.deepcopy(profiles)),
             (ipc, "get_active_profiles", lambda entries=None: copy.deepcopy(profiles)), (analysis, "subprocess", FakeGh(g.get("gh", {})))]
    saved += [(m, "time", fake_time) for m in base_modules()]
    originals = [(m, name, getattr(m, name)) for m, name, _ in saved]
    analysis._pr_state_cache.clear()
    try:
        for m, name, value in saved:
            setattr(m, name, value)
        result = asyncio.run(base_server._on_call_tool(None, types.SimpleNamespace(name=g["tool"], arguments=copy.deepcopy(g["args"]))))
    finally:
        for m, name, value in originals:
            setattr(m, name, value)
        tools.record._discard_all()
    content = [c.text.replace(run_dir, "<RUN>") if c.type == "text" else
               {"image": c.mime_type, "sha256": hashlib.sha256(base64.b64decode(c.data)).hexdigest(), "len": len(base64.b64decode(c.data))}
               for c in result.content]
    return {"content": content, "is_error": bool(result.is_error), "calls": calls}


def check_base_replays() -> None:
    """Recorder self-test (§5.2 WS0): BASE, driven only at its extension port, answers every replayable golden as recorded."""
    if not BASE:
        print("SKIP recorder self-test: BASE's server is gone (after the swap the new code replays the goldens)")
        return
    picked = [(w, g) for w, g in TOOLS if replayable(g)]
    diffs = []
    for where, g in picked:
        got, want = replay(g), expected(g)
        for k in ("content", "is_error", "calls"):
            if got[k] != want[k]:
                diffs.append(f"{where} ({g.get('name')}) {k}:\n  golden {json.dumps(want[k])[:300]}\n  BASE   {json.dumps(got[k])[:300]}")
    assert picked, "no golden is replayable here"
    assert not diffs, f"{len(diffs)} differences between the goldens and BASE:\n" + "\n".join(diffs[:15])
    print(f"PASS recorder self-test: BASE answers {len(picked)} of the {len(TOOLS)} tool goldens exactly as recorded "
          "(content, is_error, calls), driven only at its extension port")


def check_recorder_verify() -> None:
    """Recorder self-test (§5.2 WS0): record_base.py --verify replays every golden, wire and files included, identically on BASE."""
    if not BASE:
        print("SKIP record_base.py --verify: BASE's server is gone")
        return
    r = subprocess.run([sys.executable, os.path.join(HERE, "golden", "record_base.py"), "--verify"], cwd=SERVER, capture_output=True, text=True)
    out = r.stdout + r.stderr
    assert r.returncode == 0, f"record_base.py --verify: exit {r.returncode}\n{out[-3000:]}"
    # Where the work dir isn't under HOME (CI's TMPDIR), the ~/ case is skipped by name and the rest must all replay
    skipped = sum(1 for c in TOOLS if "<~TMP>" in json.dumps(c)) if "skipped (work dir not under HOME)" in out else 0
    n = len(TOOLS) - skipped
    assert f"{n} of {n} goldens replay identically" in out, out[-3000:]
    print(f"PASS recorder self-test: record_base.py --verify replays all {n} tool goldens identically on BASE"
          + (f" ({skipped} ~/ case skipped: work dir not under HOME)" if skipped else ""))


def main() -> None:
    failed = []
    for check in (check_tool_shape, check_calls_in_contract, check_payloads, check_replies_match_calls, check_waits, check_timeout_texts,
                  check_tool_coverage, check_base_replays, check_recorder_verify, check_ext_shape, check_dispatch_guards,
                  check_failure_fields, check_reply_specs):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
