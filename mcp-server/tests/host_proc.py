"""The one way tests and by-hand probes start a native host: never on the live run dir, never on the real browsers' folders."""

# Without TAB_MANAGER_DIR a host uses the live run dir, beside the owner's connected browsers. By hand:
#   python3 mcp-server/tests/host_proc.py <host.py or run-host.sh> [args]     (a temp run dir, removed after)
# Python 3.9-safe, stdlib only
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from typing import Any, Optional, Sequence

RUN_VAR, BROWSERS_VAR = "TAB_MANAGER_DIR", "BROWSER_MANAGE_USER_DATA_DIRS"
# Every place browser_manage/shared/runtime.py runtime_dir() falls back to, written here on its own
LIVE_DIRS = ("~/Library/Application Support/tab-manager", "~/.local/state/tab-manager", "$XDG_RUNTIME_DIR/tab-manager")


def host_env(run: str, browsers: Optional[str] = None, **more: str) -> dict[str, str]:
    """The environment for a host on run dir `run`; browsers: the user data dir it may read (default: a missing one)."""
    if not run or os.path.realpath(run) in {os.path.realpath(os.path.expanduser(os.path.expandvars(d))) for d in LIVE_DIRS}:
        raise ValueError(f"a test host needs a scratch run dir, not {run!r}")
    return {**os.environ, **more, RUN_VAR: run, BROWSERS_VAR: browsers or os.path.join(run, "no-browser")}


def start_host(argv: Sequence[str], run: str, browsers: Optional[str] = None, **popen: Any) -> subprocess.Popen[bytes]:
    """Popen argv (a host, or a launcher of one) with host_env."""
    return subprocess.Popen(list(argv), env=host_env(run, browsers), **popen)


def main() -> int:
    """Run the host given on the command line in a temp run dir."""
    if len(sys.argv) < 2:
        sys.exit("usage: host_proc.py <host.py or run-host.sh> [args]")
    with tempfile.TemporaryDirectory(prefix="hp") as run:
        return start_host(sys.argv[1:], run).wait()


if __name__ == "__main__":
    sys.exit(main())
