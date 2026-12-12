"""Phase A of the BASE golden recording: run one BASE test file with hooks that note every tool call it makes, and the replies its fakes gave."""

# Usage (from mcp-server, on BASE): python3 tests/golden/harvest_base.py tests/test_x.py out.json
# record_base.py runs this once per BASE test file, each in its own process (the tests patch module globals and read
# TAB_MANAGER_DIR at import). The hooks wrap, as each module is imported: tools.dispatch.dispatch, server._on_call_tool
# and tools.args.prepare (the outermost one starts a record), the transport functions the tests replace
# (ipc.send_extension_command, ipc.send_to_entry, tools.profiles.send_to_entry, tools.profiles.get_active_profiles) and
# analysis.check_pr_status, also each fake a test assigns to them later, so a record holds what the fakes answered.
# The test's own assertions don't matter here: a failing test still leaves the records it made.

import copy
import importlib.abc
import importlib.machinery
import json
import os
import runpy
import sys
import traceback
import types
from collections.abc import Callable
from typing import Any

# This script's own dir is sys.path[0] (it runs as a script), so the golden helpers beside it import directly
import golden

RECORDS: list[dict[str, Any]] = []
# The outermost tool call being recorded (a global, not thread-local: call_tool runs dispatch on a pool thread)
ACTIVE: list[dict[str, Any] | None] = [None]
TEST_FILE = ""
REAL: dict[str, Any] = {}
# (module, attribute) -> the wrapper factory for a function assigned there
WATCH: dict[tuple[str, str], Callable[[Any], Any]] = {}


def _copy(value: Any) -> Any:
    """A deep copy that never fails (an uncopyable value as its repr)."""
    try:
        return copy.deepcopy(value)
    except Exception:  # anything uncopyable is kept as text
        return repr(value)


def _source() -> str:
    """file:line of the innermost frame in the test file being run."""
    for frame in reversed(traceback.extract_stack()):
        if frame.filename == TEST_FILE:
            return f"{os.path.basename(TEST_FILE)}:{frame.lineno}"
    return os.path.basename(TEST_FILE)


def _paths(value: Any) -> list[str]:
    """Absolute path strings anywhere in value (~ expanded)."""
    if isinstance(value, str):
        v = os.path.expanduser(value) if value.startswith("~") else value
        return [v] if v.startswith("/") and "\n" not in v and len(v) < 1024 else []
    if isinstance(value, list):
        return [p for v in value for p in _paths(v)]
    if isinstance(value, dict):
        return [p for v in value.values() for p in _paths(v)]
    return []


def _start(kind: str, tool: Any, args: Any) -> dict[str, Any]:
    """A new record, its args' files snapshotted as they are before the call."""
    ipc = sys.modules.get("ipc")
    files = {p: golden.snapshot(p) for p in _paths(args)}
    return {"kind": kind, "tool": tool, "args": _copy(args), "source": _source(), "port": [], "profiles": None, "gh": {},
            "files": files, "run_dir": getattr(ipc, "BASE_DIR", None)}


def _finish(rec: dict[str, Any], out: Any = None, error: BaseException | None = None) -> None:
    """Close the record with the call's outcome."""
    if error is not None:
        rec["raised"] = f"{type(error).__name__}: {error}"
    elif out is not None:
        blocks = getattr(out, "content", out)
        rec["result"] = [getattr(b, "text", None) if getattr(b, "type", None) == "text" else "<image>" for b in blocks or []]
        rec["is_error"] = bool(getattr(out, "is_error", None)) or type(out).__name__ == "Failed"
    RECORDS.append(rec)


def _port(fn: Any, real: bool, kind: str) -> Any:
    """A transport function that notes each call (action, payload, timeout, profile, reply) in the active record."""
    def send(*a: Any, **k: Any) -> Any:
        if kind == "entry_port":
            entry, action, payload = a[0], a[1], (a[2] if len(a) > 2 else k.get("payload"))
            timeout, profile = (a[3] if len(a) > 3 else k.get("timeout", 10)), entry
        else:
            action, payload = a[0], (a[1] if len(a) > 1 else k.get("payload"))
            timeout, profile = (a[2] if len(a) > 2 else k.get("timeout")), (a[3] if len(a) > 3 else k.get("profile"))
        call = {"kind": kind, "action": action, "payload": _copy(payload), "timeout": timeout, "profile": _copy(profile), "real": real}
        rec = ACTIVE[0]
        try:
            reply = fn(*a, **k)
        except BaseException as e:
            call["raised"] = f"{type(e).__name__}: {e}"
            if rec is not None:
                rec["port"].append(call)
            raise
        call["reply"] = _copy(reply)
        if rec is not None:
            rec["port"].append(call)
        return reply
    send._bm_wrapped = True  # type: ignore[attr-defined]
    return send


def _profiles(fn: Any) -> Any:
    """get_active_profiles that notes what it answered."""
    def active(*a: Any, **k: Any) -> Any:
        out = fn(*a, **k)
        if ACTIVE[0] is not None:
            ACTIVE[0]["profiles"] = _copy(out)
        return out
    active._bm_wrapped = True  # type: ignore[attr-defined]
    return active


