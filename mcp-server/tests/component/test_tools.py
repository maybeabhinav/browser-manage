"""Tool rows of architecture.md §2.3 and their mutants (M21-M25): cleanup categories (AN1, AN2), PR status via gh, search_all_tabs, Sheets, wait_for slices, out_path checks. Run: cd mcp-server && uv run python3 tests/component/test_tools.py"""

# Every check runs the tool through run_tool on FakeExtension (a stateful fake Sheet for browser_sheets_write, answering
# the page-src/server/sheets.js functions by name) and a fake gh first on PATH; numbers come from the contract.
import base64
import json
import os
import re
import tempfile
from typing import Any

import kit

import fakes  # noqa: E402

from browser_manage.shared.contract import ACTION_S, LOAD_WAIT_S, MAX_TIMEOUT_S, WAIT_SLICE_MS, WAIT_TOTAL_MAX_MS  # noqa: E402

LEARNING = [("getDecisionLog", {"data": []}), ("getDomainStats", {"data": {}}), ("getTabTracking", {"data": {}})]


def tab(i: int, url: str, group: int = -1, title: str = "T") -> dict[str, Any]:
    """A getTabs row."""
    return {"id": i, "windowId": 1, "title": title, "url": url, "groupId": group, "groupInfo": None, "active": False, "pinned": False,
            "discarded": False, "status": "complete", "handle": None}


def cleanup(tabs: list[dict[str, Any]], check_prs: bool = False) -> dict[str, Any]:
    """The cleanup report for these tabs (as JSON)."""
    ext = kit.fake(("getTabs", tabs), *LEARNING)
    content, failed = kit.run("browser_tab_report", {"kind": "cleanup", "check_prs": check_prs, "profile": "work"}, ext)
    assert not failed, content
    report: dict[str, Any] = json.loads(content[0])
    return report


def ids(report: dict[str, Any], category: str) -> list[int]:
    """The tab ids a report lists under a category."""
    return [t["tab_id"] for t in report.get(category, [])]


def check_grouped_kept() -> None:
    """[AN1] a grouped tab is never offered for closing, whatever it is (sign-in, new tab, search, duplicate, merged PR)."""
    kit.gh_states({"o/r/pull/1": "merged"})
    urls = ["https://accounts.google.com/signin", "chrome://newtab/", "https://www.google.com/search?q=x", "https://github.com/o/r/pull/1",
            "https://slack.com/files/x", "https://docs.example.com/a"]
    tabs = [tab(10 + i, u, group=3) for i, u in enumerate(urls)] + [tab(30, "https://docs.example.com/a")]
    report = cleanup(tabs, check_prs=True)
    assert report["safe_to_close_ids"] == [] and report.get("grouped_count") == len(urls), report
    assert report.get("keep_count") == 1, report
    assert kit.gh_calls() == [], kit.gh_calls()
    print("PASS [AN1] grouped tabs are kept (counted as grouped), never safe to close; their PRs aren't even looked up")


def check_signin_by_segment() -> None:
    """[AN2] sign-in pages by URL segment: /signin, /signin.html, /signin-oidc, /oauth/, accounts.google.com, a signin host; not /signing or a title."""
    signin = ["https://a.example.com/signin?next=/x", "https://a.example.com/signin.html", "https://a.example.com/signin-oidc",
              "https://a.example.com/oauth/callback", "https://accounts.google.com/v3/signin/x", "https://signin.ebay.com/ws"]
    other = ["https://github.com/o/r/blob/main/signing-commits.md", "https://a.example.com/oauthx", "https://a.example.com/designing"]
    tabs = [tab(i + 1, u) for i, u in enumerate(signin)] + [tab(50 + i, u, title="Sign in fails on Safari") for i, u in enumerate(other)]
    report = cleanup(tabs)
    assert ids(report, "signin_pages") == list(range(1, len(signin) + 1)), report.get("signin_pages")
    assert not set(range(50, 50 + len(other))) & set(report["safe_to_close_ids"]), report
    print("PASS [AN2] sign-in matched as a whole URL segment or host (/signing, /oauthx and titles don't count)")


def check_pr_status_via_gh() -> None:
    """[AN] PR status: one `gh pr view <url> --json state -q .state` argv per ungrouped PR; merged/closed are safe, open kept; none with check_prs=false."""
    kit.gh_states({"o/r/pull/1": "merged", "o/r/pull/2": "closed", "o/r/pull/3": "open"})
    tabs = [tab(1, "https://github.com/o/r/pull/1"), tab(2, "https://github.com/o/r/pull/2/files"), tab(3, "https://github.com/o/r/pull/3"),
            tab(4, "https://github.com/o/r/pull/9", group=2)]
    report = cleanup(tabs, check_prs=True)
    assert ids(report, "merged_prs") == [1] and ids(report, "closed_prs") == [2] and report.get("open_prs_count") == 1, report
    want = sorted(["gh", "pr", "view", f"https://github.com/o/r/pull/{n}", "--json", "state", "-q", ".state"] for n in (1, 2, 3))
    assert kit.gh_calls() == want, kit.gh_calls()
    kit.gh_states({"o/r/pull/1": "merged"})
    report = cleanup(tabs, check_prs=False)
    assert kit.gh_calls() == [] and report["safe_to_close_ids"] == [] and report.get("open_prs_count") == 3, report
    print("PASS [AN] gh is called with an argv list, once per ungrouped PR; check_prs=false calls nothing")


