"""What tools send and refuse at the edges: clamped timeouts in the payload, quarantined out_path files, coercion and unknown-tool texts, reply_fields for runScript. Run: cd mcp-server && uv run python3 tests/component/test_tool_limits.py"""

# Ported from BASE's test_extension_drift.py (clamps), test_download.py (quarantine of run_script out_path files; test_p2's
# read_network out_path), test_args.py and test_result_shapes.py. BASE compared each clamp with the extension's JS
# constants read as text; both sides now take them from the contract (CT1), so the payload a tool sends is checked
# against LIMITS through run_tool and FakeExtension's call log.
import asyncio
import json
import os
import subprocess
import sys
import tempfile
import types
from typing import Any

import kit

from browser_manage import app  # noqa: E402
from browser_manage.core.numbers import MS_PER_S  # noqa: E402
from browser_manage.shared.contract import LIMITS, MAX_WAIT_MS  # noqa: E402
from browser_manage.tools.args import prepare  # noqa: E402
from browser_manage.tools.context import reply_fields  # noqa: E402
from browser_manage.tools.registry import listed  # noqa: E402
from browser_manage.transport.budget import budget_s  # noqa: E402

BIG = 10**9
OPENED = {"opened": 1, "tabIds": [21], "tabs": [{"tabId": 21, "url": "https://example.com/", "ready": "complete", "title": "E"}]}
# Each clamped argument: tool, its args, the action it sends, a reply, the argument, the payload key, the contract limit
CLAMPS = [
    ("browser_action", {"tab_id": 1, "action": "scroll"}, "action", {"ok": True}, "timeout_ms", "timeoutMs", "ACTION_TIMEOUT_MS"),
    ("browser_open_tabs", {"urls": ["https://example.com/"]}, "openTabs", OPENED, "timeout_ms", "timeoutMs", "OPEN_TIMEOUT_MS"),
    ("browser_tab", {"name": "drift"}, "tabHandle", {"ok": True}, "timeout_ms", "timeoutMs", "HANDLE_TIMEOUT_MS"),
    ("browser_get_page_text", {"tab_id": 1}, "getPageText", {"text": "x", "chars": 1}, "timeout_ms", "timeoutMs", "PAGE_TEXT_TIMEOUT_MS"),
    ("browser_get_page_text", {"tab_id": 1}, "getPageText", {"text": "x", "chars": 1}, "max_chars", "maxChars", "PAGE_TEXT_MAX_CHARS"),
]
QUARANTINE = "com.apple.quarantine"


def sent(tool: str, args: dict[str, Any], action: str, reply: Any) -> tuple[dict[str, Any], float]:
    """(payload, IPC wait by transport.budget_s) of the one extension call a tool makes for args."""
    ext = kit.fake((action, reply))
    ext.wait_s = budget_s
    kit.run(tool, {**args, "profile": "work"}, ext)
    calls = [c for c in ext.calls if c.action == action]
    assert len(calls) == 1, (tool, args, ext.call_log)
    return calls[0].payload, calls[0].wait_s


def clamped(tool: str, args: dict[str, Any], action: str, reply: Any, arg: str, key: str) -> list[Any]:
    """payload[key] when arg is missing, 1 (below every minimum) and 10**9 (above every maximum)."""
    return [sent(tool, {**args, **extra}, action, reply)[0][key] for extra in ({}, {arg: 1}, {arg: BIG})]


def check_clamps_sent() -> None:
    """Defaults and ranges a tool clamps to before sending (action, open_tabs, browser_tab, page text): the contract's value, min, max."""
    for tool, args, action, reply, arg, key, limit in CLAMPS:
        lim = LIMITS[limit]
        got = clamped(tool, args, action, reply, arg, key)
        assert got == [lim["value"], lim["min"], lim["max"]], (tool, arg, got, lim)
    print("PASS clamps: browser_action, open_tabs, browser_tab timeouts and get_page_text timeout/max_chars go out as the contract's "
          "default, min and max (missing, 1, 10**9)")


