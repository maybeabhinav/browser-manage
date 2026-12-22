"""Download a file with a tab's session (cookies, origin, Referer) and write it to disk under the out_path policy."""

import base64
import binascii
import codecs
import json
import mimetypes
import os
import re
from typing import Any, Literal
from urllib.parse import unquote, urlsplit

from browser_manage.core.numbers import MIB, clamp
from browser_manage.core.reply import ExtFailure
from browser_manage.core.results import Args, Content, Failed, data_url_bytes, fail, text
from browser_manage.gen.contract_types import DownloadPayload, DownloadReply
from browser_manage.shared.contract import (DOWNLOAD_MAX_BYTES, DOWNLOAD_TIMEOUT_MS, DOWNLOAD_TIMEOUT_MS_MAX,
                                            DOWNLOAD_TIMEOUT_MS_MIN)

from .context import ToolContext, ask_raw, checked, reply_fields
from .registry import tool
from .schemas import REF_PROP, TAB_ID, schema

# The file crosses as base64 (4/3 of it) plus a few short fields in one extension-to-host native message, which the
# browser caps at 64 MiB: so (64 MiB - 64 KiB for the fields) * 3/4, about 47.9 MiB (the contract's DOWNLOAD_MAX_BYTES,
# BU4). The cap in MB, rounded down, for the texts
DOWNLOAD_MAX_MB = DOWNLOAD_MAX_BYTES * 10 // MIB / 10
NAME_MAX = 120
# ext4 and most Linux file systems take at most 255 bytes per name (APFS counts characters): 120 CJK characters are 360
NAME_MAX_BYTES = 255
EXT_MAX = 16
# Not allowed in a file name made from a server's or URL's name (path separators, Windows-reserved, control chars, and
# bidi controls, which can make "invoice<RLO>fdp.exe" display as "invoiceexe.pdf"; surrogates, which UTF-8 can't hold)
UNSAFE_CHARS = re.compile(r'[/\\:*?"<>|\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]')
STAR_RE = re.compile(r"(?:^|;)\s*filename\*\s*=\s*([^;]+)", re.I)
PLAIN_RE = re.compile(r'(?:^|;)\s*filename\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)', re.I)
# The built-in table only: every machine picks the same extension (system mime.types files differ)
MIME_TYPES = mimetypes.MimeTypes()
OCTET_STREAM = "application/octet-stream"
HTML_WARNING = "the server sent an HTML page; if you expected a file, the session may have expired"
HTTP_ERROR = 400
# An HTTP error's text body: this much of its base64 decoded, this much shown
BODY_B64_CHARS = 600
BODY_SHOWN = 300
SHOWN = 200
TARGETS: tuple[Literal["url", "selector", "ref", "text"], ...] = ("url", "selector", "ref", "text")
# Extensions an interpreter or the OS runs or loads by name: a page's bytes saved under one in a folder beside other
# code (json.py next to a script that does `import json`, conftest.py, a LaunchAgents .plist; utils.ts that Bun, tsx
# or Deno resolve for an import without an extension; ./?.lua on Lua's default package.path) would run as code. In a
# download into a folder the server picks the name, so such a name gets CODE_SUFFIX appended, as Safari does. Names
# tools run with no extension (Makefile, Rakefile) are not covered
CODE_EXTS = (".py", ".pyc", ".pyo", ".pyw", ".pyd", ".pth", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts",
             ".cts", ".node", ".sh", ".bash", ".zsh", ".command", ".tool", ".rb", ".pl", ".pm", ".lua", ".so", ".dylib",
             ".plist")
CODE_SUFFIX = ".download"


def disposition_name(header: str | None) -> str | None:
    """The file name a Content-Disposition header gives (RFC 6266: filename* first, percent-decoded), else None."""
    if not header:
        return None
    if (star := STAR_RE.search(header)):
        # charset'language'percent-encoded, e.g. UTF-8''%E2%82%AC%20rates.pdf
        charset, sep, rest = star.group(1).strip().strip('"').partition("'")
        encoded = rest.partition("'")[2]
        if sep and encoded:
            try:
                # lookup: an unknown charset is refused even when nothing is percent-encoded
                name = unquote(encoded, encoding=codecs.lookup(charset or "utf-8").name, errors="strict")
                # unicode_escape and utf-7 can give a lone surrogate, which no file name holds: UnicodeEncodeError
                name.encode()
                return name
            # ValueError: UnicodeError (the `undefined` codec raises no narrower one), and a NUL in the charset
            except (LookupError, ValueError):
                pass
    plain = PLAIN_RE.search(header)
    if not plain:
        return None
    value = plain.group(1).strip()
    if len(value) >= 2 and value[0] == value[-1] == '"':
        value = re.sub(r"\\(.)", r"\1", value[1:-1])
    return value or None


