#!/usr/bin/env python3
"""Refuse a release whose tagged commit is not on main, or has no successful CI run (release.yml's provenance job)."""

# Usage: python3 scripts/check_release.py on-main <sha>   the commit is main's (reachable from origin/main)
#        python3 scripts/check_release.py ci <sha>        a CI run (.github/workflows/ci.yml) of that commit's own tree
#                                                         succeeded; one still going is waited for, up to CI_WAIT_S,
#                                                         and one not there yet up to APPEAR_S
# Exit 0 when the commit passes, 1 when it doesn't, 2 when git or gh can't tell (fail closed: release.yml publishes only
# on 0). gh reads GH_TOKEN and GH_REPO from the environment (the job's read-only token, `actions: read`).
import json
import subprocess
import sys
import time
from collections.abc import Callable, Sequence

BRANCH = "origin/main"
WORKFLOW = "ci.yml"
# How long a CI run still in progress on the commit is waited for (a tag pushed right after the merge), and how often
# its state is read
CI_WAIT_S = 3600
POLL_S = 60
# How long a run of the commit that isn't listed yet is waited for: a tag pushed together with main (`git push origin
# main v1.2.3`) can ask before GitHub has created main's push run. A commit CI never runs on (inside a rebase-merge)
# fails after this, not after CI_WAIT_S
APPEAR_S = 600
# A commit's CI runs read at once (a push run, re-runs keep their id; the weekly run may share the commit)
RUN_LIMIT = 20
# The runs that test the commit's own tree with its own ci.yml. A pull_request run lists the PR head's SHA but tests
# refs/pull/N/merge (the head merged into its base, with the PR's ci.yml), so a green one says nothing of the commit
OWN_TREE_EVENTS = ("push", "schedule", "workflow_dispatch")

# (argv) -> (exit status, stdout)
Runner = Callable[[Sequence[str]], tuple[int, str]]


def run(argv: Sequence[str]) -> tuple[int, str]:
    """A command's exit status and stdout; its stderr goes to the job's log."""
    p = subprocess.run(list(argv), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True, check=False)
    return p.returncode, p.stdout


def on_main(sha: str, runner: Runner = run) -> int:
    """0 when sha is reachable from origin/main, 1 when it isn't, 2 when git can't tell (no such commit or branch)."""
    rc, _ = runner(["git", "merge-base", "--is-ancestor", sha, BRANCH])
    if rc == 0:
        return 0
    if rc == 1:
        print(f"::error::{sha} is not on {BRANCH}: tag a commit of main (docs/releasing.md)")
        return 1
    print(f"::error::git can't tell whether {sha} is on {BRANCH} (exit {rc}): is main fetched (fetch-depth: 0)?")
    return 2


def verdict(runs: list[dict[str, object]]) -> str:
    """A commit's CI state from its own-tree runs: "ok", "wait" while one is going, "none" yet, else "fail"."""
    runs = [r for r in runs if r.get("event") in OWN_TREE_EVENTS]
    if not runs:
        return "none"
    if any(r.get("conclusion") == "success" for r in runs):
        return "ok"
    if any(r.get("status") != "completed" for r in runs):
        return "wait"
    return "fail"


def ci_runs(sha: str, runner: Runner = run) -> list[dict[str, object]] | None:
    """The CI runs of a commit as gh lists them, or None when gh fails or answers something else."""
    rc, out = runner(["gh", "run", "list", "--workflow", WORKFLOW, "--commit", sha, "--limit", str(RUN_LIMIT),
                      "--json", "databaseId,status,conclusion,event"])
    try:
        runs = json.loads(out) if rc == 0 else None
    except ValueError:
        runs = None
    if not isinstance(runs, list) or not all(isinstance(r, dict) for r in runs):
        print(f"::error::gh run list failed (exit {rc}), so the CI runs of {sha} are unchecked")
        return None
    return runs


def ci_passed(sha: str, runner: Runner = run, sleep: Callable[[float], None] = time.sleep,
              wait_s: float = CI_WAIT_S) -> int:
    """0 once a CI run of sha succeeded; 1 when none did (none still going) or a wait ran out; 2 when gh fails."""
    waited = 0.0
    while True:
        runs = ci_runs(sha, runner)
        if runs is None:
            return 2
        state = verdict(runs)
        if state == "ok":
            print(f"CI passed on {sha}")
            return 0
        if state == "fail" or waited >= wait_s or (state == "none" and waited >= APPEAR_S):
            why = {"wait": "still running", "none": "no push, weekly or dispatched run"}.get(state, "none successful")
            print(f"::error::no successful {WORKFLOW} run of {sha} ({why}): release a commit CI passed")
            return 1
        sleep(POLL_S)
        waited += POLL_S


def main(argv: list[str]) -> int:
    """Run the named check on the commit."""
    if len(argv) != 3 or argv[1] not in ("on-main", "ci"):
        print("usage: scripts/check_release.py on-main|ci <sha>", file=sys.stderr)
        return 2
    return on_main(argv[2]) if argv[1] == "on-main" else ci_passed(argv[2])


if __name__ == "__main__":
    sys.exit(main(sys.argv))
