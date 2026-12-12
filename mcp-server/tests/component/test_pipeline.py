"""tools/pipeline.run_tool (PL1, PL2) and tools/args coercion (AR1), through FakeExtension's call log. Run: cd mcp-server && uv run python3 tests/component/test_pipeline.py"""

# The order of the steps shows in what is called and what is refused: an input that two steps would both refuse is
# refused by the earlier one, with its text, and nothing reaches the extension past a refusal. Texts are BASE's (the
# goldens hold every one of them; these checks pin the order and the coercion table by name).
import json
from typing import Any

import kit

from browser_manage.core.reply import Ok  # noqa: E402

READ = {"url": "https://docs.example.com/a", "title": "Docs", "scroll": {"y": 0, "height": 900, "viewport": 900}, "nodes": 1,
        "tree": 'button "Go" [ref=1]', "chars": 19}
CLOSE = {"closed": 3, "alreadyClosed": []}
OPENED = {"opened": 1, "tabIds": [21], "tabs": [{"tabId": 21, "url": "https://a.example.com/?x=1,2", "ready": "complete", "title": "A"}]}


def payloads(ext: Any, action: str) -> list[dict[str, Any]]:
    """Every payload sent for an action, in order."""
    return [c.payload for c in ext.calls if c.action == action]


def boom(_: dict[str, Any]) -> Any:
    """A scripted answer that raises: a handler blowing up mid-call."""
    raise RuntimeError("boom 7f3a")


def check_unknown_tool_first() -> None:
    """[PL1] an unknown tool is refused first (did-you-mean), whatever its arguments; nothing is called."""
    ext = kit.fake()
    content, failed = kit.run("browser_click", {"bogus": 1, "tab_id": " "}, ext)
    assert failed and content[0].startswith("Error: unknown tool browser_click. Did you mean browser_action?"), content
    content, failed = kit.run("browser_qqqq", {}, ext)
    assert failed and content[0].startswith("Error: unknown tool browser_qqqq. (mcp-call browser-manage --tools lists all "), content
    assert ext.calls == []
    print("PASS [PL1] unknown tool refused first with BASE's did-you-mean text, before its arguments are looked at")


def check_unknown_args_before_coercion() -> None:
    """[PL1] unknown arguments are refused before coercion, the schema or handles (did-you-mean per argument)."""
    ext = kit.fake()
    content, failed = kit.run("browser_run_script", {"tab_id": "not a handle!", "script": "1", "profile": "work"}, ext)
    assert failed and content[0].startswith("Error: unknown argument 'script' for browser_run_script. Did you mean 'code'?"), content
    assert ext.calls == []
    print("PASS [PL1] an unknown argument is refused (did-you-mean) before a bad tab_id is even resolved")


def check_coerce_before_schema() -> None:
    """[PL1] coercion runs before the schema check: shell-typed values pass it and reach the extension typed."""
    ext = kit.fake(("readPage", READ))
    content, failed = kit.run("browser_read_page", {"tab_id": " 5 ", "max_chars": "5000", "profile": "work"}, ext)
    assert not failed, content
    p = payloads(ext, "readPage")[0]
    assert p["tabId"] == 5 and p["maxChars"] == 5000 and type(p["maxChars"]) is int, p
    print("PASS [PL1] '5' and ' 5 ' pass an integer schema after coercion and arrive as ints")


def check_schema_before_handles() -> None:
    """[PL1] the schema check runs before handles: an invalid call never asks the extension to resolve its handle name."""
    ext = kit.fake(("resolveTab", {"tabId": 5, "how": "bound"}))
    content, failed = kit.run("browser_screenshot", {"tab_id": "docs", "format": "gif", "profile": "work"}, ext)
    assert failed and content == ["Input validation error: 'gif' is not one of ['jpeg', 'png']"], content
    assert ext.calls == [], ext.call_log
    print("PASS [PL1] a schema error (format=gif) is returned before the handle 'docs' is resolved")


