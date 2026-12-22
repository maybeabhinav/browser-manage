"""[R8-T-2] scripts/mutate.py's verdicts and exit codes. Run: cd mcp-server && uv run python3 tests/unit/test_mutate_run.py"""

# The release publishes on mutate.py's exit 0, so an engine that called everything KILLED would let any survivor
# through. It runs here for real, as a process, on a throwaway tree: a copy of mutate.py, a stub test.sh whose "tests"
# are shell scripts, stub generators and a `node` on PATH that runs those. Its own file, not test_mutate.py: that one
# checks the real mutants.json against the tree, so it fails on any mutant of mutate.py whatever the verdicts do
import json
import os
import shutil
import subprocess
import sys
import tempfile
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))

FILES = {
    "src.txt": "one\ntwo\n",
    "contract/c.txt": "fine\n",
    "scripts/test.sh": 'for t in $ONLY_TESTS; do bash "$t" || { echo "FAIL $t"; exit 1; }; done\n',
    # The page generator always works; the contract's refuses a "bad" source
    "scripts/gen/page.mjs": "exit 0\n",
    "scripts/gen/contract.mjs": "! grep -q bad contract/c.txt\n",
    "t/one.sh": "grep -q one src.txt\n",
    "t/two.sh": "grep -q two src.txt\n",
    "t/red.sh": "exit 1\n",
}
KILLED = {"id": "K", "file": "src.txt", "find": "one", "replace": "1", "tests": ["t/one.sh"]}
# Runs after K, whose edit its test would fail on if K's file weren't put back
SURVIVOR = {"id": "S", "file": "src.txt", "find": "two", "replace": "2", "tests": ["t/one.sh"]}
RED = {"id": "R", "file": "src.txt", "find": "two", "replace": "2", "tests": ["t/red.sh"]}
REFUSED = {"id": "G", "file": "contract/c.txt", "find": "fine", "replace": "bad", "tests": ["t/one.sh"]}


def run(mutants: list[dict[str, object]], **files: str) -> tuple[int, dict[str, str], str]:
    """(exit status, id -> verdict, the whole output) of mutate.py on the throwaway tree with these mutants."""
    root = os.path.realpath(tempfile.mkdtemp(prefix="bm-mut-run-"))
    try:
        tree = {**FILES, **files, "scripts/mutants.json": json.dumps(
            {"mutants": [{"row": f"row {m['id']}", "target": "py", **m} for m in mutants]})}
        for rel, text in tree.items():
            path = os.path.join(root, "tree", rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
        shutil.copy2(os.path.join(ROOT, "scripts", "mutate.py"), os.path.join(root, "tree", "scripts"))
        node = os.path.join(root, "bin", "node")
        os.makedirs(os.path.dirname(node))
        with open(node, "w", encoding="utf-8") as f:
            f.write('#!/bin/bash\nexec bash "$@"\n')
        os.chmod(node, 0o755)
        subprocess.run(["git", "init", "-q"], cwd=os.path.join(root, "tree"), check=True)
        env = {**os.environ, "PATH": f"{os.path.dirname(node)}{os.pathsep}{os.environ['PATH']}", "TMPDIR": root}
        p = subprocess.run([sys.executable, "scripts/mutate.py"], cwd=os.path.join(root, "tree"), env=env,
                           capture_output=True, text=True, timeout=60)
        with open(os.path.join(root, "tree", "src.txt"), encoding="utf-8") as f:
            assert f.read() == FILES["src.txt"], "the worktree itself was written"
        assert not [d for d in os.listdir(root) if d.startswith("bm-mut-")], "the copy was left behind"
    finally:
        shutil.rmtree(root, ignore_errors=True)
    ids = {str(m["id"]) for m in mutants}
    verdicts = {}
    for line in p.stdout.splitlines():
        verdict, rest = line[:9].strip(), line[10:].split()
        if rest and rest[0] in ids:
            verdicts[rest[0]] = verdict
    return p.returncode, verdicts, p.stdout + p.stderr


def check_all_killed_passes() -> None:
    """[R8-T-2] every mutant's tests fail, or a generator refuses it: KILLED, exit 0."""
    rc, verdicts, out = run([KILLED, REFUSED])
    assert (rc, verdicts) == (0, {"K": "KILLED", "G": "KILLED"}), out
    assert "== 2 killed, 0 survived, 0 not run (of 2)" in out, out
    print("PASS [R8-T-2] mutants whose tests fail, or that a generator refuses, are KILLED: exit 0")


def check_survivor_fails() -> None:
    """[R8-T-2] a mutant whose tests still pass SURVIVED: exit 1, named; the one before it was put back."""
    rc, verdicts, out = run([KILLED, SURVIVOR])
    assert (rc, verdicts) == (1, {"K": "KILLED", "S": "SURVIVED"}), out
    assert "1 survived" in out and "survivors: S" in out, out
    print("PASS [R8-T-2] a mutant whose tests still pass SURVIVED: exit 1")


def check_red_baseline_fails() -> None:
    """[R8-T-2] a mutant whose tests fail unmutated is NOT RUN, never a kill: exit 1."""
    rc, verdicts, out = run([KILLED, RED])
    assert (rc, verdicts) == (1, {"K": "KILLED", "R": "NOT RUN"}), out
    print("PASS [R8-T-2] a red baseline is NOT RUN, not a kill: exit 1")


def check_broken_generator_fails() -> None:
    """[R8-T-2] a generator that fails on the unmutated tree stops the run: exit 1, no verdicts."""
    rc, verdicts, out = run([REFUSED], **{"scripts/gen/contract.mjs": "exit 1\n"})
    assert (rc, verdicts) == (1, {}), out
    assert "baseline generators: RED" in out, out
    print("PASS [R8-T-2] a generator broken unmutated stops the run: exit 1")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_all_killed_passes, check_survivor_fails, check_red_baseline_fails, check_broken_generator_fails):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
