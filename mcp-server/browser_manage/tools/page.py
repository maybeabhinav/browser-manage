"""Read pages (role/name tree with refs, find, text), wait for page conditions, upload files to file inputs."""

import base64
import json
import mimetypes
import os
import re
from typing import Any

from browser_manage.core.numbers import MS_PER_S, clamp
from browser_manage.core.reply import ExtFailure, Ok, Reply
from browser_manage.core.results import Args, Content, Failed, fail, text
from browser_manage.files.store import PathRefused, RunDirFiles
from browser_manage.gen.contract_types import GetPageTextPayload, ReadPagePayload, UploadFilesPayload, WaitForPayload
from browser_manage.shared.contract import (PAGE_TEXT_MAX_CHARS, PAGE_TEXT_MAX_CHARS_MAX, PAGE_TEXT_MAX_CHARS_MIN,
                                            PAGE_TEXT_TIMEOUT_MS, PAGE_TEXT_TIMEOUT_MS_MAX, PAGE_TEXT_TIMEOUT_MS_MIN,
                                            READ_PAGE_MAX_CHARS, UPLOAD_FALLBACK_MAX, WAIT_SLICE_MS, WAIT_TIMEOUT_MS,
                                            WAIT_TOTAL_MAX_MS)

from .context import ToolContext, ask, ask_raw, checked
from .registry import tool
from .schemas import OBSERVE_PROPS, REF_PROP, TAB_ID, add_observe, schema
from .shapes import as_list

# Native messaging caps host-to-extension messages at 1 MiB and base64 adds a third, so the in-page upload fallback
# (debugger blocked) only gets file bytes up to UPLOAD_FALLBACK_MAX in all (~930 KB once encoded; the contract's BU5)
OFFSET_MAX = 1 << 31
FIND_SHOWN = 20
WAIT_KEYS = ("selector", "ref", "text", "url_contains")
TIMED_OUT_RE = re.compile(r"^timed out after \d+ms")
OCTET_STREAM = "application/octet-stream"


@tool("browser_read_page", "Accessibility tree of a tab: `role \"name\" [ref=N]` per element, refs for "
      "browser_action/upload/wait_for. filter=all adds headings, landmarks and text.", schema({
          **TAB_ID,
          "filter": {"type": "string", "enum": ["interactive", "all"], "default": "interactive"},
          "max_chars": {"type": "integer", "default": READ_PAGE_MAX_CHARS},
          "ref": {**REF_PROP["ref"], "description": "Only this subtree"},
      }, ["tab_id"]))
def browser_read_page(args: Args, ctx: ToolContext) -> Content:
    payload: ReadPagePayload = {"tabId": args["tab_id"], "filter": args.get("filter", "interactive"),
                                "maxChars": args.get("max_chars", READ_PAGE_MAX_CHARS), "ref": args.get("ref")}
    r = ask(ctx, "readPage", payload, args)
    if isinstance(r, Failed):
        return r
    s = r.get("scroll")
    s = s if isinstance(s, dict) else {}
    head = (f"url: {r.get('url')}\ntitle: {r.get('title')}\n"
            f"scroll: y={s.get('y')} of {s.get('height')} (viewport {s.get('viewport')}) · {r.get('nodes')} nodes")
    body = r.get("tree") or "(no matching elements)"
    shown = args.get('max_chars', READ_PAGE_MAX_CHARS)
    tail = (f"\n[truncated: showing {shown} of {r.get('chars')} chars; narrow with ref= or filter=interactive]"
            if r.get("truncated") else "")
    return [text(f"{head}\n{body}{tail}")]


@tool("browser_find", "Find elements by words (\"login button\", \"email\") in role, name, value and placeholder: "
      "up to 20 lines with refs.", schema({
          **TAB_ID,
          "query": {"type": "string"},
      }, ["tab_id", "query"]))
def browser_find(args: Args, ctx: ToolContext) -> Content:
    if not args.get("query"):
        return fail("Error: query is required")
    r = ask(ctx, "findInPage", {"tabId": args["tab_id"], "query": args["query"]}, args)
    if isinstance(r, Failed):
        return r
    lines = [str(line) for line in as_list(r.get("lines"))]
    if not lines:
        return [text(f"No elements match {args['query']!r} on {r.get('url')}")]
    matches = r.get("matches")
    more = f" (showing top {FIND_SHOWN} of {matches})" if isinstance(matches, int) and matches > len(lines) else ""
    return [text(f"{len(lines)} matches{more} on {r.get('url')}\n" + "\n".join(lines))]


@tool("browser_get_page_text", "Readable text of a tab (article/main, else body), or of the element selector/ref "
      f"names; {PAGE_TEXT_MAX_CHARS} chars at a time: the last line gives the offset of the rest.", schema({
          **TAB_ID,
          "selector": {"type": "string"},
          **REF_PROP,
          "offset": {"type": "integer", "default": 0},
          "max_chars": {"type": "integer", "default": PAGE_TEXT_MAX_CHARS,
                        "description": f"{PAGE_TEXT_MAX_CHARS_MIN}-{PAGE_TEXT_MAX_CHARS_MAX}"},
          "timeout_ms": {"type": "integer", "default": PAGE_TEXT_TIMEOUT_MS},
      }, ["tab_id"]))
