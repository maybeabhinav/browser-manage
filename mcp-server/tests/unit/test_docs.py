"""[CT5] README's tables and the tools/list golden are docs.py's; removal promises name a later version. Run: uv run tests/unit/test_docs.py"""

# Spec §4.3 CT5 (bug class 6, stale texts): README's tool table, hidden-tool list and test table come from the tool
# registry and the test tree through scripts/gen/docs.py, so a hand edit, a new test file or a changed description
# leaves README stale and `docs.py --check` fails, as does a removal promise that isn't ahead of the version. The
# generator is driven as a black box (its --check exit status and what its write mode leaves on disk), on a copy of the
# tree for every edit, so the checkout is never touched. Then README is read against the registry and the test tree
# itself, so a generator that wrote the wrong thing can't pass by agreeing with itself; and the removal promises agents
# read ("until v5.0", "go in v5.0") must name a version after the one this tree ships (v3.4.0 still said "until v3.3").
# Run from mcp-server: cd mcp-server && uv run --locked python3 tests/unit/test_docs.py
import contextlib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import traceback
from collections.abc import Iterator

HERE = os.path.dirname(os.path.abspath(__file__))
TESTS = os.path.dirname(HERE)
SERVER = os.path.dirname(TESTS)
ROOT = os.path.dirname(SERVER)
sys.path.insert(0, SERVER)

from browser_manage.app import App  # noqa: E402
from browser_manage.tools.registry import REGISTRY, listed  # noqa: E402

DOCS_PY = os.path.join("scripts", "gen", "docs.py")
TOOLS_LIST = os.path.join("mcp-server", "tests", "component", "tools_list.golden.json")
# What a copy of the tree leaves out: VCS, environments, caches (nothing docs.py reads)
COPY_SKIP = shutil.ignore_patterns(".git", ".venv", "node_modules", "__pycache__", ".mypy_cache", ".ruff_cache",
                                   ".coverage*", ".DS_Store")
CACHES = {"node_modules", ".venv", "__pycache__", ".mypy_cache", ".ruff_cache"}
# A generator run on the whole tree is quick; this only stops a hung one
GEN_TIMEOUT_S = 120
# Test files, by name (helpers, kits and child scripts are not tests): the test table's subject
TEST_FILE = re.compile(r"(?:.+\.test\.m?js|.+\.smoke\.mjs|test_.+\.py)$")
TEST_DIRS = ("extension", os.path.join("mcp-server", "tests"), "native-host", "scripts")
NOT_TESTS = CACHES | {"golden"}
# A removal promise: "until v5.0", "go in v5.0", "goes in", "gone in", "removed in", "dropped in", "removal in"
PROMISE = re.compile(r"\b(?:until|go(?:es)? in|gone in|removed in|removal in|dropped in|drops? in)\s+"
                     r"v(\d+)\.(\d+)(?:\.(\d+))?", re.IGNORECASE)
# New test files a probe adds to a copy: a header like a real test's, which the test table quotes
PROBES = {
    "extension/test/unit/zz-ct5-probe.test.mjs":
        "// Run: node extension/test/unit/zz-ct5-probe.test.mjs\n// A probe test file the CT5 test adds to a copy.\n",
    "mcp-server/tests/unit/test_zz_ct5_probe.py":
        '"""A probe test file the CT5 test adds to a copy. Run: uv run tests/unit/test_zz_ct5_probe.py"""\n',
}


def read(root: str, *parts: str) -> str:
    """A file's text under root."""
    with open(os.path.join(root, *parts), encoding="utf-8") as f:
        return f.read()


