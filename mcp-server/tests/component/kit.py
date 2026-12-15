"""Shared setup of the server's unit and component tests: paths, a private run dir, UTC, a fake gh, a ToolContext on FakeExtension."""

# Imported first by every WS5 test file (before browser_manage): it points TAB_MANAGER_DIR at a fresh private dir, sets
# TZ=UTC (record status and console times print local times) and puts a fake `gh` first on PATH, so no test ever reaches
# the live run dir, GitHub or the machine's zone. Tools get everything through ToolContext (architecture.md §2.3): no test patches a
# module of the server.
import contextlib
import io
import json
import os
import stat
import sys
import tempfile
import time
import traceback
from collections.abc import Iterator
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
TESTS = os.path.dirname(HERE)
SERVER = os.path.dirname(TESTS)
ROOT = os.path.dirname(SERVER)
PACKAGE = os.path.join(SERVER, "browser_manage")

if "Application Support/tab-manager" in os.environ.get("TAB_MANAGER_DIR", ""):
    sys.exit("kit: TAB_MANAGER_DIR names the live run dir; point it at a scratch dir")
# Short names: a socket path under the run dir must stay under AF_UNIX's 104 bytes
RUN = tempfile.mkdtemp(prefix="r")
os.chmod(RUN, 0o700)
os.environ["TAB_MANAGER_DIR"] = RUN
os.environ["TZ"] = "UTC"
time.tzset()
sys.path[:0] = [SERVER, TESTS, os.path.join(TESTS, "golden")]

# `gh pr view <url> --json state -q .state`: logs its argv (one tab-separated line per run) and prints the state a test
# put in $FAKE_GH_DIR/state_<owner>_<repo>_pull_<n> (upper-case, as gh prints it), nothing for an unknown PR
GH_DIR = tempfile.mkdtemp(prefix="gh")
GH_SCRIPT = """#!/bin/sh
d="${FAKE_GH_DIR:?}"
line=$(for a in "$@"; do printf '%s\\t' "$a"; done)
printf '%s\\n' "$line" >> "$d/calls"
if [ "$1 $2" = "pr view" ]; then
  slug=$(printf '%s' "${3#https://github.com/}" | tr '/' '_')
  if [ -f "$d/state_$slug" ]; then cat "$d/state_$slug"; fi
fi
exit 0
"""
with open(os.path.join(GH_DIR, "gh"), "w", encoding="utf-8") as _f:
    _f.write(GH_SCRIPT)
os.chmod(os.path.join(GH_DIR, "gh"), stat.S_IRWXU)
os.environ["FAKE_GH_DIR"] = GH_DIR
os.environ["PATH"] = GH_DIR + os.pathsep + os.environ.get("PATH", "")

import fakes  # noqa: E402
import golden  # noqa: E402

import browser_manage.app  # noqa: E402,F401  (wires every tool module: the registry is complete)
from browser_manage.core.results import Failed  # noqa: E402
from browser_manage.files.store import RunDirFiles  # noqa: E402
from browser_manage.tools.context import ToolContext  # noqa: E402
from browser_manage.tools.pipeline import run_tool  # noqa: E402
from browser_manage.tools.registry import REGISTRY  # noqa: E402

CLOCK_TIME = fakes.CLOCK_TIME


def gh_states(states: dict[str, str]) -> None:
    """What the fake gh answers from now on: {'owner/repo/pull/N': state}; its call log emptied."""
    for name in os.listdir(GH_DIR):
        if name.startswith("state_") or name == "calls":
            os.unlink(os.path.join(GH_DIR, name))
    for slug, state in states.items():
        with open(os.path.join(GH_DIR, "state_" + slug.replace("/", "_")), "w", encoding="utf-8") as f:
            f.write(f"{state.upper()}\n" if state else "")


def gh_calls() -> list[list[str]]:
    """The argv of every fake gh run since gh_states(), sorted."""
    try:
        with open(os.path.join(GH_DIR, "calls"), encoding="utf-8") as f:
            lines = f.read().splitlines()
    except FileNotFoundError:
        return []
    return sorted(["gh", *line.rstrip("\t").split("\t")] for line in lines)


def make_ctx(ext: Any, clock: fakes.FakeClock | None = None) -> Any:
    """A ToolContext on ext (FakeExtension), the clock (a fresh FakeClock by default) and this run dir's files."""
    clock = clock or fakes.FakeClock()
    return ToolContext(ext=ext, clock=clock, files=RunDirFiles(RUN, clock=clock))


def fake(*replies: tuple[Any, ...], profiles: list[dict[str, Any]] | None = None, clock: fakes.FakeClock | None = None) -> fakes.FakeExtension:
    """A FakeExtension with (action, reply, ...) tuples scripted (served in order, the last repeating) and one profile 'work' (or the given ones)."""
    work = {"browser": "edge", "profile": "00e13ed7", "name": "work", "sock": os.path.join(RUN, "s.sock"), "pid": 1, "last_seen": CLOCK_TIME}
    ext = fakes.FakeExtension([], profile_list=profiles if profiles is not None else [work], clock=clock)
    for action, *answers in replies:
        ext.script(action, *answers)
    return ext


def input_schema(name: str) -> dict[str, Any]:
    """A registered tool's input schema (what tools/list shows)."""
    schema: dict[str, Any] = REGISTRY[name].tool.input_schema
    return schema


def run(name: str, args: dict[str, Any], ext: Any, clock: fakes.FakeClock | None = None) -> tuple[list[Any], bool]:
    """One tool call through the pipeline: (its content as golden content: texts, image markers; whether it failed)."""
    out = run_tool(name, args, make_ctx(ext, clock))
    return golden.content_json(out), isinstance(out, Failed)


@contextlib.contextmanager
def stderr_text() -> Iterator[io.StringIO]:
    """What is written to sys.stderr meanwhile (the pipeline's tracebacks)."""
    buf = io.StringIO()
    with contextlib.redirect_stderr(buf):
        yield buf


def as_json(s: str) -> Any:
    """A content text parsed as JSON."""
    return json.loads(s)


def checks(*fns: Any) -> None:
    """Run every check; print each failure's traceback and fail at the end naming them (one broken check hides no other)."""
    failed = []
    for fn in fns:
        try:
            fn()
        except Exception:
            failed.append(fn.__name__)
            print(f"FAIL {fn.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"
    print("ALL PASS")
