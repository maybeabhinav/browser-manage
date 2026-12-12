"""Argument hygiene, pure: shell-typed values coerced by schema, unknown arguments and tools refused with a did-you-mean. Run: cd mcp-server && uv run python3 tests/test_args.py"""

import asyncio
import contextlib
import io
import json
import os
import sys
import tempfile
import types

# Must be set before ipc/tools import: they read it once
os.environ["TAB_MANAGER_DIR"] = tempfile.mkdtemp(prefix="tm-args-")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import ipc  # noqa: E402
import server  # noqa: E402,F401  (registers every tool)
import tools.profiles as profiles  # noqa: E402
from tools.schemas import clamp  # noqa: E402
from tools import REGISTRY, Failed, coerce, dispatch, prepare, unknown_tool_error  # noqa: E402

STRING, INTEGER, NUMBER, BOOLEAN = {"type": "string"}, {"type": "integer"}, {"type": "number"}, {"type": "boolean"}
REAL_SEND = ipc.send_extension_command


def check_coercion_table():
    # Every row of the spec's §0 table: what mcp-call produced -> what the tool gets
    rows = [
        (STRING, 5551234, "5551234"), (STRING, 20530.62, "20530.62"), (STRING, True, "true"), (STRING, False, "false"),
        (INTEGER, "12", 12), (INTEGER, " 12 ", 12), (INTEGER, 12.0, 12),
        (NUMBER, "1.5", 1.5), (NUMBER, "12", 12),
        (BOOLEAN, "true", True), (BOOLEAN, "false", False), (BOOLEAN, "1", True), (BOOLEAN, "0", False),
        ({"type": "array", "items": INTEGER}, 12, [12]), ({"type": "array", "items": INTEGER}, "1,2,3", [1, 2, 3]),
        ({"type": "array", "items": INTEGER}, ["1", "2"], [1, 2]), ({"type": "array", "items": INTEGER}, "[4, 5]", [4, 5]),
        ({"type": "array", "items": STRING}, "https://x", ["https://x"]),
        ({"type": "array", "items": STRING}, "https://x/?a=1,2", ["https://x/?a=1,2"]),  # a URL's commas don't split it
        ({"type": "object", "additionalProperties": STRING}, {"F2": 100}, {"F2": "100"}),
        # Tab references: a numeric string is an id, anything else stays a (handle) name
        ({"type": ["integer", "string"]}, "812", 812), ({"type": ["integer", "string"]}, "stmt", "stmt"),
        ({"type": "array", "items": {"type": ["integer", "string"]}}, "1,stmt", [1, "stmt"]),
    ]
    for prop, given, want in rows:
        got = coerce(given, prop)
        assert got == want and type(got) is type(want), (prop, given, got, want)
    # What can't be converted is left alone, so the schema check names the problem
    for prop, given in ((INTEGER, "12.5"), (INTEGER, "x"), (INTEGER, True), (NUMBER, "nan"), (BOOLEAN, "yes"), (BOOLEAN, 2), (STRING, None)):
        assert coerce(given, prop) == given, (prop, given)
    print(f"PASS coercion: all {len(rows)} rows of the table, and values that can't convert are left for the schema check")


def check_lossy_floats():
    # mcp-call already turned --text=1.10 into 1.1 and --text=1e3 into 1000.0: that can't be undone here
    assert coerce(1.1, STRING) == "1.1" and coerce(1000.0, STRING) == "1000.0"
    # The escape hatch: a JSON string (--text='"1.10"') arrives as a string and stays exactly that
    assert coerce("1.10", STRING) == "1.10"
    args, err = prepare("browser_action", {"tab_id": "5", "action": "type", "text": 5551234})
    assert err is None and args == {"tab_id": 5, "action": "type", "text": "5551234"}, (args, err)
    args, err = prepare("browser_read_network", {"tab_id": 1, "request_id": 20530.62})
    assert err is None and args["request_id"] == "20530.62", args
    print("PASS lossy floats: 1.1 stays '1.1' (the shell's loss), a JSON string '1.10' is kept; prepare coerces a whole call")


