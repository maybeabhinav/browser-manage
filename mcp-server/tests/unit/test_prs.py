"""analysis/prs.py: a PR tab's state through gh (the argv), cached per PR (final states for good, open for the TTL, unknown never). Run: cd mcp-server && uv run python3 tests/unit/test_prs.py"""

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

from browser_manage.analysis.prs import PR_STATE_TTL_S, PrStatus  # noqa: E402

PR = "https://github.com/o/r/pull/"
# What gh prints per PR number (upper-case, as gh does); nothing for an unknown PR
STATES = {"1": "MERGED\n", "2": "OPEN\n", "3": "CLOSED\n"}


def argv(n: str) -> list[str]:
    """The gh command that asks PR n's state."""
    return ["gh", "pr", "view", PR + n, "--json", "state", "-q", ".state"]


class FakeGh:
    """A runner answering `gh pr view <url> ...` from STATES, logging each argv (prefetch calls it from threads)."""

    def __init__(self, error: Exception | None = None) -> None:
        """error: raised on every call instead of answering (gh missing, or timing out)."""
        self.calls: list[list[str]] = []
        self.error = error
        self._lock = threading.Lock()

    def __call__(self, args: list[str]) -> str:
        """gh's stdout for args."""
        with self._lock:
            self.calls.append(args)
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
    """merged/closed are cached for good, open for the TTL; an unknown answer isn't cached; a non-PR URL never calls gh."""
    gh, clock = FakeGh(), fakes.FakeClock()
    prs = PrStatus(runner=gh, clock=clock)
    assert [prs.check(PR + n) for n in ("1", "2", "3", "9")] == ["merged", "open", "closed", "unknown"]
    # Another page of the same PR is the same PR
    assert [prs.check(PR + n + "/files") for n in ("1", "2", "3")] == ["merged", "open", "closed"] and len(gh.calls) == 4, gh.calls
    assert prs.check(PR + "9") == "unknown" and prs.check("https://github.com/o/r/issues/1") == "unknown"
    assert len(gh.calls) == 5 and gh.calls[-1] == argv("9"), gh.calls
    # An open PR is asked again once its answer is as old as the TTL; merged and closed never are
    clock.advance(PR_STATE_TTL_S - 1)
    assert [prs.check(PR + n) for n in ("1", "2", "3")] == ["merged", "open", "closed"] and len(gh.calls) == 5, gh.calls
    clock.advance(2)
    assert [prs.check(PR + n) for n in ("1", "2", "3")] == ["merged", "open", "closed"] and gh.calls[5:] == [argv("2")], gh.calls
    print("PASS cache: merged/closed for good, open re-asked after the TTL, unknown not kept, no gh call for a non-PR URL")


def check_prefetch_once_per_pr() -> None:
    """Prefetch: one gh call per distinct PR, however many tabs show it; a non-PR URL calls nothing."""
    gh = FakeGh()
    prs = PrStatus(runner=gh, clock=fakes.FakeClock())
    prs.prefetch([PR + "1", PR + "1#discussion", PR + "2/files", "https://example.com/"])
    assert sorted(gh.calls) == [argv("1"), argv("2")], gh.calls
    assert prs.check(PR + "1") == "merged" and prs.check(PR + "2") == "open" and len(gh.calls) == 2, gh.calls
    print("PASS prefetch: one gh call per PR (de-duplicated), answers cached")


def check_gh_missing_or_timing_out() -> None:
    """gh missing (OSError) or timing out: unknown, nothing cached (the next check asks again); also the real runner without gh."""
    for error in (FileNotFoundError(2, "No such file or directory", "gh"), subprocess.TimeoutExpired(argv("1"), 10)):
        gh = FakeGh(error)
        prs = PrStatus(runner=gh, clock=fakes.FakeClock())
        assert prs.check(PR + "1") == "unknown" and prs.check(PR + "1") == "unknown", error
        assert gh.calls == [argv("1"), argv("1")], (error, gh.calls)
    # The real runner (subprocess, no shell) with no gh on PATH, then with kit's fake gh back first on it
    kit.gh_states({"o/r/pull/1": "merged"})
    prs, path = PrStatus(clock=fakes.FakeClock()), os.environ["PATH"]
    os.environ["PATH"] = tempfile.mkdtemp(prefix="e")
    try:
        assert prs.check(PR + "1") == "unknown"
    finally:
        os.environ["PATH"] = path
    assert prs.check(PR + "1") == "merged" and kit.gh_calls() == [argv("1")], kit.gh_calls()
    print("PASS gh missing or timing out: unknown, not cached (also the real runner with no gh on PATH)")


def main() -> None:
    """Run every check."""
    kit.checks(check_states_and_argv, check_cache, check_prefetch_once_per_pr, check_gh_missing_or_timing_out)


if __name__ == "__main__":
    main()
