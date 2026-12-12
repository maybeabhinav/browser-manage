"""Phase B of the BASE golden recording: run golden cases through BASE's whole tool pipeline with scripted extension replies."""

# Usage (from mcp-server, on a BASE tree, with TAB_MANAGER_DIR and TMPDIR set to scratch dirs, never the live run dir):
#   python3 tests/golden/base_runner.py cases.json results.json
# Each case goes through server._on_call_tool (unknown tool, prepare, the schema check, dispatch, the exception boundary),
# BASE's real ipc.send_extension_command (profile resolution, load wait, cap, recovery after a timeout) and a scripted
# ipc.send_to_entry (after BASE's own request-size check), on a FakeClock (ipc, capture and record read time through it),
# with `gh` faked at analysis's subprocess (BASE's own PR-status code and cache run). BASE reads TAB_MANAGER_DIR when ipc
# is imported, so this module refuses to load without a scratch one. Texts with a local time need TZ=UTC (set here).

import asyncio
import base64
import copy
import io
import json
import os
import subprocess
import sys
import threading
import time
import types
from typing import Any

RUN_DIR = os.environ.get("TAB_MANAGER_DIR", "")
if not RUN_DIR or "Application Support/tab-manager" in RUN_DIR or not os.path.isabs(RUN_DIR):
    sys.exit("base_runner: set TAB_MANAGER_DIR to an absolute scratch dir first (never the live run dir)")
# Texts that show a local time (record status, console timestamps) must not depend on the machine's zone
os.environ["TZ"] = "UTC"
time.tzset()
os.makedirs(RUN_DIR, mode=0o700, exist_ok=True)
GOLDEN_DIR = os.path.dirname(os.path.abspath(__file__))
SERVER_DIR = os.path.dirname(os.path.dirname(GOLDEN_DIR))
# BASE's modules (mcp-server), the fakes (mcp-server/tests), the golden helpers (this dir, already sys.path[0] as a script)
sys.path[:0] = [GOLDEN_DIR, SERVER_DIR, os.path.dirname(GOLDEN_DIR)]

from PIL import Image  # noqa: E402

import analysis  # noqa: E402
import ipc  # noqa: E402
import server  # noqa: E402
import tools.capture  # noqa: E402
import tools.profiles  # noqa: E402
import tools.record  # noqa: E402
import tools.sheets  # noqa: E402
import fakes  # noqa: E402
import golden  # noqa: E402

REAL_SEND = ipc.send_extension_command
# Sheets waits for the save before reading cells back: the read-back is scripted, so no wait
tools.sheets.SAVE_WAIT_S = 0


def _tiny_jpeg(color: tuple[int, int, int]) -> str:
    """A small real JPEG, base64 (recordings open their frames as images)."""
    buf = io.BytesIO()
    Image.new("RGB", (8, 6), color).save(buf, format="JPEG", quality=80)
    return base64.b64encode(buf.getvalue()).decode("ascii")


EXAMPLE = {"id": 1, "windowId": 1, "title": "Example", "url": "https://example.com/", "groupId": -1, "groupInfo": None,
           "active": False, "pinned": False, "discarded": False, "status": "complete", "handle": None}
# The answer an action gets when a case scripted none for it (a row harvested from a prepare() check, or a pipeline
# that asked for more than the BASE test's fake knew): plain, valid answers. The golden keeps what was served
FALLBACK: dict[str, Any] = {
    "ping": "pong", "getTabs": [EXAMPLE], "getTabsWithMemory": {"tabs": [], "total_memory_mb": 0, "total_memory_gb": 0, "hog_count": 0},
    "closeTabs": {"closed": 1, "alreadyClosed": []},
    "action": {"ok": True, "action": "click", "tab_id": 1, "url": "https://example.com/", "title": "Example", "ready": "complete"},
    "screenshot": {"data": _tiny_jpeg((200, 40, 40)), "format": "jpeg", "fullPage": False, "dpr": 1},
    "runScript": {"result": 1, "type": "number"}, "getScriptInfo": {"allowlist": ["*"], "recent": []},
    "openTabs": {"opened": 1, "tabIds": [2], "tabs": [{"tabId": 2, "url": "https://example.com/", "ready": "complete", "title": "Example"}]},
    "createGroup": {"groupId": 7, "name": "G", "tabIds": [1], "success": True}, "addToGroup": {"groupId": 7, "added": 1},
    "getTabActivity": [], "getStaleTabs": [], "getDecisionLog": {"data": []}, "getDomainStats": {"data": {}},
    "getTabTracking": {"data": {}}, "recordCleanupResult": {"data": {"recorded": True, "kept": 0, "closed": 0}},
    "reloadExtension": {"reloading": True},
    "readPage": {"url": "https://example.com/", "title": "Example", "scroll": {"y": 0, "height": 900, "viewport": 900}, "nodes": 1,
                 "tree": 'button "Go" [ref=1]', "chars": 19, "truncated": False},
    "findInPage": {"url": "https://example.com/", "matches": 1, "lines": ['button "Go" [ref=1]']},
    "getPageText": {"url": "https://example.com/", "title": "Example", "source": "main", "chars": 5, "offset": 0, "returned": 5,
                    "more": 0, "text": "hello"},
    "waitFor": {"ok": True, "matched": "selector #a", "elapsedMs": 5}, "uploadFiles": {"ok": True, "uploaded": 1, "mode": "debugger"},
    "debugCapture": {"capturing": False}, "readConsole": {"total": 0, "matched": 0, "dropped": 0, "messages": []},
    "readNetwork": {"total": 0, "matched": 0, "dropped": 0, "requests": []},
    "setViewport": {"viewport": None, "measured": {"width": 1280, "height": 800, "dpr": 1, "touch": False}},
    "tabHandle": {"tab_id": 1, "name": "ex", "how": "bound", "url": "https://example.com/", "title": "Example", "group": None,
                  "ready": "complete"},
    "resolveTab": {"tabId": 1, "how": "bound"},
    "download": {"status": 200, "mime": "text/plain", "url": "https://example.com/a.txt", "disposition": None, "bytes": 5,
                 "b64": "aGVsbG8=", "mode": "page"},
    "setProfileName": {"ok": True, "name": None},
}


