"""Console + network capture for a tab (CDP Runtime/Log/Network over a pinned debugger session)."""

import base64
import binascii
import json
import time
from typing import Any

from ipc import ACTION_TIMEOUT_S, TRANSFER_S
from tools.files import out_path_error, write_out
from tools.registry import tool
from tools.results import Args, Content, Failed, ext_call, fail, text
from tools.schemas import TAB_ID, clamp, schema
from tools.shapes import as_list

INFOBAR = "Shows the debugging infobar."
# Console/network reads return this many of the most recent matches by default
READ_LIMIT = 100
# A one-shot capture runs at most this long (debug.js DURATION_MAX_MS)
DURATION_MAX_MS = 60000
# The capture keeps this many console messages and requests, and shows a response body up to BODY_CAP chars (debug.js)
DEBUG_BUFFER_CAP = 500
BODY_CAP = 20000


def _clock(ms: float | None) -> str:
    """HH:MM:SS.mmm for an epoch-ms timestamp."""
    if not ms:
        return "--:--:--"
    return time.strftime("%H:%M:%S", time.localtime(ms / 1000)) + f".{int(ms) % 1000:03d}"


def _size(n: int | None) -> str:
    """Compact byte count."""
    if n is None:
        return "-"
    return f"{n}B" if n < 1024 else f"{n / 1024:.1f}KB" if n < 1 << 20 else f"{n / (1 << 20):.1f}MB"


def _header(r: dict[str, Any], noun: str) -> str:
    """Counts line shared by both readers."""
    h = f"{r.get('matched', 0)} of {r.get('total', 0)} {noun}"
    if r.get("dropped"):
        h += f" ({r['dropped']} older dropped, buffer keeps the last {DEBUG_BUFFER_CAP})"
    if r.get("hiddenNoise"):
        h += f" ({r['hiddenNoise']} extension/browser-noise messages hidden; page_only=false shows them)"
    return h + (f"\nNote: {r['note']}" if r.get("note") else "")


@tool("browser_debug", f"Start, stop or check console + network capture on a tab (last {DEBUG_BUFFER_CAP} each). reload=true "
      f"captures from page load; duration_ms stops it after that long. {INFOBAR}", schema({
    **TAB_ID,
    "action": {"type": "string", "enum": ["start", "stop", "status"], "default": "status"},
    "reload": {"type": "boolean", "default": False},
    "duration_ms": {"type": "integer", "description": f"max {DURATION_MAX_MS}"},
}, ["tab_id"]))
async def browser_debug(args: Args) -> Content:
    tab_id = args.get("tab_id")
    duration_ms = clamp(args.get("duration_ms"), 0, 0, DURATION_MAX_MS)
    result = ext_call("debugCapture", {"tabId": tab_id, "mode": args.get("action", "status"), "reload": args.get("reload", False),
                                                               "durationMs": duration_ms}, args, timeout=ACTION_TIMEOUT_S + duration_ms / 1000)
    if isinstance(result, Failed):
        return result
    return [text(json.dumps(result))]


@tool("browser_read_console", "Read a tab's console (console.*, exceptions, browser log). Starts capture if off (the first "
      f"read has only what came since). {INFOBAR}", schema({
    **TAB_ID,
    "pattern": {"type": "string", "description": "Regex on text and source URL"},
    "only_errors": {"type": "boolean", "default": False},
    "page_only": {"type": "boolean", "description": "Hide extension/browser noise", "default": True},
    "limit": {"type": "integer", "default": READ_LIMIT},
    "clear": {"type": "boolean", "default": False},
}, ["tab_id"]))
async def browser_read_console(args: Args) -> Content:
    tab_id = args.get("tab_id")
    payload = {"tabId": tab_id, "pattern": args.get("pattern"), "onlyErrors": args.get("only_errors", False),
               "limit": args.get("limit", READ_LIMIT), "clear": args.get("clear", False), "pageOnly": args.get("page_only", True)}
    r = ext_call("readConsole", payload, args, timeout=ACTION_TIMEOUT_S)
    if isinstance(r, Failed):
        return r
    lines = [_header(r, "console messages")]
    for m in (m for m in as_list(r.get("messages")) if isinstance(m, dict)):
        where = f"  ({m['url']}:{m['line']})" if m.get("url") and m.get("line") else f"  ({m['url']})" if m.get("url") else ""
        src = "" if m.get("source") == "console" else f"[{m.get('source')}] "
        lines.append(f"{_clock(m.get('ts'))} {m.get('level', ''):<7} {src}{m.get('text', '')}{where}")
    return [text("\n".join(lines))]


