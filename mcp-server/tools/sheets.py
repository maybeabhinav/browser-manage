"""Google Sheets cell writes in a tab (background works, no focus change), verified by reading every cell back."""

import asyncio
import csv
import io
import json
import re
from typing import Any
from urllib.parse import urlsplit

from ipc import ACTION_TIMEOUT_S, CDP_S
from tools.registry import tool
from tools.results import Args, Content, Failed, ext_call, ext_error, ext_send, fail, text
from tools.schemas import TAB_ID, schema
from tools.shapes import tab_list

# Used with fullmatch: `$` would also match before a trailing newline, which typing then sends as Enter
CELL_RE = re.compile(r"\$?[A-Za-z]{1,3}\$?[0-9]{1,7}")
SHEET_RE = re.compile(r"/spreadsheets/d/([A-Za-z0-9_-]+)")
GID_RE = re.compile(r"[#&?]gid=([0-9]+)")
SAVE_WAIT_S = 1.5
# Each type/key step settles this long (ms) before the next one
STEP_SETTLE_MS = 200
# The gviz read-back script's own limit (ms), and its IPC wait (that plus an attach and slack)
READ_SCRIPT_MS = 30000
READ_TIMEOUT_S = READ_SCRIPT_MS / 1000 + CDP_S + 2
# After a cell write: is a Sheets dialog up (protected range, invalid input)? Report it and close it so the next
# cells aren't blocked; a warning-only protection ("edit anyway?") is accepted only when the caller allows it
DIALOG_JS = """const d = [...document.querySelectorAll('.modal-dialog')].find(x => x.offsetParent);
if (!d) return null;
const text = d.innerText.replace(/\\s+/g, ' ').trim().slice(0, 300);
const warning = /shouldn.t be changed accidentally|edit anyway/i.test(text);
const accept = %s && warning;
const btn = n => d.querySelector('button[name=' + n + ']');
const b = (accept && btn('ok')) || btn('cancel') || btn('ok') || d.querySelector('.modal-dialog-title-close');
if (b) for (const t of ['mousedown', 'mouseup', 'click']) b.dispatchEvent(new MouseEvent(t, { bubbles: true, view: window }));
return { text, warning, accepted: !!accept };"""
# Put a value into the open cell editor as one paste: any characters (an em dash has no key; keystroke typing
# fell back to insertText, which doesn't open Sheets' editor) and line breaks inside the cell. Returns what
# the editor then holds, so it can be checked before Enter commits it
PASTE_JS = """const ed = document.querySelector('#waffle-rich-text-editor');
ed.focus();
document.execCommand('selectAll');
const dt = new DataTransfer();
dt.setData('text/plain', %s);
ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
return ed.innerText;"""


def _act(tab_id: int, profile: str | None, **p: Any) -> tuple[str | None, str | None]:
    """One type/key step in the tab: (its 'Error: ...' text or None, its warning or None)."""
    # report=false: the read-back checks every cell, so the per-step change report would only cost time
    r = ext_send("action", {"tabId": tab_id, "wait": STEP_SETTLE_MS, "report": False, **p}, profile, timeout=2 * ACTION_TIMEOUT_S)
    if (err := ext_error(r, dict)):
        return err, None
    return None, r.get("warning")


def _dialog(tab_id: int, profile: str | None, accept_warning: bool) -> tuple[dict[str, Any] | None, str | None]:
    """(A Sheets dialog that came up, closed or accepted here, as {text, warning, accepted}, else None; the check's 'Error: ...' or None)."""
    d, err = _js(tab_id, profile, DIALOG_JS % ("true" if accept_warning else "false"))
    return (d if isinstance(d, dict) else None), err


def _js(tab_id: int, profile: str | None, code: str) -> tuple[Any, str | None]:
    """Run a small snippet in the tab: (its result, None), or (None, its 'Error: ...' text: allowlist, debugger, a throw)."""
    r = ext_send("runScript", {"tabId": tab_id, "code": code}, profile, timeout=ACTION_TIMEOUT_S)
    if (err := ext_error(r, dict)):
        return None, err
    return r.get("result"), None


def _norm(ref: object) -> str:
    """Cell ref as the name box shows it (F3 for $f$3)."""
    return str(ref or "").replace("$", "").upper()


