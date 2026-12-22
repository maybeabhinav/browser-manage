"""Google Sheets cell writes in a tab (background works, no focus change), verified by reading every cell back."""

# The in-page parts (filter check, name box, dialog, paste, read-back) are page-src/server/sheets.js functions, run as
# runScript code through js_call with JSON-encoded arguments (D7): no JS is built from strings here
import csv
import io
import json
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

from browser_manage.core.numbers import MS_PER_S
from browser_manage.core.results import Args, Content, Failed, fail, text, text_of
from browser_manage.gen.page_fns import PageFnName, js_call
from browser_manage.gen.contract_types import ActionPayload, RunScriptPayload
from browser_manage.shared.contract import ACTION_S, ACTION_TIMEOUT_MS

from .context import ToolContext, ask, ask_raw, checked, cleanup_raw
from .registry import tool
from .schemas import TAB_ID, schema
from .shapes import tab_list

# Used with fullmatch: `$` would also match before a trailing newline, which typing then sends as Enter
CELL_RE = re.compile(r"\$?[A-Za-z]{1,3}\$?[0-9]{1,7}")
SHEET_RE = re.compile(r"/spreadsheets/d/([A-Za-z0-9_-]+)")
GID_RE = re.compile(r"[#&?]gid=([0-9]+)")
SHEETS_HOST = "docs.google.com"
SAVE_WAIT_S = 1.5
# Each type/key step settles this long (ms) before the next one
STEP_SETTLE_MS = 200
# BASE waited 2 * ACTION_S (plus the load wait) for each step: the contract's action budget with the step's
# settle wait and the default timeoutMs gives 65.2 s, so a step asks for the difference on top (80 s in all)
STEP_EXTRA_S = ACTION_S - ACTION_TIMEOUT_MS / MS_PER_S - STEP_SETTLE_MS / MS_PER_S
# The gviz read-back script's own limit (ms); its IPC wait is that plus an attach and slack (the contract's budget)
READ_SCRIPT_MS = 30000
URL_SHOWN = 80
DIALOG_SHOWN = 160
# A pass writes every cell; the second only the misses worth a retry
PASSES = 2
# A stop that would only repeat on a retry (and an abort must never turn into a guess)
FINAL_STOPS = {"aborted", "dialog"}
GVIZ_ERROR_STARTS = ("{", "/*", "google.visualization")


@dataclass(frozen=True)
class Sheet:
    """The tab being written: the call's context and arguments (its profile), and the tab."""

    ctx: ToolContext
    args: Args
    tab_id: int
    # What its page calls warned of (another extension's frames removed), each once
    warnings: list[str] = field(default_factory=list)


def _act(sh: Sheet, action: str, *, selector: str | None = None, clear: bool = False, text: str | None = None,
         key: str | None = None) -> tuple[str | None, str | None]:
    """One type/key step in the tab: (its 'Error: ...' text or None, its warning or None)."""
    # report=false: the read-back checks every cell, so the per-step change report would only cost time. Only the
    # keys given go in
    payload: ActionPayload = {"tabId": sh.tab_id, "wait": STEP_SETTLE_MS, "report": False, "action": action}
    if selector is not None:
        payload["selector"] = selector
    if clear:
        payload["clear"] = clear
    if text is not None:
        payload["text"] = text
    if key is not None:
        payload["key"] = key
    r = ask(sh.ctx, "action", payload, sh.args, extra_s=STEP_EXTRA_S)
    if isinstance(r, Failed):
        return text_of(r), None
    return None, r.get("warning")


def _escape(sh: Sheet) -> None:
    """Escape out of an edit this call opened (the cell keeps what it had): sent even once the call was cancelled."""
    payload: ActionPayload = {"tabId": sh.tab_id, "wait": STEP_SETTLE_MS, "report": False, "action": "key",
                              "key": "Escape"}
    cleanup_raw(sh.ctx, "action", payload, sh.args, extra_s=STEP_EXTRA_S)


def _enter(sh: Sheet) -> str | None:
    """Enter in the name box or the cell editor: its 'Error: ...' text or None."""
    err = _act(sh, action="key", key="Enter")[0]
    if err and sh.ctx.cancelled.is_set():
        # A cancelled call's Enter isn't sent: the edit it would have ended must not stay open (the user's next key
        # would commit it)
        _escape(sh)
    return err


