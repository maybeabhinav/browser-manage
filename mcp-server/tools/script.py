"""Run JavaScript in a tab's page context, and inspect the script allowlist/log."""

import binascii
import json
from typing import cast

from ipc import CDP_S, TRANSFER_S
from tools.files import out_path_error, write_out
from tools.registry import tool
from tools.results import Args, Content, Failed, as_json, ext_call, ext_result, ext_send, fail, text
from tools.schemas import TAB_ID, clamp, schema
from tools.shapes import ScriptRun, b64_bytes, typed_fields

# Default and range of a script's run time; the extension clamps the same way (script.js)
SCRIPT_TIMEOUT_MS = 20000
SCRIPT_TIMEOUT_MIN_MS = 1000
SCRIPT_TIMEOUT_MAX_MS = 60000
# A result longer than this is cut (script.js; test_extension_drift checks)
SCRIPT_RESULT_CAP = 20000


@tool("browser_run_script", "Run JavaScript in a tab's page: raw=true prints only the value "
      "(a string verbatim, so JSON.stringify(rows) arrives unescaped); out_path=/abs/file writes the whole result (up to 60 MB; "
      "out_encoding=base64 writes a base64 string as bytes). Don't sleep in page JS: use browser_wait_for. The last expression "
      f"is the result; top-level await/return work; frozen tabs are woken. Results over {SCRIPT_RESULT_CAP:,} chars are cut. "
      "info=true: allowlist + last 20 runs.", schema({
    **TAB_ID,
    "code": {"type": "string"},
    "timeout_ms": {"type": "integer", "description": f"{SCRIPT_TIMEOUT_MIN_MS}-{SCRIPT_TIMEOUT_MAX_MS}", "default": SCRIPT_TIMEOUT_MS},
    "raw": {"type": "boolean", "default": False},
    "info": {"type": "boolean", "default": False},
    "out_path": {"type": "string", "description": "Absolute; not hidden or under ~/Library"},
    "overwrite": {"type": "boolean", "default": False},
    "out_encoding": {"type": "string", "enum": ["text", "base64"], "default": "text"},
}))
async def run_script(args: Args) -> Content:
    if args.get("info"):
        return ext_result(ext_send("getScriptInfo", {}, args.get("profile")))
    tab_id, code = args.get("tab_id"), args.get("code")
    if not isinstance(tab_id, int) or not isinstance(code, str) or not code:
        return fail("Error: tab_id (integer) and code (non-empty string) are required (or info=true)")
    # Allowlist is enforced inside the extension against the tab's real hostname
    # 0 counts as not given (the default), as before, not as the minimum
    timeout_ms = clamp(args.get("timeout_ms") or None, SCRIPT_TIMEOUT_MS, SCRIPT_TIMEOUT_MIN_MS, SCRIPT_TIMEOUT_MAX_MS)
    out_path, overwrite = args.get("out_path"), bool(args.get("overwrite"))
    if out_path and (err := out_path_error(out_path, overwrite)):
        return fail(err)
    # IPC wait outlives the script timeout (plus a debugger attach and the frozen-tab probe) so the extension's own
    # timeout/frozen error comes back, not ours; plus time to move a big result when it goes to a file
    r = ext_call("runScript", {"tabId": tab_id, "code": code, "timeoutMs": timeout_ms, "full": bool(out_path)}, args,
                 timeout=timeout_ms / 1000 + CDP_S + 2 + (TRANSFER_S if out_path else 0))
    if isinstance(r, Failed):
        return r
    result = cast(ScriptRun, typed_fields(r, ScriptRun))
    if out_path:
        return _write_result(result, out_path, args.get("out_encoding") or "text", overwrite)
    if args.get("raw"):
        return _raw(result)
    return as_json({**result, "hint": "rerun with out_path=/abs/file"} if result.get("truncated") else result)


def _cut_string(cut: str) -> str:
    """The text of a JSON string literal cut short (escapes decoded, no closing quote); the input itself when it isn't one."""
    if not cut.startswith('"'):
        return cut
    # The cut can split an escape (\u00e9): drop up to 5 trailing chars until it parses
    for trim in range(6):
        try:
            value = json.loads(cut[:len(cut) - trim] + '"')
        except ValueError:
            continue
        return value if isinstance(value, str) else cut
    return cut


def _raw(result: ScriptRun) -> Content:
    """raw=true: only the value (a string verbatim, others as compact JSON, undefined as empty); a cut one says so in a 2nd block."""
    value = result.get("result")
    if result.get("truncated"):
        cut = value if isinstance(value, str) else ""
        body = _cut_string(cut) if result.get("type") == "string" else cut
        return [text(body), text(f"[truncated: {len(cut)} of {result.get('length')} chars; rerun with out_path=/abs/file for all of it]")]
    if "result" not in result:
        return [text("")]
    # A string, or NaN / Infinity / BigInt, which the extension sends as their text
    if isinstance(value, str):
        return [text(value)]
    return [text(json.dumps(value, ensure_ascii=False, separators=(",", ":")))]


def _write_result(result: ScriptRun, path: str, encoding: str, overwrite: bool) -> Content:
    """Write a run_script result to `path`; a one-line JSON summary back (or the error)."""
    value = result.get("result")
    if encoding == "base64":
        if not isinstance(value, str):
            return fail(f"Error: out_encoding=base64 needs a string result, got {result.get('type')}")
        try:
            data = b64_bytes(value)
        except (binascii.Error, ValueError) as e:
            return fail(f"Error: result is not valid base64: {e}")
    else:
        data = (value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)).encode("utf-8")
    if (err := write_out(path, data, overwrite, quarantine=True)):
        return fail(err)
    extra = {k: v for k, v in result.items() if k in ("woke", "truncated", "length", "mode")}
    return [text(json.dumps({"path": path, "bytes": len(data), "type": result.get("type"), **extra}))]


@tool("browser_script_info", "Read-only: the script allowlist and the last 20 script runs (url, code, ok/error).", schema(), hidden=True)
async def script_info(args: Args) -> Content:
    return ext_result(ext_send("getScriptInfo", {}, args.get("profile")))