def write(root: str, rel: str, text: str) -> None:
    """Write a file's text under root (parents created)."""
    path = os.path.join(root, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def docs(root: str, *args: str) -> subprocess.CompletedProcess[str]:
    """Run root's scripts/gen/docs.py (this Python, root's own server package first on the path) in root."""
    # Not measured under COVERAGE=1: docs.py is a dev script, and run from the tree's root (or a copy) its files would be
    # recorded under paths the report, run from mcp-server, can't find
    env = {k: v for k, v in os.environ.items() if not k.startswith("COVERAGE_PROCESS")}
    env["PYTHONPATH"] = os.path.join(root, "mcp-server")
    return subprocess.run([sys.executable, os.path.join(root, DOCS_PY), *args], cwd=root, env=env, capture_output=True,
                          text=True, timeout=GEN_TIMEOUT_S, check=False)


def said(p: subprocess.CompletedProcess[str]) -> str:
    """A run's exit status and output, for a failure message."""
    return f"exit {p.returncode}\nstdout: {p.stdout[-2000:]}\nstderr: {p.stderr[-2000:]}"


@contextlib.contextmanager
def tree_copy() -> Iterator[str]:
    """A throwaway copy of the checkout (without VCS, environments and caches); removed after."""
    tmp = tempfile.mkdtemp(prefix="bm-ct5-")
    try:
        root = os.path.join(tmp, "repo")
        shutil.copytree(ROOT, root, ignore=COPY_SKIP, symlinks=True)
        yield root
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def digests(root: str) -> dict[str, str]:
    """sha256 of every file under root, by relative path."""
    out = {}
    for d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in CACHES]
        for f in files:
            with open(os.path.join(d, f), "rb") as fh:
                out[os.path.relpath(os.path.join(d, f), root)] = hashlib.sha256(fh.read()).hexdigest()
    return out


def refused(root: str, what: str, *names: str) -> None:
    """docs.py --check in root must fail, naming one of `names`: `what` left the docs stale or wrong."""
    p = docs(root, "--check")
    assert p.returncode not in (0, None), f"{what}: docs.py --check passed\n{said(p)}"
    assert any(n in p.stdout + p.stderr for n in names), f"{what}: --check failed naming none of {names}\n{said(p)}"


def table_rows(readme: str, name: str) -> list[str]:
    """The rows of the markdown table that has a row naming `name` (in backticks) in its first cell."""
    lines = readme.splitlines()
    first = next((i for i, line in enumerate(lines) if line.startswith("|") and f"`{name}`" in line.split("|")[1]),
                 None)
    assert first is not None, f"README has no table row for {name}"
    start, end = first, first
    while start > 0 and lines[start - 1].startswith("|"):
        start -= 1
    while end + 1 < len(lines) and lines[end + 1].startswith("|"):
        end += 1
    return lines[start:end + 1]


def entry_line(readme: str, name: str, skip: list[str]) -> str:
    """The first line that starts with `name` (in backticks, after list or table markup), not one of `skip`."""
    start = re.compile(rf"^\s*[-*|]?\s*`{re.escape(name)}`")
    found = next((line for line in readme.splitlines() if start.match(line) and line not in skip), None)
    assert found is not None, f"README has no line starting with {name}"
    return found


def test_files(root: str) -> list[str]:
    """Every test file in the tree (repo-relative, /-separated): the test table's subject."""
    out = []
    for top in TEST_DIRS:
        for d, dirs, files in os.walk(os.path.join(root, top)):
            dirs[:] = sorted(x for x in dirs if x not in NOT_TESTS)
            out += [os.path.relpath(os.path.join(d, f), root).replace(os.sep, "/") for f in sorted(files)
                    if TEST_FILE.match(f)]
    return out


def named(readme: str, path: str, others: list[str]) -> bool:
    """README names a test file in backticks: its path, or a tail of it that names no other test file."""
    for token in re.findall(r"`([^`\s]+)`", readme):
        if path == token or (path.endswith("/" + token) and not [o for o in others if o.endswith("/" + token)]):
            return True
    return False


def check_current() -> None:
    """[CT5] docs.py --check passes on the tree: README's tool table, hidden tools and test table are generated."""
    p = docs(ROOT, "--check")
    assert p.returncode == 0, f"README is stale (or docs.py --check is broken)\n{said(p)}"
    print("PASS [CT5] scripts/gen/docs.py --check passes on the tree")


def check_write_is_a_no_op() -> None:
    """[CT5] docs.py writing on a copy of the tree changes no file: what is checked in is what it writes."""
    with tree_copy() as root:
        before = digests(root)
        p = docs(root)
        assert p.returncode == 0, said(p)
        after = digests(root)
        changed = sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))
        assert not changed, f"docs.py rewrote checked-in files: {changed}"
    print(f"PASS [CT5] docs.py's write mode leaves all {len(before)} files of a tree copy as they were")