def check_download_clamp() -> None:
    """browser_download's timeout_ms goes out as DOWNLOAD_TIMEOUT_MS's default, min and max (the file isn't written: no data came)."""
    out = os.path.join(tempfile.mkdtemp(), "f.bin")
    lim = LIMITS["DOWNLOAD_TIMEOUT_MS"]
    got = clamped("browser_download", {"tab_id": 1, "url": "https://example.com/f", "out_path": out}, "download", {"ok": True},
                  "timeout_ms", "timeoutMs")
    assert got == [lim["value"], lim["min"], lim["max"]] and not os.path.exists(out), got
    print("PASS clamps: browser_download timeout_ms goes out as the contract's default, min and max")


def check_settle_wait_cap() -> None:
    """[TR3] browser_action's settle wait raises its IPC wait by at most MAX_WAIT_MS (the extension refuses a longer one)."""
    base = sent("browser_action", {"tab_id": 1, "action": "scroll", "wait": 0}, "action", {"ok": True})[1]
    capped = sent("browser_action", {"tab_id": 1, "action": "scroll", "wait": BIG}, "action", {"ok": True})[1]
    assert round((capped - base) * MS_PER_S) == MAX_WAIT_MS, (base, capped)
    print(f"PASS [TR3] browser_action's IPC wait grows by at most MAX_WAIT_MS ({MAX_WAIT_MS} ms) with its settle wait")


def quarantine_of(path: str) -> str | None:
    """The file's com.apple.quarantine value, or None."""
    r = subprocess.run(["/usr/bin/xattr", "-p", QUARANTINE, path], capture_output=True, text=True, check=False)
    return r.stdout.strip() if r.returncode == 0 else None


def check_out_path_quarantine() -> None:
    """[F8] run_script and read_network out_path files (new and replaced) carry com.apple.quarantine, dated by the context's clock."""
    if sys.platform != "darwin":
        print("SKIP [F8] run_script / read_network quarantine: macOS only")
        return
    want = f"0081;{int(kit.CLOCK_TIME):08x};browser-manage;"
    d = tempfile.mkdtemp()
    script, net = os.path.join(d, "s.txt"), os.path.join(d, "n.json")
    body = {"requestId": "r1", "url": "https://t/api", "status": 500, "mime": "application/json", "length": 13, "body": '{"err":"bad"}'}
    for overwrite in (False, True):
        ext = kit.fake(("runScript", {"result": "page data", "type": "string"}))
        content, failed = kit.run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": script, "overwrite": overwrite, "profile": "work"}, ext)
        assert not failed and json.loads(content[0])["path"] == script and quarantine_of(script) == want, (overwrite, content, quarantine_of(script))
        ext = kit.fake(("readNetwork", body))
        content, failed = kit.run("browser_read_network", {"tab_id": 1, "request_id": "r1", "out_path": net, "overwrite": overwrite,
                                                           "profile": "work"}, ext)
        assert not failed and content == [f"500 application/json https://t/api: wrote 13 bytes to {net}"], content
        assert quarantine_of(net) == want, (overwrite, quarantine_of(net))
    print("PASS [F8] run_script and read_network out_path files, new and replaced, are tagged com.apple.quarantine 0081;<clock>;browser-manage;")


def check_coerce_object_and_mixed_list() -> None:
    """[AR1] an object of strings takes numbers ({'F2': 100} -> '100'); '1,stmt' for tab ids is [1, 'stmt'], the name then resolved."""
    args, err = prepare("browser_sheets_write", {"tab_id": "5", "cells": {"F2": 100}})
    assert err is None and args == {"tab_id": 5, "cells": {"F2": "100"}}, (args, err)
    args, err = prepare("browser_close_by_ids", {"tab_ids": "1,stmt"})
    assert err is None and args == {"tab_ids": [1, "stmt"]} and type(args["tab_ids"][0]) is int, (args, err)
    ext = kit.fake(("resolveTab", {"tabId": 5, "how": "bound"}), ("closeTabs", {"closed": 2, "alreadyClosed": []}))
    content, failed = kit.run("browser_close_by_ids", {"tab_ids": "1,stmt", "profile": "work"}, ext)
    assert not failed and [(c.action, c.payload) for c in ext.calls] == [("resolveTab", {"name": "stmt"}), ("closeTabs", {"tabIds": [1, 5]})], ext.call_log
    print("PASS [AR1] {'F2': 100} for an object of strings becomes {'F2': '100'}; '1,stmt' becomes [1, 'stmt'] and closes tabs [1, 5]")


