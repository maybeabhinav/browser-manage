"""Record the tool goldens on BASE (architecture.md §4.2a) into tests/golden/tools/<tool>.json, or check BASE still replays them (--verify)."""

# Usage, from mcp-server on a BASE tree (v3.5.0 plus the rewrite's new files):
#   nice -n 15 uv run --locked python3 tests/golden/record_base.py [--verify] [--work DIR]
# BASE's modules left this tree at the 4.0.0 swap: record on the last commit that has both them and the rewrite's files
# (contract/, browser_manage/, these helpers), checked out beside this one, then copy tests/golden/tools/ back:
#   git worktree add ../bm-base "$(git rev-list -n 1 HEAD -- mcp-server/ipc.py)^"
# Recording: (A) every BASE test file in HARVEST runs in its own process under harvest_base.py, which notes each tool call it
# makes and the replies its fakes gave; (B) each call (plus the EXPLICIT cases below) runs again through BASE's whole
# pipeline (base_runner.py) with those replies scripted at the socket, on a FakeClock; what BASE answered is the golden.
# Every payload is checked against the contract's schema and every IPC wait against the contract's budget formula, and the
# differences are printed (they are contract bugs, or call sites that need an extra_s). --verify replays the goldens on
# BASE and prints every difference: the recorder's self-check. Never touches the live run dir or a browser.

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from typing import Any

GOLDEN_DIR = os.path.dirname(os.path.abspath(__file__))
SERVER_DIR = os.path.dirname(os.path.dirname(GOLDEN_DIR))
# The fakes (mcp-server/tests) and the contract they read (mcp-server/browser_manage); this dir is sys.path[0] already
sys.path[1:1] = [os.path.dirname(GOLDEN_DIR), SERVER_DIR]

import fakes  # noqa: E402
import golden  # noqa: E402
HARVEST = ["test_args.py", "test_analysis.py", "test_classifier.py", "test_download.py", "test_sheets.py", "test_page_tools.py",
           "test_p2_tools.py", "test_result_shapes.py", "test_bm.py"]
# Tools whose profile argument is an optional filter, not the profile every other tool must name
PROFILE_FILTER_TOOLS = {"browser_list_profiles", "browser_search_all_tabs"}
DEFAULT_PROFILE = "work"
CLOCK = {"time": fakes.CLOCK_TIME, "monotonic": fakes.CLOCK_MONOTONIC}
TIMEOUT = {"error": golden.TIMEOUT_ERROR}


def profile_entry(name: str, browser: str = "edge") -> dict[str, Any]:
    """A connected profile named `name`, as host.py writes it to the registry (its id derived from the name)."""
    pid = hashlib.sha256(name.encode()).hexdigest()[:8]
    return {"browser": browser, "profile": pid, "name": name.strip().lower() or None, "sock": f"<RUN>/tab-manager-{browser}-{pid}.sock",
            "pid": 1, "last_seen": fakes.CLOCK_TIME}


WORK, PERSONAL = profile_entry("work"), profile_entry("personal")
TAB = {"id": 5, "windowId": 1, "title": "Docs", "url": "https://docs.example.com/a", "groupId": -1, "groupInfo": None,
       "active": False, "pinned": False, "discarded": False, "status": "complete", "handle": None}
PR_TABS = [{**TAB, "id": 11, "title": "PR one", "url": "https://github.com/o/r/pull/1"},
           {**TAB, "id": 12, "title": "PR two", "url": "https://github.com/o/r/pull/2/files"},
           {**TAB, "id": 13, "title": "Search", "url": "https://www.google.com/search?q=x"}]
HOST_DOWN = {"error": "native host for profile work (edge-" + WORK["profile"] + ") isn't running (browser closed or extension "
             "reloading); retry in a few seconds", "retryable": True}


