"""Contract across the IPC boundary and the docs, read from source: action names, payload keys, host messages, tool list. Run: cd mcp-server && uv run python3 tests/test_contract.py"""

import ast
import asyncio
import glob
import importlib.metadata
import json
import os
import re
import sys

SERVER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(SERVER_DIR)
sys.path.insert(0, SERVER_DIR)

import ipc  # noqa: E402
import server  # noqa: E402
import tools  # noqa: E402


def read(*parts):
    """A repo file's text."""
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


def tool_props(func):
    """The input schema properties of the @tool a handler function is registered as (empty for a plain function)."""
    for d in func.decorator_list:
        if isinstance(d, ast.Call) and getattr(d.func, "id", None) == "tool" and d.args and isinstance(d.args[0], ast.Constant):
            return set(server.REGISTRY[d.args[0].value].tool.input_schema["properties"])
    return set()


def payload_keys(node, func):
    """The literal keys of a payload expression in a function: its dict's own, and through a name assigned, subscripted
    or updated there, a **spread, observe_payload(...), keys picked from a literal tuple, and a copy of the tool's
    arguments ({k: v for k, v in args.items() if k not in (...)})."""
    if isinstance(node, ast.Dict):
        keys = {k.value for k in node.keys if isinstance(k, ast.Constant)}
        for k, v in zip(node.keys, node.values, strict=True):
            if k is None:
                keys |= payload_keys(v, func)
        return keys
    if isinstance(node, ast.Call) and getattr(node.func, "id", None) == "observe_payload":
        kw = {k.arg: k.value.value for k in node.keywords if isinstance(k.value, ast.Constant)}
        return set(tools.observe_payload({"expect_text": "x", "expect_selector": "x", "expect_url": "x"}, **kw))
    if isinstance(node, ast.DictComp) and isinstance(node.generators[0].iter, ast.Tuple):
        # Keys picked from a literal tuple: ("width", ...) or (("selector", selector), ...)
        firsts = [e.elts[0] if isinstance(e, ast.Tuple) else e for e in node.generators[0].iter.elts]
        return {e.value for e in firsts if isinstance(e, ast.Constant)}
    if isinstance(node, ast.DictComp) and isinstance(node.generators[0].iter, ast.Call) and getattr(node.generators[0].iter.func, "attr", None) == "items":
        # A copy of the tool's arguments minus the names in its `k not in (...)` filter
        left = tool_props(func)
        for cond in node.generators[0].ifs:
            if isinstance(cond, ast.Compare) and isinstance(cond.ops[0], ast.NotIn) and isinstance(cond.comparators[0], ast.Tuple):
                for e in cond.comparators[0].elts:
                    left -= {e.value} if isinstance(e, ast.Constant) else set(getattr(tools, e.value.id)) if isinstance(e, ast.Starred) else set()
        return left
    if not isinstance(node, ast.Name):
        return set()
    keys = set()
    for n in ast.walk(func):
        if isinstance(n, ast.Assign):
            for t in n.targets:
                if isinstance(t, ast.Name) and t.id == node.id:
                    keys |= payload_keys(n.value, func)
                elif isinstance(t, ast.Subscript) and getattr(t.value, "id", None) == node.id and isinstance(t.slice, ast.Constant):
                    keys.add(t.slice.value)
        elif isinstance(n, ast.Call) and getattr(n.func, "attr", None) == "update" and getattr(n.func.value, "id", None) == node.id and n.args:
            keys |= payload_keys(n.args[0], func)
    return keys


def py_calls():
    """Every send_extension_command / send_to_entry / ext_call / ext_send call with a literal action: (file:line, action, payload keys or None)."""
    calls = []
    files = [f for f in glob.glob(os.path.join(SERVER_DIR, "**", "*.py"), recursive=True)
             if f"{os.sep}tests{os.sep}" not in f and f"{os.sep}.venv{os.sep}" not in f]
    for path in files:
        with open(path, encoding="utf-8") as f:
            tree = ast.parse(f.read())
        funcs = [f for f in ast.walk(tree) if isinstance(f, (ast.FunctionDef, ast.AsyncFunctionDef))]
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
            idx = {"send_extension_command": 0, "send_to_entry": 1, "ext_call": 0, "ext_send": 0}.get(name)
            if name in ("ext_call", "ext_send"):
                # ext_call(action, payload, args) / ext_send(action, payload, profile): action and payload positional, so the
                # checks below see them
                assert len(node.args) >= 2, f"{path}:{node.lineno}: {name} needs (action, payload, ...) positionally, got {ast.unparse(node)}"
            if idx is None or len(node.args) <= idx:
                continue
            action = node.args[idx]
            if not (isinstance(action, ast.Constant) and isinstance(action.value, str)):
                # Only the transport (ipc, and tools/results.py's ext_call / ext_send) passes an action through; a tool must
                # name its action, so this test can check it
                assert os.path.relpath(path, SERVER_DIR) in ("ipc.py", os.path.join("tools", "results.py")), f"{path}:{node.lineno}: action must be a string literal"
                continue
            payload = node.args[idx + 1] if len(node.args) > idx + 1 else None
            # The innermost function around the call: where a payload variable is built
            func = min((f for f in funcs if f.lineno <= node.lineno <= f.end_lineno), key=lambda f: f.end_lineno - f.lineno, default=None)
            keys = payload_keys(payload, func) if payload is not None and func is not None else None
            calls.append((f"{os.path.relpath(path, ROOT)}:{node.lineno}", action.value, keys or None))
    return calls




