"""browser_sheets_write against a fake Google Sheet: the write path, every safety abort, dialogs, retry. Run: cd mcp-server && uv run python3 tests/test_sheets.py"""

import asyncio
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import ipc  # noqa: E402
import server  # noqa: E402,F401  (registers every tool)
import tools.sheets as sheets  # noqa: E402
from tools import dispatch  # noqa: E402

sheets.SAVE_WAIT_S = 0
TAB = 5
URL = "https://docs.google.com/spreadsheets/d/SHEET_1/edit#gid=7"


def norm(ref):
    """Cell address as Sheets shows it ($b$2 -> B2)."""
    return ref.replace("$", "").upper()


class FakeSheet:
    """The parts of a Sheets tab that browser_sheets_write touches, driven through the extension's answers.

    Knobs: hidden (refs Sheets skips: the selection lands one row below), named (ref -> named range shown in the name
    box), steal_keys (refs whose name-box typing goes to an open editor instead), mangle (refs whose editor ends up
    holding other text), protected (ref -> 'warning' or 'error' dialog on commit), lose_once / lose_always (refs whose
    first / every commit is lost), filter_on, read_error (the gviz read-back fails), script_errors (code part -> the
    error runScript answers for a snippet containing it; '' matches all)."""

    def __init__(self, **knobs):
        self.cells = {"A1": "old"}
        self.literal = set()  # refs holding text typed with a leading ' (shown as text, never as a formula)
        self.name_box = "A1"
        self.selected = "A1"
        self.editor = None  # text of the open cell editor, None when closed
        self.dialog = None  # (ref, kind, value) waiting for a click
        self.hidden, self.named, self.steal_keys, self.mangle = set(), {}, set(), set()
        self.protected, self.lose_once, self.lose_always, self.filter_on, self.read_error = {}, set(), set(), False, False
        self.script_errors = {}
        self.__dict__.update(knobs)
        self.log = []  # (step, detail) in order
        self.calls = []  # (action, payload, profile)

    def send(self, action, payload, timeout=10, profile=None):
        """Answer one send_extension_command like the extension and Sheets would."""
        self.calls.append((action, payload, profile))
        if action == "getTabs":
            return [{"id": 4, "url": "https://example.com/"}, {"id": TAB, "url": URL},
                    {"id": 6, "url": "https://evil.test/r?to=docs.google.com/spreadsheets/d/SHEET_1/edit"},
                    {"id": 7, "url": "https://docs.google.com.evil.test/spreadsheets/d/SHEET_1/edit"}]
        assert payload.get("tabId") == TAB and profile == "work", (action, payload, profile)
        if action == "action":
            return self.act(payload)
        assert action == "runScript", action
        return self.script(payload["code"])

    def act(self, p):
        """A key press or typing step."""
        if p["action"] == "key" and p["key"] == "Escape":
            self.log.append(("escape", self.editor))
            self.editor = None
        elif p["action"] == "type" and p["selector"] == "#t-name-box":
            assert p.get("clear") is True, p
            self.log.append(("name_box", p["text"]))
            if norm(p["text"]) in self.steal_keys:
                self.editor = (self.editor or "") + p["text"]  # an open editor took the keys
            else:
                self.name_box = p["text"]
        elif p["action"] == "type" and p["selector"] == "#waffle-rich-text-editor":
            self.log.append(("editor_key", p["text"]))
            self.editor = p["text"]  # the first keystroke replaces the cell's content
        elif p["action"] == "key" and p["key"] == "Enter":
            self.enter()
        else:
            raise AssertionError(f"unexpected action {p}")
        return {"ok": True}

    def enter(self):
        """Enter: commits the open editor into the selected cell, else jumps to the name box's ref."""
        if self.editor is not None:
            ref, value = self.selected, self.editor
            self.editor = None
            self.log.append(("commit", ref, value))
            if ref in self.protected:
                self.dialog = (ref, self.protected[ref], value)
            elif ref in self.lose_always:
                pass
            elif ref in self.lose_once:
                self.lose_once.discard(ref)
            else:
                self.store(ref, value)
            return
        target = norm(self.name_box)
        if target in self.hidden:
            col, row = re.match(r"([A-Z]+)(\d+)", target).groups()
            target = f"{col}{int(row) + 1}"
        self.selected = target
        self.name_box = self.named.get(target, target)
        self.log.append(("select", target))

    def store(self, ref, value):
        """What Sheets keeps for a typed value (a leading ' marks literal text and isn't stored)."""
        self.cells[ref] = value[1:] if value.startswith("'") else value
        (self.literal.add if value.startswith("'") else self.literal.discard)(ref)

    def script(self, code):
        """The tool's in-page snippets, recognised by what they touch."""
        for part, error in self.script_errors.items():
            if part in code:
                return {"error": error}
        if "#t-autofilter-toggle" in code:
            return {"result": self.filter_on}
        if "querySelector('#t-name-box').value" in code:
            return {"result": self.name_box}
        if ".modal-dialog" in code:
            return {"result": self.close_dialog("const accept = true" in code)}
        if "ClipboardEvent('paste'" in code:
            value = json.loads(re.search(r"dt\.setData\('text/plain', (.*)\);\n", code).group(1))
            assert self.editor is not None, "paste with no open editor"
            self.editor = value + " (autocorrected)" if self.selected in self.mangle else value
            self.log.append(("paste", value))
            return {"result": self.editor + "\n"}  # innerText ends with a newline
        if "gviz/tq" in code:
            assert "/spreadsheets/d/SHEET_1/gviz/tq" in code and "&gid=7" in code, code
            if self.read_error:
                return {"error": "read failed"}
            refs = json.loads(re.search(r"for \(const ref of (\[.*?\])\)", code).group(1))
            return {"result": {ref: self.gviz(norm(ref)) for ref in refs}, "type": "object"}
        raise AssertionError(f"unexpected script {code[:80]}")

    def close_dialog(self, accept):
        """DIALOG_JS: the open dialog's text, closed (or accepted when it is a warning and accept is on)."""
        if not self.dialog:
            return None
        ref, kind, value = self.dialog
        self.dialog = None
        warning = kind == "warning"
        if accept and warning:
            self.store(ref, value)
        text = ("You are trying to edit a protected cell or object. Edit anyway?" if warning
                else "You are trying to edit a protected cell or object. Please contact the spreadsheet owner.")
        return {"text": text, "warning": warning, "accepted": accept and warning}

    def gviz(self, ref):
        """One-cell gviz CSV answer: formulas show their result."""
        v = self.cells.get(ref, "")
        if v.startswith("=") and ref not in self.literal:
            v = "#DIV/0!" if "/0" in v else "42"
        return '"' + v.replace('"', '""') + '"' if v else ""

    def steps(self, kind):
        """Logged steps of one kind."""
        return [e[1:] for e in self.log if e[0] == kind]