def _js(sh: Sheet, name: PageFnName, *fn_args: Any) -> tuple[Any, str | None]:
    """Run a sheets page function in the tab: (its result, None), or (None, 'Error: ...': allowlist, debugger...)."""
    r = ask(sh.ctx, "runScript", {"tabId": sh.tab_id, "code": js_call(name, *fn_args)}, sh.args)
    if isinstance(r, Failed):
        return None, text_of(r)
    if (warned := r.get("warning")) and warned not in sh.warnings:
        sh.warnings.append(warned)
    return r.get("result"), None


def _dialog(sh: Sheet, accept_warning: bool) -> tuple[dict[str, Any] | None, str | None]:
    """(A Sheets dialog that came up, closed/accepted here: {text, warning, accepted}, else None; the check's error)."""
    d, err = _js(sh, "sheetsDialog", accept_warning)
    return (d if isinstance(d, dict) else None), err


def _norm(ref: object) -> str:
    """Cell ref as the name box shows it (F3 for $f$3)."""
    return str(ref or "").replace("$", "").upper()


def _name_box(sh: Sheet) -> tuple[str, str | None]:
    """What the name box shows, normalized, and the read's error."""
    value, err = _js(sh, "sheetsNameBox")
    return _norm(value), err


def _confirm_selection(sh: Sheet, ref: str) -> dict[str, Any] | None:
    """After Enter in the name box: a dialog, or the selection not being ref, stops the cell (dict); else None."""
    d, err = _dialog(sh, False)
    if err:
        return {"failed": f"checking for a Sheets dialog failed: {err}; nothing typed"}
    if d:
        return {"dialog": d}
    now, err = _name_box(sh)
    if err:
        return {"failed": f"reading the name box failed: {err}; nothing typed"}
    if now == _norm(ref):
        return None
    # Sheets picked another cell (a filter hides the row, or a merge): typing now would write the wrong cell
    if not CELL_RE.fullmatch(now):
        # The name box names a range instead of showing an address: a named range covers this cell
        return {"aborted": f"the name box shows {now!r} instead of {ref}: a named range covers the selected cell "
                           "(Data > Named ranges), so the selection can't be confirmed; nothing typed"}
    return {"aborted": f"Sheets selected {now} instead of {ref} (its row or column is hidden, by a filter or manually, "
                       "or it is inside a merged cell); nothing typed"}


def _select(sh: Sheet, ref: str) -> dict[str, Any] | None:
    """Select ref via the name box, verified before and after Enter; why it stopped (dict), else None."""
    # Cancel any cell edit left open (it would carry its text into the next cell)
    if (err := _act(sh, action="key", key="Escape")[0]):
        return {"failed": f"Escape (to close any open edit) failed: {err}; nothing typed"}
    if (err := _act(sh, action="type", selector="#t-name-box", clear=True, text=ref)[0]):
        return {"failed": f"typing {ref} into the name box failed: {err}; nothing typed"}
    box, err = _name_box(sh)
    if err or box != _norm(ref):
        # The keys went somewhere else (an open cell editor took them), or where they went can't be read: cancel that
        # edit, write nothing
        _escape(sh)
        if err:
            return {"failed": f"reading the name box failed: {err}; nothing typed"}
        return {"aborted": f"the name box didn't take {ref} (keys went elsewhere); nothing typed"}
    if (err := _enter(sh)):
        return {"failed": f"Enter in the name box failed: {err}; nothing typed"}
    return _confirm_selection(sh, ref)


def _cancelled(sh: Sheet, stop: dict[str, Any]) -> dict[str, Any]:
    """Cancel the open cell edit (the cell keeps what it had) and return why."""
    _escape(sh)
    return stop


def _commit(sh: Sheet, accept: bool, note: str | None) -> dict[str, Any] | None:
    """Enter commits the cell, then a dialog stops it unless accepted; the step's note (dict) or None."""
    if (err := _enter(sh)):
        # The read-back tells whether the value landed anyway; the cell may still be in edit mode
        return {"failed": f"Enter to commit the cell failed: {err}"}
    d, err = _dialog(sh, accept)
    if err:
        # The read-back tells whether the value landed anyway
        return {"failed": f"checking for a Sheets dialog after Enter failed: {err}"}
    if d:
        return None if d.get("accepted") else {"dialog": d}
    return {"note": note} if note else None