def explicit(name: str, tool: str, args: dict[str, Any], replies: list[tuple[str, Any]] | None = None,
             wire: list[tuple[str, Any]] | None = None, profiles: list[dict[str, Any]] | None = None, gh: dict[str, str] | None = None,
             files: dict[str, Any] | None = None) -> dict[str, Any]:
    """A case written here, for a path no BASE test reaches through the whole pipeline."""
    case: dict[str, Any] = {"name": f"explicit:{name}", "source": "explicit", "tool": tool, "args": args,
                            "profiles": profiles if profiles is not None else [WORK], "clock": CLOCK}
    if gh:
        case["gh"] = gh
    if files:
        case["files"] = files
    case["replies"] = [{"action": a, "reply": r} for a, r in replies or []]
    if wire:
        case["wire"] = [{"action": a, "reply": r} for a, r in wire]
    return case


def _record_batch() -> dict[str, Any]:
    """browser_record through a batch (its state lives across the steps): start, frames from screenshots, status, stop, export."""
    steps = [{"tool": "browser_record", "args": {"tab_id": 5, "action": "start"}},
             {"tool": "browser_screenshot", "args": {"tab_id": 5}},
             {"tool": "browser_action", "args": {"tab_id": 5, "action": "click", "x": 2, "y": 3, "screenshot": True}},
             {"tool": "browser_record", "args": {"tab_id": 5, "action": "status"}},
             {"tool": "browser_record", "args": {"tab_id": 5, "action": "stop"}},
             {"tool": "browser_record", "args": {"tab_id": 5, "action": "export", "fps": 2}}]
    return explicit("record-batch", "browser_batch", {"actions": steps, "profile": "work"},
                    [("action", {"ok": True, "action": "click", "tab_id": 5, "url": "https://docs.example.com/a", "title": "Docs",
                                 "ready": "complete", "at": {"x": 2, "y": 3}})])