def hand_edits(readme: str) -> dict[str, str]:
    """README with one generated part edited by hand, by what was edited."""
    first, hidden = listed()[0], [n for n, e in REGISTRY.items() if e.hidden]
    table = table_rows(readme, first)
    row = next(r for r in table if f"`{first}`" in r.split("|")[1])
    hidden_line = entry_line(readme, hidden[-1], table)
    test_row = entry_line(readme, test_files(ROOT)[0], table)
    return {
        f"the {first} row edited": readme.replace(row, row.replace(f"`{first}`", f"`{first}` (edited by hand)", 1), 1),
        "a tool row deleted": readme.replace(row + "\n", "", 1),
        f"{hidden[-1]} dropped from the hidden tools": readme.replace(hidden_line + "\n", "", 1),
        f"{hidden[-1]}'s line edited": readme.replace(hidden_line, hidden_line + " (edited)", 1),
        "a test table row deleted": readme.replace(test_row + "\n", "", 1),
    }


def check_hand_edits() -> None:
    """[CT5] a hand edit of a tool row, the hidden tools or the test table fails --check; docs.py writes it back."""
    with tree_copy() as root:
        readme = read(root, "README.md")
        edits = hand_edits(readme)
        for what, text in edits.items():
            assert text != readme, f"{what}: the edit changed nothing (README format?)"
            write(root, "README.md", text)
            refused(root, what, "README")
            p = docs(root)
            assert p.returncode == 0, f"{what}: docs.py (write) failed\n{said(p)}"
            assert read(root, "README.md") == readme, f"{what}: docs.py did not write README back as it was"
    print(f"PASS [CT5] {len(edits)} hand edits of README's generated parts fail --check; docs.py writes each back")


def check_test_tree() -> None:
    """[CT5] a new test file where tests live leaves README's test table stale until docs.py writes it in."""
    with tree_copy() as root:
        for rel, text in PROBES.items():
            write(root, rel, text)
            refused(root, f"new test file {rel}", "README")
            p = docs(root)
            assert p.returncode == 0, said(p)
            assert named(read(root, "README.md"), rel, []), f"docs.py did not list {rel} in README"
            assert docs(root, "--check").returncode == 0, f"--check still fails after docs.py wrote {rel} in"
    print(f"PASS [CT5] new test files ({', '.join(PROBES)}) fail --check until docs.py lists them")


def description_source(root: str) -> tuple[str, str, str]:
    """A listed tool whose description starts with a literal found once in tools/*.py: (name, file, literal)."""
    tools_dir = os.path.join(root, "mcp-server", "browser_manage", "tools")
    sources = {f: read(tools_dir, f) for f in sorted(os.listdir(tools_dir)) if f.endswith(".py")}
    for name in listed():
        head = REGISTRY[name].tool.description[:24]
        found = [f for f, text in sources.items() if head in text]
        if len(found) == 1 and sources[found[0]].count(head) == 1:
            return name, os.path.join(tools_dir, found[0]), head
    raise AssertionError("no listed tool's description starts with a literal of tools/*.py")


def edit_file(path: str, old: str, new: str) -> None:
    """Replace the first `old` in a file with `new` (it must be there)."""
    with open(path, encoding="utf-8") as f:
        text = f.read()
    assert old in text, (path, old)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text.replace(old, new, 1))


def check_registry_change() -> None:
    """[CT5] a changed tool description in the registry's code leaves README stale: the table is the registry's."""
    with tree_copy() as root:
        name, path, head = description_source(root)
        edit_file(path, head, "Edited " + head)
        refused(root, f"{name}'s description changed in {os.path.relpath(path, root)}", "README")
    print(f"PASS [CT5] changing {name}'s description in its tool module fails --check")


