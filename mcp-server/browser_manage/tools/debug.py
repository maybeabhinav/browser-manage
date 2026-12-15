"""Console + network capture for a tab (CDP Runtime/Log/Network over a pinned debugger session)."""

import base64
import binascii
import json
from typing import Any

from browser_manage.core.clock import local_time
from browser_manage.core.numbers import KIB, MIB, MS_PER_S, clamp, is_finite
from browser_manage.core.results import Args, Content, Failed, fail, text
from browser_manage.shared.contract import (BODY_CAP, DEBUG_BUFFER_CAP, DURATION_MAX_MS, READ_LIMIT,
                                            DebugCapturePayload, ReadConsolePayload, ReadNetworkPayload)

from .context import ToolContext, ask
from .registry import tool
from .schemas import TAB_ID, schema
from .shapes import as_list

INFOBAR = "Shows the debugging infobar."
SHOWN = 200
# BODY_CAP in thousands of chars, for the description
BODY_CAP_K = BODY_CAP // 1000


# A row is the extension's data, typed by nothing: a field that isn't what it should be shows as text or a dash, and
# never fails the listing (rescore 5 PY-E1)
def _clock(ms: object) -> str:
    """HH:MM:SS.mmm for an epoch-ms timestamp; dashes for anything else (or one past the platform's time range)."""
    if not is_finite(ms) or not ms:
        return "--:--:--"
    try:
        return local_time("%H:%M:%S", ms / MS_PER_S) + f".{int(ms) % MS_PER_S:03d}"
    except (OverflowError, OSError, ValueError):
        return "--:--:--"


def _size(n: object) -> str:
    """Compact byte count; a dash for anything but a finite number."""
    if not is_finite(n):
        return "-"
    return f"{n}B" if n < KIB else f"{n / KIB:.1f}KB" if n < MIB else f"{n / MIB:.1f}MB"


def _cell(value: object, default: str = "") -> str:
    """A row's field as text for a padded column (JSON null: the default)."""
    return default if value is None else str(value)


def _header(r: dict[str, Any], noun: str) -> str:
    """Counts line shared by both readers."""
    h = f"{r.get('matched', 0)} of {r.get('total', 0)} {noun}"
    if (dropped := r.get("dropped")):
        h += f" ({dropped} older dropped, buffer keeps the last {DEBUG_BUFFER_CAP})"
    if (noise := r.get("hiddenNoise")):
        h += f" ({noise} extension/browser-noise messages hidden; page_only=false shows them)"
    return h + (f"\nNote: {note}" if (note := r.get("note")) else "")


@tool("browser_debug", f"Start, stop or check console + network capture on a tab (last {DEBUG_BUFFER_CAP} each). "
      f"reload=true captures from page load; duration_ms stops it after that long. {INFOBAR}", schema({
          **TAB_ID,
          "action": {"type": "string", "enum": ["start", "stop", "status"], "default": "status"},
          "reload": {"type": "boolean", "default": False},
          "duration_ms": {"type": "integer", "description": f"max {DURATION_MAX_MS}"},
      }, ["tab_id"]))
def browser_debug(args: Args, ctx: ToolContext) -> Content:
    # The IPC wait grows with duration_ms (the contract's budget)
    payload: DebugCapturePayload = {
        "tabId": args["tab_id"], "mode": args.get("action", "status"), "reload": args.get("reload", False),
        "durationMs": clamp(args.get("duration_ms"), 0, DURATION_MAX_MS, 0)}
    result = ask(ctx, "debugCapture", payload, args)
    if isinstance(result, Failed):
        return result
    return [text(json.dumps(result))]


def _console_line(m: dict[str, Any]) -> str:
    """One console message: time, level, source unless console, text, where it came from."""
    url = m.get("url")
    line = m.get("line")
    where = f"  ({url}:{line})" if url and line else f"  ({url})" if url else ""
    src = "" if m.get("source") == "console" else f"[{m.get('source')}] "
    return f"{_clock(m.get('ts'))} {_cell(m.get('level')):<7} {src}{m.get('text', '')}{where}"


@tool("browser_read_console", "Read a tab's console (console.*, exceptions, browser log). Starts capture if off (the "
      f"first read has only what came since). {INFOBAR}", schema({
          **TAB_ID,
          "pattern": {"type": "string", "description": "Regex on text and source URL"},
          "only_errors": {"type": "boolean", "default": False},
          "page_only": {"type": "boolean", "description": "Hide extension/browser noise", "default": True},
          "limit": {"type": "integer", "default": READ_LIMIT},
          "clear": {"type": "boolean", "default": False},
      }, ["tab_id"]))