EXPLICIT: list[dict[str, Any]] = [
    # The pipeline: unknown tools and arguments, coercion, the schema check, tab handles, the required tab_id
    explicit("unknown-tool-synonym", "browser_click", {}),
    explicit("unknown-tool", "browser_teleport", {"profile": "work"}),
    explicit("unknown-arg-synonym", "browser_run_script", {"tab_id": 5, "script": "1", "profile": "work"}),
    explicit("unknown-args-hint", "browser_close_by_ids", {"url_contains": "x", "profile": "work"}),
    explicit("schema-enum", "browser_screenshot", {"tab_id": 5, "format": "gif", "profile": "work"}),
    explicit("schema-required", "browser_read_page", {"profile": "work"}),
    explicit("coerce-ids", "browser_close_by_ids", {"tab_ids": "1,2,3", "profile": "work"}, [("closeTabs", {"closed": 3, "alreadyClosed": []})]),
    explicit("coerce-number-text", "browser_action", {"tab_id": "5", "action": "type", "text": 5551234, "profile": "work"},
             [("action", {"ok": True, "action": "type", "tab_id": 5, "url": "https://docs.example.com/a", "title": "Docs", "ready": "complete"})]),
    explicit("empty-tab-id", "browser_read_page", {"tab_id": " ", "profile": "work"}),
    explicit("handle", "browser_read_page", {"tab_id": "docs", "profile": "work"},
             [("resolveTab", {"tabId": 5, "how": "bound"}), ("readPage", {"url": "https://docs.example.com/a", "title": "Docs",
              "scroll": {"y": 0, "height": 900, "viewport": 900}, "nodes": 1, "tree": 'button "Go" [ref=1]', "chars": 19})]),
    explicit("handle-missing", "browser_read_page", {"tab_id": "nope", "profile": "work"},
             [("resolveTab", {"error": "no tab handle 'nope' in profile work. Handles: docs. Create it: browser_tab name=nope url=<URL>",
                              "handle": None})]),
    explicit("handle-bad-name", "browser_read_page", {"tab_id": "9lives!", "profile": "work"}),
    explicit("batch-nested", "browser_batch", {"actions": [{"tool": "browser_batch", "args": {}}], "profile": "work"}),
    explicit("batch-stop", "browser_batch", {"actions": [{"tool": "browser_find", "args": {"tab_id": 5}},
                                                         {"tool": "browser_get_tabs_ext", "args": {}}], "profile": "work"}, [("getTabs", [TAB])]),
    explicit("batch-go-on", "browser_batch", {"actions": [{"tool": "browser_find", "args": {"tab_id": 5}},
                                                          {"tool": "browser_get_tabs_ext", "args": {}}], "stop_on_error": False, "profile": "work"},
             [("getTabs", [TAB])]),
    # Profiles: none given, unknown, ambiguous, by key, listing and searching several
    explicit("no-profile", "browser_get_tabs_ext", {}, profiles=[WORK, PERSONAL]),
    explicit("profile-unknown", "browser_get_tabs_ext", {"profile": "nope"}, profiles=[WORK, PERSONAL]),
    explicit("profile-ambiguous", "browser_get_tabs_ext", {"profile": "edge"}, profiles=[WORK, PERSONAL]),
    explicit("profile-by-key", "browser_get_tabs_ext", {"profile": f"edge-{WORK['profile']}"}, [("getTabs", [TAB])], profiles=[WORK, PERSONAL]),
    explicit("list-profiles", "browser_list_profiles", {}, profiles=[WORK, PERSONAL]),
    explicit("list-profiles-filter", "browser_list_profiles", {"profile": "personal"}, profiles=[WORK, PERSONAL]),
    explicit("list-profiles-unknown", "browser_list_profiles", {"profile": "zzz"}, profiles=[WORK, PERSONAL]),
    explicit("search-two", "browser_search_all_tabs", {"query": "docs"}, [("getTabs", [TAB]), ("getTabs", [{**TAB, "id": 6}])],
             profiles=[WORK, PERSONAL]),
    explicit("search-one-fails", "browser_search_all_tabs", {"query": "docs"}, [("getTabs", [TAB]), ("getTabs", HOST_DOWN)],
             profiles=[WORK, PERSONAL]),
    explicit("search-all-fail", "browser_search_all_tabs", {"query": "docs"}, [("getTabs", HOST_DOWN)], profiles=[WORK, PERSONAL]),
    # The transport after a lost answer (scripted at the socket: wire)
    explicit("timeout-alive-read", "browser_read_page", {"tab_id": 5, "profile": "work"}, wire=[("readPage", TIMEOUT), ("ping", "pong")]),
    explicit("timeout-alive-action", "browser_action", {"tab_id": 5, "action": "click", "x": 1, "y": 1, "profile": "work"},
             wire=[("action", TIMEOUT), ("ping", "pong")]),
    explicit("timeout-recovers-resend", "browser_get_tabs_ext", {"profile": "work"},
             wire=[("getTabs", TIMEOUT), ("getTabs", [TAB]), ("ping", TIMEOUT), ("ping", TIMEOUT), ("ping", "pong")]),
    explicit("timeout-recovers-no-resend", "browser_get_page_text", {"tab_id": 5, "profile": "work"},
             wire=[("getPageText", TIMEOUT), ("ping", TIMEOUT), ("ping", "pong")]),
    explicit("timeout-recovers-unsafe", "browser_read_console", {"tab_id": 5, "clear": True, "profile": "work"},
             wire=[("readConsole", TIMEOUT), ("ping", TIMEOUT), ("ping", "pong")]),
    explicit("timeout-silent", "browser_get_tabs_ext", {"profile": "work"}, wire=[("getTabs", TIMEOUT), ("ping", TIMEOUT)]),
    explicit("timeout-resend-times-out", "browser_get_tabs_ext", {"profile": "work"},
             wire=[("getTabs", TIMEOUT), ("ping", TIMEOUT), ("ping", "pong")]),
    explicit("host-down", "browser_get_tabs_ext", {"profile": "work"}, wire=[("getTabs", HOST_DOWN)]),
    explicit("host-gone", "browser_action", {"tab_id": 5, "action": "key", "key": "Enter", "profile": "work"},
             wire=[("action", {"error": "native host closed the connection before answering (it restarts on an extension reload); "
                                         "check the page before retrying: the action may have run", "retryable": False})]),
    # PR status through gh, and a recording across a batch
    explicit("cleanup-prs", "browser_tab_report", {"kind": "cleanup", "profile": "work"},
             [("getTabs", PR_TABS), ("getDecisionLog", {"data": []}), ("getDomainStats", {"data": {}}), ("getTabTracking", {"data": {}})],
             gh={"o/r/pull/1": "merged", "o/r/pull/2": "open"}),
    _record_batch(),
    # Focus-gated calls with allow_focus=true (and refused without it), as the server maps them
    explicit("activate-allowed", "browser_action", {"tab_id": 5, "action": "activate", "allow_focus": True, "profile": "work"}, [("action", {"ok": True})]),
    explicit("activate-refused", "browser_action", {"tab_id": 5, "action": "activate", "profile": "work"},
             [("action", {"error": "activate would take focus of the user's browser window; pass allow_focus=true to do it anyway"})]),
    explicit("open-active-allowed", "browser_open_tabs", {"urls": ["https://a.example.com/"], "active": True, "allow_focus": True, "profile": "work"},
             [("openTabs", {"opened": 1, "tabIds": [21], "tabs": [{"tabId": 21, "url": "https://a.example.com/", "ready": "complete", "title": "A"}]})]),
    explicit("open-active-refused", "browser_open_tabs", {"urls": ["https://a.example.com/"], "active": True, "profile": "work"},
             [("openTabs", {"error": "open_tabs active=true would take focus of the user's browser window; pass allow_focus=true to do it anyway"})]),
    # A request over native messaging's 1 MiB to the extension is refused before it is sent (BASE's own check)
    explicit("request-too-large", "browser_run_script", {"tab_id": 5, "code": "x" * 1100000, "profile": "work"}),
    # Budget terms: a one-shot capture, a body moved to a file, a handle's own load wait, closeTabs' cap, the longest wait
    explicit("debug-one-shot", "browser_debug", {"tab_id": 5, "action": "start", "duration_ms": 1500, "profile": "work"},
             [("debugCapture", {"capturing": False, "started": True, "stopped": True, "durationMs": 1500})]),
    explicit("network-body-to-file", "browser_read_network", {"tab_id": 5, "request_id": "r1", "out_path": "<TMP>/body.json", "profile": "work"},
             [("readNetwork", {"requestId": "r1", "url": "https://a.example.com/api", "status": 200, "mime": "application/json", "base64": False,
                               "length": 2, "truncated": False, "body": "{}"})], files={"<TMP>/body.json": {"kind": "missing", "parent": "dir"}}),
    explicit("handle-timeout", "browser_tab", {"name": "docs", "url": "https://docs.example.com/a", "timeout_ms": 30000, "profile": "work"},
             [("tabHandle", {"tab_id": 5, "name": "docs", "how": "opened", "url": "https://docs.example.com/a", "title": "Docs", "group": None,
                             "ready": "complete"})]),
    explicit("close-many-capped", "browser_close_by_ids", {"tab_ids": list(range(1000, 1300)), "profile": "work"},
             [("closeTabs", {"closed": 300, "alreadyClosed": []})]),
    explicit("download-longest-wait", "browser_download", {"tab_id": 5, "url": "https://a.example.com/f.txt", "out_path": "<TMP>/f.txt",
                                                           "timeout_ms": 90000, "profile": "work"},
             [("download", {"status": 200, "mime": "text/plain", "url": "https://a.example.com/f.txt", "disposition": None, "bytes": 5,
                            "b64": "aGVsbG8=", "mode": "page"})], files={"<TMP>/f.txt": {"kind": "missing", "parent": "dir"}}),
    explicit("script-to-file-longest", "browser_run_script", {"tab_id": 5, "code": "1", "timeout_ms": 60000, "out_path": "<TMP>/r.json",
                                                              "profile": "work"},
             [("runScript", {"result": {"a": 1}, "type": "object"})], files={"<TMP>/r.json": {"kind": "missing", "parent": "dir"}}),
    # Inputs the BASE tests gave only once (or only odd answers to)
    explicit("viewport-report", "browser_set_viewport", {"tab_id": 5, "profile": "work"},
             [("setViewport", {"viewport": None, "measured": {"width": 1280, "height": 800, "dpr": 2, "touch": False}})]),
    explicit("viewport-mobile", "browser_set_viewport", {"tab_id": 5, "width": 390, "height": 844, "dpr": 3, "mobile": True, "profile": "work"},
             [("setViewport", {"ok": True, "viewport": {"width": 390, "height": 844, "dpr": 3, "mobile": True},
                               "measured": {"width": 390, "height": 844, "dpr": 3, "touch": True}, "note": "Override stays"})]),
    explicit("viewport-reset", "browser_set_viewport", {"tab_id": 5, "reset": True, "profile": "work"},
             [("setViewport", {"ok": True, "viewport": None, "note": "no override was set"})]),
    explicit("viewport-one-side", "browser_set_viewport", {"tab_id": 5, "width": 390, "profile": "work"}),
    explicit("viewport-refused", "browser_set_viewport", {"tab_id": 5, "width": 40000, "height": 800, "profile": "work"},
             [("setViewport", {"error": "width and height must be whole CSS px in 100..7680"})]),
    explicit("open-grouped", "browser_open_tabs", {"urls": ["https://a.example.com/", "https://b.example.com/"], "group": "research",
                                                   "color": "green", "profile": "work"},
             [("openTabs", {"opened": 2, "tabIds": [21, 22], "tabs": [{"tabId": 21, "url": "https://a.example.com/", "ready": "complete", "title": "A"},
                                                                     {"tabId": 22, "url": "https://b.example.com/", "ready": "loading", "title": ""}]}),
              ("getTabs", [TAB]), ("createGroup", {"groupId": 9, "name": "research", "tabIds": [21, 22], "success": True}),
              ("getTabs", [{**TAB, "id": 21, "groupId": 9}, {**TAB, "id": 22, "groupId": 9}])]),
    explicit("open-wait-none", "browser_open_tabs", {"urls": ["https://a.example.com/"], "wait_until": "none", "timeout_ms": 0, "profile": "work"},
             [("openTabs", {"opened": 1, "tabIds": [21], "tabs": [{"tabId": 21, "url": "https://a.example.com/", "ready": "loading", "title": ""}]})]),
    explicit("memory", "browser_get_memory", {"profile": "work"},
             [("getTabsWithMemory", {"tabs": [{**TAB, "memory_mb": 120.5, "hog": True, "hog_reason": "High memory: 120.5MB"}], "total_memory_mb": 120.5,
                                     "total_memory_gb": 0.12, "hog_count": 1})]),
    explicit("memory-partial", "browser_get_memory", {"profile": "work"},
             [("getTabsWithMemory", {"error": "Measuring tab memory needs the debugger, which this browser doesn't have", "unsupported": True,
                                     "tabs": [{**TAB, "memory_mb": None, "hog": False, "hog_reason": None}], "hog_count": 0})]),
    explicit("memory-fails", "browser_get_memory", {"profile": "work"}, [("getTabsWithMemory", {"error": "Browser is shutting down"})]),
    explicit("reload", "browser_reload_extension", {"profile": "work"}, [("reloadExtension", {"reloading": True})]),
    explicit("reload-fails", "browser_reload_extension", {"profile": "work"}, [("reloadExtension", HOST_DOWN)]),
]