def browser_get_page_text(args: Args, ctx: ToolContext) -> Content:
    if args.get("selector") and args.get("ref") is not None:
        return fail("Error: give selector or ref, not both")
    offset = clamp(args.get("offset"), 0, OFFSET_MAX, 0)
    payload: GetPageTextPayload = {
        "tabId": args["tab_id"], "selector": args.get("selector"), "ref": args.get("ref"), "offset": offset,
        "maxChars": clamp(args.get("max_chars"), PAGE_TEXT_MAX_CHARS_MIN, PAGE_TEXT_MAX_CHARS_MAX, PAGE_TEXT_MAX_CHARS),
        "timeoutMs": clamp(args.get("timeout_ms"), PAGE_TEXT_TIMEOUT_MS_MIN, PAGE_TEXT_TIMEOUT_MS_MAX,
                           PAGE_TEXT_TIMEOUT_MS)}
    r = ask(ctx, "getPageText", payload, args)
    if isinstance(r, Failed):
        return r
    return [text(_page_text(r, offset))]


def _int(r: dict[str, Any], key: str) -> int | None:
    """An int field of an answer, else None."""
    v = r.get(key)
    return v if isinstance(v, int) and not isinstance(v, bool) else None


def _page_text_head(r: dict[str, Any], start: int, returned: int, total: int | None) -> str:
    """The page text's header lines: url, title, source and which chars these are."""
    # 'div#results (selector)' -> '<div#results> (selector)'; 'main' -> '<main>'
    name, _, how = str(r.get("source") or "").partition(" (")
    return (f"url: {r.get('url')}\ntitle: {r.get('title')}\nsource: <{name.strip('<>')}>{f' ({how}' if how else ''}"
            f" · chars {start}-{start + returned} of {total if total is not None else '?'}")


def _page_text(r: dict[str, Any], offset: int) -> str:
    """The page text answer: header lines, the text, a last line saying where the rest starts (or offset is past it)."""
    body = r.get("text")
    body = body if isinstance(body, str) else ""
    total = _int(r, "chars")
    start = _int(r, "offset")
    start = offset if start is None else start
    returned = _int(r, "returned")
    returned = len(body) if returned is None else returned
    head = _page_text_head(r, start, returned, total)
    if total is not None and start > 0 and start >= total and not body:
        return f"{head}\n\n[offset {start} is past the end: {total} chars]"
    more = _int(r, "more")
    if more is None:
        # more=true, or an older extension's truncated=true: what's left after this part
        more = total - start - returned if (r.get("more") is True or r.get("truncated")) and total is not None else 0
    tail = f"\n\n[{more} more chars: offset={start + returned}]" if more > 0 else ""
    return f"{head}\n\n{body}{tail}"


def _timed_out(reply: Reply) -> bool:
    """Whether a waitFor answer is its timeout (it says what it last saw, or its text says so)."""
    return isinstance(reply, ExtFailure) and ("last" in reply.fields or reply.message.startswith("timed out"))


def _wait_slices(ctx: ToolContext, args: Args, payload: WaitForPayload, timeout_ms: int) -> tuple[Reply, int, bool]:
    """waitFor calls of at most WAIT_SLICE_MS until one answers or timeout_ms is up: (answer, ms before, timed out)."""
    waited = 0
    while True:
        slice_ms = min(timeout_ms - waited, WAIT_SLICE_MS)
        # The extension's last probe can start just before its deadline and take CDP_S (the contract's budget)
        reply = ask_raw(ctx, "waitFor", {**payload, "timeoutMs": slice_ms}, args)
        timed_out = _timed_out(reply)
        # A cancelled call sends no further slice
        if not timed_out or waited + slice_ms >= timeout_ms or ctx.cancelled.is_set():
            return reply, waited, timed_out
        waited += slice_ms


def _with_elapsed(answer: dict[str, Any], waited: int) -> dict[str, Any]:
    """An answer whose elapsedMs counts the earlier slices too (appended when it had none)."""
    elapsed = answer.get("elapsedMs")
    return {**answer, "elapsedMs": waited + (elapsed if isinstance(elapsed, (int, float)) else 0)}


def _whole_wait(reply: Reply, waited: int, timed_out: bool, timeout_ms: int) -> Reply:
    """The last slice's answer with times over the whole wait, not the slice."""
    if not waited:
        return reply
    if isinstance(reply, ExtFailure):
        message = TIMED_OUT_RE.sub(f"timed out after {timeout_ms}ms", reply.message) if timed_out else reply.message
        return ExtFailure(message, _with_elapsed(reply.fields, waited))
    return Ok(_with_elapsed(reply.value, waited)) if isinstance(reply.value, dict) else reply


