"""The tools package's layout: import directions, a logic-free facade, dispatch's one tab_id check, ext_call. Run: cd mcp-server && uv run python3 tests/test_tools_layout.py"""

import ast
import asyncio
import copy
import glob
import importlib
import inspect
import os
import sys
import tempfile
import textwrap
import types

# Must be set before ipc/tools import: they read it once
os.environ["TAB_MANAGER_DIR"] = tempfile.mkdtemp(prefix="tm-layout-")
SERVER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS_DIR = os.path.join(SERVER_DIR, "tools")
sys.path.insert(0, SERVER_DIR)

import ipc  # noqa: E402
import server  # noqa: E402,F401  (registers every tool)
import tools  # noqa: E402
from tools import REGISTRY, TAB_ID, Failed, dispatch, ext_call, ext_send, schema, text, tool  # noqa: E402

FACADE = "__init__"
# Where each public name lives; the facade re-exports them all: every name v3.3.0's tools/__init__.py offered, plus ext_call and ext_send
HOMES = {
    "results": {"Args", "Content", "Failed", "text", "text_of", "as_json", "fail", "ext_error", "ext_result", "ext_call", "ext_send", "unwrap",
                "tab_id_error"},
    "shapes": {"Tab", "as_list", "tab_list", "tab_row"},
    "schemas": {"PROFILE_PROP", "schema", "TAB_ID", "TAB_IDS", "REF_PROP", "OBSERVE_PROPS", "OBSERVE_TIMEOUT_MS", "OBSERVE_TIMEOUT_RANGE_MS",
                "observe_payload"},
    "files": {"guarded_dirs", "new_tmp_file", "out_path_error", "path_policy_error", "write_out"},
    "registry": {"Handler", "Entry", "REGISTRY", "tool", "listed"},
    "args": {"ARG_SYNONYMS", "ARG_HINTS", "TOOL_SYNONYMS", "NUMBER_RE", "unknown_tool_error", "coerce", "prepare"},
    "handles": {"HANDLE_RE", "resolve_handles"},
    "dispatch": {"dispatch"},
}
# The import table: the tools.* modules each core module may import (tool modules: any core or tool module, never the facade)
ALLOWED = {"results": set(), "shapes": set(), "schemas": set(), "files": set(), "registry": {"results"}, "args": {"registry"},
           "handles": {"results"}, "dispatch": {"registry", "args", "handles", "results"}}
CORE = set(ALLOWED)
MODULES = sorted(os.path.splitext(os.path.basename(f))[0] for f in glob.glob(os.path.join(TOOLS_DIR, "*.py")))
TOOL_MODULES = sorted(set(MODULES) - CORE - {FACADE})
# The 14 tools whose handlers checked tab_id themselves in v3.3.0 (tab_id in their schema's required): dispatch checks it now
NEEDS_TAB = {"browser_action", "browser_debug", "browser_download", "browser_find", "browser_get_page_text", "browser_read_console",
             "browser_read_network", "browser_read_page", "browser_record", "browser_screenshot", "browser_set_viewport",
             "browser_sheets_write", "browser_upload", "browser_wait_for"}
TAB_MSG = "Error: tab_id (integer) is required"
TEMP_TOOL = "zz_layout_needs_tab"


def read(*parts):
    """A file's text, relative to mcp-server/."""
    with open(os.path.join(SERVER_DIR, *parts), encoding="utf-8") as f:
        return f.read()


def parse(module):
    """The AST of tools/<module>.py."""
    return ast.parse(read("tools", module + ".py"))


def run(name, args):
    """Dispatch one tool call."""
    return asyncio.run(dispatch(name, args))


def texts(content):
    """The text of every block."""
    return [c.text for c in content]


def binds_module(name):
    """Whether `from tools import <name>` binds a submodule (not a facade name like dispatch, which shadows its module)."""
    bound = getattr(tools, name, None)
    return isinstance(bound, types.ModuleType) if bound is not None else name in MODULES