def _paths(value: Any) -> list[str]:
    """Absolute path strings anywhere in value."""
    if isinstance(value, str):
        return [value] if value.startswith("/") else []
    if isinstance(value, list):
        return [p for v in value for p in _paths(v)]
    if isinstance(value, dict):
        return [p for v in value.values() for p in _paths(v)]
    return []


# A BASE test's own temp dir names (tempfile.mkdtemp: a prefix, then 8 random characters), first level under <TMP>
_TEST_TMP = re.compile(r"(<~?TMP>/)((?:tmp|tm-[a-z0-9-]*)[a-z0-9_]{8})(?![a-z0-9_])")


def _stable_tmp_names(case: dict[str, Any]) -> dict[str, Any]:
    """The case with its tests' random temp dir names numbered in order of appearance, so a re-recording changes nothing."""
    names: dict[str, str] = {}

    def rename(m: re.Match[str]) -> str:
        name = m[2]
        names.setdefault(name, f"{name[:-8]}{len(names) + 1:08d}")
        return m[1] + names[name]
    out: dict[str, Any] = json.loads(_TEST_TMP.sub(rename, json.dumps(case)))
    return out


def _relocate(value: Any, old: str, new: str) -> Any:
    """Strings starting with old (a dir) moved under new."""
    if isinstance(value, str):
        return new + value[len(old):] if value == old or value.startswith(old + os.sep) else value
    if isinstance(value, list):
        return [_relocate(v, old, new) for v in value]
    if isinstance(value, dict):
        return {_relocate(k, old, new): _relocate(v, old, new) for k, v in value.items()}
    return value