def check_tools_list() -> None:
    """[CT5] tools_list.golden.json is the registry as tools/list shows it; a hand edit or a changed description fails --check, docs.py writes it back."""
    golden = json.loads(read(ROOT, TOOLS_LIST))
    shown = [t.name for t in App.list_tools()]
    assert [g["name"] for g in golden if not g["hidden"]] == shown, "the golden's listed tools are not tools/list's"
    assert [g["name"] for g in golden] == list(REGISTRY), "the golden is not every registered tool, in order"
    with tree_copy() as root:
        text = read(root, TOOLS_LIST)
        write(root, TOOLS_LIST, text.replace(f'"{shown[0]}"', f'"{shown[0]}_edited"', 1))
        refused(root, "a tool renamed in the golden by hand", "tools_list.golden.json")
        p = docs(root)
        assert p.returncode == 0 and read(root, TOOLS_LIST) == text, f"docs.py did not write the golden back\n{said(p)}"
        name, path, head = description_source(root)
        edit_file(path, head, "Edited " + head)
        refused(root, f"{name}'s description changed", "tools_list.golden.json")
    print(f"PASS [CT5] tools_list.golden.json lists all {len(golden)} registered tools as tools/list does; a hand edit or a "
          "changed description fails --check")


def line_of(text: str, at: int) -> str:
    """The whole line of text holding offset `at`."""
    end = text.find("\n", at)
    return text[text.rfind("\n", 0, at) + 1:end if end >= 0 else len(text)]


def check_promise_refused() -> None:
    """[CT5] docs.py --check refuses a removal promise not after the manifest's version, in README or a description."""
    manifest = json.loads(read(ROOT, "extension", "manifest.json"))["version"]
    old = ".".join(manifest.split(".")[:2])
    names = (f"v{old}", manifest)
    readme = read(ROOT, "README.md")
    # A promise in README's own prose (not a generated tool row or hidden-tool line): only the promise check sees it
    prose = next(m.group(0) for m in PROMISE.finditer(readme)
                 if not re.match(r"\s*(?:\||[-*]\s*`browser_)", line_of(readme, m.start())))
    with tree_copy() as root:
        edit_file(os.path.join(root, "README.md"), prose, re.sub(r"v[\d.]+$", f"v{old}", prose))
        refused(root, f"README's prose promising '{prose}' as v{old}", *names)
    # A tool description's promise; README regenerated first, so a stale table can't be what fails
    name = next(n for n, e in REGISTRY.items() if PROMISE.search(e.tool.description))
    m = PROMISE.search(REGISTRY[name].tool.description)
    # The promise with the words before it in the description: the literal in the tool's module, not a docstring
    words = m.string[max(0, m.start() - 20):m.end()]
    with tree_copy() as root:
        tools_dir = os.path.join(root, "mcp-server", "browser_manage", "tools")
        paths = [os.path.join(tools_dir, f) for f in sorted(os.listdir(tools_dir))
                 if f.endswith(".py") and words in read(tools_dir, f)]
        assert len(paths) == 1, f"{name}'s promise '{words}' is in {paths}"
        edit_file(paths[0], words, re.sub(r"v[\d.]+$", f"v{old}", words))
        docs(root)
        refused(root, f"{name}'s description promising '{words}' as v{old}", *names)
    print(f"PASS [CT5] a removal promise naming v{old} (manifest {manifest}) fails --check: README's '{prose}', "
          f"{name}'s '{words}'")


def check_readme_content() -> None:
    """[CT5] README says what the registry and the tree hold: listed tools in order, hidden ones, every test file."""
    readme, names = read(ROOT, "README.md"), listed()
    hidden = [n for n, e in REGISTRY.items() if e.hidden]
    rows = table_rows(readme, names[0])
    in_table = [n for r in rows for n in re.findall(r"`(browser_\w+)`", r.split("|")[1])]
    assert in_table == names, f"README's tool table lists {in_table}, the registry lists {names}"
    missing = [n for n in hidden if f"`{n}`" not in readme]
    assert not missing, f"hidden tools README doesn't name: {missing}"
    # Counts README and CLAUDE.md state are the registry's (CLAUDE.md's went stale): "24 listed", "12 hidden",
    # "Tools (24)", "Hidden tools (12", "36 tools"
    counts = {"listed": len(names), "hidden": len(hidden)}
    for doc in ("README.md", "CLAUDE.md"):
        text = read(ROOT, doc)
        stated = re.findall(r"\b(\d+) (listed|hidden)\b", text) + [
            (n, "listed") for n in re.findall(r"\bTools \((\d+)\)", text)] + [
            (n, "hidden") for n in re.findall(r"\b[Hh]idden tools \((\d+)\b", text)]
        for n, word in stated:
            assert int(n) == counts[word], f"{doc} says {n} {word}, the registry has {counts[word]}"
        for n in re.findall(r"\b(\d+) (?:MCP )?tools\b", text):
            assert int(n) in (len(names), len(REGISTRY)), f"{doc} says {n} tools; registry: {counts}"
    # Every test file is in the test table (it comes from what scripts/test.sh runs: a file missing is one no
    # target runs)
    files = test_files(ROOT)
    assert len(files) > 50, files
    unnamed = [f for f in files if not named(readme, f, [o for o in files if o != f])]
    assert not unnamed, f"test files README's test table doesn't name (no test.sh target runs them?): {unnamed}"
    print(f"PASS [CT5] README: {len(names)} listed tools in registry order, {len(hidden)} hidden named, "
          f"all {len(files)} test files named")


