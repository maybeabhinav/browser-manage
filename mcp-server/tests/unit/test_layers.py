"""The server package's layers (architecture.md §1.5) and its layout rules (X1, X2, the one clamp), from each module's AST. Run: cd mcp-server && uv run python3 tests/unit/test_layers.py"""

# Imports are read from the syntax tree (ast), the only source reading the spec asks for (§1.5: "AST test"), never by
# regex. Layers, lowest first: shared/gen, core, transport, files, analysis, tools, app/cli; a module imports its own
# layer or lower, with no cycles, and these rules on top: tools never imports transport (it sees core.reply's
# ExtensionPort), a tools/<area>.py never imports another area (composition goes through pipeline.run_tool), only
# core/clock.py reads time.sleep/monotonic/time, only transport/ opens sockets, only files/ opens files for writing,
# every extension call in tools/ goes through ask/ask_raw (X1), no handler indexes a raw reply (X2), and tools/ has no
# inline clamp (min(max(...)): core.numbers.clamp is the only one).
import ast
import os
import re
from collections.abc import Iterator

HERE = os.path.dirname(os.path.abspath(__file__))
PACKAGE = os.path.join(os.path.dirname(os.path.dirname(HERE)), "browser_manage")
ROOT_NAME = "browser_manage"
RANK = {"shared": 0, "gen": 0, "core": 1, "transport": 2, "files": 3, "analysis": 4, "tools": 5, "app": 6, "cli": 6}
# The tools/ modules that are one tool area each (architecture.md §2.3); the rest of tools/ is shared machinery any area may use
AREAS = {"tabs", "profiles", "reports", "learning", "page", "script", "capture", "record", "download", "actions", "debug", "sheets", "batch"}
WRITE_MODES = set("wax+")


def modules() -> dict[str, str]:
    """Every module of the package: dotted name -> file."""
    out = {}
    for dirpath, dirnames, filenames in os.walk(PACKAGE):
        dirnames[:] = sorted(d for d in dirnames if d != "__pycache__")
        for name in sorted(filenames):
            if name.endswith(".py"):
                rel = os.path.relpath(os.path.join(dirpath, name), os.path.dirname(PACKAGE))[:-3].split(os.sep)
                if rel[-1] == "__init__":
                    rel = rel[:-1]
                out[".".join(rel)] = os.path.join(dirpath, name)
    return out


MODULES = modules()


def tree(name: str) -> ast.Module:
    """A module's syntax tree."""
    with open(MODULES[name], encoding="utf-8") as f:
        return ast.parse(f.read(), MODULES[name])


def is_package(name: str) -> bool:
    """Whether the dotted name is a package (an __init__.py)."""
    return MODULES[name].endswith("__init__.py")


def imports(name: str) -> Iterator[tuple[str, int]]:
    """(absolute module name, line) of every import in a module, relative ones resolved; `from x import y` yields x.y too when that is a module."""
    base = name.split(".") if is_package(name) else name.split(".")[:-1]
    for node in ast.walk(tree(name)):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield alias.name, node.lineno
        elif isinstance(node, ast.ImportFrom):
            mod = ".".join(base[:len(base) - node.level + 1] + ([node.module] if node.module else [])) if node.level else node.module or ""
            yield mod, node.lineno
            for alias in node.names:
                if f"{mod}.{alias.name}" in MODULES:
                    yield f"{mod}.{alias.name}", node.lineno


def layer(name: str) -> str:
    """The layer a module of the package is in (its first part under browser_manage)."""
    parts = name.split(".")
    return parts[1] if len(parts) > 1 else ""


def inner(name: str) -> bool:
    """Whether a dotted name is in the package."""
    return name == ROOT_NAME or name.startswith(ROOT_NAME + ".")


def check_layers_known() -> None:
    """[§1.5] every package module sits in a known layer (no stray top-level module)."""
    stray = [m for m in MODULES if m != ROOT_NAME and layer(m) not in RANK]
    assert not stray, f"modules outside the spec's layers: {stray}"
    for want in ("core.results", "core.numbers", "core.clock", "core.reply", "tools.context", "tools.registry", "tools.pipeline", "tools.args",
                 "files.policy", "files.store", "app", "cli"):
        assert f"{ROOT_NAME}.{want}" in MODULES, f"{ROOT_NAME}.{want} is missing"
    print(f"PASS [§1.5] {len(MODULES)} modules, each in a layer: shared/gen, core, transport, files, analysis, tools, app/cli")