def browser_read_console(args: Args, ctx: ToolContext) -> Content:
    payload: ReadConsolePayload = {"tabId": args["tab_id"], "pattern": args.get("pattern"),
                                   "onlyErrors": args.get("only_errors", False), "limit": args.get("limit", READ_LIMIT),
                                   "clear": args.get("clear", False), "pageOnly": args.get("page_only", True)}
    r = ask(ctx, "readConsole", payload, args)
    if isinstance(r, Failed):
        return r
    lines = [_header(r, "console messages")]
    lines += [_console_line(m) for m in as_list(r.get("messages")) if isinstance(m, dict)]
    return [text("\n".join(lines))]


def _body_file(ctx: ToolContext, r: dict[str, Any], out_path: str, overwrite: bool) -> Content:
    """Write one response body (base64 decoded when it is) to out_path; a one-line report back."""
    body = r.get("body") or ""
    if not isinstance(body, str):
        return fail(f"Error: unexpected response body: {body!r:.{SHOWN}}")
    try:
        data = base64.b64decode(body, validate=True) if r.get("base64") else body.encode("utf-8")
    except (binascii.Error, ValueError) as e:
        return fail(f"Error: response body is not valid base64: {e}")
    if (err := ctx.files.write(out_path, data, overwrite=overwrite, quarantine=True)):
        return fail(err)
    cut = " (cut at 60 MB)" if r.get("truncated") else ""
    return [text(f"{r.get('status')} {r.get('mime')} {r.get('url')}: wrote {len(data)} bytes to {out_path}{cut}")]


def _body(r: dict[str, Any]) -> Content:
    """One response body as text, after a line with its status, type and size."""
    cut = f", truncated to {BODY_CAP}" if r.get("truncated") else ""
    head = (f"{r.get('status')} {r.get('mime')} {r.get('url')} ({r.get('length')} chars{cut}"
            f"{', base64' if r.get('base64') else ''})")
    return [text(head + "\n\n" + str(r.get("body") or ""))]


def _request_line(q: dict[str, Any]) -> str:
    """One request: id, method, status, type, size, duration, URL, cache and redirects."""
    status = q.get("error") or q.get("status") or "pending"
    redirects = q.get("redirects")
    extra = (" cached" if q.get("cached") else "") + (f" redirects={redirects}" if redirects else "")
    dur = f"{d}ms" if (d := q.get("durationMs")) is not None else "-"
    return (f"{q.get('requestId')}  {_cell(q.get('method'), '?'):<6} {status!s:<6} {str(q.get('type') or '-'):<10} "
            f"{_size(q.get('size')):>8} {dur:>7}  {q.get('url', '')}{extra}")


@tool("browser_read_network", f"Read a tab's network requests. request_id: that response's body ({BODY_CAP_K}KB; "
      "out_path writes all of it). Starts capture if off (browser_debug start reload=true catches the page load). "
      f"{INFOBAR}", schema({
          **TAB_ID,
          "url_pattern": {"type": "string", "description": "URL substring"},
          "only_failed": {"type": "boolean", "default": False},
          "limit": {"type": "integer", "default": READ_LIMIT},
          "clear": {"type": "boolean", "default": False},
          "request_id": {"type": "string", "description": "Keep 1.10 as typed: --request_id='\"1.10\"'"},
          "out_path": {"type": "string", "description": "Absolute; not hidden or under ~/Library"},
          "overwrite": {"type": "boolean", "default": False},
      }, ["tab_id"]))
def browser_read_network(args: Args, ctx: ToolContext) -> Content:
    out_path, overwrite = args.get("out_path"), bool(args.get("overwrite"))
    if out_path and not args.get("request_id"):
        return fail("Error: out_path needs request_id (it writes one response body; list requests without out_path to "
                    "find its id)")
    if out_path and (err := ctx.files.out_path_error(out_path, overwrite)):
        return fail(err)
    # A body for a file may take TRANSFER_S more to arrive (the contract's transferIf: full)
    payload: ReadNetworkPayload = {
        "tabId": args["tab_id"], "urlPattern": args.get("url_pattern"), "onlyFailed": args.get("only_failed", False),
        "limit": args.get("limit", READ_LIMIT), "clear": args.get("clear", False), "requestId": args.get("request_id"),
        "full": bool(out_path)}
    r = ask(ctx, "readNetwork", payload, args)
    if isinstance(r, Failed):
        return r
    if out_path:
        return _body_file(ctx, r, out_path, overwrite)
    if args.get("request_id"):
        return _body(r)
    lines = [_header(r, "requests")] + [_request_line(q) for q in as_list(r.get("requests")) if isinstance(q, dict)]
    return [text("\n".join(lines))]