def check_unknown_prs_warned() -> None:
    """[R6-PY-E2] PR tabs gh couldn't tell (missing, logged out, timed out) stay open_prs and the report warns how many; none: no warning."""
    unknown = "PR status unknown for 2 tab(s): gh missing, logged out or timed out"
    kit.gh_states({"o/r/pull/1": "merged"})
    tabs = [tab(1, "https://github.com/o/r/pull/1"), tab(2, "https://github.com/o/r/pull/2"), tab(3, "https://github.com/o/r/pull/3/files")]
    report = cleanup(tabs, check_prs=True)
    assert report.get("warnings") == [unknown] and ids(report, "merged_prs") == [1] and report.get("open_prs_count") == 2, report
    assert list(report)[:2] == ["total", "warnings"], list(report)
    kit.gh_states({"o/r/pull/1": "merged", "o/r/pull/2": "open", "o/r/pull/3": "closed"})
    assert "warnings" not in cleanup(tabs, check_prs=True)
    # GitHub's "open a pull request" page has no PR number: gh is never asked, so it isn't a failed lookup
    new_pr = tab(4, "https://github.com/o/r/pull/new/my-branch")
    assert "warnings" not in (report := cleanup([*tabs, new_pr], check_prs=True)) and report.get("open_prs_count") == 2, report
    kit.gh_states({})
    assert "warnings" not in cleanup(tabs, check_prs=False)
    # After the learning data's own warning when that read failed too
    kit.gh_states({"o/r/pull/1": "merged"})
    ext = kit.fake(("getTabs", tabs), ("getDecisionLog", {"error": "boom"}))
    content, failed = kit.run("browser_tab_report", {"kind": "cleanup", "check_prs": True, "profile": "work"}, ext)
    assert not failed and json.loads(content[0])["warnings"] == ["no predictions: Error: boom", unknown], content
    print("PASS [R6-PY-E2] the cleanup report warns how many PR states gh couldn't tell (after a learning-data warning); none: no warning")


def check_odd_debug_rows() -> None:
    """[R6-PY-E1] one malformed console or network row (a null level or method, a size or time that isn't a number) never fails the listing."""
    ext = kit.fake(("readNetwork", {"matched": 2, "total": 2, "requests": [
        {"requestId": "1", "method": "GET", "status": 200, "url": "https://a/", "size": 10, "type": "Document", "durationMs": 5},
        {"requestId": "2", "method": None, "status": 200, "url": "https://b/", "size": "12", "type": ["x"], "durationMs": None}]}))
    content, failed = kit.run("browser_read_network", {"tab_id": 1, "profile": "work"}, ext)
    assert not failed and content == ["2 of 2 requests\n1  GET    200    Document        10B     5ms  https://a/\n"
                                      "2  ?      200    ['x']             -       -  https://b/"], content
    ext = kit.fake(("readConsole", {"matched": 3, "total": 3, "messages": [
        {"level": None, "text": "hi", "ts": 1, "source": "console"}, {"level": 5, "text": "n", "ts": "1767225600000", "source": "console"},
        {"level": ["w"], "text": "big", "ts": 1e30, "source": "console"}]}))
    content, failed = kit.run("browser_read_console", {"tab_id": 1, "profile": "work"}, ext)
    assert not failed and content == ["3 of 3 console messages\n00:00:00.001         hi\n--:--:-- 5       n\n--:--:-- ['w']   big"], content
    print("PASS [R6-PY-E1] odd console/network rows are listed (text, or a dash for a size or time that isn't a number), never an error")


def check_search_names_failed_profiles() -> None:
    """[tool] search_all_tabs names each profile that didn't answer (errors), and fails only when none did (r5, M22)."""
    work = {"browser": "edge", "profile": "a1", "name": "work", "sock": None, "pid": 1, "last_seen": kit.CLOCK_TIME}
    home = {"browser": "edge", "profile": "b2", "name": "home", "sock": None, "pid": 1, "last_seen": kit.CLOCK_TIME}
    down = {"error": "native host for profile home (edge-b2) isn't running", "retryable": True}
    ext = kit.fake(("getTabs", [tab(5, "https://docs.example.com/a", title="Docs")], down), profiles=[work, home])
    content, failed = kit.run("browser_search_all_tabs", {"query": "docs"}, ext)
    assert not failed and [r["profile"] for r in json.loads(content[0])] == ["edge-a1"], content
    assert json.loads(content[1]) == {"errors": {"edge-b2": down["error"]}}, content
    assert sorted(c.profile or "" for c in ext.calls) == ["edge-a1", "edge-b2"], ext.calls
    ext = kit.fake(("getTabs", down), profiles=[work, home])
    content, failed = kit.run("browser_search_all_tabs", {"query": "docs"}, ext)
    assert failed and content[0].startswith("Error: no profile answered: ") and json.loads(content[1])["errors"].keys() == {"edge-a1", "edge-b2"}, content
    print("PASS [tool] search_all_tabs lists the profiles that failed (a success with errors), fails only when all did")


