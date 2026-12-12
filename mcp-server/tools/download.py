"""Download a file with a tab's session (cookies, origin, Referer) and write it to disk under the out_path policy."""

import base64
import binascii
import codecs
import json
import mimetypes
import os
import re
from typing import cast
from urllib.parse import unquote, urlsplit

from ipc import CDP_S, TRANSFER_S
from tools.files import out_path_error, path_policy_error, write_out
from tools.registry import tool
from tools.results import Args, Content, ext_error, ext_send, fail, text
from tools.schemas import REF_PROP, TAB_ID, clamp, schema
from tools.shapes import Download, b64_bytes, typed_fields

# Default and range of the fetch's own time limit; the IPC wait adds a CDP call and the transfer (ipc.MAX_TIMEOUT_S caps it)
DOWNLOAD_TIMEOUT_MS = 30000
DOWNLOAD_TIMEOUT_RANGE_MS = (1000, 90000)
# The file crosses as base64 (4/3 of it) plus a few short fields in one extension-to-host native message, which the browser
# caps at 64 MiB (host.py MAX_FROM_EXTENSION_BYTES too): so (64 MiB - 64 KiB for the fields) * 3/4, about 47.9 MiB. The
# extension caps a download at the same (download.js; test_extension_drift checks)
DOWNLOAD_MAX_BYTES = (64 * 1024 * 1024 - 64 * 1024) * 3 // 4
# The cap in MB, rounded down, for the texts
DOWNLOAD_MAX_MB = DOWNLOAD_MAX_BYTES * 10 // (1 << 20) / 10
NAME_MAX = 120
# ext4 and most Linux file systems take at most 255 bytes per name (APFS counts characters): 120 CJK characters are 360
NAME_MAX_BYTES = 255
# Not allowed in a file name made from a server's or URL's name (path separators, Windows-reserved, control chars, and
# bidi controls, which can make "invoice<RLO>fdp.exe" display as "invoiceexe.pdf")
UNSAFE_CHARS = re.compile(r'[/\\:*?"<>|\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]')
# The built-in table only: every machine picks the same extension (system mime.types files differ)
MIME_TYPES = mimetypes.MimeTypes()
HTML_WARNING = "the server sent an HTML page; if you expected a file, the session may have expired"


def disposition_name(header: str | None) -> str | None:
    """The file name a Content-Disposition header gives (RFC 6266: filename* first, percent-decoded in its charset), else None."""
    if not header:
        return None
    star = re.search(r"(?:^|;)\s*filename\*\s*=\s*([^;]+)", header, re.I)
    if star:
        # charset'language'percent-encoded, e.g. UTF-8''%E2%82%AC%20rates.pdf
        charset, sep, rest = star.group(1).strip().strip('"').partition("'")
        encoded = rest.partition("'")[2]
        if sep and encoded:
            try:
                # lookup: an unknown charset is refused even when nothing is percent-encoded
                return unquote(encoded, encoding=codecs.lookup(charset or "utf-8").name, errors="strict")
            except (LookupError, UnicodeDecodeError):
                pass
    plain = re.search(r'(?:^|;)\s*filename\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)', header, re.I)
    if not plain:
        return None
    value = plain.group(1).strip()
    if len(value) >= 2 and value[0] == value[-1] == '"':
        value = re.sub(r"\\(.)", r"\1", value[1:-1])
    return value or None


def safe_name(name: str | None) -> str:
    """name as a safe file name: last path part, unsafe chars as _, no leading dot, at most NAME_MAX chars and NAME_MAX_BYTES bytes."""
    base = re.split(r"[/\\]", name or "")[-1]
    base = UNSAFE_CHARS.sub("_", base).strip().lstrip(".").strip()
    if len(base) > NAME_MAX or len(base.encode()) > NAME_MAX_BYTES:
        stem, ext = os.path.splitext(base)
        ext = ext if len(ext) <= 16 else ""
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
    """(file name, where it came from) for a download into a folder; an extension from the MIME type when it has none."""
    candidates = (("content-disposition", safe_name(disposition_name(disposition))), ("url", safe_name(url_name(url))))
    source, name = next(((s, n) for s, n in candidates if n), ("default", "download"))
    kind = mime.split(";")[0].strip().lower()
    if not os.path.splitext(name)[1] and kind and kind != "application/octet-stream" and (ext := MIME_TYPES.guess_extension(kind)):
        name = safe_name(name + ext)
    return name, source


