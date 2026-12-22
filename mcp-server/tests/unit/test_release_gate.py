"""[R7-T-4] scripts/check_release.py: the release's provenance gate (the tagged commit is main's and CI passed on it). Run: cd mcp-server && uv run python3 tests/unit/test_release_gate.py"""

# release.yml publishes only a commit of main that a CI run passed (every CI job, Linux and macOS): the gate reads git and
# gh through an injected runner here, waits for a run still going, and fails closed when git or gh can't tell
import contextlib
import io
import json
import os
import re
import sys
import traceback
from collections.abc import Sequence
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import check_release  # noqa: E402

SHA = "0123456789abcdef0123456789abcdef01234567"
RELEASE_YML = os.path.join(ROOT, ".github", "workflows", "release.yml")
CI_YML = os.path.join(ROOT, ".github", "workflows", "ci.yml")
# CI's report-only jobs (not required checks): their failure must not fail the run the gate reads
REPORT_ONLY = ("page-coverage",)


class Fake:
    """A runner answering git and gh from scripted results, one gh answer per call; records the calls."""

    def __init__(self, git_rc: int = 0, gh: Sequence[Any] = ()) -> None:
        """git's exit status for merge-base, and gh's answers in order (a list of runs, or (rc, raw stdout))."""
        self.git_rc, self.gh, self.calls = git_rc, list(gh), []

    def __call__(self, argv: Sequence[str]) -> tuple[int, str]:
        """The scripted answer to one command."""
        self.calls.append(list(argv))
        if argv[0] == "git":
            return self.git_rc, ""
        answer = self.gh.pop(0) if len(self.gh) > 1 else self.gh[0]
        return answer if isinstance(answer, tuple) else (0, json.dumps(answer))


def quiet(fn, *args, **kw):
    """fn's result, its ::error:: lines kept quiet."""
    with contextlib.redirect_stdout(io.StringIO()):
        return fn(*args, **kw)


def ci(fake: Fake, wait_s: float = check_release.CI_WAIT_S) -> tuple[int, list[float]]:
    """ci_passed's exit status on the fake and the sleeps it took."""
    slept: list[float] = []
    return quiet(check_release.ci_passed, SHA, fake, slept.append, wait_s), slept


def runs(*states: tuple[str, ...]) -> list[dict[str, Any]]:
    """gh run list's JSON for runs of (status, conclusion[, event]); push when no event is given."""
    return [{"databaseId": i, "status": s[0], "conclusion": s[1], "event": s[2] if len(s) > 2 else "push"}
            for i, s in enumerate(states, 1)]


def check_on_main() -> None:
    """[R7-T-4] a commit of main passes, one off main fails, and git unable to tell (no main fetched) fails closed."""
    fake = Fake(git_rc=0)
    assert quiet(check_release.on_main, SHA, fake) == 0
    assert fake.calls == [["git", "merge-base", "--is-ancestor", SHA, "origin/main"]], fake.calls
    assert quiet(check_release.on_main, SHA, Fake(git_rc=1)) == 1
    assert quiet(check_release.on_main, SHA, Fake(git_rc=128)) == 2
    print("PASS [R7-T-4] on main: a commit of origin/main passes, one off it fails (1), git unable to tell fails closed (2)")


def check_ci_verdicts() -> None:
    """[R7-T-4] a successful run of the commit passes; failed or cancelled runs fail; gh's own failure fails closed."""
    fake = Fake(gh=[runs(("completed", "failure"), ("completed", "success"))])
    assert ci(fake) == (0, [])
    assert fake.calls[0][:3] == ["gh", "run", "list"] and SHA in fake.calls[0] and "ci.yml" in fake.calls[0], fake.calls
    assert ci(Fake(gh=[runs(("completed", "failure"), ("completed", "cancelled"))])) == (1, [])
    assert ci(Fake(gh=[(1, "")])) == (2, [])
    assert ci(Fake(gh=[(0, "not json")])) == (2, [])
    assert ci(Fake(gh=[(0, '{"runs": []}')])) == (2, [])
    print("PASS [R7-T-4] CI: a successful run passes; failed or cancelled runs fail (1); gh failing or answering "
          "something else fails closed (2)")