@tool("browser_read_network", f"Read a tab's network requests. request_id: that response's body ({BODY_CAP // 1000}KB; out_path writes all "
      f"of it). Starts capture if off (browser_debug start reload=true catches the page load). {INFOBAR}", schema({
    **TAB_ID,
    "url_pattern": {"type": "string", "description": "URL substring"},
    "only_failed": {"type": "boolean", "default": False},
    "limit": {"type": "integer", "default": READ_LIMIT},
    "clear": {"type": "boolean", "default": False},
    "request_id": {"type": "string", "description": "Keep 1.10 as typed: --request_id='\"1.10\"'"},
    "out_path": {"type": "string", "description": "Absolute; not hidden or under ~/Library"},
    "overwrite": {"type": "boolean", "default": False},
}, ["tab_id"]))
async def browser_read_network(args: Args) -> Content:
    tab_id = args.get("tab_id")
    payload = {"tabId": tab_id, "urlPattern": args.get("url_pattern"), "onlyFailed": args.get("only_failed", False),
               "limit": args.get("limit", READ_LIMIT), "clear": args.get("clear", False), "requestId": args.get("request_id")}
    out_path, overwrite = args.get("out_path"), bool(args.get("overwrite"))
    if out_path and not args.get("request_id"):
        return fail("Error: out_path needs request_id (it writes one response body; list requests without out_path to find its id)")
    if out_path and (err := out_path_error(out_path, overwrite)):
        return fail(err)
    r = ext_call("readNetwork", {**payload, "full": bool(out_path)}, args, timeout=ACTION_TIMEOUT_S + (TRANSFER_S if out_path else 0))
    if isinstance(r, Failed):
        return r
    if out_path:
        body = r.get("body") or ""
        if not isinstance(body, str):
            return fail(f"Error: unexpected response body: {body!r:.200}")
        try:
            data = base64.b64decode(body, validate=True) if r.get("base64") else body.encode("utf-8")
        except (binascii.Error, ValueError) as e:
            return fail(f"Error: response body is not valid base64: {e}")
        if (err := write_out(out_path, data, overwrite, quarantine=True)):
            return fail(err)
        return [text(f"{r.get('status')} {r.get('mime')} {r.get('url')}: wrote {len(data)} bytes to {out_path}" + (" (cut at 60 MB)" if r.get("truncated") else ""))]
    if args.get("request_id"):
        head = f"{r.get('status')} {r.get('mime')} {r.get('url')} ({r.get('length')} chars{f', truncated to {BODY_CAP}' if r.get('truncated') else ''}{', base64' if r.get('base64') else ''})"
        return [text(head + "\n\n" + str(r.get("body") or ""))]
    lines = [_header(r, "requests")]
    for q in (q for q in as_list(r.get("requests")) if isinstance(q, dict)):
        status = q.get("error") or q.get("status") or "pending"
        extra = (" cached" if q.get("cached") else "") + (f" redirects={q['redirects']}" if q.get("redirects") else "")
        dur = f"{q['durationMs']}ms" if q.get("durationMs") is not None else "-"
        lines.append(f"{q.get('requestId')}  {q.get('method', '?'):<6} {status!s:<6} {(q.get('type') or '-'):<10} {_size(q.get('size')):>8} {dur:>7}  {q.get('url', '')}{extra}")
    return [text("\n".join(lines))]