def tools_imports(tree):
    """(line, target, how) per import of the tools package: target a submodule or FACADE; how 'names', 'module' or 'facade'."""
    out = []
    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            for a in n.names:
                if a.name == "tools":
                    out.append((n.lineno, FACADE, "facade"))
                elif a.name.startswith("tools."):
                    out.append((n.lineno, a.name.split(".")[1], "module"))
        elif isinstance(n, ast.ImportFrom) and n.level <= 1:
            full = ("tools" + (f".{n.module}" if n.module else "")) if n.level == 1 else (n.module or "")
            if full == "tools":
                for a in n.names:
                    out.append((n.lineno, a.name, "module") if binds_module(a.name) else (n.lineno, FACADE, "facade"))
            elif full.startswith("tools."):
                out.append((n.lineno, full.split(".")[1], "names"))
    return out


def find_cycle(graph):
    """Modules forming an import cycle in graph (module -> imported modules), or None."""
    state = {}

    def visit(m, path):
        state[m] = "open"
        for t in sorted(graph.get(m, ())):
            if state.get(t) == "open":
                return path[path.index(t):] + [t]
            if t not in state and (cycle := visit(t, path + [t])):
                return cycle
        state[m] = "done"
        return None

    for m in sorted(graph):
        if m not in state and (cycle := visit(m, [m])):
            return cycle
    return None


def top_level_names(tree):
    """Names a module defines at top level (def, class, assignment)."""
    names = set()
    for s in tree.body:
        if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(s.name)
        elif isinstance(s, ast.Assign):
            names |= {t.id for t in s.targets if isinstance(t, ast.Name)}
        elif isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name):
            names.add(s.target.id)
    return names


def calls_to(tree, name):
    """Lines that call `name` (bare or as an attribute)."""
    return [n.lineno for n in ast.walk(tree) if isinstance(n, ast.Call) and name in (getattr(n.func, "id", None), getattr(n.func, "attr", None))]


def recorder(seen):
    """A tool handler that only records its arguments."""
    async def handler(args):
        seen.append(args)
        return [text("ran")]
    return handler


def check_layering():
    """The import table read from source: allowed directions, no cycle, tool modules import names from submodules only."""
    missing = sorted(CORE - set(MODULES))
    assert not missing, f"tools/ lacks the modules {missing}"
    graph, bad = {}, []
    for m in MODULES:
        found = tools_imports(parse(m))
        graph[m] = {t for _, t, _ in found}
        for line, t, how in found:
            where, what = f"tools/{m}.py:{line}", "the tools facade" if t == FACADE else f"tools.{t}"
            if m in CORE and t not in ALLOWED[m]:
                bad.append(f"{where} imports {what}; tools.{m} may import only {sorted(ALLOWED[m]) or 'no tools module'}")
            elif m == FACADE and t not in CORE:
                bad.append(f"{where}: the facade re-imports the core modules {sorted(CORE)} only, not {what}")
            elif m in TOOL_MODULES and how == "facade":
                bad.append(f"{where}: a tool module imports from the tools facade (`from tools import <name>` / `import tools`); "
                           "import the name from its submodule (tools.results, tools.schemas, ...)")
            elif m in TOOL_MODULES and t in CORE and how == "module":
                bad.append(f"{where} imports the module {what}: import its names (`from {what} import ...`), so test_contract sees bare calls")
    for name in ("ipc", "analysis"):
        bad += [f"{name}.py:{line} imports tools; ipc and analysis never do" for line, _, _ in tools_imports(ast.parse(read(name + ".py")))]
    assert not bad, "\n".join(bad)
    cycle = find_cycle(graph)
    assert not cycle, f"import cycle in tools: {' -> '.join(cycle)}"
    # The transport is looked up in ipc at call time, by tools.results.ext_send only: a test patches ipc.send_extension_command
    # once and reaches every tool. A module binding its own (from ipc import send_extension_command) would escape that patch
    binders = [f"tools/{m}.py:{n.lineno}" for m in MODULES for n in ast.walk(parse(m))
               if (isinstance(n, ast.ImportFrom) and n.module == "ipc" and "send_extension_command" in {a.name for a in n.names})
               or (isinstance(n, ast.Name) and n.id == "send_extension_command")
               or (isinstance(n, ast.Attribute) and n.attr == "send_extension_command" and m != "results")]
    assert not binders, f"call the extension through tools.results (ext_call / ext_send), not send_extension_command: {binders}"
    print(f"PASS import directions: {len(CORE)} core modules follow the table, {len(TOOL_MODULES)} tool modules import names from "
          "submodules (never the facade), ipc/analysis import no tools, no cycle")