def check_ci_own_tree_only() -> None:
    """[R7-T-4] only a run of the commit's own tree counts (push, schedule, dispatch): a green pull_request run tests the merge ref."""
    pr_ok = ("completed", "success", "pull_request")
    assert ci(Fake(gh=[runs(pr_ok, ("completed", "failure"))])) == (1, []), "a green PR run passed a commit whose push run failed"
    assert ci(Fake(gh=[runs(("completed", "success", "pull_request_target"), ("completed", "failure"))]))[0] == 1
    going, done = runs(pr_ok, ("in_progress", "")), runs(pr_ok, ("completed", "success"))
    assert ci(Fake(gh=[going, done])) == (0, [check_release.POLL_S]), "a push run still going wasn't waited for"
    status, slept = ci(Fake(gh=[going]), wait_s=2 * check_release.POLL_S)
    assert status == 1 and slept == [check_release.POLL_S] * 2, (status, slept)
    for event in ("schedule", "workflow_dispatch"):
        assert ci(Fake(gh=[runs(("completed", "success", event))])) == (0, []), event
    print("PASS [R7-T-4] CI: only push, schedule and dispatch runs of the commit count; a green pull_request run never does")


def check_ci_waits() -> None:
    """[R7-T-4] a run still going is waited for until it ends (pass or fail), and no longer than the wait allows."""
    going, done = runs(("in_progress", "")), runs(("completed", "success"))
    assert ci(Fake(gh=[going, going, done])) == (0, [check_release.POLL_S] * 2)
    assert ci(Fake(gh=[going, runs(("completed", "failure"))])) == (1, [check_release.POLL_S])
    status, slept = ci(Fake(gh=[going]), wait_s=3 * check_release.POLL_S)
    assert status == 1 and slept == [check_release.POLL_S] * 3, (status, slept)
    print("PASS [R7-T-4] CI: a run still going is polled until it ends, never past the wait (then it fails)")