def _gh(fn: Any) -> Any:
    """check_pr_status that notes each PR's answer by slug."""
    def check(url: str) -> Any:
        state = fn(url)
        analysis = sys.modules.get("analysis")
        slug = analysis._pr_slug(url) if analysis else None
        if ACTIVE[0] is not None and slug:
            ACTIVE[0]["gh"][slug] = state
        return state
    check._bm_wrapped = True  # type: ignore[attr-defined]
    return check


def _outer_async(fn: Any, kind: str, name_of: Callable[..., Any], args_of: Callable[..., Any]) -> Any:
    """An async entry point (dispatch, _on_call_tool) that starts a record when it is the outermost call."""
    async def run(*a: Any, **k: Any) -> Any:
        if ACTIVE[0] is not None:
            return await fn(*a, **k)
        rec = ACTIVE[0] = _start(kind, name_of(*a, **k), args_of(*a, **k))
        try:
            out = await fn(*a, **k)
        except BaseException as e:
            ACTIVE[0] = None
            _finish(rec, error=e)
            raise
        ACTIVE[0] = None
        _finish(rec, out)
        return out
    run._bm_wrapped = True  # type: ignore[attr-defined]
    return run


def _prepare(fn: Any) -> Any:
    """prepare() called by a test itself (not inside a tool call): noted as a call to replay through the whole pipeline."""
    def prepare(name: Any, args: Any, *a: Any, **k: Any) -> Any:
        if ACTIVE[0] is None:
            _finish(_start("prepare", name, args))
        return fn(name, args, *a, **k)
    prepare._bm_wrapped = True  # type: ignore[attr-defined]
    return prepare


class _Watched(types.ModuleType):
    """A module whose watched attributes get wrapped whenever a test assigns them."""

    def __setattr__(self, name: str, value: Any) -> None:
        wrap = WATCH.get((self.__name__, name))
        if wrap and callable(value) and not getattr(value, "_bm_wrapped", False):
            value = wrap(value)
        super().__setattr__(name, value)


def _watch(module: types.ModuleType, attrs: dict[str, Callable[[Any], Any]]) -> None:
    """Wrap a module's attributes now and on every later assignment."""
    for attr, wrap in attrs.items():
        WATCH[(module.__name__, attr)] = wrap
        REAL[f"{module.__name__}.{attr}"] = getattr(module, attr)
    module.__class__ = _Watched
    for attr in attrs:
        setattr(module, attr, getattr(module, attr))


def _patch(name: str, module: types.ModuleType) -> None:
    """Install the hooks of one just-imported BASE module."""
    if name == "ipc":
        _watch(module, {"send_extension_command": lambda f: _port(f, f is REAL["ipc.send_extension_command"], "port"),
                        "send_to_entry": lambda f: _port(f, f is REAL["ipc.send_to_entry"], "entry_wire")})
    elif name == "tools.dispatch":
        _watch(module, {"dispatch": lambda f: _outer_async(f, "dispatch", lambda n, a: n, lambda n, a: a)})
    elif name == "tools.args":
        _watch(module, {"prepare": _prepare})
    elif name == "server":
        _watch(module, {"_on_call_tool": lambda f: _outer_async(f, "server", lambda c, p: p.name, lambda c, p: p.arguments)})
    elif name == "tools.profiles":
        ipc = sys.modules["ipc"]
        _watch(module, {"send_to_entry": lambda f: _port(f, f is ipc.send_to_entry or f is REAL["ipc.send_to_entry"], "entry_port"),
                        "get_active_profiles": _profiles})
    elif name == "analysis":
        _watch(module, {"check_pr_status": _gh})


class _Finder(importlib.abc.MetaPathFinder):
    """Runs _patch right after a watched module's own code ran."""

    NAMES = ("ipc", "tools.dispatch", "tools.args", "server", "tools.profiles", "analysis")

    def find_spec(self, name: str, path: Any, target: Any = None) -> Any:
        """The module's real spec, its loader wrapped."""
        if name not in self.NAMES:
            return None
        spec = importlib.machinery.PathFinder.find_spec(name, path)
        if spec is None or spec.loader is None:
            return None
        inner = spec.loader

        class Loader(importlib.abc.Loader):
            def create_module(self, s: Any) -> Any:
                return inner.create_module(s)

            def exec_module(self, module: types.ModuleType) -> None:
                inner.exec_module(module)
                _patch(name, module)

        spec.loader = Loader()
        return spec


def main(argv: list[str]) -> int:
    """Run the test file, then write its records (and the dirs it ran in) as JSON."""
    global TEST_FILE
    test, out = argv
    TEST_FILE = os.path.abspath(test)
    sys.meta_path.insert(0, _Finder())
    sys.argv = [TEST_FILE]
    status = "passed"
    try:
        runpy.run_path(TEST_FILE, run_name="__main__")
    except SystemExit as e:
        status = f"exit {e.code}"
    except BaseException:  # a failing BASE test still leaves the records it made
        status = "failed: " + traceback.format_exc().strip().splitlines()[-1]
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"test": os.path.basename(TEST_FILE), "status": status, "tmp": os.environ.get("TMPDIR", ""),
                   "home": os.path.expanduser("~"), "records": RECORDS}, f, default=repr)
    print(f"harvested {len(RECORDS)} tool calls from {os.path.basename(TEST_FILE)} ({status})", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
