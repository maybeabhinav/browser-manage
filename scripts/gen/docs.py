"""Writes README.md's generated blocks (tools, tests) and checks removal promises (CT5). Run: scripts/gen/all"""

# The tool table and hidden-tool list come from the server's tool registry (browser_manage.tools), the test table from
# the test tree as scripts/test.sh finds it (`scripts/test.sh list`), each test described by its file's header comment
# or docstring. Each block sits between `<!-- BEGIN GENERATED <name> ... -->` and `<!-- END GENERATED <name> -->` in
# README.md; text outside them is hand-written. A removal promise ("until v5.0", "go in v5.0") in README.md or in any
# tool's description must name a version after the manifest's (CT5): agents read them, and v3.4.0 said "until v3.3".
# Exit status: 0 current (or written), 1 stale under --check or a promise not ahead of the manifest, 2 usage or a README
# without the markers.
import ast
import json
import os
import re
import subprocess
import sys
from collections.abc import Iterable, Mapping

from browser_manage.tools import catalog
from browser_manage.tools.registry import REGISTRY, Entry

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
README = "README.md"
MANIFEST = os.path.join("extension", "manifest.json")
BLOCK_RE = re.compile(r"(<!-- BEGIN GENERATED (\w+)[^\n]*-->\n)(.*?)(<!-- END GENERATED \2 -->)", re.S)
PROMISE_RE = re.compile(r"(?:until|go in|goes in|removed in) v(\d+)\.(\d+)")
# Importing the catalog registers every tool, in the listing order
TOOL_MODULES = catalog.MODULES


def cell(text: str) -> str:
    """Text as one markdown table cell (or list item): one line, pipes escaped, `<` as an entity so it shows as text."""
    return " ".join(text.split()).replace("|", "\\|").replace("<", "&lt;")


def tools_block(registry: Mapping[str, Entry]) -> str:
    """The listed tools' table (in tools/list order) and the hidden tools, each with its whole description."""
    listed = [(n, e) for n, e in registry.items() if not e.hidden]
    hidden = [(n, e) for n, e in registry.items() if e.hidden]
    rows = [f"| `{n}` | {cell(e.tool.description or '')} |" for n, e in listed]
    items = [f"- `{n}`: {cell(e.tool.description or '')}" for n, e in hidden]
    return "\n".join([f"## Available MCP Tools ({len(listed)})", "", "| Tool | What it does (its description) |",
                      "|------|------|", *rows, "",
                      f"Hidden tools ({len(hidden)}: callable with unchanged results, left out of `tools/list`):", "",
                      *items, ""])


def first_sentence(text: str) -> str:
    """The text up to its first sentence end (a period before a space or the end), on one line."""
    text = " ".join(text.split())
    m = re.match(r"(.+?\.)(?=\s|$)", text)
    return m.group(1) if m else text


def js_summary(source: str) -> str:
    """A node test's header comment (its first paragraph, without the `Run:` line), first sentence."""
    lines: list[str] = []
    for line in source.splitlines():
        if not line.startswith("//"):
            break
        text = line[2:].strip()
        if text.startswith("Run:"):
            continue
        if not text:
            if lines:
                break
            continue
        lines.append(text)
    return first_sentence(" ".join(lines))


def py_summary(source: str) -> str:
    """A Python test's module docstring without its `Run: ...` part, first sentence."""
    doc = ast.get_docstring(ast.parse(source)) or ""
    if doc.startswith("Run:"):
        doc = doc.split(" — ", 1)[1] if " — " in doc else ""
    return first_sentence(re.sub(r"\s*Run:.*", "", doc, flags=re.S))


def test_listing(root: str = ROOT) -> list[tuple[str, str]]:
    """(target, path) for every test file, as `scripts/test.sh list` prints them."""
    # LC_ALL=C: bash sorts glob matches by the locale's collation (macOS's en_US ignores punctuation, CI's C.UTF-8
    # doesn't), so the table's order would depend on the machine
    out = subprocess.run(["bash", os.path.join(root, "scripts", "test.sh"), "list"], cwd=root, check=True,
                         capture_output=True, text=True, env={**os.environ, "LC_ALL": "C"}).stdout
    pairs = [line.split(" ", 1) for line in out.splitlines() if line.strip()]
    return [(target, path) for target, path in pairs]


def tests_block(listing: Iterable[tuple[str, str]], root: str = ROOT) -> str:
    """One row per test file in run order: its path, the targets that run it, the first sentence of its header."""
    targets: dict[str, list[str]] = {}
    for target, path in listing:
        name = "py39" if target == "py39-host" else target
        if name not in targets.setdefault(path, []):
            targets[path].append(name)
    rows = []
    for path, names in targets.items():
        with open(os.path.join(root, path), encoding="utf-8") as f:
            source = f.read()
        summary = py_summary(source) if path.endswith(".py") else js_summary(source)
        rows.append(f"| `{path}` | {', '.join(names)} | {cell(summary)} |")
    return "\n".join(["| Test | Target | What it checks (its header) |", "|------|------|------|", *rows, ""])


def render(readme: str, blocks: Mapping[str, str]) -> str:
    """readme with each generated block's body replaced; a block name the README lacks raises KeyError."""
    found = set()

    def body(m: re.Match[str]) -> str:
        """One block, its body regenerated (an unknown block is left as it is)."""
        name = m.group(2)
        found.add(name)
        return m.group(1) + blocks[name] + m.group(4) if name in blocks else m.group(0)

    out = BLOCK_RE.sub(body, readme)
    missing = set(blocks) - found
    if missing:
        raise KeyError(f"README.md has no GENERATED block named {', '.join(sorted(missing))}")
    return out


def past_promises(texts: Mapping[str, str], version: str) -> list[str]:
    """`where: promise` for each removal promise that doesn't name a version after `version` (major.minor)."""
    current = tuple(int(n) for n in version.split(".")[:2])
    return [f"{where}: {m.group(0)}" for where, text in texts.items() for m in PROMISE_RE.finditer(text)
            if (int(m.group(1)), int(m.group(2))) <= current]


def main(argv: list[str], root: str = ROOT) -> int:
    """Write README.md's blocks (or --check them) and check the removal promises."""
    if argv not in ([], ["--check"]):
        print("usage: scripts/gen/docs.py [--check]", file=sys.stderr)
        return 2
    path = os.path.join(root, README)
    with open(path, encoding="utf-8") as f:
        readme = f.read()
    with open(os.path.join(root, MANIFEST), encoding="utf-8") as f:
        version = str(json.load(f)["version"])
    try:
        fresh = render(readme, {"tools": tools_block(REGISTRY), "tests": tests_block(test_listing(root), root)})
    except KeyError as e:
        print(e.args[0], file=sys.stderr)
        return 2
    texts = {README: fresh, **{f"{n} description": e.tool.description or "" for n, e in REGISTRY.items()}}
    past = past_promises(texts, version)
    for p in past:
        print(f"removal promise not after the manifest's {version}: {p}", file=sys.stderr)
    if fresh != readme:
        if argv:
            print(f"{README} is stale: run scripts/gen/all", file=sys.stderr)
            return 1
        with open(path, "w", encoding="utf-8") as f:
            f.write(fresh)
        print(f"wrote {README}")
    return 1 if past else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
