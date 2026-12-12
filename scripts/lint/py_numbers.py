"""§3.8: no numeric literal >= 100 in browser_manage/tools outside module constants. Run: scripts/test.sh lint"""

import ast
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TOOLS = os.path.join(ROOT, "mcp-server", "browser_manage", "tools")
LIMIT = 100


def big(node: ast.AST) -> float | None:
    """The value of a numeric literal at or past LIMIT (a negative one by its size), else None."""
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        node = node.operand
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return float(node.value) if abs(node.value) >= LIMIT else None
    return None


def constant_lines(tree: ast.Module) -> set[int]:
    """Lines of module-level `NAME = ...` / `NAME: T = ...` statements with an upper-case name (the constants)."""
    lines: set[int] = set()
    for stmt in tree.body:
        targets = stmt.targets if isinstance(stmt, ast.Assign) else []
        if isinstance(stmt, ast.AnnAssign):
            targets = [stmt.target]
        if targets and all(isinstance(t, ast.Name) and t.id.isupper() for t in targets):
            lines.update(range(stmt.lineno, (stmt.end_lineno or stmt.lineno) + 1))
    return lines


def violations(path: str) -> list[str]:
    """`file:line: N` for every big literal in path outside its module-level constants."""
    with open(path, encoding="utf-8") as f:
        tree = ast.parse(f.read(), path)
    allowed = constant_lines(tree)
    rel = os.path.relpath(path, ROOT)
    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.UnaryOp) and big(node.operand) is not None:
            continue  # reported once, as the operand
        value = big(node)
        line = getattr(node, "lineno", 0)
        if value is not None and line not in allowed:
            found.append(f"{rel}:{line}: {value:g} (name it: a module-level constant, or the contract's)")
    return found


def main(tools_dir: str = TOOLS) -> int:
    """Check every module under tools_dir; print each violation; 1 when there is any."""
    paths = sorted(os.path.join(d, n) for d, _, names in os.walk(tools_dir) for n in names if n.endswith(".py"))
    if not paths:
        print(f"no Python files under {tools_dir}", file=sys.stderr)
        return 2
    found = [v for p in paths for v in violations(p)]
    for v in found:
        print(v, file=sys.stderr)
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
