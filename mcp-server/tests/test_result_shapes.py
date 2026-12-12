"""Every tool survives odd extension results (wrong type, missing or null fields): text back, never an exception. Run: cd mcp-server && uv run python3 tests/test_result_shapes.py"""

import asyncio
import base64
import json
import os
import sys
import tempfile
import traceback

TMP = tempfile.mkdtemp(prefix="tm-shapes-")
# Must be set before ipc/tools import: they read it once
os.environ["TAB_MANAGER_DIR"] = TMP
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import ipc  # noqa: E402
import server  # noqa: E402,F401  (registers every tool)
import tools.actions  # noqa: E402
import tools.capture  # noqa: E402
import tools.download  # noqa: E402
import tools.debug  # noqa: E402
import tools.learning  # noqa: E402
import tools.page  # noqa: E402
import tools.profiles  # noqa: E402
import tools.record  # noqa: E402
import tools.report  # noqa: E402
import tools.script  # noqa: E402
import tools.sheets  # noqa: E402
import tools.tabs  # noqa: E402
from tools import REGISTRY, Failed, dispatch  # noqa: E402
from tools.shapes import Download, ScriptRun, Shot, typed_fields  # noqa: E402

ODD = [None, "oops", 5, [1, "x", None], [{"id": "a", "url": None, "title": None, "groupInfo": "g", "groupId": None}],
       {"ok": True}, {"error": "boom"},
       {"tabs": "x", "tabIds": "x", "opened": None, "lines": "x", "scroll": None, "matches": None, "messages": None,
        "requests": [None, 1], "result": None, "data": "x", "viewport": "x", "crop": None, "truncated": True}]
ARGS = {
    "browser_create_group": {"name": "G", "tab_ids": [1]}, "browser_close_group": {"name": "G"},
    "browser_search_all_tabs": {"query": "example"}, "browser_smart_cleanup": {"check_prs": False},
    "browser_close_by_ids": {"tab_ids": [1]}, "browser_open_tabs": {"urls": ["https://example.com/"], "group": "G"},
    "browser_run_script": {"tab_id": 1, "code": "1"}, "browser_screenshot": {"tab_id": 1, "full_page": True, "tile": True},
    "browser_action": {"tab_id": 1, "action": "click", "x": 1, "y": 1},
    "browser_debug": {"tab_id": 1}, "browser_read_console": {"tab_id": 1}, "browser_read_network": {"tab_id": 1},
    "browser_batch": {"actions": [{"tool": "browser_get_tabs_ext", "args": {}}]}, "browser_record": {"tab_id": 1, "action": "start"},
    "browser_read_page": {"tab_id": 1}, "browser_find": {"tab_id": 1, "query": "more"}, "browser_get_page_text": {"tab_id": 1},
    "browser_wait_for": {"tab_id": 1, "selector": "a"}, "browser_upload": {"tab_id": 1, "selector": "input", "paths": [__file__]},
    "browser_set_viewport": {"tab_id": 1, "width": 390, "height": 844}, "browser_sheets_write": {"tab_id": 1, "cells": {"B2": "hi"}},
    "browser_tab": {"name": "ex", "url": "https://example.com/"},
    # Not the run dir (TMP): caller paths there are refused before the extension is asked
    "browser_download": {"tab_id": 1, "url": "https://example.com/a.txt", "out_path": tempfile.mkdtemp(prefix="tm-shapes-out-")},
    "browser_tab_report": {"kind": "cleanup", "check_prs": False},
}
current = [None]


def fake_send(action, payload, timeout=10, profile=None):
    """The extension answering every call with the current odd value."""
    return current[0]


# The one transport every tool module calls through (tools.results.ext_send looks it up in ipc at call time): a tool in a new
# module is swept too, with no list of modules to keep up to date
ipc.send_extension_command = fake_send
tools.profiles.send_to_entry = lambda entry, action, payload, timeout=10: current[0]
tools.profiles.get_active_profiles = lambda: [{"browser": "edge", "profile": "p", "last_seen": 0}]
tools.sheets.SAVE_WAIT_S = 0


