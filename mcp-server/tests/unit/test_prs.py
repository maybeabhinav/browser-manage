"""analysis/prs.py: a PR tab's state through gh (the argv), cached per PR (final states for good, open for the TTL, unknown for a minute). Run: cd mcp-server && uv run python3 tests/unit/test_prs.py"""

# PrStatus with an injected runner (a fake gh answering by PR number, logging each argv) on a FakeClock; the real runner
# once with no gh on PATH. tests/component/test_tools.py checks the cleanup report's gh calls through the fake gh on PATH
import os
import subprocess
import sys
import tempfile
import threading

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

import fakes  # noqa: E402

from browser_manage.analysis.cleanup import categorize_tabs  # noqa: E402
from browser_manage.analysis.prs import GH_TIMEOUT_S, PR_STATE_TTL_S, PREFETCH_WORKERS, UNKNOWN_TTL_S, PrStatus  # noqa: E402

PR = "https://github.com/o/r/pull/"
# What gh prints per PR number (upper-case, as gh does); nothing for an unknown PR
STATES = {"1": "MERGED\n", "2": "OPEN\n", "3": "CLOSED\n"}


def argv(n: str) -> list[str]:
    """The gh command that asks PR n's state."""
    return ["gh", "pr", "view", PR + n, "--json", "state", "-q", ".state"]


class FakeGh:
    """A runner answering `gh pr view <url> ...` from STATES, logging each argv (prefetch calls it from threads)."""

    def __init__(self, error: Exception | None = None, clock: fakes.FakeClock | None = None, takes_s: float = 0) -> None:
        """error: raised on every call instead of answering (gh missing, or timing out); each call moves clock takes_s."""
        self.calls: list[list[str]] = []
        self.error = error
        self.clock, self.takes_s = clock, takes_s
        self._lock = threading.Lock()

    def __call__(self, args: list[str]) -> str:
        """gh's stdout for args."""
        with self._lock:
            self.calls.append(args)
            if self.clock:
                self.clock.advance(self.takes_s)
        if self.error:
            raise self.error
        return STATES.get(args[3].rsplit("/", 1)[-1], "")


def check_states_and_argv() -> None:
    """gh's state, lower-cased: merged, open, closed; unknown when gh prints nothing; one argv list per PR URL."""
    gh = FakeGh()
    prs = PrStatus(runner=gh, clock=fakes.FakeClock())
    assert [prs.check(PR + n) for n in ("1", "2", "3", "9")] == ["merged", "open", "closed", "unknown"]
    assert gh.calls == [argv(n) for n in ("1", "2", "3", "9")], gh.calls
    print("PASS PR status via gh: merged/open/closed/unknown, asked as `gh pr view <PR url> --json state -q .state`")


def check_cache() -> None:
    """merged/closed are cached for good, open for the TTL, unknown for UNKNOWN_TTL_S; a non-PR URL never calls gh."""
    gh, clock = FakeGh(), fakes.FakeClock()
    prs = PrStatus(runner=gh, clock=clock)
    assert [prs.check(PR + n) for n in ("1", "2", "3", "9")] == ["merged", "open", "closed", "unknown"]
    # Another page of the same PR is the same PR
    assert [prs.check(PR + n + "/files") for n in ("1", "2", "3", "9")] == ["merged", "open", "closed", "unknown"] and len(gh.calls) == 4, gh.calls
    assert prs.check("https://github.com/o/r/issues/1") == "unknown" and len(gh.calls) == 4, gh.calls
    # An unknown PR is asked again once its answer is as old as UNKNOWN_TTL_S, an open one after the TTL; merged and
    # closed never are
    clock.advance(UNKNOWN_TTL_S - 1)
    assert [prs.check(PR + n) for n in ("1", "2", "3", "9")] == ["merged", "open", "closed", "unknown"] and len(gh.calls) == 4, gh.calls
    clock.advance(2)
    assert prs.check(PR + "9") == "unknown" and gh.calls[4:] == [argv("9")], gh.calls
    clock.advance(PR_STATE_TTL_S - UNKNOWN_TTL_S - 2)
    assert [prs.check(PR + n) for n in ("1", "2", "3")] == ["merged", "open", "closed"] and len(gh.calls) == 5, gh.calls
    clock.advance(2)
    assert [prs.check(PR + n) for n in ("1", "2", "3")] == ["merged", "open", "closed"] and gh.calls[5:] == [argv("2")], gh.calls
    print("PASS cache: merged/closed for good, open re-asked after the TTL, unknown after UNKNOWN_TTL_S, no gh call for a non-PR URL")


