"""[R6-TP-T5] scripts/mutate.py --only-touched: which curated mutants a change touches. Run: cd mcp-server && uv run python3 tests/unit/test_mutate.py"""

# The PR mutation gate (ci.yml `mutants`) runs only the mutants a PR touches, so the rule that picks them must not miss
# one: a mutant is touched by a change to its file (or its `more` files), its tests, its mutants.json entry, the
# generator that writes from its sources, or its target's harness; the selection is a pure function of the changed
# paths and the base entries (why_touched), checked here on the real mutants.json.
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import mutate  # noqa: E402

MUTANTS = mutate.load(ROOT)
BEFORE = {m["id"]: m for m in MUTANTS}


def picked(changed: set[str], before: dict[str, dict[str, object]] = BEFORE) -> list[str]:
    """The ids why_touched picks for these changed paths."""
    return [m["id"] for m in MUTANTS if mutate.why_touched(m, changed, before)]


def check_own_files_and_tests() -> None:
    """[R6-TP-T5] a mutant is touched by its file, a `more` file and its test files, and by nothing unrelated."""
    assert picked(set()) == [] and picked({"README.md", "docs/architecture.md"}) == []
    for m in MUTANTS:
        for path, _, _ in mutate.edits(m):
            assert m["id"] in picked({path}), (m["id"], path)
        for t in m["tests"]:
            assert m["id"] in picked({t}), (m["id"], t)
    print(f"PASS [R6-TP-T5] each of the {len(MUTANTS)} mutants is touched by its files and its tests; unrelated files touch none")


def check_entry_generator_harness() -> None:
    """[R6-TP-T5] a new or changed mutants.json entry, its sources' generator and its target's harness touch a mutant."""
    first = MUTANTS[0]
    assert picked(set(), {k: v for k, v in BEFORE.items() if k != first["id"]}) == [first["id"]]
    assert picked(set(), {**BEFORE, first["id"]: {**first, "replace": "x"}}) == [first["id"]]
    page = [m["id"] for m in MUTANTS if m["file"].startswith("extension/page-src/")]
    assert page and set(page) <= set(picked({"scripts/gen/page.mjs"})), page
    js = {m["id"] for m in MUTANTS if m["target"] in ("js", "chrome")}
    py = {m["id"] for m in MUTANTS if m["target"] in ("py", "py39")}
    assert set(picked({"extension/test/harness/fake-chrome.mjs"})) == js
    assert set(picked({"mcp-server/tests/fakes.py"})) == py
    assert set(mutate.RUNS_ALL) == {"scripts/mutate.py", "scripts/test.sh"}
    print("PASS [R6-TP-T5] a changed entry, the page generator, a JS or Python harness touch their mutants; "
          "mutate.py and test.sh touch all")


def run_git(root: str, *args: str) -> str:
    """A git command in a throwaway repo (its own author, no hooks)."""
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", *args],
                          cwd=root, check=True, capture_output=True, text=True).stdout


def check_rename_is_delete_and_add() -> None:
    """[R6-B3] a renamed (or moved) file counts as its old path deleted and its new one added: a mutant naming either is touched."""
    root = tempfile.mkdtemp(prefix="bm-mut-git-")
    try:
        run_git(root, "init", "-q")
        os.makedirs(os.path.join(root, "t"))
        with open(os.path.join(root, "t", "test_store.py"), "w", encoding="utf-8") as f:
            f.write("print('a test with enough lines to be found as a rename')\n" * 20)
        run_git(root, "add", "-A")
        run_git(root, "commit", "-q", "-m", "base")
        base = run_git(root, "rev-parse", "HEAD").strip()
        run_git(root, "mv", "t/test_store.py", "t/test_store_x.py")
        run_git(root, "commit", "-q", "-m", "rename")
        changed = mutate.changed_since(base, root=root)
        assert {"t/test_store.py", "t/test_store_x.py"} <= changed, changed
    finally:
        shutil.rmtree(root, ignore_errors=True)
    print("PASS [R6-B3] --only-touched sees a renamed file as its old path and its new one")


def check_missing_test_is_a_problem() -> None:
    """[R6-B3] mutate.py --check (problems) refuses a mutant whose test file doesn't exist, as after a rename."""
    root = tempfile.mkdtemp(prefix="bm-mut-check-")
    try:
        m = {"id": "Z1", "row": "probe", "file": "src.py", "find": "x = 1", "replace": "x = 2", "target": "py",
             "tests": ["tests/test_gone.py"]}
        with open(os.path.join(root, "src.py"), "w", encoding="utf-8") as f:
            f.write("x = 1\n")
        found = mutate.problems([m], root)
        assert any("tests/test_gone.py" in p for p in found), found
        os.makedirs(os.path.join(root, "tests"))
        with open(os.path.join(root, "tests", "test_gone.py"), "w", encoding="utf-8") as f:
            f.write(json.dumps("a test") + "\n")
        assert mutate.problems([m], root) == [], mutate.problems([m], root)
        assert mutate.problems(MUTANTS, ROOT) == [], "mutants.json has a problem in the tree"
    finally:
        shutil.rmtree(root, ignore_errors=True)
    print("PASS [R6-B3] a mutant whose test file is missing is a problem for --check; every mutant's tests exist here")


def check_only_patterns() -> None:
    """[R6-N5] --only takes id patterns (M19*), so a mutant added to a family runs where the family is named."""
    picked, status = mutate.select(argparse.Namespace(only=["M19*", "M20*"], only_touched=None), MUTANTS)
    want = [m["id"] for m in MUTANTS if m["id"].startswith(("M19", "M20"))]
    assert status is None and [m["id"] for m in picked] == want and len(want) >= 7, (status, picked)
    _, status = mutate.select(argparse.Namespace(only=["M99*"], only_touched=None), MUTANTS)
    assert status == 2, "a pattern matching no mutant is a usage error"
    print(f"PASS [R6-N5] --only M19* M20* picks the {len(want)} policy and store mutants; a pattern matching none is refused")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_own_files_and_tests, check_entry_generator_harness, check_rename_is_delete_and_add,
                  check_missing_test_is_a_problem, check_only_patterns):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