@tool("browser_wait_for", "Use instead of sleep. Wait until an element (selector, ref) or text (case-sensitive if it "
      "has a capital) appears (gone=true: disappears) and/or the URL contains url_contains. Up to "
      f"{WAIT_TOTAL_MAX_MS // MS_PER_S}s (over 100s: raise the shell timeout). Hidden tabs get frames unless "
      "paint=false.",
      schema({
          **TAB_ID,
          "selector": {"type": "string"},
          **REF_PROP,
          "text": {"type": "string"},
          "url_contains": {"type": "string"},
          "gone": {"type": "boolean", "default": False},
          "timeout_ms": {"type": "integer", "default": WAIT_TIMEOUT_MS},
          "paint": {"type": "boolean", "default": True},
      }, ["tab_id"]))
def browser_wait_for(args: Args, ctx: ToolContext) -> Content:
    if not any(args.get(k) is not None for k in WAIT_KEYS):
        return fail("Error: give at least one of selector, ref, text, url_contains")
    # Sent as fresh waitFor calls of at most WAIT_SLICE_MS (each within WAIT_MAX_MS), so no single IPC wait outgrows the
    # host's request bookkeeping
    timeout_ms = clamp(args.get("timeout_ms"), 0, WAIT_TOTAL_MAX_MS, WAIT_TIMEOUT_MS)
    payload: WaitForPayload = {"tabId": args["tab_id"], "selector": args.get("selector"), "ref": args.get("ref"),
                               "text": args.get("text"), "urlContains": args.get("url_contains"),
                               "gone": bool(args.get("gone")), "paint": args.get("paint", True) is not False}
    reply, waited, timed_out = _wait_slices(ctx, args, payload, timeout_ms)
    r = checked(_whole_wait(reply, waited, timed_out, timeout_ms), dict)
    if isinstance(r, Failed):
        return r
    return [text(json.dumps(r))]


def _checked_paths(files: RunDirFiles, paths: list[Any]) -> list[str]:
    """The paths as absolute, policy-checked regular files; ValueError naming the first that isn't."""
    resolved = []
    for p in paths:
        full = os.path.expanduser(p) if isinstance(p, str) else ""
        if not os.path.isabs(full):
            raise ValueError(f"path must be absolute (~ allowed): {p}")
        # Before isfile: a refused path's existence isn't revealed either
        if (why := files.policy_error(full)):
            raise ValueError(f"refusing to read {p}: {why}")
        if not os.path.isfile(full):
            raise ValueError(f"not a file: {p}")
        resolved.append(full)
    return resolved


def _upload_files(files: RunDirFiles, paths: list[Any]) -> tuple[list[str], list[dict[str, str]] | None]:
    """Validated absolute paths plus base64 payloads for the in-page fallback (None when over the size cap)."""
    resolved = _checked_paths(files, paths)
    # An unreadable file (no permission, gone meanwhile) is a refused path too, also one too big for the fallback
    try:
        for p in resolved:
            with open(p, "rb"):
                pass
        if sum(os.path.getsize(p) for p in resolved) > UPLOAD_FALLBACK_MAX:
            return resolved, None
        out = []
        for p in resolved:
            # Read through the file's folder, checked as opened: a folder swapped since the policy's check is refused
            data = files.read(p, UPLOAD_FALLBACK_MAX)
            out.append({"name": os.path.basename(p), "type": mimetypes.guess_type(p)[0] or OCTET_STREAM,
                        "b64": base64.b64encode(data).decode("ascii")})
    except PathRefused as e:
        raise ValueError(f"refusing to read {p}: {e}") from e
    except OSError as e:
        raise ValueError(f"can't read {e.filename}: {e.strerror or e}") from e
    return resolved, out


@tool("browser_upload", "Put local files into an <input type=file> (ref or selector), like the user picking them; "
      "never click file inputs. expect_* waits for the reaction; `changed` reports it.", schema({
          **TAB_ID,
          "paths": {"type": "array", "items": {"type": "string"},
                    "description": "Absolute (~ ok); not hidden or under ~/Library"},
          **REF_PROP,
          "selector": {"type": "string"},
          **OBSERVE_PROPS,
      }, ["tab_id", "paths"]))
def browser_upload(args: Args, ctx: ToolContext) -> Content:
    paths = args.get("paths")
    if not isinstance(paths, list) or not paths:
        return fail("Error: paths must be a non-empty list")
    if args.get("ref") is None and not args.get("selector"):
        return fail("Error: give ref or selector of the file input")
    try:
        resolved, files = _upload_files(ctx.files, paths)
    except ValueError as e:
        return fail(f"Error: {e}")
    payload: UploadFilesPayload = {"tabId": args["tab_id"], "paths": resolved, "ref": args.get("ref"),
                                   "selector": args.get("selector")}
    add_observe(payload, args, wait_until=False)
    if files:
        payload["files"] = files
    r = ask(ctx, "uploadFiles", payload, args)
    if isinstance(r, Failed):
        return r
    return [text(json.dumps(r))]