def check_import_order() -> None:
    """[§1.5] a module imports only its own layer or lower ones: shared/gen <- core <- transport <- files <- analysis <- tools <- app/cli."""
    bad = []
    for m in MODULES:
        for target, line in imports(m):
            if inner(target) and layer(target) in RANK and layer(m) in RANK and RANK[layer(target)] > RANK[layer(m)]:
                bad.append(f"{m}:{line} imports {target}")
    assert not bad, "\n".join(bad)
    print("PASS [§1.5] no module imports a higher layer")


def check_no_cycles() -> None:
    """[§1.5] the package's import graph has no cycle."""
    graph = {m: sorted({t for t, _ in imports(m) if t in MODULES and t != m}) for m in MODULES}
    state: dict[str, int] = {}
    stack: list[str] = []

    def visit(m: str) -> None:
        """Depth-first; a node seen on the current path closes a cycle."""
        state[m] = 1
        stack.append(m)
        for t in graph[m]:
            # A package's own submodules import through it (from . import x): a parent <- child edge is no cycle
            if t == m.rsplit(".", 1)[0] and is_package(t):
                continue
            if state.get(t) == 1:
                raise AssertionError("import cycle: " + " -> ".join(stack[stack.index(t):] + [t]))
            if t not in state:
                visit(t)
        stack.pop()
        state[m] = 2
    for m in graph:
        if m not in state:
            visit(m)
    print("PASS [§1.5] no import cycles")


def check_tools_never_import_transport() -> None:
    """[§1.5] tools/ never imports transport/: it calls the extension only through core.reply.ExtensionPort (ToolContext.ext)."""
    bad = [f"{m}:{line} imports {t}" for m in MODULES if layer(m) == "tools" for t, line in imports(m) if layer(t) == "transport" and inner(t)]
    assert not bad, "\n".join(bad)
    print("PASS [§1.5] tools/ imports nothing from transport/")


def check_areas_independent() -> None:
    """[§1.5] a tools/<area>.py imports no other area module: composition goes through pipeline.run_tool."""
    bad = []
    for m in MODULES:
        if layer(m) == "tools" and m.split(".")[-1] in AREAS:
            for t, line in imports(m):
                if inner(t) and layer(t) == "tools" and t.split(".")[-1] in AREAS and t != m:
                    bad.append(f"{m}:{line} imports {t}")
    assert not bad, "\n".join(bad)
    print("PASS [§1.5] tool area modules don't import each other")


def attr_chain(node: ast.AST) -> str:
    """'a.b.c' for an attribute chain on a name, else ''."""
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    return ".".join([node.id, *reversed(parts)]) if isinstance(node, ast.Name) else ""


def check_clock_only() -> None:
    """[§1.5] only core/clock.py reads time.sleep, time.monotonic or time.time: everything else gets the injected Clock."""
    bad = []
    for m in MODULES:
        if m == f"{ROOT_NAME}.core.clock":
            continue
        for node in ast.walk(tree(m)):
            if isinstance(node, ast.Attribute) and attr_chain(node) in ("time.sleep", "time.monotonic", "time.time"):
                bad.append(f"{m}:{node.lineno} {attr_chain(node)}")
            if isinstance(node, ast.ImportFrom) and node.module == "time" and {a.name for a in node.names} & {"sleep", "monotonic", "time"}:
                bad.append(f"{m}:{node.lineno} from time import ...")
    assert not bad, "\n".join(bad)
    print("PASS [§1.5] time.sleep/monotonic/time appear only in core/clock.py")


def check_sockets_only_in_transport() -> None:
    """[§1.5] only transport/ opens sockets (imports socket)."""
    bad = [f"{m}:{line}" for m in MODULES if layer(m) != "transport" for t, line in imports(m) if t == "socket"]
    assert not bad, "\n".join(bad)
    print("PASS [§1.5] only transport/ imports socket")


def write_mode(call: ast.Call) -> bool:
    """Whether an open(...) call's mode (second argument or mode=) writes: a literal with w, a, x or +, or a mode that isn't a literal."""
    arg = call.args[1] if len(call.args) > 1 else next((k.value for k in call.keywords if k.arg == "mode"), None)
    if arg is None:
        return False
    return not isinstance(arg, ast.Constant) or bool(WRITE_MODES & set(str(arg.value)))