def _profile_names(tool: Any, args: Any) -> list[str]:
    """Profile names a call uses (a batch's steps too)."""
    names = [args["profile"]] if isinstance(args, dict) and isinstance(args.get("profile"), str) else []
    if tool == "browser_batch" and isinstance(args, dict) and isinstance(args.get("actions"), list):
        for step in args["actions"]:
            if isinstance(step, dict) and isinstance(step.get("args"), dict):
                names += _profile_names(step.get("tool"), step["args"])
    return [n for n in names if n.strip()]


def _profiles(rec: dict[str, Any], args: Any) -> list[dict[str, Any]]:
    """The connected profiles a harvested call needs: what the test's get_active_profiles gave, plus one per other name used."""
    have = [{**p, "last_seen": fakes.CLOCK_TIME} for p in rec.get("profiles") or [] if isinstance(p, dict) and "browser" in p and "profile" in p]
    for name in _profile_names(rec["tool"], args):
        needle = name.strip().lower()
        if not any(p.get("name") == needle or needle in f"{p['browser']}-{p['profile']}".lower() for p in have):
            have.append(profile_entry(name))
    return have


def cases_from(harvest: dict[str, Any], skipped: Counter[str]) -> list[dict[str, Any]]:
    """The golden cases of one BASE test file's harvest (records using the real transport are transport tests, left out)."""
    out = []
    for i, rec in enumerate(harvest["records"]):
        if not isinstance(rec.get("tool"), str):
            skipped["tool name not a string"] += 1
            continue
        if any(c.get("real") or "raised" in c for c in rec["port"]):
            skipped["real transport or a raising fake (transport tests)"] += 1
            continue
        tmp, run = harvest["tmp"].rstrip(os.sep), (rec.get("run_dir") or "").rstrip(os.sep)
        # Checkout files the call reads (an upload of a test file) become copies under <TMP>/root: the checkout changes
        args = _relocate(rec["args"], golden.ROOT, f"{tmp}/root")
        files = _relocate(rec["files"], golden.ROOT, f"{tmp}/root")
        dirs = golden.dirs_map(run, tmp, golden.ROOT, harvest["home"])
        args = golden.normalize(args, dirs)
        if isinstance(args, dict) and rec["tool"] not in PROFILE_FILTER_TOOLS and "profile" not in args:
            # Most BASE tests leave profile out (their fake transport ignores it); the real one needs it
            args = {**args, "profile": DEFAULT_PROFILE}
        files = {k: v for k, v in golden.normalize(files, dirs).items() if k.startswith(("<TMP>", "<RUN>"))}
        case: dict[str, Any] = {"name": f"{harvest['test']}#{i}", "source": rec["source"], "tool": rec["tool"], "args": args,
                                "profiles": _profiles(rec, args), "clock": CLOCK}
        if rec.get("gh"):
            case["gh"] = rec["gh"]
        if files:
            case["files"] = files
        case["replies"] = [{"action": c["action"], "reply": golden.normalize(c.get("reply"), dirs)} for c in rec["port"]]
        out.append(_stable_tmp_names(case))
    return out