def main():
    # The extension's actions and the payload keys each reads: extension/contract.json (registry.test.mjs checks main.js
    # handles exactly these, and that each handler reads no key the contract doesn't list)
    actions = ipc.ACTION_CONTRACT
    assert len(actions) >= 25 and "ping" in actions and "getTabs" in actions, sorted(actions)
    calls = py_calls()
    sent = {a for _, a, _ in calls}
    assert len(sent) >= 25, sorted(sent)  # the scan found the tools' calls, so the checks below aren't vacuous
    missing = [(where, a) for where, a, _ in calls if a not in actions]
    assert not missing, f"Python sends actions extension/contract.json doesn't have: {missing}"
    print(f"PASS every action Python sends ({len(sent)} names, {len(calls)} call sites) is in the extension's contract ({len(actions)})")

    # Payload keys: every key Python sends (literal, or built up in a payload variable) must be one the action reads, as
    # contract.json lists them (a typo like tabID would otherwise be dropped silently)
    checked = 0
    for where, action, keys in calls:
        if keys is None:
            continue
        reads = set(actions[action]["keys"])
        assert keys <= reads, f"{where}: {action} payload keys {sorted(keys - reads)} aren't read by the action (it reads {sorted(reads)})"
        checked += 1
    assert checked >= 25, checked
    print(f"PASS payload keys are ones the action reads ({checked} call sites, against contract.json)")

    # The other direction: messages the extension sends the host (identify, rename) and the host's ping
    main_js, host = read("extension", "src", "main.js"), read("native-host", "host.py")
    to_host = set(re.findall(r"postMessage\(\{ action: '(\w+)'", main_js))
    assert to_host == {"identify", "rename"}, to_host
    for a in to_host:
        assert re.search(rf"message\.get\('action'\) == '{a}'", host), f"host.py doesn't handle the extension's {a!r} message"
    assert "'action': 'ping'" in host and "ping" in actions and "id: 'ping'" not in main_js
    print("PASS extension -> host messages (identify, rename) are handled; the host's heartbeat ping is a registered action")

    # Docs: every registered tool is in the README table, and the count there is right
    names = [t.name for t in asyncio.run(server.list_tools())]
    readme = read("README.md")
    undocumented = [n for n in names if f"`{n}`" not in readme]
    assert not undocumented, f"tools missing from README.md: {undocumented}"
    m = re.search(r"^## Available MCP Tools \((\d+)\)$", readme, re.M)
    assert m and int(m.group(1)) == len(names), f"README says {m and m.group(1)} tools, the registry has {len(names)}"
    # Only listed tools have a row in the table; hidden ones are named once below it
    rows = "\n".join(line for line in readme.splitlines() if line.startswith("| `browser_"))
    hidden = [n for n, e in server.REGISTRY.items() if e.hidden]
    assert hidden and not [n for n in hidden if f"`{n}`" in rows], f"hidden tools in the README table: {[n for n in hidden if f'`{n}`' in rows]}"
    print(f"PASS README's table lists all {len(names)} listed tools and says so, none of the {len(hidden)} hidden ones")

    # Every test file is named (in backticks) in README's test table
    tests = [os.path.basename(f) for pattern in ("extension/*.test.mjs", "extension/*.test.js", "extension/*.smoke.mjs", "mcp-server/tests/test_*.py")
             for f in glob.glob(os.path.join(ROOT, pattern))]
    assert len(tests) > 25, tests
    missing = sorted(t for t in tests if f"`{t}`" not in readme and f"/{t}`" not in readme)
    assert not missing, f"test files missing from README's test table: {missing}"
    print(f"PASS README names all {len(tests)} test files")

    # One version: extension/manifest.json. pyproject has none of its own and reads it from there (what the old CI
    # "Versions agree" step meant to guard), and the installed package carries it
    manifest = json.loads(read("extension", "manifest.json"))["version"]
    pyproject = read("mcp-server", "pyproject.toml")
    assert re.search(r'^dynamic = \["version"\]$', pyproject, re.M) and not re.search(r"^version\s*=", pyproject, re.M), "pyproject must not pin a version"
    assert re.search(r'^\[tool\.hatch\.version\]\npath = "\.\./extension/manifest\.json"$', pyproject, re.M), "hatch must read the manifest"
    installed = importlib.metadata.version("browser-tabs-mcp")
    assert installed == manifest, f"installed browser-tabs-mcp {installed} != manifest {manifest}"
    # A release bumps the manifest and gives the version its CHANGELOG section (the release workflow checks the tag)
    assert re.search(rf"^## {re.escape(manifest)} \(\d{{4}}-\d\d-\d\d\)$", read("CHANGELOG.md"), re.M), f"CHANGELOG.md has no '## {manifest} (YYYY-MM-DD)' section"
    print(f"PASS version {manifest} lives only in manifest.json; pyproject reads it dynamically; CHANGELOG.md has its section")

    # A removal promise ("until vX.Y", "go in vX.Y") in the README, a tool description or the server's code names a version
    # still to come: agents read them (v3.4.0 still said "until v3.3")
    current = tuple(int(n) for n in manifest.split(".")[:2])
    texts = {"README.md": read("README.md"), **{os.path.relpath(f, ROOT): read(os.path.relpath(f, ROOT))
                                                for f in glob.glob(os.path.join(SERVER_DIR, "**", "*.py"), recursive=True)
                                                if f"{os.sep}tests{os.sep}" not in f and f"{os.sep}.venv{os.sep}" not in f}}
    promises = [(name, m[0], m[1]) for name, text in texts.items() for m in re.findall(r"((?:until|go in) v(\d+\.\d+))", text)]
    past = [(name, p) for name, p, v in promises if tuple(int(n) for n in v.split(".")) <= current]
    assert promises and not past, f"removal promises at or before v{manifest}: {past}"
    print(f"PASS {len(promises)} removal promises name a version after {manifest}")


if __name__ == "__main__":
    main()