def _type_value(sh: Sheet, value: str, accept: bool) -> dict[str, Any] | None:
    """Type value into the selected cell (one keystroke opens its editor, the value goes in as a paste), then commit."""
    err, note = _act(sh, action="type", selector="#waffle-rich-text-editor", text="x")
    if err:
        return _cancelled(sh, {"failed": f"opening the cell editor failed: {err}; edit cancelled, cell unchanged"})
    held, err = _js(sh, "sheetsPaste", value)
    if err:
        return _cancelled(sh, {"failed": f"pasting the value failed: {err}; edit cancelled, cell unchanged"})
    if not isinstance(held, str) or held.rstrip("\n") != value:
        # The editor doesn't hold exactly the value: cancel the edit so the cell keeps what it had
        return _cancelled(sh, {"aborted": f"the cell editor held {held!r} instead of the value; edit cancelled, cell "
                                          "unchanged"})
    return _commit(sh, accept, note)


def _write_cell(sh: Sheet, ref: str, value: str, accept: bool) -> dict[str, Any] | None:
    """Select ref, then type value; why it stopped (dict), else None."""
    return _select(sh, ref) or _type_value(sh, value, accept)


def _first_cell(csv_text: str) -> str:
    """The single value in a one-cell gviz CSV answer ('' for an empty cell or a gviz error answer)."""
    if (csv_text or "").lstrip().startswith(GVIZ_ERROR_STARTS):
        return ""
    rows = list(csv.reader(io.StringIO(csv_text or "")))
    return rows[0][0] if rows and rows[0] else ""


def _read(sh: Sheet, sheet_id: str, gid: str | None, refs: list[str]) -> dict[str, str] | str:
    """Current values of refs via the gviz CSV endpoint, fetched inside the tab so it uses the user's session."""
    code = js_call("sheetsReadCells", sheet_id, gid, refs)
    payload: RunScriptPayload = {"tabId": sh.tab_id, "code": code, "timeoutMs": READ_SCRIPT_MS}
    r = checked(ask_raw(sh.ctx, "runScript", payload, sh.args), dict)
    if isinstance(r, Failed):
        return text_of(r)
    result = r.get("result")
    if not isinstance(result, dict):
        return f"Error: read-back failed: {r}"
    return {ref: _first_cell(v if isinstance(v, str) else "") for ref, v in result.items()}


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


def _sheet_of(sh: Sheet) -> tuple[str, str | None] | Failed:
    """(sheet id, the shown sheet tab's gid or None) from the tab's URL; Failed when the tab isn't a Google Sheet."""
    tabs = ask(sh.ctx, "getTabs", {}, sh.args, expect=list)
    if isinstance(tabs, Failed):
        return tabs
    url = next((t["url"] for t in tab_list(tabs) if t["id"] == sh.tab_id), "")
    # The host itself, not a substring: docs.google.com in another site's path or query is no Sheet
    parts = urlsplit(url)
    m = SHEET_RE.search(parts.path)
    if parts.hostname != SHEETS_HOST or not m:
        return fail(f"Error: tab {sh.tab_id} isn't a Google Sheet ({url[:URL_SHOWN]})")
    gid = g[1] if (g := GID_RE.search(url)) else None
    return m[1], gid


@dataclass
class Progress:
    """Where the writes stand: cells not landed yet, the read-back values, why a cell stopped."""

    pending: list[str]
    got: dict[str, str]
    stops: dict[str, dict[str, Any]]


def _write_passes(sh: Sheet, cells: dict[str, str], where: tuple[str, str | None], accept: bool) -> Progress | Failed:
    """Write every cell, read them back, then retry once the misses that a retry can fix."""
    progress = Progress(list(cells), {}, {})
    # The cells this pass writes: all of them, then only the misses worth a retry
    todo = progress.pending
    for _ in range(PASSES):
        for ref in todo:
            if (stop := _write_cell(sh, ref, cells[ref], accept)):
                progress.stops[ref] = stop
            else:
                progress.stops.pop(ref, None)
        sh.ctx.clock.sleep(SAVE_WAIT_S)
        read = _read(sh, *where, todo)
        if isinstance(read, str):
            return fail(read)
        progress.got.update(read)
        progress.pending = [ref for ref in progress.pending if not _landed(cells[ref], progress.got.get(ref, ""))]
        # Aborted cells and refusals would only repeat (and an abort must never turn into a guess): retry the rest
        todo = [ref for ref in progress.pending if not FINAL_STOPS & progress.stops.get(ref, {}).keys()]
        if not todo:
            break
    return progress