def check_unknown_arguments():
    _, err = prepare("browser_run_script", {"tab_id": 1, "script": "1"})
    assert err.startswith("Error: unknown argument 'script' for browser_run_script. Did you mean 'code'? Valid: tab_id"), err
    assert err.endswith("Valid: tab_id, code, timeout_ms, raw, info, out_path, overwrite, out_encoding, profile (* = required)"), err
    _, err = prepare("browser_find", {"tab_id": 1, "query": "x", "q": 1})
    assert err.endswith("Valid: tab_id*, query*, profile (* = required)"), err
    _, err = prepare("browser_close_by_ids", {"ids": [1]})
    assert "Did you mean 'tab_ids'?" in err, err
    _, err = prepare("browser_wait_for", {"tab_id": 1, "selector": "a", "timeout": 5000})
    assert "Did you mean 'timeout_ms'?" in err, err
    _, err = prepare("browser_close_by_ids", {"tab_ids": [1], "url_contains": "x"})
    assert "Use browser_get_tabs_ext url_contains=… first" in err, err
    _, err = prepare("browser_wait_for", {"tab_id": 1, "selecter": "a", "zzz": 1})
    assert err.startswith("Error: unknown arguments 'selecter', 'zzz' for browser_wait_for. Did you mean 'selector' for 'selecter'? Valid: "), err
    # Every schema refuses unlisted arguments, so the schema check agrees with prepare
    assert all(e.tool.input_schema.get("additionalProperties") is False for e in REGISTRY.values())
    print("PASS unknown arguments: refused with did-you-mean (script->code, ids->tab_ids, timeout->timeout_ms, difflib), hint for url_contains")


def check_empty_tab_id():
    for value in ("", "  ", None):
        _, err = prepare("browser_read_page", {"tab_id": value})
        assert err == "Error: tab_id is empty (did a shell variable expand to nothing?)", (value, err)
    _, err = prepare("browser_close_by_ids", {"tab_ids": ""})
    assert err == "Error: tab_ids is empty (did a shell variable expand to nothing?)", err
    print("PASS empty tab_id / tab_ids (an unset shell variable) is named as such")


def check_huge_numbers():
    # Python refuses int() of a string past 4300 digits: such a value stays a string for the schema check, never an exception
    huge = "9" * 5000
    assert coerce(huge, INTEGER) == huge and coerce(huge, {"type": ["integer", "string"]}) == huge
    r = asyncio.run(server._on_call_tool(None, types.SimpleNamespace(name="browser_get_page_text", arguments={"tab_id": 1, "offset": huge, "profile": "p"})))
    assert r.is_error and r.content[0].text.startswith("Input validation error: '999"), r
    out = asyncio.run(dispatch("browser_read_page", {"tab_id": huge, "profile": "p"}))
    assert isinstance(out, Failed) and out[0].text == "Error: tab_id has 5000 digits: not a tab id", out
    # Anything prepare raises is an error result too, not a JSON-RPC error
    saved = server.prepare
    server.prepare = lambda name, args: 1 / 0
    try:
        with contextlib.redirect_stderr(io.StringIO()) as err:
            r = asyncio.run(server._on_call_tool(None, types.SimpleNamespace(name="browser_read_page", arguments={"tab_id": 1})))
    finally:
        server.prepare = saved
    assert r.is_error and r.content[0].text == "Error: ZeroDivisionError: division by zero", r
    assert "ZeroDivisionError" in err.getvalue()  # the traceback is logged to stderr
    print("PASS a 5000-digit number is a validation error (offset) or a named tab_id error, and a prepare failure is an error result")


def check_unknown_tools():
    for guess, meant in (("browser_list_tabs", "browser_get_tabs_ext"), ("list_tabs", "browser_get_tabs_ext"), ("browser_tabs", "browser_get_tabs_ext"),
                         ("browser_close_tabs", "browser_close_by_ids"), ("browser_snapshot", "browser_read_page"),
                         ("browser_navigate", "browser_action"), ("browser_click", "browser_action"), ("browser_eval", "browser_run_script"),
                         ("browser_execute", "browser_run_script"), ("browser_screenshots", "browser_screenshot")):
        err = unknown_tool_error(guess)
        assert err.startswith(f"Error: unknown tool {guess}. Did you mean {meant}? (mcp-call browser-manage --tools lists all "), err
    assert "Did you mean" not in unknown_tool_error("browser_nope")
    out = asyncio.run(dispatch("browser_list_tabs", {}))
    assert isinstance(out, Failed) and "Did you mean browser_get_tabs_ext?" in out[0].text, out
    print("PASS unknown tools: synonyms (list_tabs, close_tabs, snapshot, navigate, click, eval, execute) and close spellings")