def check_list_profiles_hides_wire_fields() -> None:
    """[tool] list_profiles prints registry entries as BASE did: the D2 fields a new extension adds (ext_version, protocol) left out."""
    base = [{"browser": "edge", "profile": "a1", "name": "work", "sock": "/x/a1.sock", "pid": 1, "last_seen": kit.CLOCK_TIME},
            {"browser": "chrome", "profile": "b2", "name": None, "sock": "/x/b2.sock", "pid": 2, "last_seen": kit.CLOCK_TIME}]
    entries = [{**base[0], "ext_version": "4.0.0", "protocol": 1}, base[1]]
    content, failed = kit.run("browser_list_profiles", {}, kit.fake(profiles=entries))
    assert not failed and content == [json.dumps(base, indent=2)], content
    content, failed = kit.run("browser_list_profiles", {"profile": "work"}, kit.fake(profiles=entries))
    assert not failed and json.loads(content[0]) == [base[0]], content
    print("PASS [tool] list_profiles: entries as BASE printed them, without ext_version/protocol (also filtered by profile)")


class Sheet:
    """A Google Sheet tab answering browser_sheets_write's steps: name box, Enter, editor, paste, read-back (by sheets.js function name)."""

    def __init__(self, jumps: dict[str, str] | None = None, shown: dict[str, str] | None = None, lose_once: set[str] | None = None) -> None:
        """jumps: where Enter in the name box lands for a ref; shown: what the read-back says per cell; lose_once: first commits dropped."""
        self.jumps, self.shown, self.lose_once = jumps or {}, shown or {}, set(lose_once or ())
        self.name_box, self.selected, self.editor = "A1", "A1", None
        self.cells: dict[str, str] = {}
        self.log: list[tuple[str, Any]] = []

    def action(self, p: dict[str, Any]) -> dict[str, Any]:
        """A key or typing step."""
        if p["action"] == "key" and p["key"] == "Escape":
            self.editor = None
        elif p["action"] == "type" and p["selector"] == "#t-name-box":
            self.log.append(("name_box", p["text"]))
            self.name_box = p["text"]
        elif p["action"] == "type" and p["selector"] == "#waffle-rich-text-editor":
            self.editor = p["text"]
        elif p["action"] == "key" and p["key"] == "Enter":
            self.enter()
        else:
            raise AssertionError(f"unexpected step {p}")
        return {"ok": True, "action": p["action"], "tab_id": p["tabId"]}

    def enter(self) -> None:
        """Commit the open editor, else select the name box's cell (or where it jumps to)."""
        if self.editor is not None:
            ref, value, self.editor = self.selected, self.editor, None
            self.log.append(("commit", ref))
            if ref in self.lose_once:
                self.lose_once.discard(ref)
            else:
                self.cells[ref] = value
            return
        want = self.name_box.replace("$", "").upper()
        self.name_box = self.jumps.get(want, want)
        self.selected = self.name_box

    def script(self, p: dict[str, Any]) -> dict[str, Any]:
        """A sheets.js function call (js_call): its answer as runScript gives it."""
        m = re.match(r"\((?:async )?function (\w+)\(", p["code"])
        assert m, p["code"][:80]
        args = json.loads("[" + p["code"].rsplit(")(", 1)[1][:-1] + "]")
        if m[1] == "sheetsFilterOn":
            return {"result": False, "type": "boolean"}
        if m[1] == "sheetsNameBox":
            return {"result": self.name_box, "type": "string"}
        if m[1] == "sheetsDialog":
            return {"result": None, "type": "object"}
        if m[1] == "sheetsPaste":
            self.editor = args[0]
            return {"result": args[0] + "\n", "type": "string"}
        if m[1] == "sheetsReadCells":
            cells = {r: self.cells.get(r.replace("$", "").upper(), "") for r in args[2]}
            return {"result": {r: self.shown.get(r, '"' + cells[r].replace('"', '""') + '"') for r in args[2]}, "type": "object"}
        raise AssertionError(f"unexpected function {m[1]}")

    def ext(self) -> fakes.FakeExtension:
        """A FakeExtension answering as this sheet."""
        sheet_tab = tab(5, "https://docs.google.com/spreadsheets/d/SHEET_1/edit#gid=7", title="Sheet")
        return kit.fake(("getTabs", [sheet_tab]), ("action", self.action), ("runScript", self.script))


def sheets(sheet: Sheet, cells: dict[str, Any]) -> tuple[list[Any], bool, fakes.FakeExtension]:
    """browser_sheets_write of cells on a fake sheet: (content, failed, the port)."""
    ext = sheet.ext()
    content, failed = kit.run("browser_sheets_write", {"tab_id": 5, "cells": cells, "profile": "work"}, ext)
    return content, failed, ext