def write(sheet, cells, **args):
    """Run browser_sheets_write on sheet; (summary text, parsed JSON report or None)."""
    ipc.send_extension_command = sheet.send
    out = asyncio.run(dispatch("browser_sheets_write", {"tab_id": TAB, "profile": "work", "cells": cells, **args}))
    texts = [c.text for c in out]
    return texts[0], json.loads(texts[1]) if len(texts) > 1 else None


# Happy path: every cell selected through the name box, value pasted, read back; odd text survives intact
s = FakeSheet()
value = 'He said "hi" — ok\nline 2 \\ </script>'
summary, r = write(s, {"B2": value, "$c$3": "7", "D4": "=2*21", "E5": "'=literal"})
assert r["ok"] and summary == "4/4 cells landed", (summary, r)
assert s.cells["B2"] == value and s.cells["C3"] == "7" and s.cells["E5"] == "=literal", s.cells
assert r["cells"]["B2"] == {"value": value, "read_back": value, "landed": True}, r["cells"]["B2"]
assert s.steps("select") == [("B2",), ("C3",), ("D4",), ("E5",)] and not r["filter_on"]
# Per cell: cancel any open edit, then name box -> Enter -> one key -> paste -> Enter; nothing else is typed
first = [e[0] for e in s.log[:6]]
assert first == ["escape", "name_box", "select", "editor_key", "paste", "commit"], s.log[:6]
print("PASS write path: name box, paste, Enter, read-back; quotes, newline, backslash, em dash, $refs, formula, leading '")

# The name box didn't take the ref (an open editor took the keys): the edit is cancelled, nothing typed, not retried
s = FakeSheet(steal_keys={"B2"})
summary, r = write(s, {"B2": "x"})
assert not r["ok"] and "name box didn't take B2" in r["cells"]["B2"]["aborted"], r
assert s.steps("editor_key") == [] and s.steps("paste") == [] and s.editor is None and "B2" not in s.cells
assert len(s.steps("name_box")) == 1, "an aborted cell is never retried"
assert "aborted (nothing written) ['B2']" in summary, summary
print("PASS abort: name box didn't take the ref -> Escape, nothing typed, no retry")