def check_prefetch_once_per_pr() -> None:
    """Prefetch: one gh call per distinct PR, however many tabs show it; a non-PR URL calls nothing."""
    gh = FakeGh()
    prs = PrStatus(runner=gh, clock=fakes.FakeClock())
    prs.prefetch([PR + "1", PR + "1#discussion", PR + "2/files", "https://example.com/"])
    assert sorted(gh.calls) == [argv("1"), argv("2")], gh.calls
    assert prs.check(PR + "1") == "merged" and prs.check(PR + "2") == "open" and len(gh.calls) == 2, gh.calls
    print("PASS prefetch: one gh call per PR (de-duplicated), answers cached")


def check_gh_missing_or_timing_out() -> None:
    """gh missing (OSError) or timing out: unknown, kept UNKNOWN_TTL_S (then asked again); also the real runner without gh."""
    for error in (FileNotFoundError(2, "No such file or directory", "gh"), subprocess.TimeoutExpired(argv("1"), 10)):
        gh, clock = FakeGh(error), fakes.FakeClock()
        prs = PrStatus(runner=gh, clock=clock)
        assert prs.check(PR + "1") == "unknown" and prs.check(PR + "1") == "unknown", error
        assert gh.calls == [argv("1")], (error, gh.calls)
        clock.advance(UNKNOWN_TTL_S)
        assert prs.check(PR + "1") == "unknown" and gh.calls == [argv("1"), argv("1")], (error, gh.calls)
    # The real runner (subprocess, no shell) with no gh on PATH, then with kit's fake gh back first on it
    kit.gh_states({"o/r/pull/1": "merged"})
    clock = fakes.FakeClock()
    prs, path = PrStatus(clock=clock), os.environ["PATH"]
    os.environ["PATH"] = tempfile.mkdtemp(prefix="e")
    try:
        assert prs.check(PR + "1") == "unknown"
    finally:
        os.environ["PATH"] = path
    clock.advance(UNKNOWN_TTL_S)
    assert prs.check(PR + "1") == "merged" and kit.gh_calls() == [argv("1")], kit.gh_calls()
    print("PASS gh missing or timing out: unknown, kept for UNKNOWN_TTL_S only (also the real runner with no gh on PATH)")


def check_gh_never_reads_our_stdin() -> None:
    """[R6-PY-S3] gh runs with stdin from /dev/null: the server's own stdin (the MCP stream) never reaches it."""
    d = tempfile.mkdtemp(prefix="s")
    with open(os.path.join(d, "gh"), "w", encoding="utf-8") as f:
        f.write('#!/bin/sh\ncat > "$(dirname "$0")/stdin"\necho MERGED\n')
    os.chmod(os.path.join(d, "gh"), 0o700)
    r, w = os.pipe()
    os.write(w, b'{"jsonrpc":"2.0","id":7,"method":"tools/call"}\n')
    os.close(w)
    saved, path = os.dup(0), os.environ["PATH"]
    os.dup2(r, 0)
    os.environ["PATH"] = d + os.pathsep + path
    try:
        state = PrStatus(clock=fakes.FakeClock()).check(PR + "1")
    finally:
        os.dup2(saved, 0)
        os.close(saved)
        os.close(r)
        os.environ["PATH"] = path
    with open(os.path.join(d, "stdin"), "rb") as f:
        got = f.read()
    assert state == "merged" and got == b"", (state, got)
    print("PASS [R6-PY-S3] gh reads nothing of the server's stdin (/dev/null)")


def check_unknown_asked_once_per_report() -> None:
    """[R6-PY-C1] a cleanup with a gh that times out asks gh once per PR (its prefetch), not again tab by tab, also when the prefetch outlasts UNKNOWN_TTL_S."""
    for n in (30, 64):
        # Each gh call takes its whole timeout: 64 PRs, 8 at a time, keep the prefetch busy 80 s, past UNKNOWN_TTL_S
        clock = fakes.FakeClock()
        gh = FakeGh(subprocess.TimeoutExpired(argv("1"), GH_TIMEOUT_S), clock, GH_TIMEOUT_S / PREFETCH_WORKERS)
        tabs = [{"id": i, "url": PR + str(i), "groupId": -1} for i in range(1, n + 1)]
        cats = categorize_tabs(tabs, PrStatus(runner=gh, clock=clock))
        assert sorted(gh.calls) == sorted(argv(str(i)) for i in range(1, n + 1)), (n, len(gh.calls), gh.calls[:3])
        assert [t["pr_status"] for t in cats["open_prs"]] == ["unknown"] * n, cats["open_prs"][:2]
    assert n * GH_TIMEOUT_S / PREFETCH_WORKERS > UNKNOWN_TTL_S
    print("PASS [R6-PY-C1] 30 and 64 PR tabs, gh timing out: one gh call per PR (the prefetch, even one outlasting UNKNOWN_TTL_S), none again in the tab loop")


def main() -> None:
    """Run every check."""
    kit.checks(check_states_and_argv, check_cache, check_prefetch_once_per_pr, check_gh_missing_or_timing_out,
               check_unknown_asked_once_per_report, check_gh_never_reads_our_stdin)


if __name__ == "__main__":
    main()