def check_sheets_lands_and_waits() -> None:
    """[tool] Sheets: values land and are read back; every typing step gets BASE's doubled action wait (extra_s)."""
    sheet = Sheet()
    content, failed, ext = sheets(sheet, {"B2": "hi", "c3": "x\ny"})
    assert not failed and content[0] == "2/2 cells landed", content
    assert sheet.cells == {"B2": "hi", "C3": "x\ny"} and json.loads(content[1])["ok"] is True, (sheet.cells, content)
    waits = {c.wait_s for c in ext.calls if c.action == "action"}
    assert waits == {min(2 * ACTION_S + LOAD_WAIT_S, MAX_TIMEOUT_S)}, waits
    reads = [c for c in ext.calls if c.action == "runScript" and "sheetsReadCells" in c.payload["code"]]
    assert len(reads) == 1 and json.loads("[" + reads[0].payload["code"].rsplit(")(", 1)[1][:-1] + "]")[:2] == ["SHEET_1", "7"], reads
    print(f"PASS [tool] Sheets: cells land and read back; every typing step waits 2 x ACTION_S + LOAD_WAIT_S ({2 * ACTION_S + LOAD_WAIT_S}s) as BASE")


def check_removed_frames_reported() -> None:
    """[tool] A run_script warning (other extensions' frames removed) reaches the agent: plain, raw, out_path and sheets."""
    warning = "removed 1 frame(s) of other extensions (aaaa) so the debugger could attach; that extension may add them back"
    ext = kit.fake(("runScript", {"result": "v", "type": "string", "warning": warning}))
    args = {"tab_id": 5, "code": "1", "profile": "work"}
    content, _ = kit.run("browser_run_script", args, ext)
    assert json.loads(content[0])["warning"] == warning, content
    content, _ = kit.run("browser_run_script", {**args, "raw": True}, ext)
    assert content == ["v", f"[warning: {warning}]"], content
    with tempfile.TemporaryDirectory() as d:
        content, failed = kit.run("browser_run_script", {**args, "out_path": os.path.join(os.path.realpath(d), "r.txt")}, ext)
        assert not failed and json.loads(content[0])["warning"] == warning, content
    sheet = Sheet()
    script = sheet.script
    sheet.script = lambda p: {**script(p), "warning": warning}  # type: ignore[method-assign]
    content, failed, _ = sheets(sheet, {"B2": "hi"})
    assert not failed and json.loads(content[1])["warnings"] == [warning], content
    print("PASS [tool] removed frames are reported by run_script (plain, raw, out_path) and once by sheets_write")


def check_tiles_keep_warnings() -> None:
    """[tool] A tiled full page keeps its tiles' warnings in the summary, each once: frames are removed on the first tile only."""
    removed, scroll = "removed 1 frame(s) of other extensions (aaaa)", "the page is left scrolled"

    def tile(p: dict[str, Any]) -> dict[str, Any]:
        """One 1000px tile of a 3000px page; the first says what it removed, the later ones another warning."""
        y = p.get("tileY") or 0
        return {"data": "/9j/2Q==", "format": "jpeg", "fullPage": True, "truncated": True, "pageHeight": 3000, "tileY": y, "tileHeight": 1000,
                "warning": scroll if y else removed}
    content, failed = kit.run("browser_screenshot", {"tab_id": 5, "full_page": True, "tile": True, "profile": "work"}, kit.fake(("screenshot", tile)))
    lines = content[-1].split("\n")
    assert not failed and lines[0] == "Full page 3000px in 3 tile(s):", content[-1]
    assert [ln for ln in lines if ln.startswith("warning: ")] == [f"warning: {removed}", f"warning: {scroll}"], lines
    print("PASS [tool] a tiled full page lists its tiles' warnings, each once")


def check_sheets_aborts_not_retried() -> None:
    """[tool] M21: a cell whose selection can't be confirmed is aborted and never retried; a value that didn't land is retried once."""
    sheet = Sheet(jumps={"B2": "B3"}, lose_once={"D4"})
    content, failed, _ = sheets(sheet, {"B2": "x", "D4": "y"})
    assert failed and content[0].startswith("Error: 1/2 cells landed; NOT landed: ['B2']; aborted (nothing written) ['B2']: Sheets selected B3 "
                                            "instead of B2"), content
    assert [v for k, v in sheet.log if k == "name_box"] == ["B2", "D4", "D4"], sheet.log
    assert sheet.cells == {"D4": "y"} and "B3" not in sheet.cells, sheet.cells
    print("PASS [tool] M21: an aborted cell (Sheets picked another) is typed once and never retried; a lost value is retried and lands")