def _run(cmd: list[str], env: dict[str, str], timeout: int) -> None:
    """A child process in mcp-server (its output passed through); a failure stops the recording."""
    subprocess.run(cmd, cwd=SERVER_DIR, env=env, check=True, timeout=timeout)


def _env(work: str, name: str) -> dict[str, str]:
    """A child's environment: its own TMPDIR and run dir under work, a gh that knows nothing, UTC."""
    tmp, run = os.path.join(work, name, "tmp"), os.path.join(work, name, "run")
    os.makedirs(tmp, exist_ok=True)
    os.makedirs(run, mode=0o700, exist_ok=True)
    fakebin = os.path.join(work, "bin")
    return {**os.environ, "TMPDIR": tmp, "TAB_MANAGER_DIR": run, "PATH": f"{fakebin}{os.pathsep}{os.environ.get('PATH', '')}", "TZ": "UTC"}


def harvest_all(work: str) -> tuple[list[dict[str, Any]], Counter[str]]:
    """Phase A over every HARVEST file: the cases, and why records were left out."""
    fakebin = os.path.join(work, "bin")
    os.makedirs(fakebin, exist_ok=True)
    # No real gh call ever (a cleanup report with check_prs on would ask GitHub): this one knows no PR
    with open(os.path.join(fakebin, "gh"), "w") as f:
        f.write("#!/bin/sh\nexit 1\n")
    os.chmod(os.path.join(fakebin, "gh"), 0o755)
    cases: list[dict[str, Any]] = []
    skipped: Counter[str] = Counter()
    for test in HARVEST:
        out = os.path.join(work, f"harvest-{test}.json")
        _run([sys.executable, "-B", os.path.join(GOLDEN_DIR, "harvest_base.py"), os.path.join("tests", test), out],
             _env(work, f"h-{test}"), 600)
        with open(out, encoding="utf-8") as f:
            cases += cases_from(json.load(f), skipped)
    return cases, skipped