def safe_name(name: str | None) -> str:
    """name as a safe file name: last path part, unsafe chars as _, no leading dot, at most NAME_MAX chars and bytes."""
    base = re.split(r"[/\\]", name or "")[-1]
    base = UNSAFE_CHARS.sub("_", base).strip().lstrip(".").strip()
    if len(base) > NAME_MAX or len(base.encode()) > NAME_MAX_BYTES:
        stem, ext = os.path.splitext(base)
        ext = ext if len(ext) <= EXT_MAX else ""
        stem = stem[:NAME_MAX - len(ext)]
        # The extension stays; the stem loses characters until the UTF-8 name fits
        while stem and len((stem + ext).encode()) > NAME_MAX_BYTES:
            stem = stem[:-1]
        base = stem + ext
    return base


def url_name(url: str | None) -> str:
    """The last path segment of an http(s) URL, percent-decoded ('' for blob:, data: and URLs ending in /)."""
    parts = urlsplit(url or "")
    return unquote(parts.path.rsplit("/", 1)[-1]) if parts.scheme in ("http", "https") else ""


def pick_name(disposition: str | None, url: str | None, mime: str) -> tuple[str, str]:
    """(file name, where it came from) for a download into a folder; an extension from the MIME type if it has none."""
    candidates = (("content-disposition", safe_name(disposition_name(disposition))), ("url", safe_name(url_name(url))))
    source, name = next(((s, n) for s, n in candidates if n), ("default", "download"))
    kind = mime.split(";")[0].strip().lower()
    if not os.path.splitext(name)[1] and kind and kind != OCTET_STREAM and (ext := MIME_TYPES.guess_extension(kind)):
        name = safe_name(name + ext)
    # After the MIME's extension (text/x-python gives .py); case-folded (macOS volumes are case-insensitive)
    if os.path.splitext(name)[1].casefold() in CODE_EXTS:
        name = safe_name(name + CODE_SUFFIX)
    return name, source


def _http_error(r: DownloadReply | dict[str, Any], url: str | None) -> Content:
    """An HTTP error answer (status >= 400) as 'Error: GET <url> returned <status>; nothing written' and its body."""
    body = r.get("bodyStart")
    b64, mime = r.get("b64"), str(r.get("mime") or "")
    if not isinstance(body, str) and isinstance(b64, str) and mime.startswith(("text/", "application/json")):
        try:
            body = base64.b64decode(b64[:BODY_B64_CHARS], validate=False).decode("utf-8", "replace")
        except (binascii.Error, ValueError):
            body = None
    # The extension's own text names the URL it fetched (unknown here for selector/ref/text targets)
    err = r.get("error")
    msg = f"Error: {err}" if isinstance(err, str) and err else \
        f"Error: GET {r.get('url') or url} returned {r.get('status')}; nothing written"
    if isinstance(body, str) and body.strip():
        msg += f": {body.strip()[:BODY_SHOWN]}"
    return fail(msg, {k: v for k, v in r.items() if k in ("status", "mime", "url", "mode")})


def _is_http_error(answer: Any) -> bool:
    """Whether an answer carries an HTTP error status."""
    status = answer.get("status") if isinstance(answer, dict) else None
    return isinstance(status, int) and status >= HTTP_ERROR


def _target(args: Args, ctx: ToolContext) -> tuple[str, bool] | Failed:
    """(the checked out_path, whether it is an existing folder), or Failed: policy, no such dir, exists."""
    out_path, overwrite = args.get("out_path"), bool(args.get("overwrite"))
    if not isinstance(out_path, str) or not out_path:
        return fail("Error: out_path (an absolute file path or folder) is required")
    # Policy before anything else (a refused path's existence isn't revealed); a folder is checked again with the name
    if os.path.isabs(out_path) and (why := ctx.files.policy_error(out_path)):
        return fail(f"Error: refusing to write {out_path}: {why}")
    into_dir = os.path.isabs(out_path) and os.path.isdir(out_path)
    if not into_dir and (err := ctx.files.out_path_error(out_path, overwrite)):
        return fail(err)
    return out_path, into_dir