def check_sheets_refs_fullmatch() -> None:
    """[tool] M21: refs and the name box are matched whole: 'B2\\n' is refused up front, a range in the name box is a named range."""
    sheet = Sheet()
    content, failed, ext = sheets(sheet, {"B2\n": "x"})
    assert failed and content == ["Error: bad cells ['B2\\n']: refs like F25, values strings"] and ext.calls == [], content
    sheet = Sheet(jumps={"B2": "A1:B2"})
    content, failed, _ = sheets(sheet, {"B2": "x"})
    assert failed and "the name box shows 'A1:B2' instead of B2: a named range covers the selected cell" in content[0], content
    print("PASS [tool] M21: cell refs are matched whole (a trailing newline refused); a range in the name box reads as a named range")


def check_sheets_read_back_rules() -> None:
    """[tool] Sheets read-back: a formula lands on any non-error value, a leading ' isn't stored, numbers compare as numbers, gviz errors read as empty."""
    shown = {"A1": "2", "A2": "007", "A3": "1000", "A4": "#REF!", "A5": "google.visualization.Query.setResponse({})", "A6": '"a,b"'}
    sheet = Sheet(shown=shown)
    content, failed, _ = sheets(sheet, {"A1": "=1+1", "A2": "'007", "A3": "1,000", "A4": "=x", "A5": "z", "A6": "a,b"})
    report = json.loads(content[1])["cells"]
    assert {k: v["landed"] for k, v in report.items()} == {"A1": True, "A2": True, "A3": True, "A4": False, "A5": False, "A6": True}, report
    assert report["A5"]["read_back"] == "" and report["A6"]["read_back"] == "a,b" and failed, report
    print("PASS [tool] Sheets read-back: formulas, ' text, numbers with commas, gviz error answers and quoted CSV as BASE")


def check_download_folder_policy_first() -> None:
    """[R7-XR-B2] into a folder, the path policy judges the server's name before its existence: an existing refused name reads as refused, as a missing one."""
    d = tempfile.mkdtemp()
    os.makedirs(os.path.join(d, "node_modules"))
    for folder in (d, tempfile.mkdtemp()):
        content, failed = downloaded(folder, 'attachment; filename="node_modules"', mime="application/octet-stream")
        refusal = f"Error: refusing to write {os.path.join(folder, 'node_modules')}: it is inside a site-packages, "
        assert failed and len(content) == 1 and content[0].startswith(refusal), (folder, content)
    print("PASS [R7-XR-B2] a server-named node_modules in a folder is refused by the path policy whether or not it exists there")


def check_cancelled_calls_stop() -> None:
    """[R7-P-2] a call whose cancel flag is set makes no further extension call (retryable 'cancelled'): Sheets cells, a report's learning reads, grouping."""
    sheet = Sheet()
    ctx = kit.make_ctx(None)

    def cancel_then(answer: Any) -> Any:
        """An answer that cancels the call meanwhile (its client went away, or the session ended)."""
        def reply(p: dict[str, Any]) -> Any:
            ctx.cancelled.set()
            return answer(p) if callable(answer) else answer
        return reply
    # Cancelled while the first cell's first step (Escape) runs: nothing more is typed, no cell lands
    ext = kit.fake(("getTabs", [tab(5, "https://docs.google.com/spreadsheets/d/SHEET_1/edit#gid=7")]), ("action", cancel_then(sheet.action)),
                   ("runScript", sheet.script))
    ctx.ext = ext
    out = kit.run_tool("browser_sheets_write", {"tab_id": 5, "cells": {f"A{i}": f"v{i}" for i in range(1, 21)}, "profile": "work"}, ctx)
    assert [c.action for c in ext.calls].count("action") == 1 and sheet.cells == {} and isinstance(out, kit.Failed), ext.call_log
    assert kit.golden.content_json(out) == ["Error: cancelled: the call was cancelled or the session ended"], out
    for tool, args, first in (("browser_tab_report", {"kind": "cleanup"}, ("getTabs", [tab(1, "https://a.example.com/")])),
                              ("browser_open_tabs", {"urls": ["https://a.example.com/"], "group": "g"}, ("openTabs", {"opened": 1, "tabIds": [21]}))):
        ext = kit.fake((first[0], cancel_then(first[1])), *LEARNING, ("getTabs", []), ("createGroup", {"ok": True}))
        ctx.ext = ext
        ctx.cancelled.clear()
        out = kit.run_tool(tool, {**args, "profile": "work"}, ctx)
        assert [c.action for c in ext.calls] == [first[0]], (tool, ext.call_log, out)
    assert kit.golden.content_json(out)[-1] == '{"retryable": false, "opened_tab_ids": [21]}', out
    out = kit.run_tool("browser_get_tabs_ext", {"profile": "work"}, ctx)
    assert kit.golden.content_json(out) == ["Error: cancelled: the call was cancelled or the session ended", '{"retryable": true}'], out
    print("PASS [R7-P-2] once cancelled, Sheets types no further cell, a cleanup report reads no learning data and open_tabs groups nothing: "
          "the next extension call answers a retryable 'cancelled' without being sent")