def main():
    failures = []
    for value in ODD:
        current[0] = value
        for name in REGISTRY:
            try:
                out = asyncio.run(dispatch(name, {"profile": "p", **ARGS.get(name, {})}))
                assert isinstance(out, list) and out and all(getattr(c, "type", None) in ("text", "image") for c in out), out
            except Exception:
                failures.append(f"{name} with {value!r:.60}: {traceback.format_exc().strip().splitlines()[-1]}")
        tools.record._discard_all()
    assert not failures, "\n".join(failures)
    print(f"PASS all {len(REGISTRY)} tools return content for {len(ODD)} odd extension results (wrong types, null fields)")

    # Wrong top-level types are named as errors, not passed on as if they were the answer
    for name, args, value in (("browser_open_tabs", {"urls": ["https://e.com/"]}, [1, 2]), ("browser_close_duplicates", {}, {"ok": True}),
                              ("browser_smart_cleanup", {"check_prs": False}, {"ok": True}), ("browser_get_predictions", {}, "oops"),
                              ("browser_read_page", {"tab_id": 1}, [1]), ("browser_sheets_write", {"tab_id": 1, "cells": {"B2": "x"}}, {"ok": True})):
        current[0] = value
        text = asyncio.run(dispatch(name, {"profile": "p", **args}))[0].text
        assert text.startswith("Error: unexpected result"), (name, text)
    print("PASS a list where a dict is due (and the reverse) is reported as 'Error: unexpected result'")