def _http_error(r: Download, url: str | None) -> Content:
    """An HTTP error answer (status >= 400) as 'Error: GET <url> returned <status>; nothing written' plus the start of a text body."""
    body = r.get("bodyStart")
    if not isinstance(body, str) and isinstance(r.get("b64"), str) and str(r.get("mime") or "").startswith(("text/", "application/json")):
        try:
            body = base64.b64decode(r["b64"][:600], validate=False).decode("utf-8", "replace")
        except (binascii.Error, ValueError):
            body = None
    # The extension's own text names the URL it fetched (unknown here for selector/ref/text targets)
    msg = f"Error: {r['error']}" if isinstance(r.get("error"), str) and r["error"] else f"Error: GET {r.get('url') or url} returned {r.get('status')}; nothing written"
    if isinstance(body, str) and body.strip():
        msg += f": {body.strip()[:300]}"
    return fail(msg, {k: v for k, v in r.items() if k in ("status", "mime", "url", "mode")})


@tool("browser_download", "Download with a tab's session (cookies, origin) to out_path: a file, or an existing folder "
      "(named by the server, else the URL). Give url (absolute, page-relative, blob:, data:) or the element (selector, ref, text). "
      f"Up to {DOWNLOAD_MAX_MB} MB. Not for POST forms or downloads a navigation starts.", schema({
    **TAB_ID,
    "url": {"type": "string"},
    "selector": {"type": "string"},
    **REF_PROP,
    "text": {"type": "string", "description": "Link text"},
    "out_path": {"type": "string", "description": "Absolute; not hidden or under ~/Library"},
    "overwrite": {"type": "boolean", "default": False},
    "timeout_ms": {"type": "integer", "default": DOWNLOAD_TIMEOUT_MS, "description": "%d-%d" % DOWNLOAD_TIMEOUT_RANGE_MS},
}, ["tab_id", "out_path"]))
async def browser_download(args: Args) -> Content:
    targets = [k for k in ("url", "selector", "ref", "text") if args.get(k) not in (None, "")]
    if len(targets) != 1:
        return fail("Error: give exactly one of url, selector, ref, text" + (f" (got {', '.join(targets)})" if targets else ""))
    out_path, overwrite = args.get("out_path"), bool(args.get("overwrite"))
    if not isinstance(out_path, str) or not out_path:
        return fail("Error: out_path (an absolute file path or folder) is required")
    # Policy before anything else (a refused path's existence isn't revealed); a folder is checked again with the final name
    if os.path.isabs(out_path) and (why := path_policy_error(out_path)):
        return fail(f"Error: refusing to write {out_path}: {why}")
    into_dir = os.path.isabs(out_path) and os.path.isdir(out_path)
    if not into_dir and (err := out_path_error(out_path, overwrite)):
        return fail(err)
    # 0 counts as not given (the default), as before, not as the minimum
    timeout_ms = clamp(args.get("timeout_ms") or None, DOWNLOAD_TIMEOUT_MS, *DOWNLOAD_TIMEOUT_RANGE_MS)
    target = targets[0]
    answer = ext_send("download", {"tabId": args["tab_id"], **{target: args[target]}, "timeoutMs": timeout_ms}, args.get("profile"),
                      timeout=timeout_ms / 1000 + CDP_S + TRANSFER_S)
    if (err := ext_error(answer, dict)):
        if isinstance(answer, dict) and isinstance(answer.get("status"), int) and answer["status"] >= 400:
            return _http_error(cast(Download, typed_fields(answer, Download)), args.get("url"))
        return fail(err, answer)
    r = cast(Download, typed_fields(answer, Download))
    if isinstance(r.get("status"), int) and r["status"] >= 400:
        return _http_error(r, args.get("url"))
    b64 = r.get("b64")
    if not isinstance(b64, str):
        return fail(f"Error: the extension sent no file data: {str(r)[:200]}")
    try:
        data = b64_bytes(b64)
    except (binascii.Error, ValueError) as e:
        return fail(f"Error: the file data isn't valid base64: {e}; nothing written")
    if len(data) > DOWNLOAD_MAX_BYTES:
        return fail(f"Error: the file is over the {DOWNLOAD_MAX_MB} MB limit ({len(data)} bytes); nothing written")
    mime = m if isinstance(m := r.get("mime"), str) else ""
    if into_dir:
        name, source = pick_name(r.get("disposition"), r.get("url") or args.get("url"), mime)
        path = os.path.join(out_path, name)
        if (err := out_path_error(path, overwrite)):
            return fail(err)
    else:
        path, source = out_path, "out_path"
    if (err := write_out(path, data, overwrite, quarantine=True)):
        return fail(err)
    result = {"path": path, "bytes": len(data), "mime": mime, "status": r.get("status"), "url": r.get("url"), "filename_from": source, "mode": r.get("mode")}
    if mime.split(";")[0].strip().lower() == "text/html":
        result["warning"] = HTML_WARNING
    return [text(json.dumps(result))]