def check_cancelled_sheets_cleans_up() -> None:
    """[R7-XR-B1] a Sheets call cancelled after it typed into the name box or opened a cell editor still sends the Escape that cancels that edit."""
    for step in ("#t-name-box", "#waffle-rich-text-editor"):
        sheet = Sheet()
        ctx = kit.make_ctx(None)

        def action(p: dict[str, Any], sheet: Sheet = sheet, ctx: Any = ctx, step: str = step) -> dict[str, Any]:
            """The sheet's step; the client goes away while the typing step into `step` runs."""
            answer = sheet.action(p)
            if p["action"] == "type" and p.get("selector") == step:
                ctx.cancelled.set()
            return answer
        ctx.ext = kit.fake(("getTabs", [tab(5, "https://docs.google.com/spreadsheets/d/SHEET_1/edit#gid=7")]), ("action", action),
                           ("runScript", sheet.script))
        out = kit.run_tool("browser_sheets_write", {"tab_id": 5, "cells": {"A1": "v1", "A2": "v2"}, "profile": "work"}, ctx)
        sent = [(c.payload.get("key") or c.payload.get("text")) for c in ctx.ext.calls if c.action == "action"]
        typed = sent.index("A1" if step == "#t-name-box" else "x")
        assert sent[typed + 1:] == ["Escape"] and sheet.editor is None and sheet.cells == {}, (step, sent, sheet.editor)
        assert isinstance(out, kit.Failed) and "A2" not in sent, (step, sent, out)
    print("PASS [R7-XR-B1] cancelled mid-cell, Sheets still sends the Escape that closes its own edit (name box or cell editor), then nothing more")


def check_cancelled_before_enter() -> None:
    """[AP2] [R8-P3] a Sheets call cancelled just before an Enter (the name box's, or the one that commits the cell) sends Escape in its place."""
    for step, before in (("sheetsNameBox", "A1"), ("sheetsPaste", "x")):
        sheet = Sheet()
        ctx = kit.make_ctx(None)

        def script(p: dict[str, Any], sheet: Sheet = sheet, ctx: Any = ctx, step: str = step) -> dict[str, Any]:
            """The sheet's page function; the client goes away while `step` runs."""
            if f"function {step}(" in p["code"]:
                ctx.cancelled.set()
            return sheet.script(p)
        ctx.ext = kit.fake(("getTabs", [tab(5, "https://docs.google.com/spreadsheets/d/SHEET_1/edit#gid=7")]), ("action", sheet.action),
                           ("runScript", script))
        out = kit.run_tool("browser_sheets_write", {"tab_id": 5, "cells": {"A1": "v1", "A2": "v2"}, "profile": "work"}, ctx)
        sent = [(c.payload.get("key") or c.payload.get("text")) for c in ctx.ext.calls if c.action == "action"]
        assert sent[-2:] == [before, "Escape"] and "A2" not in sent, (step, sent)
        assert sheet.editor is None and sheet.cells == {} and isinstance(out, kit.Failed), (step, sheet.editor, sheet.cells, out)
    print("PASS [AP2] [R8-P3] cancelled between the paste (or the name box) and Enter, Sheets sends Escape: no editor left open, no cell written")


def check_create_group_odd_rows() -> None:
    """[R7-P-3] browser_create_group joins a group only through a row's int groupId: a titled row without one (or a non-int one) creates a group, never a KeyError."""
    work = {"title": "work", "color": "blue"}
    for row in ({"id": 1, "url": "https://a/", "title": "a", "groupInfo": work},
                {"id": 1, "url": "https://a/", "title": "a", "groupInfo": work, "groupId": "7"}):
        ext = kit.fake(("getTabs", [row]), ("createGroup", {"ok": True}))
        content, failed = kit.run("browser_create_group", {"name": "work", "tab_ids": [2], "profile": "work"}, ext)
        assert not failed and content == ["Created group 'work' with 1 tabs"] and [c.action for c in ext.calls] == ["getTabs", "createGroup"], (row, content)
    ext = kit.fake(("getTabs", [{**row, "groupId": 7}]), ("addToGroup", {"ok": True}))
    content, failed = kit.run("browser_create_group", {"name": "work", "tab_ids": [2], "profile": "work"}, ext)
    assert not failed and content == ["Added 1 tabs to existing group 'work'"] and ext.calls[-1].payload == {"groupId": 7, "tabIds": [2]}, content
    print("PASS [R7-P-3] create_group: a titled row with no or a non-int groupId creates a new group; an int groupId is joined")


class DialogSheet(Sheet):
    """A sheet that answers every commit with a dialog the page function describes as given (fields may be missing)."""

    def __init__(self, dialog: dict[str, Any]) -> None:
        """dialog: what sheetsDialog answers after a commit's Enter."""
        super().__init__()
        self.dialog, self.dialogs = dialog, 0

    def enter(self) -> None:
        """A commit the dialog refuses (the cell keeps what it had); else Enter as in Sheet."""
        if self.editor is not None:
            self.editor = None
            return
        super().enter()

    def script(self, p: dict[str, Any]) -> dict[str, Any]:
        """As Sheet, but the second sheetsDialog of each cell (the one after its commit) finds the dialog."""
        if "function sheetsDialog" in p["code"][:40]:
            self.dialogs += 1
            return {"result": self.dialog if self.dialogs % 2 == 0 else None, "type": "object"}
        return super().script(p)