def version(text: str) -> tuple[int, ...]:
    """A dotted version as a comparable tuple of 3 ints."""
    parts = [int(x) for x in text.split(".")]
    return tuple(parts + [0] * (3 - len(parts)))


def shipping_version() -> tuple[int, ...]:
    """The version this tree ships: the manifest's, or the CHANGELOG's newest section when it names a later one."""
    manifest = version(json.loads(read(ROOT, "extension", "manifest.json"))["version"])
    top = next((line for line in read(ROOT, "CHANGELOG.md").splitlines() if line.startswith("## ")), "")
    named_there = [version(v) for v in re.findall(r"\b(\d+\.\d+\.\d+)\b", top)]
    return max([manifest, *named_there])


def promises(text: str) -> list[tuple[str, tuple[int, ...]]]:
    """Every removal promise in a text: (the words, the version it names)."""
    return [(m.group(0), version(".".join(g for g in m.groups() if g is not None))) for m in PROMISE.finditer(text)]


def promise_texts() -> dict[str, str]:
    """What agents and people read about removals: README, CLAUDE.md, tool descriptions and schemas, server code."""
    texts = {"README.md": read(ROOT, "README.md"), "CLAUDE.md": read(ROOT, "CLAUDE.md")}
    for name, e in REGISTRY.items():
        texts[f"{name} (description and schema)"] = e.tool.description + "\n" + json.dumps(e.tool.input_schema)
    pkg = os.path.join(SERVER, "browser_manage")
    for d, dirs, files in os.walk(pkg):
        dirs[:] = [x for x in dirs if x != "__pycache__"]
        for f in files:
            if f.endswith(".py"):
                texts[os.path.relpath(os.path.join(d, f), ROOT)] = read(d, f)
    return texts


def check_promises() -> None:
    """[CT5] every removal promise in README, CLAUDE.md, the tools and the server's code names a later version."""
    # The scanner itself: each form is found, with its version; prose without a version is not a promise
    assert [v for _, v in promises("id stays until v5.0; all go in v5.1.2; Removed in v6.0. until later")] == [
        (5, 0, 0), (5, 1, 2), (6, 0, 0)]
    ships = shipping_version()
    found = [(where, words, v) for where, text in promise_texts().items() for words, v in promises(text)]
    in_readme = [f for f in found if f[0] == "README.md"]
    in_tools = [f for f in found if f[0].endswith("(description and schema)")]
    assert in_readme and in_tools, f"no removal promise in README ({len(in_readme)}) or a description ({len(in_tools)})"
    past = [(where, words) for where, words, v in found if v <= ships]
    shown = ".".join(map(str, ships))
    assert not past, f"removal promises at or before v{shown}, the version this tree ships: {past}"
    print(f"PASS [CT5] {len(found)} removal promises ({len(in_readme)} in README, {len(in_tools)} in descriptions) "
          f"name a version after v{shown}")


def main() -> None:
    """Run every check; list the failures at the end."""
    assert len(REGISTRY) > len(listed()) > 0, "the tool registry is empty"
    failed = []
    for check in (check_current, check_write_is_a_no_op, check_hand_edits, check_test_tree, check_registry_change, check_tools_list,
                  check_promise_refused, check_readme_content, check_promises):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