def check_handles_before_handler() -> None:
    """[PL1] handle names in tab_id / tab_ids are resolved (once per name per call) before the handler, which sees ints."""
    ext = kit.fake(("resolveTab", {"tabId": 5, "how": "bound"}), ("readPage", READ), ("closeTabs", CLOSE))
    content, failed = kit.run("browser_read_page", {"tab_id": "Docs", "profile": "work"}, ext)
    assert not failed and [c.action for c in ext.calls] == ["resolveTab", "readPage"], ext.call_log
    assert payloads(ext, "resolveTab") == [{"name": "docs"}] and payloads(ext, "readPage")[0]["tabId"] == 5
    ext = kit.fake(("resolveTab", {"tabId": 5, "how": "bound"}), ("closeTabs", CLOSE))
    content, failed = kit.run("browser_close_by_ids", {"tab_ids": ["docs", 7, "docs", "8"], "profile": "work"}, ext)
    assert not failed and payloads(ext, "resolveTab") == [{"name": "docs"}] and payloads(ext, "closeTabs") == [{"tabIds": [5, 7, 5, 8]}], ext.call_log
    print("PASS [PL1] handles resolved before the handler (case-folded, one resolveTab per name per call); the handler gets ints")


def check_handle_failures() -> None:
    """[PL1] a handle that can't be resolved, an empty tab_id or a bad name fails the call before the handler runs."""
    missing = {"error": "no tab handle 'nope' in profile work. Handles: docs. Create it: browser_tab name=nope url=<URL>", "handle": None}
    ext = kit.fake(("resolveTab", missing))
    content, failed = kit.run("browser_read_page", {"tab_id": "nope", "profile": "work"}, ext)
    assert failed and content == [f"Error: {missing['error']}", json.dumps({"handle": None})], content
    assert [c.action for c in ext.calls] == ["resolveTab"]
    for tab_id, text in ((" ", "Error: tab_id is empty (did a shell variable expand to nothing?)"),
                         ("9lives!", "Error: tab_id '9lives!' is neither a tab id nor a handle name (a letter, then letters, digits, _ . -; at most 40)")):
        ext = kit.fake()
        content, failed = kit.run("browser_read_page", {"tab_id": tab_id, "profile": "work"}, ext)
        assert failed and content == [text] and ext.calls == [], (tab_id, content)
    print("PASS [PL1] unresolvable handle (its flags kept), empty tab_id and bad names fail before the handler, BASE texts")


def check_exception_boundary() -> None:
    """[PL1] an exception in a handler becomes 'Error: Type: msg' (isError), with its traceback on stderr, never a crash."""
    ext = kit.fake(("getTabs", boom))
    with kit.stderr_text() as err:
        content, failed = kit.run("browser_get_tabs_ext", {"profile": "work"}, ext)
    assert failed and content == ["Error: RuntimeError: boom 7f3a"], content
    assert "Traceback" in err.getvalue() and "RuntimeError: boom 7f3a" in err.getvalue(), err.getvalue()[-500:]
    print("PASS [PL1] a raising handler gives 'Error: RuntimeError: ...' with isError; the traceback goes to stderr")


def check_batch_same_pipeline() -> None:
    """[PL1] browser_batch runs each step through the same pipeline: same refusals as a direct call, an exception is the step's error."""
    ext = kit.fake()
    direct, _ = kit.run("browser_run_script", {"tab_id": 5, "script": "1", "profile": "work"}, ext)
    ext = kit.fake(("getTabs", boom))
    with kit.stderr_text():
        content, failed = kit.run("browser_batch", {"actions": [{"tool": "browser_run_script", "args": {"tab_id": 5, "script": "1"}},
                                                                 {"tool": "browser_get_tabs_ext", "args": {}}],
                                                    "stop_on_error": False, "profile": "work"}, ext)
    assert failed and content[0] == "Error: 2 of 2 step(s) failed: [0] browser_run_script, [1] browser_get_tabs_ext", content
    assert content[1:3] == ["[0] browser_run_script FAILED", direct[0]], (content, direct)
    assert content[3:5] == ["[1] browser_get_tabs_ext FAILED", "Error: RuntimeError: boom 7f3a"], content
    assert [c.profile for c in ext.calls] == ["work"], ext.calls
    print("PASS [PL1] batch steps get the direct call's refusal text; a raising step is that step's error; the batch profile applies")