class ClockShim(types.SimpleNamespace):
    """The time module as BASE's ipc/capture/record use it, time()/monotonic()/sleep() on a FakeClock."""

    def __init__(self, clock: fakes.FakeClock) -> None:
        """Wrap clock."""
        super().__init__(time=clock.time, monotonic=clock.monotonic, sleep=clock.sleep)

    def __getattr__(self, name: str) -> Any:
        """Everything else (strftime, localtime...) from the real time module."""
        return getattr(time, name)


class FakeGh:
    """analysis.py's `subprocess`: `gh pr view <url> --json state -q .state` answers the case's state for the PR (none: unknown)."""

    SubprocessError = subprocess.SubprocessError
    TimeoutExpired = subprocess.TimeoutExpired

    def __init__(self, states: dict[str, str]) -> None:
        """The PR states the case scripted, by 'owner/repo/pull/N'."""
        self.states = states
        self.calls: list[list[str]] = []
        # prefetch_pr_statuses asks from a thread pool
        self.lock = threading.Lock()

    def run(self, argv: list[str], **_: Any) -> subprocess.CompletedProcess[str]:
        """One gh call, noted; its stdout as gh prints it (the state upper-case, a newline)."""
        with self.lock:
            self.calls.append(list(argv))
        slug = argv[3].removeprefix("https://github.com/") if argv[:3] == ["gh", "pr", "view"] and len(argv) > 3 else ""
        state = self.states.get(slug, "")
        return subprocess.CompletedProcess(argv, 0, stdout=f"{state.upper()}\n" if state else "", stderr="")


class Scripted:
    """The extension's socket, scripted per action (FIFO, the last reply repeating); notes the port- and wire-level calls."""

    def __init__(self, case: dict[str, Any], clock: fakes.FakeClock) -> None:
        """Queue the case's wire script, else its port replies."""
        self.clock = clock
        self.queues: dict[str, list[Any]] = {}
        for r in case.get("wire") or case.get("replies") or []:
            self.queues.setdefault(r["action"], []).append(r["reply"])
        self.port: list[dict[str, Any]] = []
        self.wire: list[dict[str, Any]] = []
        self.fallback_used: list[str] = []

    def _next(self, action: str) -> Any:
        """The next scripted reply for action (or its fallback)."""
        queue = self.queues.get(action)
        if queue:
            return copy.deepcopy(queue.pop(0) if len(queue) > 1 else queue[0])
        self.fallback_used.append(action)
        return copy.deepcopy(FALLBACK.get(action, {"ok": True}))

    def send_to_entry(self, entry: dict[str, Any], action: str, payload: dict[str, Any], timeout: float = ipc.DEFAULT_TIMEOUT_S,
                      transfer: float | None = None) -> Any:
        """ipc.send_to_entry: BASE's refusal of a request over 1 MiB, else the next reply (a timeout reply takes its whole wait)."""
        refused = self._too_large(action, payload, timeout)
        reply = refused if refused is not None else self._next(action)
        if reply == {"error": ipc.TIMEOUT_ERROR}:
            self.clock.advance(timeout)
        self.wire.append({"action": action, "payload": copy.deepcopy(payload), "wait_s": timeout, "transfer_s": transfer,
                          "reply": copy.deepcopy(reply)})
        return reply

    @staticmethod
    def _too_large(action: str, payload: dict[str, Any], timeout: float) -> Any:
        """BASE's own size check (ipc._send_to_socket, before it connects): its refusal, or None to go on."""
        try:
            return ipc._send_to_socket(os.path.join(RUN_DIR, "no-host.sock"), action, payload, timeout)
        except OSError:
            # Under the cap, it tried to connect: nothing listens there, the script answers instead
            return None

    def direct(self, entry: dict[str, Any], action: str, payload: dict[str, Any], timeout: float = ipc.DEFAULT_TIMEOUT_S) -> Any:
        """tools.profiles.send_to_entry (search_all_tabs asks each profile itself): a port-level call too."""
        reply = self.send_to_entry(entry, action, payload, timeout)
        self.port.append({"action": action, "payload": copy.deepcopy(payload), "wait_s": timeout, "reply": copy.deepcopy(reply),
                          "profile": ipc.profile_key(entry)})
        return reply

    def send_extension_command(self, action: str, payload: dict[str, Any], timeout: float = ipc.DEFAULT_TIMEOUT_S,
                               profile: str | None = None) -> Any:
        """BASE's own send_extension_command (profiles, load wait, cap, recovery), noting the call and what it answered."""
        wait = min(timeout + (ipc.LOAD_WAIT_S if action in ipc.IN_PAGE_ACTIONS else 0), ipc.MAX_TIMEOUT_S)
        sent = copy.deepcopy(payload)
        reply = REAL_SEND(action, payload, timeout=timeout, profile=profile)
        self.port.append({"action": action, "payload": sent, "wait_s": wait, "reply": copy.deepcopy(reply), "profile": profile})
        return reply