def check_coercion_exception() -> None:
    """[PL1] an exception while coercing arguments (a 5000-digit int for a string) is an error result, traceback on stderr; nothing sent."""
    # Python's own text: 3.10 says "(4300)", later versions "(4300 digits)"
    want = "Error: ValueError: Exceeds the limit (4300"
    args = {"tab_id": 1, "action": "type", "text": 10**5000, "profile": "work"}
    ext = kit.fake()
    with kit.stderr_text() as err:
        content, failed = kit.run("browser_action", args, ext)
    assert failed and len(content) == 1 and content[0].startswith(want), content
    assert "ValueError" in err.getvalue() and ext.calls == [], (err.getvalue()[-300:], ext.call_log)
    # The MCP server checks arguments on its event loop, outside run_tool: the same boundary there
    server = app.App(kit.make_ctx(ext))
    try:
        with kit.stderr_text() as err:
            result = asyncio.run(server.on_call_tool(None, types.SimpleNamespace(name="browser_action", arguments=args)))
    finally:
        server.close()
    assert result.is_error and [c.text for c in result.content] == content and "ValueError" in err.getvalue() and ext.calls == [], result
    print("PASS [PL1] an exception in argument coercion is 'Error: ValueError: ...' (isError) from run_tool and the MCP server, "
          "traceback on stderr, nothing sent")


def check_unknown_tool_synonyms() -> None:
    """[PL1] every guessed tool name BASE listed gets its did-you-mean (synonyms, close spellings); a far one gets none; nothing sent."""
    tail = f"(mcp-call browser-manage --tools lists all {len(listed())})"
    for guess, meant in (("browser_list_tabs", "browser_get_tabs_ext"), ("list_tabs", "browser_get_tabs_ext"), ("browser_tabs", "browser_get_tabs_ext"),
                         ("browser_close_tabs", "browser_close_by_ids"), ("browser_snapshot", "browser_read_page"),
                         ("browser_navigate", "browser_action"), ("browser_click", "browser_action"), ("browser_eval", "browser_run_script"),
                         ("browser_execute", "browser_run_script"), ("browser_screenshots", "browser_screenshot")):
        ext = kit.fake()
        content, failed = kit.run(guess, {}, ext)
        assert failed and content == [f"Error: unknown tool {guess}. Did you mean {meant}? {tail}"] and ext.calls == [], (guess, content)
    content, failed = kit.run("browser_nope", {}, kit.fake())
    assert failed and content == [f"Error: unknown tool browser_nope. {tail}"], content
    print("PASS [PL1] unknown tools: list_tabs, tabs, close_tabs, snapshot, navigate, click, eval, execute, screenshots get BASE's "
          "did-you-mean; browser_nope none")


def check_reply_fields_script() -> None:
    """[X2] reply_fields drops runScript fields of the wrong type (type, truncated, length) and BASE's odd screenshot fields."""
    got = reply_fields("runScript", {"result": [1], "type": 5, "truncated": "yes", "length": True, "woke": "w"})
    assert got == {"result": [1], "woke": "w"}, got
    shot = reply_fields("screenshot", {"dpr": 2, "pageHeight": 9.5, "crop": {"x": 1}, "fullPage": 1})
    assert shot == {"dpr": 2, "pageHeight": 9.5, "crop": {"x": 1}}, shot
    print("PASS [X2] reply_fields: runScript keeps any result and a string woke, drops type 5 / truncated 'yes' / length true; "
          "a screenshot's fullPage 1 dropped, int dpr and float pageHeight kept")


def main() -> None:
    """Run every check."""
    kit.checks(check_clamps_sent, check_download_clamp, check_settle_wait_cap, check_out_path_quarantine, check_coerce_object_and_mixed_list,
               check_coercion_exception, check_unknown_tool_synonyms, check_reply_fields_script)


if __name__ == "__main__":
    main()