def check_homes():
    """Each public name is defined once, in its module, and the facade's name is that same object."""
    defined = {m: top_level_names(parse(m)) for m in CORE}
    for home, names in HOMES.items():
        module = importlib.import_module(f"tools.{home}")
        for n in sorted(names):
            where = sorted(m for m in CORE if n in defined[m])
            assert where == [home], f"{n} must be defined once, in tools/{home}.py; defined in {where or 'no core module'}"
            assert getattr(tools, n) is getattr(module, n), f"tools.{n} is not tools.{home}.{n}"
    print(f"PASS all {sum(map(len, HOMES.values()))} public names live in their module, once, and the facade re-exports those objects")


def check_facade():
    """tools/__init__.py: a docstring naming it the facade, `from tools.<module> import ...` and __all__, nothing else."""
    tree = parse(FACADE)
    doc = ast.get_docstring(tree)
    assert doc and "facade" in doc.lower(), f"tools/__init__.py's docstring must say it is the facade: {doc!r}"
    logic = [f"line {n.lineno}: {type(n).__name__}" for n in ast.walk(tree)
             if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda))]
    assert not logic, f"tools/__init__.py defines functions/classes: {logic}"
    bad = []
    for s in tree.body[1:]:
        if isinstance(s, ast.ImportFrom) and (s.level == 1 or (s.module or "").startswith("tools.")):
            continue
        target = s.targets[0] if isinstance(s, ast.Assign) and len(s.targets) == 1 else s.target if isinstance(s, ast.AnnAssign) else None
        if getattr(target, "id", None) == "__all__" and isinstance(s.value, (ast.List, ast.Tuple)) \
                and all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in s.value.elts):
            continue
        bad.append(f"line {s.lineno}: {ast.unparse(s).splitlines()[0]}")
    assert not bad, "tools/__init__.py holds more than re-imports and __all__:\n" + "\n".join(bad)
    exported = list(tools.__all__)
    dupes = sorted({n for n in exported if exported.count(n) > 1})
    absent = [n for n in exported if not hasattr(tools, n)]
    missing = sorted(set().union(*HOMES.values()) - set(exported))
    assert not dupes and not absent, f"tools.__all__: listed twice {dupes}, not in the package {absent}"
    assert not missing, f"tools.__all__ lacks {missing} (every public name of v3.3.0's tools, plus ext_call)"
    assert "send_extension_command" not in exported, "tools.__all__ must not re-export send_extension_command"
    print(f"PASS facade: docstring, re-imports and __all__ only ({len(exported)} names, every v3.3.0 public name and ext_call)")


def check_needs_tab():
    """tool() sets Entry.needs_tab from the schema's required list: exactly v3.3.0's 14 self-checking tools."""
    wrong = sorted(n for n, e in REGISTRY.items()
                   if not isinstance(e.needs_tab, bool) or e.needs_tab != ("tab_id" in e.tool.input_schema.get("required", [])))
    assert not wrong, f"needs_tab doesn't match `tab_id in required` for {wrong}"
    flagged = {n for n, e in REGISTRY.items() if e.needs_tab}
    assert flagged == NEEDS_TAB, f"needs_tab: extra {sorted(flagged - NEEDS_TAB)}, missing {sorted(NEEDS_TAB - flagged)}"
    assert REGISTRY["browser_run_script"].needs_tab is False
    free = "zz_layout_free"
    tool(free, "layout test tool", schema({**TAB_ID}), hidden=True)(recorder([]))
    try:
        assert REGISTRY[free].needs_tab is False, "a tool with an optional tab_id must not need one"
    finally:
        del REGISTRY[free]
    print(f"PASS needs_tab = tab_id in the schema's required: the {len(NEEDS_TAB)} tools that checked it themselves, not browser_run_script")


