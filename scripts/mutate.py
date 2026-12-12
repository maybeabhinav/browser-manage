"""Run the curated mutants of scripts/mutants.json (D10): each must make its tests fail. Run: scripts/mutate.py"""

# Usage: python3 scripts/mutate.py [--only ID ...] [--check] [--keep] [--dir DIR]
#   (no flag) copy the tree (tracked and untracked files git doesn't ignore, as they are now) to a throwaway dir under
#   $TMPDIR (--dir moves it; --keep leaves it), run each mutant's test files once unmutated (a red baseline is
#   reported, never counted as a kill), then per mutant: apply its edits, regenerate what they feed (page-src ->
#   scripts/gen/page.mjs, contract/ and browser_manage/shared/ -> scripts/gen/contract.mjs), run
#   `scripts/test.sh <target>` with ONLY_TESTS=<its tests>, restore. The worktree itself is never written. Exit 0 when
#   every mutant was killed, 1 when one survived, its baseline was red or its text isn't in the code once, 2 on a usage
#   error or an unreadable mutants.json.
#   --check: only check mutants.json against the tree (each text found exactly once, ids unique, known targets); runs
#   nothing (scripts/test.sh lint).
# Heavy: run it niced (`nice -n 15`), never beside another heavy suite. Python 3.9+, stdlib only.
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MUTANTS = os.path.join("scripts", "mutants.json")
TARGETS = ("js", "chrome", "py", "py39")
# Sources whose generated outputs a test reads: the generator that writes them again
GENERATORS = (("extension/page-src/", "scripts/gen/page.mjs"), ("contract/", "scripts/gen/contract.mjs"),
              ("mcp-server/browser_manage/shared/", "scripts/gen/contract.mjs"))
# Where the generators write: saved before each mutant, put back after it
GENERATED_DIRS = ("extension/src/gen", "mcp-server/browser_manage/gen", "mcp-server/browser_manage/shared",
                  "native-host/bm_shared")
# A run's environment: the mutant's tests only, nothing skipped or measured, no stale bytecode from a mutated module
DROPPED_ENV = ("COVERAGE", "SKIP_TESTS", "ALLOW_SKIP_CHROME", "NODE_V8_COVERAGE", "ONLY_TESTS")
RUN_TIMEOUT_S = 1800
FAIL_LINE = re.compile(r"^(FAIL|FAILED:|not ok)\b")


def load(root: str = ROOT) -> list[dict[str, Any]]:
    """The mutants of mutants.json, in file order."""
    with open(os.path.join(root, MUTANTS), encoding="utf-8") as f:
        doc = json.load(f)
    return list(doc["mutants"])


def edits(m: dict[str, Any]) -> list[tuple[str, str, str]]:
    """(file, find, replace) for each edit of a mutant: its own, then `more`."""
    return [(m["file"], m["find"], m["replace"])] + [(e["file"], e["find"], e["replace"]) for e in m.get("more", [])]


def problems(mutants: list[dict[str, Any]], root: str = ROOT) -> list[str]:
    """What is wrong with the list against the tree at root: repeated ids, unknown targets, texts not found once."""
    out = []
    ids = [m["id"] for m in mutants]
    out += [f"{i}: id used twice" for i in sorted({i for i in ids if ids.count(i) > 1})]
    for m in mutants:
        if m["target"] not in TARGETS or not m["tests"]:
            out.append(f"{m['id']}: target must be one of {', '.join(TARGETS)}, with tests")
        for path, find, _ in edits(m):
            try:
                with open(os.path.join(root, path), encoding="utf-8") as f:
                    n = f.read().count(find)
            except OSError as e:
                out.append(f"{m['id']}: {path}: {e.strerror}")
                continue
            if n != 1:
                out.append(f"{m['id']}: {path}: the text occurs {n} times, not once: {find[:80]!r}")
    return out


def copy_tree(root: str, base: str | None) -> str:
    """A throwaway copy of the files git sees in root (tracked, and untracked ones it doesn't ignore)."""
    dest = tempfile.mkdtemp(prefix="bm-mut-", dir=base)
    listed = subprocess.run(["git", "ls-files", "-co", "--exclude-standard", "-z"], cwd=root, check=True,
                            capture_output=True, text=True).stdout
    for rel in filter(None, listed.split("\0")):
        src = os.path.join(root, rel)
        if os.path.isfile(src):
            os.makedirs(os.path.dirname(os.path.join(dest, rel)), exist_ok=True)
            shutil.copy2(src, os.path.join(dest, rel))
    return dest


def snapshot(copy: str, paths: list[str]) -> dict[str, bytes]:
    """The bytes of the given files and of every file under GENERATED_DIRS (path relative to copy -> bytes)."""
    files = list(paths)
    for d in GENERATED_DIRS:
        for top, dirs, names in os.walk(os.path.join(copy, d)):
            dirs[:] = [x for x in dirs if x != "__pycache__"]
            files += [os.path.relpath(os.path.join(top, n), copy) for n in names]
    snap = {}
    for rel in files:
        with open(os.path.join(copy, rel), "rb") as f:
            snap[rel] = f.read()
    return snap


def restore(copy: str, snap: dict[str, bytes]) -> None:
    """Put back every snapshotted file; delete files a generator added under GENERATED_DIRS."""
    for d in GENERATED_DIRS:
        for top, dirs, names in os.walk(os.path.join(copy, d)):
            dirs[:] = [x for x in dirs if x != "__pycache__"]
            for n in names:
                rel = os.path.relpath(os.path.join(top, n), copy)
                if rel not in snap:
                    os.unlink(os.path.join(copy, rel))
    for rel, data in snap.items():
        with open(os.path.join(copy, rel), "wb") as f:
            f.write(data)