def check_tab_tools():
    """Tab rows (tab_id first, id alias, handle last), fields/title filters, open_tabs failed block, already-closed ids."""
    answers = {
        "getTabs": [{"id": 812, "windowId": 1, "title": "Statements", "url": "https://bank.test/statements", "groupId": 5,
                     "groupInfo": {"title": "agent", "color": "blue"}, "active": False, "pinned": False, "discarded": False,
                     "status": "complete", "handle": "stmt"},
                    {"id": 9, "windowId": 1, "title": "Mail", "url": "https://mail.test/", "groupId": -1, "groupInfo": None}],
        "openTabs": {"opened": 2, "tabIds": [21, 22], "tabs": [{"tabId": 21, "url": "https://a.test/", "ready": "complete", "title": "A"},
                                                                {"tabId": 22, "url": "https://b.test/", "ready": "loading", "title": ""}],
                     "failed": [{"url": "bogus://x", "error": "Cannot create tab"}]},
        "closeTabs": {"closed": 2, "alreadyClosed": [1234]},
    }
    sent = []
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: (sent.append((action, payload, timeout)), answers[action])[1]
    rows = json.loads(asyncio.run(dispatch("browser_get_tabs_ext", {"profile": "p"}))[0].text)
    assert list(rows[0]) == ["tab_id", "id", "windowId", "title", "url", "groupId", "groupInfo", "active", "pinned", "discarded", "status", "handle"], list(rows[0])
    assert rows[0]["tab_id"] == rows[0]["id"] == 812 and rows[0]["handle"] == "stmt" and rows[1]["handle"] is None, rows
    rows = json.loads(asyncio.run(dispatch("browser_get_tabs_ext", {"profile": "p", "fields": "tab_id,url,group", "title_contains": "STATE"}))[0].text)
    assert rows == [{"tab_id": 812, "url": "https://bank.test/statements", "group": "agent"}], rows
    rows = json.loads(asyncio.run(dispatch("browser_get_tabs_ext", {"profile": "p", "fields": ["handle"]}))[0].text)
    assert rows == [{"handle": "stmt"}, {"handle": None}], rows
    out = asyncio.run(dispatch("browser_get_tabs_ext", {"profile": "p", "fields": "tab_id,colour"}))
    assert isinstance(out, Failed) and out[0].text.startswith("Error: unknown fields ['colour']"), out
    # A url or title that isn't a string becomes '' (url_contains raised TypeError on url 5), here and in search_all_tabs
    odd = [{"id": 3, "url": 5, "title": ["t"]}, {"id": 4, "url": "https://x.test/", "title": {"a": 1}}]
    answers["getTabs"], saved = odd, answers["getTabs"]
    rows = json.loads(asyncio.run(dispatch("browser_get_tabs_ext", {"profile": "p", "url_contains": "x.test", "title_contains": "", "fields": "tab_id,url,title"}))[0].text)
    assert rows == [{"tab_id": 4, "url": "https://x.test/", "title": ""}], rows
    assert tools.tabs.tab_list(odd)[0]["url"] == "" and tools.tabs.tab_list(odd)[0]["title"] == ""
    tools.profiles.send_to_entry = lambda entry, action, payload, timeout=10: odd
    found = json.loads(asyncio.run(dispatch("browser_search_all_tabs", {"query": "x.test"}))[0].text)
    assert [t["tab_id"] for t in found] == [4], found
    tools.profiles.send_to_entry = lambda entry, action, payload, timeout=10: current[0]
    answers["getTabs"] = saved

    out = asyncio.run(dispatch("browser_open_tabs", {"profile": "p", "urls": ["https://a.test/", "https://b.test/", "bogus://x"], "timeout_ms": 5000}))
    assert not isinstance(out, Failed) and [c.text for c in out][0] == "Opened 2 tabs (1 refused)", out
    assert json.loads(out[1].text) == [{"tab_id": 21, "url": "https://a.test/", "group_id": -1, "ready": "complete", "title": "A"},
                                       {"tab_id": 22, "url": "https://b.test/", "group_id": -1, "ready": "loading", "title": ""}], out[1].text
    assert json.loads(out[2].text) == {"failed": [{"url": "bogus://x", "error": "Cannot create tab"}]}, out[2].text
    action, payload, timeout = sent[-1]
    assert payload["waitUntil"] == "load" and payload["timeoutMs"] == 5000 and timeout >= 15, (payload, timeout)
    answers["openTabs"] = {k: v for k, v in answers["openTabs"].items() if k != "failed"}
    out = asyncio.run(dispatch("browser_open_tabs", {"profile": "p", "urls": ["https://a.test/"], "wait_until": "none"}))
    assert len(out) == 2 and sent[-1][1]["waitUntil"] == "none" and sent[-1][2] == 10, (out, sent[-1])

    # Grouping: rows carry the group id; a failed listing never makes a second group of the same title, and a failed grouping
    # fails open_tabs (the opened tabs still listed); group ids that couldn't be read are null, not -1
    tabs_after = [{"id": 21, "groupId": 5, "url": "https://a.test/"}, {"id": 22, "groupId": 5, "url": "https://b.test/"}]
    listings = [answers["getTabs"], tabs_after]
    answers["createGroup"] = {"groupId": 5}
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: (
        sent.append((action, payload, timeout)), listings.pop(0) if action == "getTabs" else answers[action])[1]
    out = asyncio.run(dispatch("browser_open_tabs", {"profile": "p", "urls": ["https://a.test/", "https://b.test/"], "group": "new"}))
    assert out[0].text == "Opened 2 tabs; Created group 'new' with 2 tabs" and [t["group_id"] for t in json.loads(out[1].text)] == [5, 5], out
    lost = {"error": "getTabs got no answer within 10s", "retryable": True}
    listings[:] = [answers["getTabs"], lost]
    out = asyncio.run(dispatch("browser_open_tabs", {"profile": "p", "urls": ["https://a.test/", "https://b.test/"], "group": "new"}))
    assert not isinstance(out, Failed) and out[0].text.endswith("; group ids unknown (Error: getTabs got no answer within 10s)"), out[0].text
    assert [t["group_id"] for t in json.loads(out[1].text)] == [None, None], out[1].text
    listings[:] = [lost]
    n = len(sent)
    out = asyncio.run(dispatch("browser_open_tabs", {"profile": "p", "urls": ["https://a.test/", "https://b.test/"], "group": "agent"}))
    # Not the grouping's retryable flag: calling open_tabs again would open every tab twice
    assert isinstance(out, Failed) and out[0].text == ("Error: Opened 2 tabs, but grouping them failed: getTabs got no answer within 10s. "
                                                       "The tabs are open and only the grouping failed: group them with browser_create_group "
                                                       "tab_ids=[21, 22], don't open them again"), out
    assert [t["tab_id"] for t in json.loads(out[1].text)] == [21, 22], out
    assert json.loads(out[2].text) == {"retryable": False, "opened_tab_ids": [21, 22]} and len(out) == 3, out
    assert [a for a, _, _ in sent[n:]] == ["openTabs", "getTabs"], sent[n:]  # no createGroup without the listing

    out = asyncio.run(dispatch("browser_close_by_ids", {"profile": "p", "tab_ids": [1, 2, 1234]}))
    assert not isinstance(out, Failed) and out[0].text == "Closed 2 tabs; 1 was already closed: [1234]", out
    answers["closeTabs"] = {"closed": 0, "alreadyClosed": [5, 6]}
    assert asyncio.run(dispatch("browser_close_by_ids", {"profile": "p", "tab_ids": [5, 6]}))[0].text == "Closed 0 tabs; 2 were already closed: [5, 6]"
    answers["closeTabs"] = {"closed": 3}
    assert asyncio.run(dispatch("browser_close_by_ids", {"profile": "p", "tab_ids": [5, 6, 7]}))[0].text == "Closed 3 tabs"
    ipc.send_extension_command = fake_send
    print("PASS tab rows: tab_id first + id alias + handle last, fields subset and title filter; open_tabs ready/title + failed block, "
          "group ids, failed grouping fails the call; already-closed ids")