def _write_cell(tab_id: int, profile: str | None, ref: str, value: str, accept: bool) -> dict[str, Any] | None:
    """Select ref via the name box, verified before and after Enter, then type value; why it stopped (dict), else None."""
    def name_box() -> tuple[str, str | None]:
        value, err = _js(tab_id, profile, "return document.querySelector('#t-name-box').value")
        return _norm(value), err
    # Cancel any cell edit left open (it would carry its text into the next cell)
    if (err := _act(tab_id, profile, action="key", key="Escape")[0]):
        return {"failed": f"Escape (to close any open edit) failed: {err}; nothing typed"}
    if (err := _act(tab_id, profile, action="type", selector="#t-name-box", clear=True, text=ref)[0]):
        return {"failed": f"typing {ref} into the name box failed: {err}; nothing typed"}
    box, err = name_box()
    if err or box != _norm(ref):
        # The keys went somewhere else (an open cell editor took them), or where they went can't be read: cancel that edit, write nothing
        _act(tab_id, profile, action="key", key="Escape")
        if err:
            return {"failed": f"reading the name box failed: {err}; nothing typed"}
        return {"aborted": f"the name box didn't take {ref} (keys went elsewhere); nothing typed"}
    if (err := _act(tab_id, profile, action="key", key="Enter")[0]):
        return {"failed": f"Enter in the name box failed: {err}; nothing typed"}
    d, err = _dialog(tab_id, profile, False)
    if err:
        return {"failed": f"checking for a Sheets dialog failed: {err}; nothing typed"}
    if d:
        return {"dialog": d}
    now, err = name_box()
    if err:
        return {"failed": f"reading the name box failed: {err}; nothing typed"}
    if now != _norm(ref):
        # Sheets picked another cell (a filter hides the row, or a merge): typing now would write the wrong cell
        if not CELL_RE.fullmatch(now):
            # The name box names a range instead of showing an address: a named range covers this cell
            return {"aborted": f"the name box shows {now!r} instead of {ref}: a named range covers the selected cell (Data > Named ranges), so the selection can't be confirmed; nothing typed"}
        return {"aborted": f"Sheets selected {now} instead of {ref} (its row or column is hidden, by a filter or manually, or it is inside a merged cell); nothing typed"}
    # One real keystroke opens the cell's editor (replacing its content); the value itself goes in as a paste
    err, note = _act(tab_id, profile, action="type", selector="#waffle-rich-text-editor", text="x")
    if err:
        _act(tab_id, profile, action="key", key="Escape")
        return {"failed": f"opening the cell editor failed: {err}; edit cancelled, cell unchanged"}
    held, err = _js(tab_id, profile, PASTE_JS % json.dumps(value))
    if err:
        _act(tab_id, profile, action="key", key="Escape")
        return {"failed": f"pasting the value failed: {err}; edit cancelled, cell unchanged"}
    if not isinstance(held, str) or held.rstrip("\n") != value:
        # The editor doesn't hold exactly the value: cancel the edit so the cell keeps what it had
        _act(tab_id, profile, action="key", key="Escape")
        return {"aborted": f"the cell editor held {held!r} instead of the value; edit cancelled, cell unchanged"}
    if (err := _act(tab_id, profile, action="key", key="Enter")[0]):
        # The read-back tells whether the value landed anyway; the cell may still be in edit mode
        return {"failed": f"Enter to commit the cell failed: {err}"}
    d, err = _dialog(tab_id, profile, accept)
    if err:
        # The read-back tells whether the value landed anyway
        return {"failed": f"checking for a Sheets dialog after Enter failed: {err}"}
    if d:
        return None if d.get("accepted") else {"dialog": d}
    return {"note": note} if note else None


def _first_cell(csv_text: str) -> str:
    """The single value in a one-cell gviz CSV answer ('' for an empty cell or a gviz error answer)."""
    if (csv_text or "").lstrip().startswith(("{", "/*", "google.visualization")):
        return ""
    rows = list(csv.reader(io.StringIO(csv_text or "")))
    return rows[0][0] if rows and rows[0] else ""


def _read(tab_id: int, profile: str | None, sheet_id: str, gid: str | None, refs: list[str]) -> dict[str, str] | str:
    """Current values of refs via the gviz CSV endpoint, fetched inside the tab so it uses the user's session."""
    gid_q = f"&gid={gid}" if gid else ""
    code = (f"const out = {{}}; for (const ref of {json.dumps(refs)}) {{ const r = await fetch('/spreadsheets/d/{sheet_id}/gviz/tq?tqx=out:csv&headers=0{gid_q}"
            f"&range=' + encodeURIComponent(ref) + '&t=' + Date.now(), {{cache: 'no-store'}}); out[ref] = await r.text(); }} return out;")
    r = ext_send("runScript", {"tabId": tab_id, "code": code, "timeoutMs": READ_SCRIPT_MS}, profile, timeout=READ_TIMEOUT_S)
    if (err := ext_error(r, dict)) or not isinstance(r.get("result"), dict):
        return err or f"Error: read-back failed: {r}"
    return {ref: _first_cell(v if isinstance(v, str) else "") for ref, v in r["result"].items()}