# A named range covers the cell: the name box shows its name, so the selection can't be confirmed
s = FakeSheet(named={"B2": "Totals"})
summary, r = write(s, {"B2": "x", "C3": "y"})
assert "named range" in r["cells"]["B2"]["aborted"] and "'TOTALS'" in r["cells"]["B2"]["aborted"], r["cells"]["B2"]
assert r["cells"]["C3"]["landed"] and not r["ok"] and "B2" not in s.cells and s.cells["C3"] == "y"
assert s.steps("editor_key") == [("x",)] and summary.startswith("Error: 1/2 cells landed"), (s.log, summary)
print("PASS abort: named range in the name box -> nothing typed into that cell; the other cell still written")

# Sheets selected another cell (hidden or filtered row): typing would write the wrong cell
s = FakeSheet(hidden={"B3"}, filter_on=True)
summary, r = write(s, {"B3": "x"})
assert r["cells"]["B3"]["aborted"].startswith("Sheets selected B4 instead of B3"), r
assert "B4" not in s.cells and "B3" not in s.cells and s.steps("paste") == []
assert r["filter_on"] and "a filter is on in this sheet tab" in summary, summary
print("PASS abort: hidden/filtered row (Sheets picked B4) -> nothing typed; filter reported")

# The editor holds other text than the value: Escape before Enter, the cell keeps its old value
s = FakeSheet(mangle={"A1"})
summary, r = write(s, {"A1": "new"})
assert "cell editor held 'new (autocorrected)\\n' instead of the value" in r["cells"]["A1"]["aborted"], r
assert s.cells["A1"] == "old" and s.steps("commit") == [] and s.steps("escape")[-1] == ("new (autocorrected)",), s.log
print("PASS abort: editor holds the wrong text -> Escape, cell unchanged")

# A protection warning: closed by default (cell unchanged, reported, not retried) ...
s = FakeSheet(protected={"B2": "warning"})
summary, r = write(s, {"B2": "x"})
assert not r["ok"] and r["cells"]["B2"]["dialog"]["warning"] and not r["cells"]["B2"]["dialog"]["accepted"], r
assert "B2" not in s.cells and len(s.steps("commit")) == 1 and "Sheets refused ['B2'] with a dialog" in summary, (s.log, summary)
# ... accepted only with accept_protection_warning=true
s = FakeSheet(protected={"B2": "warning"})
summary, r = write(s, {"B2": "x"}, accept_protection_warning=True)
assert r["ok"] and s.cells["B2"] == "x", (summary, r)
# A hard protection is refused even then
s = FakeSheet(protected={"B2": "error"})
summary, r = write(s, {"B2": "x"}, accept_protection_warning=True)
assert not r["ok"] and not r["cells"]["B2"]["dialog"]["warning"] and "B2" not in s.cells, r
print("PASS dialogs: warning closed unless accept_protection_warning, accepted with it; hard protection always refused")

# A cell whose write was lost is retried once and lands; the others aren't written twice
s = FakeSheet(lose_once={"C3"})
summary, r = write(s, {"B2": "x", "C3": "y"})
assert r["ok"] and s.cells["C3"] == "y" and [c for c in s.steps("commit") if c[0] == "C3"] == [("C3", "y"), ("C3", "y")], s.log
assert [c for c in s.steps("commit") if c[0] == "B2"] == [("B2", "x")]
# Lost twice: reported as not landed (one retry only)
s = FakeSheet(lose_always={"C3"})
summary, r = write(s, {"C3": "y"})
assert not r["ok"] and r["cells"]["C3"] == {"value": "y", "read_back": "", "landed": False} and len(s.steps("commit")) == 2, (r, s.log)
assert summary == "Error: 0/1 cells landed; NOT landed: ['C3']", summary
# A retry pass for one cell leaves the aborted and dialog-refused cells alone (typed into once, never again)
s = FakeSheet(steal_keys={"B2"}, protected={"C3": "error"}, lose_once={"D4"})
summary, r = write(s, {"B2": "x", "C3": "y", "D4": "z"})
assert [n for n in s.steps("name_box") if n[0] == "B2"] == [("B2",)], s.log
assert [c for c in s.steps("commit") if c[0] == "C3"] == [("C3", "y")] and s.cells["D4"] == "z", s.log
assert "aborted" in r["cells"]["B2"] and "dialog" in r["cells"]["C3"] and r["cells"]["D4"]["landed"], r
print("PASS retry: a lost write is retried once (and only once); landed, aborted and refused cells aren't rewritten")