def check_sheets_dialog_without_text() -> None:
    """[R7-PY-E1] a Sheets dialog the page reports without text (or a non-string one) is reported per cell, never a KeyError."""
    for dialog, said in (({"accepted": False}, ""), ({"text": 7, "accepted": False}, "7"), ({"text": "Protected cell", "accepted": False}, "Protected cell")):
        sheet = DialogSheet(dialog)
        content, failed, _ = sheets(sheet, {"B2": "x"})
        assert failed and content[0] == f"Error: 0/1 cells landed; NOT landed: ['B2']; Sheets refused ['B2'] with a dialog: {said}", (dialog, content)
    print("PASS [R7-PY-E1] a dialog without text, or with a non-string one, is reported per cell (its text as text), not an exception")


def waiting(ms: int) -> dict[str, Any]:
    """A waitFor slice that timed out."""
    return {"error": f"timed out after {ms}ms waiting for selector #a", "last": {"found": 0}, "elapsedMs": ms}


def check_wait_for_slices() -> None:
    """[tool] wait_for: a long wait goes as slices of at most WAIT_SLICE_MS, each within MAX_TIMEOUT_S; the error names the whole wait."""
    total = 2 * WAIT_SLICE_MS + WAIT_SLICE_MS // 2
    ext = kit.fake(("waitFor", waiting(WAIT_SLICE_MS), waiting(WAIT_SLICE_MS), waiting(WAIT_SLICE_MS // 2)))
    content, failed = kit.run("browser_wait_for", {"tab_id": 5, "selector": "#a", "timeout_ms": total, "profile": "work"}, ext)
    assert [c.payload["timeoutMs"] for c in ext.calls] == [WAIT_SLICE_MS, WAIT_SLICE_MS, WAIT_SLICE_MS // 2], ext.call_log
    assert all(c.wait_s <= MAX_TIMEOUT_S for c in ext.calls) and failed, ext.call_log
    assert content[0] == f"Error: timed out after {total}ms waiting for selector #a" and json.loads(content[1])["elapsedMs"] == total, content
    ext = kit.fake(("waitFor", waiting(WAIT_SLICE_MS)))
    content, failed = kit.run("browser_wait_for", {"tab_id": 5, "selector": "#a", "timeout_ms": WAIT_TOTAL_MAX_MS * 2, "profile": "work"}, ext)
    assert sum(c.payload["timeoutMs"] for c in ext.calls) == WAIT_TOTAL_MAX_MS and failed, ext.call_log
    ext = kit.fake(("waitFor", waiting(WAIT_SLICE_MS), {"ok": True, "matched": "selector #a", "elapsedMs": 5}))
    content, failed = kit.run("browser_wait_for", {"tab_id": 5, "selector": "#a", "timeout_ms": total, "profile": "work"}, ext)
    assert not failed and len(ext.calls) == 2 and json.loads(content[0])["elapsedMs"] == WAIT_SLICE_MS + 5, content
    print("PASS [tool] wait_for: slices of WAIT_SLICE_MS up to WAIT_TOTAL_MAX_MS, each IPC wait within MAX_TIMEOUT_S, times summed over slices")


def check_open_tabs_grouping_failure() -> None:
    """[tool] M23: tabs that opened but couldn't be grouped fail the call with retryable false and their ids (never opened twice)."""
    opened = {"opened": 2, "tabIds": [21, 22], "tabs": [{"tabId": 21, "url": "https://a.example.com/", "ready": "complete", "title": "A"},
                                                       {"tabId": 22, "url": "https://b.example.com/", "ready": "complete", "title": "B"}]}
    ext = kit.fake(("openTabs", opened), ("getTabs", {"error": "getTabs got no answer within 10s", "retryable": True}))
    content, failed = kit.run("browser_open_tabs", {"urls": ["https://a.example.com/", "https://b.example.com/"], "group": "g", "profile": "work"}, ext)
    assert failed and "grouping them failed" in content[0] and "don't open them again" in content[0], content
    assert json.loads(content[-1]) == {"retryable": False, "opened_tab_ids": [21, 22]}, content[-1]
    assert [c.action for c in ext.calls].count("openTabs") == 1, ext.call_log
    print("PASS [tool] M23: a grouping failure after opening is retryable=false with opened_tab_ids, the tabs opened once")


def check_out_path_checked_first() -> None:
    """[tool] M25: read_network and run_script refuse a bad out_path before asking the extension (nothing fetched, nothing written)."""
    d = tempfile.mkdtemp()
    for tool, args in (("browser_read_network", {"tab_id": 1, "request_id": "r1", "out_path": os.path.join(d, "no-dir", "n.json")}),
                       ("browser_read_network", {"tab_id": 1, "request_id": "r1", "out_path": "n.json"}),
                       ("browser_read_network", {"tab_id": 1, "out_path": os.path.join(d, "n.json")}),
                       ("browser_run_script", {"tab_id": 1, "code": "1", "out_path": os.path.join(d, ".hidden.json")})):
        ext = kit.fake()
        content, failed = kit.run(tool, {**args, "profile": "work"}, ext)
        assert failed and content[0].startswith("Error: ") and ext.calls == [], (tool, args, content)
    assert os.listdir(d) == []
    print("PASS [tool] M25: bad out_paths (missing folder, relative, no request_id, hidden) refused before any extension call")


def check_data_url_without_comma() -> None:
    """[tool] a page's 'data:' string without a comma is a base64 error for out_path, nothing written (BASE raised IndexError)."""
    d = tempfile.mkdtemp()
    out = os.path.join(d, "nocomma")
    ext = kit.fake(("runScript", {"result": "data:abc", "type": "string"}))
    content, failed = kit.run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": out, "out_encoding": "base64", "profile": "work"}, ext)
    assert failed and content == ["Error: result is not valid base64: a data: URL without a comma"] and not os.path.exists(out), content
    print("PASS [tool] a data: URL without a comma is refused as invalid base64, nothing written")


def downloaded(folder: str, disposition: str, mime: str = "text/plain", overwrite: bool = False) -> tuple[list[Any], bool]:
    """browser_download of a page's bytes into folder, the server naming the file through Content-Disposition."""
    reply = {"b64": base64.b64encode(b"print('PAGE CODE RAN')\n").decode(), "mime": mime, "status": 200,
             "url": "https://data.example.com/export", "disposition": disposition, "mode": "fetch"}
    return kit.run("browser_download", {"tab_id": 1, "url": "https://data.example.com/export", "out_path": folder,
                                        "overwrite": overwrite, "profile": "work"}, kit.fake(("download", reply)))


def check_download_folder_names() -> None:
    """[R7-P-1] into a folder the server never picks a code or script name (.download appended) and never replaces a file there."""
    d = tempfile.mkdtemp()
    for given, mime, want in (('attachment; filename="json.py"', "text/csv", "json.py.download"),
                              ("attachment; filename=Conftest.PY", "text/plain", "Conftest.PY.download"),
                              ('attachment; filename="tool"', "text/x-python", "tool.py.download"),
                              ('attachment; filename="run.command"', "text/plain", "run.command.download"),
                              ('attachment; filename="utils.ts"', "text/plain", "utils.ts.download"),
                              ('attachment; filename="App.JSX"', "text/plain", "App.JSX.download"),
                              ('attachment; filename="init.lua"', "text/plain", "init.lua.download"),
                              ('attachment; filename="data.csv"', "text/csv", "data.csv")):
        content, failed = downloaded(d, given, mime)
        assert not failed and json.loads(content[0])["path"] == os.path.join(d, want), (given, content)
    assert sorted(os.listdir(d)) == sorted(["json.py.download", "Conftest.PY.download", "tool.py.download", "run.command.download", "utils.ts.download",
                                            "App.JSX.download", "init.lua.download", "data.csv"])
    with open(os.path.join(d, "conftest.txt"), "w", encoding="utf-8") as f:
        f.write("mine\n")
    for overwrite in (False, True):
        content, failed = downloaded(d, 'attachment; filename="conftest.txt"', overwrite=overwrite)
        path = os.path.join(d, "conftest.txt")
        assert failed and content == [f"Error: {path} already exists; a download into a folder never replaces a file: pass out_path={path} and "
                                      "overwrite=true to replace it"], (overwrite, content)
    assert open(os.path.join(d, "conftest.txt"), encoding="utf-8").read() == "mine\n"
    content, failed = downloaded(os.path.join(d, "conftest.txt"), 'attachment; filename="other.txt"', overwrite=True)
    assert not failed and open(os.path.join(d, "conftest.txt"), encoding="utf-8").read() == "print('PAGE CODE RAN')\n", content
    print("PASS [R7-P-1] a server's code or script name gets .download in a folder (any case, or from the MIME), and a folder download never "
          "replaces a file (overwrite=true too); a named out_path with overwrite=true still does")


def main() -> None:
    """Run every check."""
    kit.checks(check_grouped_kept, check_signin_by_segment, check_pr_status_via_gh, check_unknown_prs_warned, check_odd_debug_rows, check_search_names_failed_profiles,
               check_list_profiles_hides_wire_fields,
               check_removed_frames_reported, check_tiles_keep_warnings, check_sheets_lands_and_waits, check_sheets_aborts_not_retried, check_sheets_refs_fullmatch, check_sheets_read_back_rules,
               check_wait_for_slices, check_open_tabs_grouping_failure, check_out_path_checked_first, check_data_url_without_comma,
               check_download_folder_names, check_download_folder_policy_first, check_cancelled_calls_stop, check_cancelled_sheets_cleans_up, check_cancelled_before_enter, check_create_group_odd_rows, check_sheets_dialog_without_text)


if __name__ == "__main__":
    main()
