"""tests/host_proc.py: a host a test or probe starts never sees the live run dir or the real browsers' folders; stdlib only, runs on Python 3.9."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from unittest import mock

TESTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, TESTS)

import host_proc  # noqa: E402

SHOW = "import os; print(os.environ['TAB_MANAGER_DIR'] + '|' + os.environ['BROWSER_MANAGE_USER_DATA_DIRS'])"


def main() -> None:
    """The live dirs are refused, both variables always set, whatever the caller's environment says."""
    with tempfile.TemporaryDirectory() as tmp:
        live = os.path.join(tmp, "Library/Application Support/tab-manager")
        os.makedirs(live)
        os.symlink(live, os.path.join(tmp, "link"))
        with mock.patch.dict(os.environ, {"HOME": tmp, "XDG_RUNTIME_DIR": os.path.join(tmp, "xdg"), "TAB_MANAGER_DIR": live,
                                          "BROWSER_MANAGE_USER_DATA_DIRS": "/real"}):
            for bad in ("", live, live + "/", os.path.join(tmp, "link"), os.path.join(tmp, ".local/state/tab-manager"),
                        os.path.join(tmp, "xdg/tab-manager")):
                try:
                    host_proc.host_env(bad)
                except ValueError:
                    continue
                raise AssertionError(f"{bad!r} was taken as a scratch run dir")
            run = os.path.join(tmp, "run")
            env = host_proc.host_env(run)
            assert (env["TAB_MANAGER_DIR"], env["BROWSER_MANAGE_USER_DATA_DIRS"]) == (run, os.path.join(run, "no-browser")), env
            p = host_proc.start_host([sys.executable, "-c", SHOW], run, "/some/browser", stdout=subprocess.PIPE)
            assert p.communicate(timeout=30)[0].decode().strip() == f"{run}|/some/browser"
            out = subprocess.run([sys.executable, os.path.join(TESTS, "host_proc.py"), sys.executable, "-c", SHOW],
                                 capture_output=True, text=True, timeout=30).stdout.strip()
            used = out.split("|")[0]
            assert used and used != live and not os.path.exists(used), out
    print("PASS host_proc: a live run dir is refused; a host always gets a scratch run dir and no real browser's folder")


if __name__ == "__main__":
    main()