def check_profile_filter():
    entries = [{"browser": "edge", "profile": "54f24d93", "name": "work", "last_seen": 0},
               {"browser": "edge", "profile": "59a2f80d", "name": None, "last_seen": 0}]
    profiles.get_active_profiles = lambda: entries
    profiles.send_to_entry = lambda entry, action, payload, timeout=10: [{"id": 7, "url": f"https://{entry['profile']}.test/", "title": "T"}]
    listed = json.loads(asyncio.run(dispatch("browser_list_profiles", {"profile": "work"}))[0].text)
    assert [p["profile"] for p in listed] == ["54f24d93"], listed
    found = json.loads(asyncio.run(dispatch("browser_search_all_tabs", {"query": "test", "profile": "59a2"}))[0].text)
    assert [t["profile"] for t in found] == ["edge-59a2f80d"], found
    assert len(json.loads(asyncio.run(dispatch("browser_search_all_tabs", {"query": "test"}))[0].text)) == 2
    out = asyncio.run(dispatch("browser_list_profiles", {"profile": "chrome"}))
    assert isinstance(out, Failed) and out[0].text.startswith("Error: Profile 'chrome' not found. Active: ['work (edge-54f24d93)'"), out
    print("PASS profile filter on list_profiles and search_all_tabs (name, key part); a name matching nothing is an error")


def check_clamp():
    # One clamp for integer arguments (tools.schemas.clamp), as the extension's clampNumber: a finite number clamped, anything
    # else the default (inf raised OverflowError in page.py's own copy)
    for value, want in ((5, 5), (-3, 0), (99, 10), (2.9, 2), (None, 7), ("5", 7), (True, 7), (float("inf"), 7), (float("nan"), 7)):
        assert clamp(value, 7, 0, 10) == want, (value, clamp(value, 7, 0, 10), want)
    profiles.get_active_profiles = lambda: [{"browser": "edge", "profile": "p", "last_seen": 0}]
    sent = []
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: sent.append(payload) or {"text": "x", "chars": 1}
    try:
        asyncio.run(dispatch("browser_get_page_text", {"tab_id": 1, "profile": "p", "offset": float("inf"), "max_chars": float("-inf")}))
    finally:
        ipc.send_extension_command = REAL_SEND
    assert sent[-1]["offset"] == 0 and sent[-1]["maxChars"] == 8000, sent
    print("PASS clamp: finite numbers clamped, None/strings/bools/inf/nan the default, also through browser_get_page_text")


def check_search_errors():
    entries = [{"browser": "edge", "profile": "a", "name": "work", "last_seen": 0}, {"browser": "edge", "profile": "b", "name": "home", "last_seen": 0}]
    answers = {"a": {"error": "timeout waiting for extension"}, "b": [{"id": 5, "url": "https://foo.test/", "title": "Foo"}]}
    profiles.get_active_profiles = lambda: entries
    profiles.send_to_entry = lambda entry, action, payload, timeout=10: answers[entry["profile"]]
    out = asyncio.run(dispatch("browser_search_all_tabs", {"query": "foo"}))
    # The answering profile's rows, then the one that failed named: never a silent partial answer
    assert not isinstance(out, Failed) and [t["profile"] for t in json.loads(out[0].text)] == ["edge-b"], out
    assert json.loads(out[1].text) == {"errors": {"edge-a": "timeout waiting for extension"}}, out
    answers["b"] = "oops"
    out = asyncio.run(dispatch("browser_search_all_tabs", {"query": "foo"}))
    assert isinstance(out, Failed) and out[0].text == ("Error: no profile answered: edge-a: timeout waiting for extension; "
                                                       "edge-b: unexpected result: oops"), out
    assert json.loads(out[1].text)["errors"]["edge-b"] == "unexpected result: oops", out
    print("PASS search_all_tabs names a profile that didn't answer ({errors} block); none answering is an error")


if __name__ == "__main__":
    check_coercion_table()
    check_lossy_floats()
    check_unknown_arguments()
    check_empty_tab_id()
    check_huge_numbers()
    check_unknown_tools()
    check_profile_filter()
    check_search_errors()
    check_clamp()