def check_writes_only_in_files() -> None:
    """[§1.5] only files/ opens paths for writing (open() in a write mode, os.open, os.fdopen, mkstemp): everything else goes through files.store."""
    bad = []
    for m in MODULES:
        if layer(m) == "files":
            continue
        for node in ast.walk(tree(m)):
            if not isinstance(node, ast.Call):
                continue
            name = attr_chain(node.func) if isinstance(node.func, ast.Attribute) else node.func.id if isinstance(node.func, ast.Name) else ""
            if (name == "open" and write_mode(node)) or name in ("os.open", "os.fdopen", "tempfile.mkstemp", "tempfile.mkdtemp", "os.replace", "os.rename"):
                bad.append(f"{m}:{node.lineno} {name}")
    assert not bad, "\n".join(bad)
    print("PASS [§1.5] files are written only from files/")


def is_ext_call(node: ast.Call) -> bool:
    """Whether a call is ExtensionPort.call on a context's port (ctx.ext.call, ext.call, self.ext.call)."""
    func = node.func
    if not (isinstance(func, ast.Attribute) and func.attr == "call"):
        return False
    target = attr_chain(func.value)
    return target == "ext" or target.endswith(".ext")


def check_every_extension_call_through_ask() -> None:
    """[X1] in tools/, only tools/context.py calls the port (ctx.ext.call): every other extension call goes through ask/ask_raw."""
    bad, seen = [], 0
    for m in MODULES:
        if layer(m) != "tools":
            continue
        for node in ast.walk(tree(m)):
            if isinstance(node, ast.Call) and is_ext_call(node):
                seen += 1
                if m != f"{ROOT_NAME}.tools.context":
                    bad.append(f"{m}:{node.lineno} {ast.unparse(node.func)}")
    assert not bad, "\n".join(bad)
    assert seen, "tools/context.py makes no ext.call: the rule would hold vacuously"
    print("PASS [X1] the extension port is called only inside tools/context.py (ask/ask_raw)")


def is_ask_raw(node: ast.AST) -> bool:
    """Whether a node is a call of ask_raw (bare or as an attribute)."""
    return isinstance(node, ast.Call) and ((isinstance(node.func, ast.Name) and node.func.id == "ask_raw")
                                           or (isinstance(node.func, ast.Attribute) and node.func.attr == "ask_raw"))


def check_no_raw_reply_indexing() -> None:
    """[X2] no handler indexes a raw reply: a name bound to ask_raw(...) is never subscripted, nor its .value."""
    bad = []
    for m in MODULES:
        if layer(m) != "tools" or m == f"{ROOT_NAME}.tools.context":
            continue
        for fn in ast.walk(tree(m)):
            if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            raw = {t.id for node in ast.walk(fn) if isinstance(node, ast.Assign) and is_ask_raw(node.value)
                   for t in node.targets if isinstance(t, ast.Name)}
            for node in ast.walk(fn):
                if isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Load):
                    base = node.value.value if isinstance(node.value, ast.Attribute) and node.value.attr == "value" else node.value
                    if is_ask_raw(base) or (isinstance(base, ast.Name) and base.id in raw):
                        bad.append(f"{m}:{node.lineno} {ast.unparse(node)}")
    assert not bad, "\n".join(bad)
    print("PASS [X2] no raw reply from ask_raw is indexed in tools/ (fields go through reply_fields)")


def check_one_clamp() -> None:
    """[core/numbers] tools/ has no inline clamp: no min(max(...)) or max(min(...)); core.numbers.clamp is the one."""
    bad = []
    for m in MODULES:
        if layer(m) != "tools":
            continue
        for node in ast.walk(tree(m)):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ("min", "max"):
                other = "max" if node.func.id == "min" else "min"
                if any(isinstance(a, ast.Call) and isinstance(a.func, ast.Name) and a.func.id == other for a in node.args):
                    bad.append(f"{m}:{node.lineno} {ast.unparse(node)[:80]}")
    assert not bad, "\n".join(bad)
    print("PASS [core/numbers] no min(max(...)) clamp inlined in tools/")


def top_names(name: str) -> set[str]:
    """The functions and classes a module defines at its top level, a leading underscore dropped."""
    return {n.name.lstrip("_") for n in tree(name).body if isinstance(n, (ast.FunctionDef, ast.ClassDef))}


def check_transport_reuses_core() -> None:
    """[R6-ST-S1] transport/ defines nothing core/ already does (the Clock protocol, profile key/label/match, the clamp): it imports them."""
    core = {n for m in MODULES if layer(m) == "core" for n in top_names(m)}
    copies = [f"{m}: {n}" for m in MODULES if layer(m) == "transport" for n in sorted(top_names(m) & core)]
    assert not copies, f"transport/ re-declares core/: {copies}"
    print("PASS [R6-ST-S1] transport/ re-declares no core/ function or class (Clock, key, label, match, clamp come from core/)")