# Formula read-back: an error result doesn't count as landed
s = FakeSheet()
summary, r = write(s, {"B2": "=1/0"})
assert not r["ok"] and r["cells"]["B2"]["read_back"] == "#DIV/0!", r
print("PASS formula with an error result isn't landed")

# A snippet that fails (allowlist, debugger) is reported with its own error, never read as "keys went elsewhere"
s = FakeSheet(script_errors={"": "Domain 'docs.google.com' is not in the script allowlist"})
summary, r = write(s, {"B2": "x"})
assert summary == "Error: Domain 'docs.google.com' is not in the script allowlist (checking the sheet before writing; nothing written)", summary
assert [c[0] for c in s.calls] == ["getTabs", "runScript"] and r is None, s.calls
for part, step, cancelled in (("querySelector('#t-name-box').value", "reading the name box failed: Error: boom; nothing typed", True),
                              (".modal-dialog", "checking for a Sheets dialog failed: Error: boom; nothing typed", False),
                              ("ClipboardEvent('paste'", "pasting the value failed: Error: boom; edit cancelled, cell unchanged", True)):
    s = FakeSheet(script_errors={part: "boom"})
    summary, r = write(s, {"B2": "x"})
    assert not r["ok"] and r["cells"]["B2"]["failed"] == step and "B2" not in s.cells and s.steps("commit") == [], (part, r, s.log)
    assert len(s.steps("name_box")) == 2 and (s.log[-1][0] == "escape") is cancelled, (part, s.log)  # failed: retried once
print("PASS a failing snippet: allowlist refusal stops before typing; name box, dialog or paste errors fail the cell with the error")

# Refused up front: no tab id, bad refs or values, a tab that isn't a Sheet, a failing read-back
s = FakeSheet()
ipc.send_extension_command = s.send
assert asyncio.run(dispatch("browser_sheets_write", {"cells": {"B2": "x"}, "profile": "work"}))[0].text.startswith("Error: tab_id")
assert write(s, {})[0].startswith("Error: cells must be a non-empty object")
assert write(s, {"B2:C3": "x"})[0].startswith("Error: bad cells ['B2:C3']")
assert write(s, {"B2": 5})[0].startswith("Error: bad cells ['B2']")
assert write(s, {"ZZZZ1": "x"})[0].startswith("Error: bad cells")
assert write(s, {"A1\n": "x"})[0].startswith("Error: bad cells ['A1\\n']")  # a trailing newline would be typed as Enter
assert not [c for c in s.calls if c[0] != "getTabs"], "nothing sent to the page for refused input"
s.calls.clear()
ipc.send_extension_command = s.send
out = asyncio.run(dispatch("browser_sheets_write", {"tab_id": 4, "profile": "work", "cells": {"B2": "x"}}))
assert out[0].text.startswith("Error: tab 4 isn't a Google Sheet") and [c[0] for c in s.calls] == ["getTabs"], out[0].text
# The host is compared, not searched for: docs.google.com in another site's query, or a lookalike host that starts with
# it, is no Sheet
out = asyncio.run(dispatch("browser_sheets_write", {"tab_id": 6, "profile": "work", "cells": {"B2": "x"}}))
assert out[0].text.startswith("Error: tab 6 isn't a Google Sheet") and [c[0] for c in s.calls] == ["getTabs", "getTabs"], out[0].text
out = asyncio.run(dispatch("browser_sheets_write", {"tab_id": 7, "profile": "work", "cells": {"B2": "x"}}))
assert out[0].text.startswith("Error: tab 7 isn't a Google Sheet") and [c[0] for c in s.calls] == ["getTabs"] * 3, out[0].text
s = FakeSheet(read_error=True)
assert write(s, {"B2": "x"})[0] == "Error: read failed"
s = FakeSheet()
s.send = lambda a, p, timeout=10, profile=None: {"error": "native host for profile work isn't running"}
assert write(s, {"B2": "x"})[0] == "Error: native host for profile work isn't running"
print("PASS input refused before touching the page; non-Sheet tab, read-back and host errors returned as Error text")
print("ALL PASS")