def check_dispatch():
    """dispatch: unknown tool, then handle names, then the tab_id check (handler not called), then the handler."""
    out = run("zz_no_such_tool", {})
    assert isinstance(out, Failed) and texts(out)[0].startswith("Error: unknown tool zz_no_such_tool."), out
    calls = []
    tool(TEMP_TOOL, "layout test tool", schema({**TAB_ID}, required=["tab_id"]), hidden=True)(recorder(calls))
    saved, resolved = ipc.send_extension_command, []
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: resolved.append((action, payload, profile)) or {"tabId": 812}
    try:
        assert REGISTRY[TEMP_TOOL].needs_tab is True, "tool() must set needs_tab for a schema requiring tab_id"
        for bad in ({}, {"tab_id": None}, {"tab_id": 1.5}, {"tab_id": [1]}):
            out = run(TEMP_TOOL, {**bad, "profile": "p"})
            assert isinstance(out, Failed) and texts(out) == [TAB_MSG] and not calls, (bad, out, calls)
        for good in (5, "5", " 5 "):
            out = run(TEMP_TOOL, {"tab_id": good, "profile": "p"})
            assert texts(out) == ["ran"] and calls[-1]["tab_id"] == 5 and type(calls[-1]["tab_id"]) is int, (good, out, calls)
        # Handle names resolve first (through ext_send, so ipc's patched transport), so the check sees the int
        out = run(TEMP_TOOL, {"tab_id": "stmt", "profile": "p"})
        assert texts(out) == ["ran"] and calls[-1]["tab_id"] == 812 and resolved == [("resolveTab", {"name": "stmt"}, "p")], (out, resolved)
        # A string that is no name fails in resolve_handles, before the tab check
        n = len(calls)
        out = run(TEMP_TOOL, {"tab_id": "my tab", "profile": "p"})
        assert isinstance(out, Failed) and "is neither a tab id nor a handle name" in texts(out)[0] and len(calls) == n, out
    finally:
        ipc.send_extension_command = saved
        del REGISTRY[TEMP_TOOL]
    # The real tools: dispatch answers before their handlers run
    for name in sorted(NEEDS_TAB):
        entry, seen = REGISTRY[name], []
        REGISTRY[name] = swapped = copy.copy(entry)
        swapped.handler = recorder(seen)
        try:
            out = run(name, {"profile": "p"})
        finally:
            REGISTRY[name] = entry
        assert isinstance(out, Failed) and texts(out) == [TAB_MSG] and not seen, (name, out)
    # browser_run_script isn't checked by dispatch: its own message without a tab, info=true needs none
    saved, sent = ipc.send_extension_command, []
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: sent.append(action) or {"allowed": []}
    try:
        out = run("browser_run_script", {"code": "1", "profile": "p"})
        assert texts(out) == ["Error: tab_id (integer) and code (non-empty string) are required (or info=true)"] and not sent, out
        out = run("browser_run_script", {"info": True, "profile": "p"})
        assert not isinstance(out, Failed) and sent == ["getScriptInfo"], (out, sent)
    finally:
        ipc.send_extension_command = saved
    print("PASS dispatch: unknown tool, handle names, then tab_id (missing/None/1.5/[1] refused without the handler; 5, '5', names run it); "
          "run_script keeps its own message")


def check_no_handler_tab_check():
    """No handler, and nothing else in a tool module, calls tab_id_error: dispatch's check is the only one."""
    hits = [f"{name} ({inspect.getsourcefile(e.handler)})" for name, e in REGISTRY.items()
            if calls_to(ast.parse(textwrap.dedent(inspect.getsource(e.handler))), "tab_id_error")]
    hits += [f"tools/{m}.py:{line}" for m in TOOL_MODULES for line in calls_to(parse(m), "tab_id_error")]
    assert not hits, f"tab_id_error called outside dispatch: {hits}"
    assert calls_to(parse("dispatch"), "tab_id_error"), "tools/dispatch.py doesn't call tab_id_error"
    print(f"PASS no handler calls tab_id_error ({len(REGISTRY)} handlers, {len(TOOL_MODULES)} tool modules); dispatch does")