def check_ci_waits_for_a_run() -> None:
    """[R7-T-4] a commit with no run of its own yet (the tag pushed with main) is waited for, a bounded time, then fails."""
    done, pr_only = runs(("completed", "success")), runs(("completed", "success", "pull_request"))
    assert ci(Fake(gh=[[], done])) == (0, [check_release.POLL_S]), "no grace for a push run still to appear"
    assert ci(Fake(gh=[[], runs(("queued", "")), done])) == (0, [check_release.POLL_S] * 2)
    polls = int(check_release.APPEAR_S // check_release.POLL_S)
    for none_yet in ([], pr_only):
        status, slept = ci(Fake(gh=[none_yet]))
        assert status == 1 and slept == [check_release.POLL_S] * polls, (none_yet, status, len(slept))
    print(f"PASS [R7-T-4] CI: a run of the commit still to appear is waited for, up to {check_release.APPEAR_S:g} s, then it fails")


def jobs(text: str) -> dict[str, str]:
    """A workflow's jobs: name -> the job's lines (the YAML under `jobs:` split at two-space keys; no YAML library here)."""
    body = text.split("\njobs:\n", 1)[1]
    parts = re.split(r"^  ([A-Za-z0-9_-]+):\s*$", body, flags=re.M)
    return dict(zip(parts[1::2], parts[2::2], strict=True))


def needs(job: str) -> set[str]:
    """The jobs a job's `needs:` names (one name, or a [flow list])."""
    m = re.search(r"^    needs:\s*\[?([^\]\n]*)\]?\s*$", job, flags=re.M)
    return {n.strip() for n in m[1].split(",") if n.strip()} if m else set()


# The checks job's gates, each a whole line of release.yml: the golden sign-off, every suite, every mutant, the zip's smoke
CHECKS_STEPS = ("CHANGES: mcp-server/tests/golden/CHANGES.md", 'run: python3 scripts/check_signoff.py "$CHANGES"',
                "run: scripts/test.sh all", "run: python3 scripts/mutate.py",
                'EXT_DIR="$RUNNER_TEMP/unzipped/extension" scripts/test.sh smoke')


def wiring_problems(text: str) -> list[str]:
    """What is missing from release.yml's wiring of the gate: publish after all three jobs, each running its check."""
    js = jobs(text)
    out = [f"no {j} job" for j in ("provenance", "checks", "capture-macos", "publish") if j not in js]
    out += [f"publish doesn't need {j}" for j in ("provenance", "checks", "capture-macos") if j not in needs(js.get("publish", ""))]
    for job, step in (("provenance", 'scripts/check_release.py on-main "$GITHUB_SHA"'), ("provenance", 'scripts/check_release.py ci "$GITHUB_SHA"'),
                      ("capture-macos", "ONLY_TESTS: capture.test.mjs"), ("capture-macos", "run: scripts/test.sh chrome")):
        if step not in js.get(job, ""):
            out.append(f"{job} doesn't run `{step}`")
    # Whole lines: `mutate.py --check` runs no mutant, and `|| true` would swallow a failure
    lines = {line.strip() for line in js.get("checks", "").splitlines()}
    out += [f"checks has no line `{step}`" for step in CHECKS_STEPS if step not in lines]
    # Either key can skip a gate or let it fail; no job or step of this workflow needs one
    out += [f"{name} has `{line.strip()}`" for name, body in js.items() for line in body.splitlines()
            if re.match(r"(?:- )?(?:if|continue-on-error):", line.strip())]
    return out


def check_release_wiring() -> None:
    """[R7-T-4] release.yml publishes only after provenance, checks and capture-macos, and those run the gate and capture.test."""
    with open(RELEASE_YML, encoding="utf-8") as f:
        text = f.read()
    assert not wiring_problems(text), wiring_problems(text)
    assert wiring_problems(text.replace("needs: [provenance, checks, capture-macos]", "needs: [checks, capture-macos]"))
    assert wiring_problems(text.replace('check_release.py ci "$GITHUB_SHA"', 'check_release.py on-main "$GITHUB_SHA"'))
    print("PASS [R7-T-4] release.yml: publish needs provenance, checks and capture-macos; provenance runs on-main and ci; "
          "capture-macos runs capture.test")


def check_release_checks_steps() -> None:
    """[R8-RELEASE] the checks job signs off the goldens and runs every suite, every mutant and the zip's smoke, unweakened."""
    with open(RELEASE_YML, encoding="utf-8") as f:
        text = f.read()
    for step in CHECKS_STEPS:
        assert text.count(step + "\n") == 1, step
        for weaker in ("run: true", step + " --check", step + " || true"):
            assert wiring_problems(text.replace(step + "\n", weaker + "\n")), f"{step} -> {weaker}"
    # A gate switched off beside its own line: on the step (first or later key), on its job, or on publish
    for old, new in (("        run: scripts/test.sh all\n", "        if: false\n        run: scripts/test.sh all\n"),
                     ("        run: python3 scripts/mutate.py\n", "        continue-on-error: true\n        run: python3 scripts/mutate.py\n"),
                     ("      - name: Every golden change", "      - if: false\n        name: Every golden change"),
                     ("\n  checks:\n", "\n  checks:\n    continue-on-error: true\n"), ("\n  publish:\n", "\n  publish:\n    if: always()\n")):
        assert text.count(old) == 1 and wiring_problems(text.replace(old, new)), new
    print(f"PASS [R8-RELEASE] release.yml: the checks job's {len(CHECKS_STEPS)} gate lines are there, whole")


def check_report_only_jobs() -> None:
    """[R7-T-4] a report-only CI job (page-coverage) has continue-on-error, so its flake can't fail the run the gate reads."""
    with open(CI_YML, encoding="utf-8") as f:
        ci_jobs = jobs(f.read())
    for name in REPORT_ONLY:
        assert re.search(r"^    continue-on-error: true\s*$", ci_jobs[name], flags=re.M), f"{name} can fail the CI run a release needs"
    print(f"PASS [R7-T-4] ci.yml: the report-only jobs ({', '.join(REPORT_ONLY)}) can't fail the CI run the release gate reads")


def check_usage() -> None:
    """[R7-T-4] a wrong command line is a usage error (2), never a pass."""
    with contextlib.redirect_stderr(io.StringIO()):
        assert check_release.main(["check_release.py"]) == 2
        assert check_release.main(["check_release.py", "publish", SHA]) == 2
    print("PASS [R7-T-4] a wrong command line exits 2")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_on_main, check_ci_verdicts, check_ci_own_tree_only, check_ci_waits, check_ci_waits_for_a_run, check_release_wiring,
                  check_release_checks_steps, check_report_only_jobs, check_usage):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