def _paths(value: Any) -> list[str]:
    """Absolute path strings anywhere in value."""
    if isinstance(value, str):
        return [value] if value.startswith("/") and "\n" not in value and len(value) < 1024 else []
    if isinstance(value, list):
        return [p for v in value for p in _paths(v)]
    if isinstance(value, dict):
        return [p for v in value.values() for p in _paths(v)]
    return []


def _reset(tmp: str) -> None:
    """Every case starts from nothing: empty run and scratch dirs, no recordings, no cached PR states."""
    tools.record._discard_all()
    tools.record.RECORDINGS.clear()
    analysis._pr_state_cache.clear()
    golden.clear_dir(RUN_DIR)
    golden.clear_dir(tmp)


def _write_registry(profiles: list[dict[str, Any]], dirs: dict[str, str]) -> None:
    """The case's connected profiles as host.py writes the registry."""
    entries = {f"{p.get('browser')}-{p.get('profile')}": golden.substitute(p, dirs) for p in profiles}
    with open(os.path.join(RUN_DIR, "tab-manager-registry.json"), "w", encoding="utf-8") as f:
        json.dump(entries, f)


def run_case(case: dict[str, Any], tmp: str) -> dict[str, Any]:
    """One case on BASE: {content, is_error, calls, served, wire, files, fallback_used}, normalized to placeholders."""
    _reset(tmp)
    dirs = golden.dirs_map(RUN_DIR, tmp)
    clock = fakes.FakeClock(**case.get("clock", {}))
    shim = ClockShim(clock)
    ipc.time = shim  # type: ignore[assignment]
    tools.capture.time = shim  # type: ignore[assignment]
    tools.record.time = shim  # type: ignore[assignment]
    _write_registry(case.get("profiles", []), dirs)
    golden.materialize(case.get("files", {}), dirs)
    gh = FakeGh(case.get("gh", {}))
    analysis.subprocess = gh  # type: ignore[assignment]
    wire = Scripted(case, clock)
    ipc.send_to_entry = wire.send_to_entry
    ipc.send_extension_command = wire.send_extension_command
    tools.profiles.send_to_entry = wire.direct
    args = golden.substitute(case["args"], dirs)
    watched = sorted({p for p in _paths(args) if p.startswith(tmp)} | {golden.substitute(p, dirs) for p in case.get("files", {})})
    result = asyncio.run(server._on_call_tool(None, types.SimpleNamespace(name=case["tool"], arguments=copy.deepcopy(args))))
    out = {
        "content": golden.content_json(result.content), "is_error": bool(result.is_error),
        "calls": [[c["action"], c["payload"], c["wait_s"]] for c in wire.port],
        "profiles_called": [c["profile"] for c in wire.port], "gh_calls": sorted(gh.calls),
        "served": [{"action": c["action"], "reply": c["reply"]} for c in wire.port],
        "wire": wire.wire, "fallback_used": wire.fallback_used,
        "files": {p: golden.snapshot(p, dirs, hashed=True) for p in watched if p.startswith(tmp)},
    }
    return golden.normalize(out, dirs)


def main(argv: list[str]) -> int:
    """Run every case in argv[0] and write their results to argv[1]."""
    with open(argv[0], encoding="utf-8") as f:
        cases = json.load(f)
    tmp = os.path.join(os.environ.get("TMPDIR", "/tmp"), "golden-case")
    os.makedirs(tmp, exist_ok=True)
    results = []
    for case in cases:
        try:
            results.append(run_case(case, tmp))
        except Exception as e:  # one broken case must not lose the others' results
            results.append({"crashed": f"{type(e).__name__}: {e}"})
    with open(argv[1], "w", encoding="utf-8") as f:
        json.dump(results, f)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