def _summary(cells: dict[str, str], progress: Progress, filter_on: bool) -> str:
    """'n/m cells landed', then the cells that didn't and why (the first reason of each kind)."""
    pending, stops = progress.pending, progress.stops
    summary = f"{len(cells) - len(pending)}/{len(cells)} cells landed" + (f"; NOT landed: {pending}" if pending else "")
    if aborted := [ref for ref in pending if "aborted" in stops.get(ref, {})]:
        summary += f"; aborted (nothing written) {aborted}: {stops[aborted[0]]['aborted']}"
    if failed := [ref for ref in pending if "failed" in stops.get(ref, {})]:
        summary += f"; a step failed for {failed}: {stops[failed[0]]['failed']}"
    if blocked := [ref for ref in pending if "dialog" in stops.get(ref, {})]:
        # The page function's answer: read, never indexed (X2)
        said = stops[blocked[0]]["dialog"].get("text")
        summary += f"; Sheets refused {blocked} with a dialog: {str(said or '')[:DIALOG_SHOWN]}"
    if filter_on:
        summary += ("; a filter is on in this sheet tab: rows it hides can't be selected (filtered rows are also "
                    "missing from the read-back)")
    return summary


def _check_cells(cells: Any) -> str | None:
    """'Error: ...' text when cells isn't a non-empty object of cell ref -> string value, else None."""
    if not isinstance(cells, dict) or not cells:
        return "Error: cells must be a non-empty object of cell ref -> value"
    bad = [k for k, v in cells.items() if not CELL_RE.fullmatch(str(k)) or not isinstance(v, str)]
    return f"Error: bad cells {bad}: refs like F25, values strings" if bad else None


@tool("browser_sheets_write", "Write Google Sheets cells in a tab and read each back: ok only when "
      "all landed (misses retried once). =... is a formula, a leading ' stores text. Sheets dialogs are reported per "
      "cell and closed.", schema({
          **TAB_ID,
          "cells": {"type": "object", "additionalProperties": {"type": "string"},
                    "description": "Ref -> value on the shown sheet, e.g. {\"F25\": \"done\"}"},
          "accept_protection_warning": {"type": "boolean", "default": False,
                                        "description": "OK Sheets' 'edit anyway?' warning (only if the user asked)"},
      }, ["tab_id", "cells"]))
def browser_sheets_write(args: Args, ctx: ToolContext) -> Content:
    cells = args.get("cells") or {}
    if (err := _check_cells(cells)):
        return fail(err)
    sh = Sheet(ctx, args, args["tab_id"])
    where = _sheet_of(sh)
    if isinstance(where, Failed):
        return where
    # A basic filter hides rows; the name box can't select a hidden cell (it jumps to the next visible one). The first
    # page function: one the page refuses (script allowlist, no debugger) stops here, before anything is typed
    filter_on, err = _js(sh, "sheetsFilterOn")
    if err:
        return fail(f"{err} (checking the sheet before writing; nothing written)")
    progress = _write_passes(sh, cells, where, bool(args.get("accept_protection_warning")))
    if isinstance(progress, Failed):
        return progress
    pending, stops = progress.pending, progress.stops
    report = {ref: {"value": cells[ref], "read_back": progress.got.get(ref, ""), "landed": ref not in pending,
                    **(stops[ref] if ref in stops and ref in pending else {})} for ref in cells}
    summary = _summary(cells, progress, filter_on is True)
    warned = {"warnings": sh.warnings} if sh.warnings else {}
    details = text(json.dumps({"ok": not pending, "filter_on": filter_on is True, "cells": report, **warned}))
    # A cell that didn't land fails the call (batch stops on it, MCP isError); the report stays the same
    return Failed([text(f"Error: {summary}"), details]) if pending else [text(summary), details]