def _file_bytes(r: DownloadReply) -> bytes | Failed:
    """The downloaded file's bytes from the answer's base64, or Failed (none, not base64, over the cap)."""
    b64 = r.get("b64")
    if not isinstance(b64, str):
        return fail(f"Error: the extension sent no file data: {str(r)[:SHOWN]}")
    try:
        data = data_url_bytes(b64)
    except (binascii.Error, ValueError) as e:
        return fail(f"Error: the file data isn't valid base64: {e}; nothing written")
    if len(data) > DOWNLOAD_MAX_BYTES:
        return fail(f"Error: the file is over the {DOWNLOAD_MAX_MB} MB limit ({len(data)} bytes); nothing written")
    return data


def _save(ctx: ToolContext, args: Args, r: DownloadReply, out_path: str, into_dir: bool) -> Content:
    """Write the file (into a folder: named by the server, else the URL) and report what was written."""
    data = _file_bytes(r)
    if isinstance(data, Failed):
        return data
    # Into a folder the server picks the name, so never over a file there: the caller replaces a file it names itself
    overwrite = bool(args.get("overwrite")) and not into_dir
    mime = m if isinstance(m := r.get("mime"), str) else ""
    path, source = out_path, "out_path"
    if into_dir:
        name, source = pick_name(r.get("disposition"), r.get("url") or args.get("url"), mime)
        path = os.path.join(out_path, name)
        # The policy first (overwrite=True: it and the folder only), so a refused name's existence isn't revealed
        if (err := ctx.files.out_path_error(path, True)):
            return fail(err)
        if os.path.lexists(path):
            return fail(f"Error: {path} already exists; a download into a folder never replaces a file: pass "
                        f"out_path={path} and overwrite=true to replace it")
    if (err := ctx.files.write(path, data, overwrite=overwrite, quarantine=True)):
        return fail(err)
    result = {"path": path, "bytes": len(data), "mime": mime, "status": r.get("status"), "url": r.get("url"),
              "filename_from": source, "mode": r.get("mode")}
    if mime.split(";")[0].strip().lower() == "text/html":
        result["warning"] = HTML_WARNING
    return [text(json.dumps(result))]


@tool("browser_download", "Download with a tab's session (cookies, origin) to out_path: a file, or an existing folder "
      "(named by the server, else the URL). Give url (absolute, page-relative, blob:, data:) or the element (selector, "
      f"ref, text). Up to {DOWNLOAD_MAX_MB} MB. Not for POST forms or downloads a navigation starts.", schema({
          **TAB_ID,
          "url": {"type": "string"},
          "selector": {"type": "string"},
          **REF_PROP,
          "text": {"type": "string", "description": "Link text"},
          "out_path": {"type": "string", "description": "Absolute; not hidden or under ~/Library"},
          "overwrite": {"type": "boolean", "default": False},
          "timeout_ms": {"type": "integer", "default": DOWNLOAD_TIMEOUT_MS,
                         "description": f"{DOWNLOAD_TIMEOUT_MS_MIN}-{DOWNLOAD_TIMEOUT_MS_MAX}"},
      }, ["tab_id", "out_path"]))
def browser_download(args: Args, ctx: ToolContext) -> Content:
    targets = [k for k in TARGETS if args.get(k) not in (None, "")]
    if len(targets) != 1:
        got = f" (got {', '.join(targets)})" if targets else ""
        return fail(f"Error: give exactly one of url, selector, ref, text{got}")
    where = _target(args, ctx)
    if isinstance(where, Failed):
        return where
    # timeout_ms 0 counts as not given (the default), as before, not as the minimum; the IPC wait adds a CDP call and
    # the transfer (the contract's budget)
    timeout_ms = clamp(args.get("timeout_ms") or None, DOWNLOAD_TIMEOUT_MS_MIN, DOWNLOAD_TIMEOUT_MS_MAX,
                       DOWNLOAD_TIMEOUT_MS)
    target = targets[0]
    payload: DownloadPayload = {"tabId": args["tab_id"]}
    payload[target] = args[target]
    payload["timeoutMs"] = timeout_ms
    reply = ask_raw(ctx, "download", payload, args)
    if isinstance(reply, ExtFailure) and _is_http_error(reply.fields):
        return _http_error(reply_fields("download", reply.wire()), args.get("url"))
    answer = checked(reply, dict)
    if isinstance(answer, Failed):
        return answer
    r = reply_fields("download", answer)
    if _is_http_error(r):
        return _http_error(r, args.get("url"))
    return _save(ctx, args, r, *where)