def check_catalog_lists_once() -> None:
    """[R6-ST-S6] tools/catalog.py imports each tool area once (re-exported) and restates them nowhere; no module keeps an unused TOOL_MODULES."""
    body = tree(f"{ROOT_NAME}.tools.catalog").body
    imported = [a.name for n in body if isinstance(n, ast.ImportFrom) and n.level == 1 and not n.module for a in n.names]
    assert sorted(imported) == sorted(AREAS) and len(set(imported)) == len(imported), imported
    restated = [ast.unparse(n)[:80] for n in body if isinstance(n, ast.Assign) and isinstance(n.value, (ast.Tuple, ast.List))]
    assert not restated, f"catalog.py restates its imports: {restated}"
    kept = [m for m in MODULES for n in tree(m).body if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "TOOL_MODULES" for t in n.targets)]
    assert not kept, f"TOOL_MODULES (an unused copy of catalog's list) in {kept}"
    print(f"PASS [R6-ST-S6] catalog.py imports the {len(imported)} tool areas once, in listing order, restated nowhere; no TOOL_MODULES copy")


# PV1 (§3.5): URL literals the server may hold. The browser's own pages, GitHub (the PR lookups gh makes when
# check_prs=true) and Google Docs paths matched on the open tab; generated modules are checked from their sources
URL = re.compile(r"\b([a-z][a-z0-9+.-]*)://([A-Za-z0-9.-]*)")
URL_SCHEMES = {"chrome", "edge", "about", "devtools", "view-source", "chrome-untrusted", "chrome-extension", "extension"}
URL_HOSTS = {"github.com", "docs.google.com"}
GENERATED = {f"{ROOT_NAME}.shared.contract", f"{ROOT_NAME}.gen.page_fns"}


def check_url_literals() -> None:
    """[PV1] the server's code names no URL but the browser's own pages, github.com (gh PR lookups) and docs.google.com (Sheets tabs)."""
    bad = []
    for m in MODULES:
        if m in GENERATED:
            continue
        for node in ast.walk(tree(m)):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                for scheme, host in URL.findall(node.value):
                    if scheme not in URL_SCHEMES and host not in URL_HOSTS:
                        bad.append(f"{m}:{node.lineno} {scheme}://{host}")
    assert not bad, "\n".join(bad)
    print("PASS [PV1] no URL literal in the server beyond browser pages, github.com and docs.google.com")


def first_expr(src: str) -> ast.AST:
    """The expression of a one-line source."""
    stmt = ast.parse(src).body[0]
    assert isinstance(stmt, ast.Expr)
    return stmt.value


def check_rules_bite() -> None:
    """[§1.5] the rule helpers see what they police: a time.time, an ext.call, a write-mode open and an ask_raw index are found."""
    sample = ast.parse("import time\nx = time.time()\n")
    assert any(isinstance(n, ast.Attribute) and attr_chain(n) == "time.time" for n in ast.walk(sample))
    ext, other = first_expr("ctx.ext.call('getTabs', {}, profile=None)"), first_expr("ctx.files.call()")
    assert isinstance(ext, ast.Call) and is_ext_call(ext) and isinstance(other, ast.Call) and not is_ext_call(other)
    wb, rd = first_expr("open(p, 'wb')"), first_expr("open(p)")
    assert isinstance(wb, ast.Call) and write_mode(wb) and isinstance(rd, ast.Call) and not write_mode(rd)
    assert URL.findall("see https://evil.example/x and edge://newtab/") == [("https", "evil.example"), ("edge", "newtab")]
    assert is_ask_raw(first_expr("ask_raw(ctx, 'getTabs', {}, args)")) and is_ask_raw(first_expr("context.ask_raw(ctx, 'x', {}, a)"))
    print("PASS [§1.5] the AST helpers find a time.time, an ext.call, a write-mode open and an ask_raw call in samples")


def main() -> None:
    """Run every check."""
    failed = []
    for check in (check_layers_known, check_import_order, check_no_cycles, check_tools_never_import_transport, check_areas_independent,
                  check_clock_only, check_sockets_only_in_transport, check_writes_only_in_files, check_every_extension_call_through_ask,
                  check_no_raw_reply_indexing, check_one_clamp, check_transport_reuses_core, check_catalog_lists_once, check_url_literals, check_rules_bite):
        try:
            check()
        except AssertionError as e:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}: {e}")
    assert not failed, f"failed: {failed}"
    print("ALL PASS")


if __name__ == "__main__":
    main()