def run_env(tests: list[str]) -> dict[str, str]:
    """The environment of one test run: ONLY_TESTS set to the mutant's tests, no skips, no coverage, no .pyc files."""
    env = {k: v for k, v in os.environ.items() if k not in DROPPED_ENV}
    env.update(ONLY_TESTS=" ".join(tests), PYTHONDONTWRITEBYTECODE="1")
    return env


def run_tests(copy: str, target: str, tests: list[str]) -> tuple[bool, str]:
    """(passed, the first FAIL line or the output's tail) of `scripts/test.sh <target>` on tests in the copy."""
    try:
        p = subprocess.run(["bash", "scripts/test.sh", target], cwd=copy, env=run_env(tests), capture_output=True,
                           text=True, timeout=RUN_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return False, f"timed out after {RUN_TIMEOUT_S}s"
    out = p.stdout + p.stderr
    first = next((ln for ln in out.splitlines() if FAIL_LINE.match(ln)), "")
    return p.returncode == 0, (first or out.strip()[-300:])[:300]


def regenerate(copy: str, paths: list[str]) -> str:
    """Run the generators the edited paths feed; an error text when one refused (the mutant then counts as caught)."""
    for script in dict.fromkeys(g for prefix, g in GENERATORS for p in paths if p.startswith(prefix)):
        p = subprocess.run(["node", script], cwd=copy, capture_output=True, text=True)
        if p.returncode != 0:
            return f"{script} refused it: {(p.stdout + p.stderr).strip()[-200:]}"
    return ""


def apply(copy: str, m: dict[str, Any]) -> list[str]:
    """Write the mutant's edits into the copy; the files edited."""
    paths = []
    for path, find, replace in edits(m):
        full = os.path.join(copy, path)
        with open(full, encoding="utf-8") as f:
            text = f.read()
        with open(full, "w", encoding="utf-8") as f:
            f.write(text.replace(find, replace, 1))
        paths.append(path)
    return paths


def mutate(copy: str, m: dict[str, Any]) -> tuple[str, str]:
    """(KILLED | SURVIVED, evidence) for one mutant, the copy restored after it."""
    snap = snapshot(copy, [path for path, _, _ in edits(m)])
    try:
        refused = regenerate(copy, apply(copy, m))
        if refused:
            return "KILLED", refused
        passed, why = run_tests(copy, m["target"], m["tests"])
        return ("SURVIVED", "its tests still pass") if passed else ("KILLED", why)
    finally:
        restore(copy, snap)


def run_all(mutants: list[dict[str, Any]], copy: str) -> list[tuple[str, str, str]]:
    """(id, verdict, evidence) per mutant; each distinct test set runs once unmutated first."""
    baseline: dict[tuple[str, tuple[str, ...]], tuple[bool, str]] = {}
    results = []
    for m in mutants:
        key = (m["target"], tuple(m["tests"]))
        if key not in baseline:
            baseline[key] = run_tests(copy, key[0], list(key[1]))
            state = "green" if baseline[key][0] else f"RED: {baseline[key][1]}"
            print(f"baseline {key[0]} {' '.join(key[1])}: {state}", flush=True)
        if not baseline[key][0]:
            results.append((m["id"], "NOT RUN", f"baseline red: {baseline[key][1]}"))
        else:
            results.append((m["id"], *mutate(copy, m)))
        print(f"{results[-1][1]:9} {m['id']:5} {m['row']}: {results[-1][2]}", flush=True)
    return results


def main(argv: list[str]) -> int:
    """Check or run the mutants; the exit status says whether every one was killed."""
    ap = argparse.ArgumentParser(prog="scripts/mutate.py", description=__doc__)
    ap.add_argument("--only", nargs="+", metavar="ID", help="run only these mutants")
    ap.add_argument("--check", action="store_true", help="check mutants.json against the tree, run nothing")
    ap.add_argument("--keep", action="store_true", help="keep the throwaway copy")
    ap.add_argument("--dir", help="where the copy goes (default $TMPDIR)")
    args = ap.parse_args(argv)
    try:
        mutants = load()
    except (OSError, ValueError, KeyError) as e:
        print(f"{MUTANTS}: {e}", file=sys.stderr)
        return 2
    if args.only:
        unknown = set(args.only) - {m["id"] for m in mutants}
        if unknown:
            print(f"no such mutant: {', '.join(sorted(unknown))}", file=sys.stderr)
            return 2
        mutants = [m for m in mutants if m["id"] in args.only]
    bad = problems(mutants)
    for p in bad:
        print(f"BAD {p}", file=sys.stderr)
    if args.check or bad:
        if not bad:
            print(f"{len(mutants)} mutants: every text found once in the tree")
        return 1 if bad else 0
    copy = copy_tree(ROOT, args.dir)
    print(f"copy: {copy}", flush=True)
    try:
        # The generators' own baseline: a mutant they refuse counts as caught, so one that fails unmutated (no node, a
        # broken generator) would make every such mutant look caught
        refused = regenerate(copy, [prefix for prefix, _ in GENERATORS])
        print(f"baseline generators: {f'RED: {refused}' if refused else 'green'}", flush=True)
        if refused:
            return 1
        results = run_all(mutants, copy)
    finally:
        if not args.keep:
            shutil.rmtree(copy, ignore_errors=True)
    counts = {v: sum(1 for _, r, _ in results if r == v) for v in ("KILLED", "SURVIVED", "NOT RUN")}
    print(f"== {counts['KILLED']} killed, {counts['SURVIVED']} survived, {counts['NOT RUN']} not run "
          f"(of {len(results)})" + (f"; survivors: {' '.join(i for i, r, _ in results if r == 'SURVIVED')}"
                                    if counts["SURVIVED"] else ""))
    return 0 if counts["KILLED"] == len(results) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
