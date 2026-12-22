#!/usr/bin/env python3
"""Refuse a change to a golden file that adds or changes no row of CHANGES.md (ci.yml's lint job, on pull requests)."""

# Usage: python3 scripts/check_golden_rows.py <base commit>
# The replays compare the code with the golden files as they are, so editing both together passes them; this asks for
# the row that tells the owner. A new golden file changes nothing an agent saw, so it needs none. Which row belongs to
# which golden is the reviewer's to judge. Exit 0 when fine, 1 when a row is missing, 2 when git can't tell
# Only the replay goldens (GOLDENS), not tools_list.golden.json: it holds the tools' descriptions, not their output, and
# an edit there is reviewed in README's tool table
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHANGES = "mcp-server/tests/golden/CHANGES.md"
GOLDENS = ("extension/test/golden", "mcp-server/tests/golden/tools")


def git(root: str, *args: str) -> str:
    """A git command's output in the checkout at root."""
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout


def main(argv: list[str], root: str = ROOT) -> int:
    """Check what changed since the tree forked from the base; print the goldens left without a row."""
    if len(argv) != 2:
        print("usage: check_golden_rows.py <base commit>", file=sys.stderr)
        return 2
    try:
        fork = git(root, "merge-base", argv[1], "HEAD").strip()
        # --no-renames: a moved golden is its old path deleted; filter a: not the added ones
        changed = git(root, "diff", "--name-only", "--no-renames", "--diff-filter=a", fork, "HEAD", "--", *GOLDENS)
        table = git(root, "diff", "-U0", "--no-renames", fork, "HEAD", "--", CHANGES)
    except (OSError, subprocess.CalledProcessError) as e:
        print(f"::error::git can't tell what changed since {argv[1]}: {getattr(e, 'stderr', '') or e}")
        return 2
    if not changed or any(line.startswith("+|") for line in table.splitlines()):
        return 0
    for path in changed.splitlines():
        print(f"::error file={path}::this golden changed, but no row of {CHANGES} was added or changed")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