def replay(work: str, cases: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Phase B: every case through BASE (base_runner.py in a child process); one result per case."""
    src, dst = os.path.join(work, "cases.json"), os.path.join(work, "results.json")
    with open(src, "w", encoding="utf-8") as f:
        json.dump(cases, f)
    _run([sys.executable, "-B", os.path.join(GOLDEN_DIR, "base_runner.py"), src, dst], _env(work, "replay"), 1800)
    with open(dst, encoding="utf-8") as f:
        results: list[dict[str, Any]] = json.load(f)
    return results


def _key(case: dict[str, Any]) -> str:
    """What makes two cases the same call."""
    return json.dumps([case[k] if k in case else None for k in ("tool", "args", "replies", "wire", "profiles", "gh", "files")], sort_keys=True)


def golden_case(case: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    """The case as written: its input, the replies BASE was served, what BASE answered."""
    out = {k: case[k] for k in ("name", "source", "tool", "args", "profiles", "clock", "gh", "files") if k in case}
    out["replies"] = result["served"]
    if "wire" in case:
        out["wire"] = result["wire"]
    expect = {"content": result["content"], "is_error": result["is_error"], "calls": result["calls"]}
    if len(set(map(str, result["profiles_called"]))) > 1:
        # Several profiles asked (search_all_tabs): which one each call went to
        expect["profiles_called"] = result["profiles_called"]
    if result["gh_calls"]:
        expect["gh_calls"] = result["gh_calls"]
    if result["files"]:
        expect["files"] = result["files"]
    out["expect"] = expect
    return out


def contract_report(cases: list[dict[str, Any]]) -> list[str]:
    """Payloads the contract's schema refuses, and IPC waits that differ from the contract's budget formula."""
    problems = []
    for case in cases:
        for action, payload, wait in case["expect"]["calls"]:
            try:
                fakes.check_payload(action, payload)
            except fakes.PayloadError as e:
                problems.append(f"{case['name']} ({case['source']}): payload: {e}")
                continue
            want = fakes.budget_s(action, payload)
            if round(want, 6) != round(wait, 6):
                problems.append(f"{case['name']} ({case['source']}): {action} waits {wait}s on BASE, the contract gives {want}s")
    return problems


def write_goldens(cases: list[dict[str, Any]]) -> None:
    """tests/golden/tools/<tool>.json, one file per tool (the old files replaced)."""
    shutil.rmtree(golden.TOOLS_DIR, ignore_errors=True)
    os.makedirs(golden.TOOLS_DIR)
    by_tool: dict[str, list[dict[str, Any]]] = {}
    for case in cases:
        by_tool.setdefault(case["tool"], []).append(case)
    for tool, group in sorted(by_tool.items()):
        name = tool if tool.replace("_", "").isalnum() else "_unknown"
        path = os.path.join(golden.TOOLS_DIR, f"{name}.json")
        mode = "a" if os.path.exists(path) else "w"
        if mode == "a":
            with open(path, encoding="utf-8") as f:
                group = golden.expand(json.load(f)["cases"]) + group
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"tool": name, "cases": golden.compact(group)}, f, indent=1, ensure_ascii=False)
            f.write("\n")


def record(work: str) -> int:
    """Harvest, replay, check against the contract, write the goldens."""
    harvested, skipped = harvest_all(work)
    seen: set[str] = set()
    cases = []
    for case in EXPLICIT + harvested:
        if (k := _key(case)) not in seen:
            seen.add(k)
            cases.append(case)
    results = replay(work, cases)
    goldens, crashed = [], []
    for case, result in zip(cases, results, strict=True):
        if "crashed" in result:
            crashed.append(f"{case['name']} ({case.get('source')}): {result['crashed']}")
        else:
            goldens.append(golden_case(case, result))
    write_goldens(goldens)
    counts = Counter(c["tool"] for c in goldens)
    print(f"wrote {len(goldens)} cases for {len(counts)} tools ({len(harvested)} harvested, {len(cases) - len(goldens)} crashed, "
          f"{len(EXPLICIT) + len(harvested) - len(cases)} duplicates dropped)")
    for why, n in skipped.items():
        print(f"  left out {n}: {why}")
    for line in crashed:
        print(f"  CRASHED {line}")
    problems = contract_report(goldens)
    print(f"contract check: {len(problems)} payload/budget difference(s)")
    for line in problems:
        print(f"  {line}")
    return 1 if crashed else 0


def verify(work: str) -> int:
    """Replay the checked-in goldens on BASE; 1 when any differs."""
    cases = golden.load_cases()
    # A case that writes its scratch dir as ~/... replays only where the work dir is under HOME (CI's TMPDIR isn't)
    if not golden.home_form(os.path.realpath(work), os.path.realpath(os.path.expanduser("~"))):
        skipped = [c["name"] for c in cases if golden.needs_home_tmp(c)]
        cases = [c for c in cases if not golden.needs_home_tmp(c)]
        if skipped:
            print(f"skipped (work dir not under HOME): {', '.join(skipped)}")
    results = replay(work, cases)
    bad = 0
    for case, result in zip(cases, results, strict=True):
        diffs = [f"crashed: {result['crashed']}"] if "crashed" in result else golden.compare(case["expect"], result)
        if diffs:
            bad += 1
            print(f"DIFF {case['name']} ({case['source']}):\n  " + "\n  ".join(diffs))
    print(f"{len(cases) - bad} of {len(cases)} goldens replay identically on BASE")
    return 1 if bad else 0


def main(argv: list[str]) -> int:
    """record (default) or --verify; --work DIR keeps the work files there."""
    if not os.path.isfile(os.path.join(SERVER_DIR, "ipc.py")):
        print("record_base: BASE's modules aren't in this tree (gone since 4.0.0): run it on a BASE tree, see the header")
        return 2
    if "--work" in argv:
        work = argv[argv.index("--work") + 1]
        os.makedirs(work, exist_ok=True)
    else:
        work = tempfile.mkdtemp(prefix="golden-")
    return verify(work) if "--verify" in argv else record(work)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