def check_ext_call():
    """ext_call: the result table, one send with the payload as is, profile forwarded, timeout passed only when not None."""
    calls, answer = [], [None]

    def send(*a, **kw):
        calls.append((a, kw))
        return answer[0]

    same = object()
    boom = ["Error: boom", '{"retryable": true}']
    rows = [({"ok": True}, {}, same), ({"ok": True}, {"expect": object}, same),
            *[({"error": "boom", "retryable": True}, kw, boom) for kw in ({}, {"expect": dict}, {"expect": list}, {"expect": object})],
            *[({"error": "boom"}, kw, ["Error: boom"]) for kw in ({}, {"expect": list}, {"expect": object})],
            ([1, 2], {}, ["Error: unexpected result: [1, 2]"]), ([1, 2], {"expect": dict}, ["Error: unexpected result: [1, 2]"]),
            ([1, 2], {"expect": list}, same), ([1, 2], {"expect": object}, same),
            (None, {}, ["Error: unexpected result: None"])]
    payload, args = {"tabId": 5}, {"tab_id": 5, "profile": "p"}
    # The transport is ipc's, looked up at each call: patching it there is the one patch every tool sees
    saved, ipc.send_extension_command = ipc.send_extension_command, send
    try:
        for value, kw, want in rows:
            calls.clear()
            answer[0] = value
            out = ext_call("readPage", payload, args, **kw)
            assert calls == [(("readPage", payload), {"profile": "p"})] and calls[0][0][1] is payload, (value, kw, calls)
            if want is same:
                assert out is value and not isinstance(out, Failed), (value, kw, out)
            else:
                assert isinstance(out, Failed) and texts(out) == want and all(c.type == "text" for c in out), (value, kw, out)
        answer[0] = {"ok": True}
        for kw, want_kw in (({}, {"profile": "p"}), ({"timeout": None}, {"profile": "p"}), ({"timeout": 0}, {"profile": "p", "timeout": 0}),
                            ({"timeout": 42.5}, {"profile": "p", "timeout": 42.5})):
            calls.clear()
            ext_call("readPage", payload, args, **kw)
            assert calls == [(("readPage", payload), want_kw)], (kw, calls)
        calls.clear()
        ext_call("getTabs", {}, {}, expect=list)
        assert calls == [(("getTabs", {}), {"profile": None})], calls
        # ext_send: the answer as is (no check), the same forwarding
        calls.clear()
        answer[0] = {"error": "boom"}
        assert ext_send("getTabs", {}, "p") == {"error": "boom"} and ext_send("getTabs", {}, None, timeout=3) == {"error": "boom"}
        assert calls == [(("getTabs", {}), {"profile": "p"}), (("getTabs", {}), {"timeout": 3, "profile": None})], calls
        # Through a real tool
        calls.clear()
        answer[0] = {"error": "boom", "retryable": True}
        out = run("browser_read_page", {"tab_id": 5, "profile": "p"})
        assert isinstance(out, Failed) and texts(out) == boom and [(c[0][0], c[1]["profile"]) for c in calls] == [("readPage", "p")], (out, calls)
    finally:
        ipc.send_extension_command = saved
    # Signature: action, payload, args positional; timeout and expect keyword-only; typed with two @overloads
    params = list(inspect.signature(ext_call).parameters.values())
    assert len(params) == 5 and all(p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD) for p in params[:3]), params
    assert [(p.name, p.kind, p.default) for p in params[3:]] == [("timeout", inspect.Parameter.KEYWORD_ONLY, None),
                                                                 ("expect", inspect.Parameter.KEYWORD_ONLY, dict)], params
    defs = [s for s in parse("results").body if isinstance(s, ast.FunctionDef) and s.name == "ext_call"]
    overloads = [d for d in defs if any("overload" in (getattr(x, "id", None), getattr(x, "attr", None)) for x in d.decorator_list)]
    assert len(defs) == 3 and len(overloads) == 2, f"ext_call: {len(overloads)} @overload stubs of {len(defs)} defs (want 2 + the body)"
    # No tool module keeps a transport of its own (check_layering reads the source; this checks the loaded modules)
    own = [m for m in TOOL_MODULES + sorted(CORE) if hasattr(importlib.import_module(f"tools.{m}"), "send_extension_command")]
    assert not own, f"tools modules with their own send_extension_command: {own}"
    users = [m for m in TOOL_MODULES if calls_to(parse(m), "ext_call") or calls_to(parse(m), "ext_send")]
    sites = sum(len(calls_to(parse(m), "ext_call")) + len(calls_to(parse(m), "ext_send")) for m in users + ["handles"])
    print(f"PASS ext_call: {len(rows)} result rows, payload passed as is, profile forwarded, timeout only when not None; "
          f"{sites} call sites in {len(users) + 1} modules, all through ipc's transport at call time")


def main():
    check_layering()
    check_homes()
    check_facade()
    check_needs_tab()
    check_dispatch()
    check_no_handler_tab_check()
    check_ext_call()


if __name__ == "__main__":
    main()
