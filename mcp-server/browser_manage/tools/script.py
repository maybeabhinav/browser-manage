"""Run JavaScript in a tab's page context, and inspect the script allowlist and log."""

import binascii
import json

from browser_manage.core.numbers import clamp
from browser_manage.core.results import Args, Content, Failed, as_json, data_url_bytes, fail, text
from browser_manage.gen.contract_types import RunScriptReply
from browser_manage.shared.contract import (SCRIPT_RESULT_CAP, SCRIPT_TIMEOUT_MS, SCRIPT_TIMEOUT_MS_MAX,
                                            SCRIPT_TIMEOUT_MS_MIN)

from .context import ToolContext, ask, ask_raw, checked, reply_fields
from .registry import tool
from .schemas import TAB_ID, schema

# A JSON string literal cut short can end inside an escape (é): up to this many trailing chars are dropped to parse it
ESCAPE_MAX = 6
# The result keys a file write reports beside path, bytes and type
WRITE_KEYS = ("woke", "truncated", "length", "mode", "warning")


def _info(ctx: ToolContext, args: Args) -> Content:
    """The script allowlist and the last runs, as JSON."""
    info = checked(ask_raw(ctx, "getScriptInfo", {}, args), object)
    return info if isinstance(info, Failed) else as_json(info)


@tool("browser_run_script", "Run JavaScript in a tab's page: raw=true prints only the value "
      "(a string verbatim, so JSON.stringify(rows) arrives unescaped); out_path=/abs/file writes the whole result (up "
      "to 60 MB; out_encoding=base64 writes a base64 string as bytes). Don't sleep in page JS: use browser_wait_for. "
      "The last expression is the result; top-level await/return work; frozen tabs are woken. Results over "
      f"{SCRIPT_RESULT_CAP:,} chars are cut. info=true: allowlist + last 20 runs.", schema({
          **TAB_ID,
          "code": {"type": "string"},
          "timeout_ms": {"type": "integer", "description": f"{SCRIPT_TIMEOUT_MS_MIN}-{SCRIPT_TIMEOUT_MS_MAX}",
                         "default": SCRIPT_TIMEOUT_MS},
          "raw": {"type": "boolean", "default": False},
          "info": {"type": "boolean", "default": False},
          "out_path": {"type": "string", "description": "Absolute; not hidden or under ~/Library"},
          "overwrite": {"type": "boolean", "default": False},
          "out_encoding": {"type": "string", "enum": ["text", "base64"], "default": "text"},
      }))
def run_script(args: Args, ctx: ToolContext) -> Content:
    if args.get("info"):
        return _info(ctx, args)
    tab_id, code = args.get("tab_id"), args.get("code")
    if not isinstance(tab_id, int) or not isinstance(code, str) or not code:
        return fail("Error: tab_id (integer) and code (non-empty string) are required (or info=true)")
    # The allowlist is enforced inside the extension against the tab's real hostname. timeout_ms 0 counts as not given
    # (the default), as before, not as the minimum
    timeout_ms = clamp(args.get("timeout_ms") or None, SCRIPT_TIMEOUT_MS_MIN, SCRIPT_TIMEOUT_MS_MAX, SCRIPT_TIMEOUT_MS)
    out_path, overwrite = args.get("out_path"), bool(args.get("overwrite"))
    if out_path and (err := ctx.files.out_path_error(out_path, overwrite)):
        return fail(err)
    # The IPC wait outlives the script timeout (plus a debugger attach and the frozen-tab probe) so the extension's own
    # timeout/frozen error comes back, not ours; plus time to move a big result when it goes to a file (the contract)
    r = ask(ctx, "runScript", {"tabId": tab_id, "code": code, "timeoutMs": timeout_ms, "full": bool(out_path)}, args)
    if isinstance(r, Failed):
        return r
    result = reply_fields("runScript", r)
    if out_path:
        return _write_result(ctx, result, out_path, args.get("out_encoding") or "text", overwrite)
    if args.get("raw"):
        warned = [text(f"[warning: {result['warning']}]")] if result.get("warning") else []
        return [*_raw(result), *warned]
    return as_json({**result, "hint": "rerun with out_path=/abs/file"} if result.get("truncated") else result)


def _cut_string(cut: str) -> str:
    """The text of a JSON string literal cut short (escapes decoded, no closing quote); the input if it isn't one."""
    if not cut.startswith('"'):
        return cut
    # The cut can split an escape (é): drop up to 5 trailing chars until it parses
    for trim in range(ESCAPE_MAX):
        try:
            value = json.loads(cut[:len(cut) - trim] + '"')
        except ValueError:
            continue
        return value if isinstance(value, str) else cut
    return cut


def _raw(result: RunScriptReply) -> Content:
    """raw=true: only the value (a string verbatim, others compact JSON, undefined empty); a cut one says so after."""
    value = result.get("result")
    if result.get("truncated"):
        cut = value if isinstance(value, str) else ""
        body = _cut_string(cut) if result.get("type") == "string" else cut
        note = f"[truncated: {len(cut)} of {result.get('length')} chars; rerun with out_path=/abs/file for all of it]"
        return [text(body), text(note)]
    if "result" not in result:
        return [text("")]
    # A string, or NaN / Infinity / BigInt, which the extension sends as their text
    if isinstance(value, str):
        return [text(value)]
    return [text(json.dumps(value, ensure_ascii=False, separators=(",", ":")))]


def _result_bytes(result: RunScriptReply, encoding: str) -> bytes | Failed:
    """What a result writes to a file: base64 decoded (a string's), else its text (a non-string as JSON)."""
    value = result.get("result")
    if encoding != "base64":
        return (value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)).encode("utf-8")
    if not isinstance(value, str):
        return fail(f"Error: out_encoding=base64 needs a string result, got {result.get('type')}")
    try:
        return data_url_bytes(value)
    except (binascii.Error, ValueError) as e:
        return fail(f"Error: result is not valid base64: {e}")


def _write_result(ctx: ToolContext, result: RunScriptReply, path: str, encoding: str, overwrite: bool) -> Content:
    """Write a run_script result to `path`; a one-line JSON summary back (or the error)."""
    data = _result_bytes(result, encoding)
    if isinstance(data, Failed):
        return data
    if (err := ctx.files.write(path, data, overwrite=overwrite, quarantine=True)):
        return fail(err)
    extra = {k: v for k, v in result.items() if k in WRITE_KEYS}
    return [text(json.dumps({"path": path, "bytes": len(data), "type": result.get("type"), **extra}))]


@tool("browser_script_info", "Read-only: the script allowlist and the last 20 script runs (url, code, ok/error).",
      schema(), hidden=True)
def script_info(args: Args, ctx: ToolContext) -> Content:
    return _info(ctx, args)