def check_tab_report():
    """browser_tab_report returns what the old (now hidden) tool returned, tab rows keyed tab_id; options of other kinds refused."""
    stale = [{"id": 812, "windowId": 1, "title": "Old", "url": "https://old.test/", "groupId": -1, "groupInfo": None,
              "created_at": 1, "last_visited_at": 2, "open_duration_mins": 300, "idle_duration_mins": 290}]
    sent = []
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: (sent.append((action, payload)), stale)[1]
    old = json.loads(asyncio.run(dispatch("browser_get_stale_tabs", {"profile": "p", "threshold_hours": 4}))[0].text)
    new = json.loads(asyncio.run(dispatch("browser_tab_report", {"kind": "stale", "profile": "p", "threshold_hours": 4}))[0].text)
    assert sent[-1] == sent[-2] == ("getStaleTabs", {"thresholdHours": 4}), sent
    assert new == [{"tab_id": r.pop("id"), **r} for r in old] and list(new[0])[0] == "tab_id", new
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: {"tabs": [{"id": 5, "url": "https://x.test/", "memory_mb": 300}], "total_memory_mb": 300}
    assert json.loads(asyncio.run(dispatch("browser_tab_report", {"kind": "memory", "profile": "p"}))[0].text) == \
        {"tabs": [{"tab_id": 5, "url": "https://x.test/", "memory_mb": 300}], "total_memory_mb": 300}
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: {
        "getTabs": [{"id": 1, "url": "https://docs.test/a", "title": "Doc"}, {"id": 2, "url": "https://docs.test/a", "title": "Doc"}],
        "getDecisionLog": {"data": [{"tabId": 1, "domain": "github.com", "outcome": "closed"}]}, "getDomainStats": {"data": {"github.com": {"totalClosed": 1}}},
        "getTabTracking": {"data": {}}}[action]
    report = json.loads(asyncio.run(dispatch("browser_tab_report", {"kind": "cleanup", "profile": "p", "check_prs": False}))[0].text)
    assert report["duplicates"] == [{"tab_id": 2, "title": "Doc", "url": "https://docs.test/a"}] and report["safe_to_close_ids"] == [2], report
    # Rows that aren't tabs (decisions, per-domain stats) are unchanged
    assert json.loads(asyncio.run(dispatch("browser_tab_report", {"kind": "decisions", "profile": "p"}))[0].text) == {"data": [{"tabId": 1, "domain": "github.com", "outcome": "closed"}]}
    assert json.loads(asyncio.run(dispatch("browser_tab_report", {"kind": "domains", "profile": "p"}))[0].text) == {"data": {"github.com": {"totalClosed": 1}}}
    for args, err in (({"kind": "memory", "threshold_hours": 1}, "Error: threshold_hours only applies to kind=stale"),
                      ({"kind": "stale", "check_prs": False}, "Error: check_prs only applies to kind=cleanup"),
                      ({"kind": "nope"}, "Error: kind must be one of cleanup, stale, activity, memory, predictions, decisions, domains")):
        out = asyncio.run(dispatch("browser_tab_report", {"profile": "p", **args}))
        assert isinstance(out, Failed) and out[0].text == err, out
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: {"error": "boom", "retryable": True}
    out = asyncio.run(dispatch("browser_tab_report", {"kind": "activity", "profile": "p"}))
    assert isinstance(out, Failed) and [c.text for c in out] == ["Error: boom", '{"retryable": true}'], out
    # Every kind works without the old hidden tools (they go in v4.0): the report calls the functions they now wrap
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: \
        [{"id": 1, "url": "https://a.test/", "title": "A"}] if action in ("getTabs", "getStaleTabs", "getTabActivity") else {"data": []}
    hidden = {n: e for n, e in REGISTRY.items() if e.hidden}
    for n in hidden:
        del REGISTRY[n]
    try:
        for kind in tools.report.KINDS:
            out = asyncio.run(dispatch("browser_tab_report", {"kind": kind, "profile": "p"}))
            assert not isinstance(out, Failed) and json.loads(out[0].text), (kind, out)
    finally:
        REGISTRY.update(hidden)
    ipc.send_extension_command = fake_send
    print("PASS tab_report: kind=stale equals get_stale_tabs with id -> tab_id; memory/cleanup rows renamed, decisions/domains as is; wrong-kind options refused; "
          "no hidden tool needed")


