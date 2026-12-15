"""§3.8: no Python function longer than 40 lines (def to its last line, as ESLint counts JS) outside generated files."""

# Run: scripts/test.sh lint. ruff's PLR0915 counts statements (50), not lines, so this holds the Python side to the
# same 40 lines as the JS side's max-lines-per-function. Tests and harnesses are not measured (§3.8), nor generated
# files
import ast
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# The measured trees, and the generated files and copies in them (scripts/gen writes them)
TREES = ("mcp-server/browser_manage", "native-host", "scripts")
GENERATED = ("mcp-server/browser_manage/shared/contract.py", "mcp-server/browser_manage/gen/", "native-host/bm_shared/")
MAX_LINES = 40


def sources(root: str = ROOT) -> list[str]:
    """Every measured .py file under the trees, as a path relative to root."""
    out = []
    for tree in TREES:
        for d, dirs, names in os.walk(os.path.join(root, tree)):
            dirs[:] = sorted(n for n in dirs if n not in ("node_modules", "__pycache__", ".venv"))
            out += [os.path.relpath(os.path.join(d, n), root) for n in sorted(names) if n.endswith(".py")]
    return [p for p in out if not p.startswith(GENERATED)]


def too_long(path: str, root: str = ROOT) -> list[str]:
    """`file:line: name is N lines` for every function in path longer than MAX_LINES."""
    with open(os.path.join(root, path), encoding="utf-8") as f:
        tree = ast.parse(f.read(), path)
    found = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            lines = (node.end_lineno or node.lineno) - node.lineno + 1
            if lines > MAX_LINES:
                found.append(f"{path}:{node.lineno}: {node.name} is {lines} lines (at most {MAX_LINES}: split it)")
    return found


def main() -> int:
    """Check every measured file; print each function over the limit; 1 when there is any."""
    paths = sources()
    if not paths:
        print(f"no Python files under {', '.join(TREES)}", file=sys.stderr)
        return 2
    found = [v for p in paths for v in too_long(p)]
    for v in found:
        print(v, file=sys.stderr)
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