def check_coercion_table() -> None:
    """[AR1] BASE's coercion table: numbers from strings, '1,2,3' and JSON lists, booleans, numbers to strings, >4300 digits stay text."""
    ext = kit.fake(("closeTabs", CLOSE))
    for given, want in (("1,2,3", [1, 2, 3]), ("[4, 5]", [4, 5]), ("7", [7]), (7, [7]), (" 1 , 2 ", [1, 2])):
        content, failed = kit.run("browser_close_by_ids", {"tab_ids": given, "profile": "work"}, ext)
        assert not failed and payloads(ext, "closeTabs")[-1] == {"tabIds": want}, (given, content, ext.call_log[-1:])
    ext = kit.fake(("getStaleTabs", []))
    for given, want in (("4.5", 4.5), (".5", 0.5), ("1e3", 1000.0), ("3", 3)):
        content, failed = kit.run("browser_get_stale_tabs", {"threshold_hours": given, "profile": "work"}, ext)
        assert not failed and payloads(ext, "getStaleTabs")[-1]["thresholdHours"] == want, (given, content)
    ext = kit.fake(("openTabs", OPENED))
    content, failed = kit.run("browser_open_tabs", {"urls": "https://a.example.com/?x=1,2", "timeout_ms": "30000", "active": "false",
                                                    "allow_focus": "0", "profile": "work"}, ext)
    p = payloads(ext, "openTabs")[0]
    assert not failed and p["urls"] == ["https://a.example.com/?x=1,2"] and p["timeoutMs"] == 30000, (content, p)
    assert p["active"] is False and p["allowFocus"] is False, p
    ext = kit.fake(("action", {"ok": True, "action": "type", "tab_id": 5, "url": "https://docs.example.com/a", "title": "Docs", "ready": "complete"}))
    for given, want in ((5551234, "5551234"), (20530.62, "20530.62"), (True, "true")):
        content, failed = kit.run("browser_action", {"tab_id": "5", "action": "type", "text": given, "profile": "work"}, ext)
        assert not failed and payloads(ext, "action")[-1]["text"] == want, (given, content, ext.call_log[-1:])
    print("PASS [AR1] coercion: '1,2,3' / JSON / single ids to lists, numeric strings to numbers, 'false'/'0' to bools, "
          "numbers and bools to text, a URL with commas stays one item")


def check_coercion_refusals() -> None:
    """[AR1] what can't be coerced unambiguously stays as given, for the schema to name: '1.5' or 'yes' or 4301 digits for an integer/boolean."""
    ext = kit.fake()
    for args, text in (({"timeout_ms": "1.5"}, "Input validation error: '1.5' is not of type 'integer'"),
                       ({"active": "yes"}, "Input validation error: 'yes' is not of type 'boolean'"),
                       ({"timeout_ms": "nan"}, "Input validation error: 'nan' is not of type 'integer'")):
        content, failed = kit.run("browser_open_tabs", {"urls": ["https://a.example.com/"], "profile": "work", **args}, ext)
        assert failed and content == [text], (args, content)
    huge = "1" * 4301
    content, failed = kit.run("browser_open_tabs", {"urls": ["https://a.example.com/"], "timeout_ms": huge, "profile": "work"}, ext)
    assert failed and content[0].startswith(f"Input validation error: '{huge[:20]}") and content[0].endswith("is not of type 'integer'"), content[0][-80:]
    content, failed = kit.run("browser_read_page", {"tab_id": huge, "profile": "work"}, ext)
    assert failed and content == ["Error: tab_id has 4301 digits: not a tab id"], [c[:80] for c in content]
    content, failed = kit.run("browser_get_stale_tabs", {"threshold_hours": "inf", "profile": "work"}, ext)
    assert failed and content == ["Input validation error: 'inf' is not of type 'number'"], content
    assert ext.calls == [], ext.call_log
    print("PASS [AR1] '1.5'/'nan'/'inf'/'yes' and a 4301-digit number stay text and are refused by the schema (or as a tab id), nothing sent")


def check_handler_gets_raw_value_for_any() -> None:
    """[PL1] an Ok answer of any JSON type reaches the handler as is (the port never coerces answers)."""
    ext = kit.fake(("reloadExtension", Ok({"reloading": True})))
    content, failed = kit.run("browser_reload_extension", {"profile": "work"}, ext)
    assert not failed and json.loads(content[0]) == {"reloading": True}, content
    print("PASS [PL1] an Ok answer reaches the handler unchanged")


def main() -> None:
    """Run every check."""
    kit.checks(check_unknown_tool_first, check_unknown_args_before_coercion, check_coerce_before_schema, check_schema_before_handles,
               check_handles_before_handler, check_handle_failures, check_exception_boundary, check_batch_same_pipeline, check_coercion_table,
               check_coercion_refusals, check_handler_gets_raw_value_for_any)


if __name__ == "__main__":
    main()