def check_untyped_answers():
    """setViewport, reloadExtension and the group/close calls take any answer but an error (no type check), as in v3.3.0."""
    listing = [{"id": 9, "url": "https://x.test/", "title": "X", "groupId": 7, "groupInfo": {"title": "G", "color": "blue"}},
               {"id": 10, "url": "https://x.test/", "title": "X", "groupId": -1, "groupInfo": None}]
    # tool, args, its getTabs answer, the call whose answer isn't type-checked, the success text (None: the answer as JSON)
    sites = [("browser_set_viewport", {"tab_id": 1, "width": 390, "height": 844}, None, "setViewport", None),
             ("browser_reload_extension", {}, None, "reloadExtension", None),
             ("browser_create_group", {"name": "New", "tab_ids": [1, 2]}, listing, "createGroup", "Created group 'New' with 2 tabs"),
             ("browser_create_group", {"name": "G", "tab_ids": [1, 2]}, listing, "addToGroup", "Added 2 tabs to existing group 'G'"),
             ("browser_close_group", {"name": "G"}, listing, "closeTabs", "Closed 1 tabs in group 'G'"),
             ("browser_close_duplicates", {}, listing, "closeTabs", "Closed 1 duplicate tabs"),
             ("browser_close_by_ids", {"tab_ids": [1, 2]}, None, "closeTabs", "Closed 2 tabs")]
    sent = []
    for value in (None, True, 0, [1], "done", {"ok": True}, {"error": "boom", "retryable": True}):
        for name, args, tabs, action, want in sites:
            def send(a, payload, timeout=10, profile=None, tabs=tabs, value=value):
                sent.append(a)
                return tabs if a == "getTabs" else value
            ipc.send_extension_command = send
            out = asyncio.run(dispatch(name, {"profile": "p", **args}))
            if isinstance(value, dict) and "error" in value:
                assert sent[-1] == action and isinstance(out, Failed) and [c.text for c in out] == ["Error: boom", '{"retryable": true}'], (name, action, out)
            else:
                assert sent[-1] == action and not isinstance(out, Failed) and [c.text for c in out] == [want or json.dumps(value)], (name, action, value, out)
    ipc.send_extension_command = fake_send
    print(f"PASS {len(sites)} calls without a type check (setViewport, reloadExtension, createGroup, addToGroup, closeTabs x3) take null, "
          "true, 0, a list, a string or a dict as success; an error stays an error")


def check_typed_fields():
    """Answer fields of the wrong type are dropped before the TypedDict cast: download and screenshot work on (no TypeError)."""
    good = base64.b64encode(b"%PDF-1.7").decode()
    d = tempfile.mkdtemp(prefix="tm-typed-")
    current[0] = {"status": 200, "b64": good, "mime": 5, "url": 7, "disposition": 9, "mode": [1]}
    out = asyncio.run(dispatch("browser_download", {"profile": "p", "tab_id": 1, "url": "https://example.com/a.pdf", "out_path": d}))
    r = json.loads(out[0].text)
    assert not isinstance(out, Failed) and r["path"] == os.path.join(d, "a.pdf") and r["mime"] == "" and r["mode"] is None, out
    current[0] = {"data": base64.b64encode(b"\xff\xd8 jpeg").decode(), "format": "jpeg", "mode": 5, "warning": 1, "dpr": "2", "viewport": None}
    out = asyncio.run(dispatch("browser_screenshot", {"profile": "p", "tab_id": 1}))
    assert not isinstance(out, Failed) and out[1].text.endswith(" KB, viewport)"), out
    current[0] = None
    assert typed_fields({"result": [1], "type": 5, "truncated": "yes", "length": True, "woke": "w"}, ScriptRun) == {"result": [1], "woke": "w"}
    assert typed_fields({"dpr": 2, "pageHeight": 9.5, "crop": {"x": 1}, "fullPage": 1}, Shot) == {"dpr": 2, "pageHeight": 9.5, "crop": {"x": 1}}
    assert typed_fields({"disposition": None, "status": True}, Download) == {"disposition": None}
    print("PASS typed fields: wrong-typed answer fields dropped before the cast (download into a folder, screenshot, script)")


if __name__ == "__main__":
    main()
    check_tab_tools()
    check_tab_report()
    check_untyped_answers()
    check_typed_fields()
