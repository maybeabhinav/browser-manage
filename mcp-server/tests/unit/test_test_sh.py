"""[TL1] scripts/test.sh fails a target whose test-layer glob matches no file, naming the glob. Run: cd mcp-server && uv run python3 tests/unit/test_test_sh.py"""

# A moved or renamed test dir must not drop a whole layer silently: test.sh checks every layer glob of the target it runs
# before anything else (so these runs need no node, uv or Chrome), except globs written ?glob (optional). Each case runs
# a copy of test.sh in a throwaway tree of stub test files; `list` still prints what there is and checks nothing.
import os
import shutil
import subprocess
import sys
import tempfile
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
TEST_SH = os.path.join(ROOT, "scripts", "test.sh")
# One stub test file per layer glob of scripts/test.sh, by the target that runs it
LAYERS = {
    "js": ["extension/test/unit/a.test.mjs", "extension/test/component/a.test.mjs"],
    "chrome": ["extension/test/chrome/a.test.mjs"],
    "smoke": ["extension/test/smoke/a.smoke.mjs"],
    "py": ["mcp-server/tests/unit/test_a.py", "mcp-server/tests/component/test_a.py",
           "mcp-server/tests/integration/test_a.py"],
    "py39": ["mcp-server/tests/unit/test_host_a.py", "mcp-server/tests/unit/test_shared_a.py",
             "mcp-server/tests/integration/test_host_a.py"],
}
# A ceiling only: each run stops at its first check
RUN_TIMEOUT_S = 60


def tree(files: list[str]) -> str:
    """A throwaway tree: scripts/test.sh and these stub test files."""
    root = tempfile.mkdtemp(prefix="bm-tl1-")
    os.makedirs(os.path.join(root, "scripts"))
    shutil.copy(TEST_SH, os.path.join(root, "scripts", "test.sh"))
    for rel in files:
        os.makedirs(os.path.dirname(os.path.join(root, rel)), exist_ok=True)
        with open(os.path.join(root, rel), "w", encoding="utf-8") as f:
            f.write("")
    return root


def run(root: str, *args: str, **env: str) -> subprocess.CompletedProcess[str]:
    """bash scripts/test.sh ARGS in root, with a bare environment (no CI knobs: COVERAGE, SKIP_TESTS...)."""
    base = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ}
    return subprocess.run(["bash", "scripts/test.sh", *args], cwd=root, capture_output=True, text=True,
                          env={**base, "TMPDIR": root, **env}, timeout=RUN_TIMEOUT_S, check=False)


def check_missing_layer_fails() -> None:
    """[TL1] each target fails when one of its layer globs matches no file, naming that glob; list still prints the rest."""
    n = 0
    for target, files in LAYERS.items():
        for rel in files:
            root = tree([f for f in files if f != rel])
            try:
                p = run(root, target)
                glob = os.path.dirname(rel) + "/"
                assert p.returncode == 1 and "no test file matches" in p.stderr and glob in p.stderr, (target, rel, p.stderr)
                listed = run(root, "list")
                assert listed.returncode == 0 and rel not in listed.stdout, (rel, listed.stdout, listed.stderr)
                n += 1
            finally:
                shutil.rmtree(root, ignore_errors=True)
    print(f"PASS [TL1] a target with an empty layer glob fails naming it ({n} cases over {len(LAYERS)} targets); list does not")


def check_full_and_optional() -> None:
    """[TL1] with every layer present the run gets past the check; a glob written ?glob may match nothing."""
    root = tree(LAYERS["js"])
    try:
        p = run(root, "js", ONLY_TESTS="nothing.test.mjs")
        assert "no test file matches" not in p.stderr and "no js tests found" in p.stderr, p.stderr
        os.remove(os.path.join(root, LAYERS["js"][1]))
        sh = os.path.join(root, "scripts", "test.sh")
        with open(sh, encoding="utf-8") as f:
            text = f.read()
        js = 'JS_TESTS="extension/test/unit/*.test.mjs extension/test/component/*.test.mjs"'
        assert text.count(js) == 1, "test.sh's JS_TESTS changed shape"
        with open(sh, "w", encoding="utf-8") as f:
            f.write(text.replace(js, js.replace(" extension/test/component", " ?extension/test/component")))
        p = run(root, "js", ONLY_TESTS="nothing.test.mjs")
        assert "no test file matches" not in p.stderr and "no js tests found" in p.stderr, p.stderr
        listed = run(root, "list")
        assert listed.returncode == 0 and LAYERS["js"][0] in listed.stdout, listed.stdout
    finally:
        shutil.rmtree(root, ignore_errors=True)
    print("PASS [TL1] every layer present: past the check; an optional ?glob matching nothing passes it and list skips it")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_missing_layer_fails, check_full_and_optional):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"
    sys.exit(0)


if __name__ == "__main__":
    main()