def _landed(expected: str, got: str) -> bool:
    """Whether a read-back value is what was written (formulas: any non-error result; numbers compared as numbers)."""
    if expected.startswith("="):
        return got != "" and not got.startswith("#")
    # A leading ' only tells Sheets to keep the rest as text; it isn't stored
    if expected.startswith("'"):
        return got == expected[1:]
    if got == expected:
        return True
    try:
        return float(got.replace(",", "")) == float(expected.replace(",", ""))
    except ValueError:
        return False


@tool("browser_sheets_write", "Write Google Sheets cells in a tab and read each back: ok only when "
      "all landed (misses retried once). =... is a formula, a leading ' stores text. Sheets dialogs are reported per cell and closed.", schema({
    **TAB_ID,
    "cells": {"type": "object", "additionalProperties": {"type": "string"},
              "description": "Ref -> value on the shown sheet, e.g. {\"F25\": \"done\"}"},
    "accept_protection_warning": {"type": "boolean", "default": False,
                                  "description": "OK Sheets' 'edit anyway?' warning (only if the user asked)"},
}, ["tab_id", "cells"]))
async def browser_sheets_write(args: Args) -> Content:
    tab_id, profile, cells = args["tab_id"], args.get("profile"), args.get("cells") or {}
    if not isinstance(cells, dict) or not cells:
        return fail("Error: cells must be a non-empty object of cell ref -> value")
    bad = [k for k, v in cells.items() if not CELL_RE.fullmatch(str(k)) or not isinstance(v, str)]
    if bad:
        return fail(f"Error: bad cells {bad}: refs like F25, values strings")
    tabs = ext_call("getTabs", {}, args, expect=list)
    if isinstance(tabs, Failed):
        return tabs
    url = next((t["url"] for t in tab_list(tabs) if t["id"] == tab_id), "")
    # The host itself, not a substring: docs.google.com in another site's path or query is no Sheet
    parts = urlsplit(url)
    m = SHEET_RE.search(parts.path)
    if parts.hostname != "docs.google.com" or not m:
        return fail(f"Error: tab {tab_id} isn't a Google Sheet ({url[:80]})")
    gid = (GID_RE.search(url) or [None, None])[1]

    # A basic filter hides rows; the name box can't select a hidden cell (it jumps to the next visible one). The first
    # snippet: one the page refuses (script allowlist, no debugger) stops here, before anything is typed
    filter_on, err = _js(tab_id, profile, "const t = document.querySelector('#t-autofilter-toggle'); return !!t && t.getAttribute('aria-pressed') === 'true'")
    if err:
        return fail(f"{err} (checking the sheet before writing; nothing written)")
    filter_on = filter_on is True
    pending, got, stops = list(cells), {}, {}
    # The cells this pass writes: all of them, then only the misses worth a retry
    todo = pending
    accept = bool(args.get("accept_protection_warning"))
    for _ in range(2):
        for ref in todo:
            if (stop := _write_cell(tab_id, profile, ref, cells[ref], accept)):
                stops[ref] = stop
            else:
                stops.pop(ref, None)
        await asyncio.sleep(SAVE_WAIT_S)
        read = _read(tab_id, profile, m[1], gid, todo)
        if isinstance(read, str):
            return fail(read)
        got.update(read)
        pending = [ref for ref in pending if not _landed(cells[ref], got.get(ref, ""))]
        # Aborted cells and refusals would only repeat (and an abort must never turn into a guess): retry the rest
        todo = [ref for ref in pending if not {"aborted", "dialog"} & stops.get(ref, {}).keys()]
        if not todo:
            break
    report = {ref: {"value": cells[ref], "read_back": got.get(ref, ""), "landed": ref not in pending,
                    **(stops[ref] if ref in stops and ref in pending else {})} for ref in cells}
    summary = f"{len(cells) - len(pending)}/{len(cells)} cells landed" + (f"; NOT landed: {pending}" if pending else "")
    if aborted := [ref for ref in pending if "aborted" in stops.get(ref, {})]:
        summary += f"; aborted (nothing written) {aborted}: {stops[aborted[0]]['aborted']}"
    if failed := [ref for ref in pending if "failed" in stops.get(ref, {})]:
        summary += f"; a step failed for {failed}: {stops[failed[0]]['failed']}"
    if blocked := [ref for ref in pending if "dialog" in stops.get(ref, {})]:
        summary += f"; Sheets refused {blocked} with a dialog: {stops[blocked[0]]['dialog']['text'][:160]}"
    if filter_on:
        summary += "; a filter is on in this sheet tab: rows it hides can't be selected (filtered rows are also missing from the read-back)"
    content: Content = [text(summary), text(json.dumps({"ok": not pending, "filter_on": filter_on, "cells": report}))]
    # A cell that didn't land fails the call (batch stops on it, MCP isError); the report stays the same
    return Failed([text(f"Error: {summary}"), content[1]]) if pending else content
