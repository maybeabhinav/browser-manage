"""Tab screenshots (background tabs too) returned as images plus a saved file; viewport emulation."""

import base64
import binascii
import contextlib
import json
import os
import sys
import time
import traceback

from collections.abc import Callable
from typing import Any, cast

from mcp.types import ImageContent

from ipc import ACTION_TIMEOUT_S, BASE_DIR, SHOT_TIMEOUT_S
from tools.files import RUN_FILE_PREFIXES, new_tmp_file, out_path_error, prune_run_dir, write_out
from tools.registry import tool
from tools.results import Args, Content, Failed, ext_call, ext_send, fail, text
from tools.schemas import REF_PROP, TAB_ID, schema
from tools.shapes import Shot, typed_fields


# Called after every successful capture as fn(tab_id, profile, result, label, at); recording subscribes here
FRAME_LISTENERS: list[Callable[[int, str | None, Shot, str, dict[str, Any] | None], None]] = []
# Full-page tiles per call: 10 × 8000px covers 80k CSS px; anything taller is a feed, not a page
MAX_TILES = 10
# Default-path screenshots: <SHOT_DIR>/<SHOT_PREFIX><tab>-<ts>-<random>.<ext>, pruned after a day (files.prune_run_dir)
SHOT_DIR = BASE_DIR
SHOT_PREFIX = "tab-manager-shot-"
RUN_FILE_PREFIXES.add(SHOT_PREFIX)


def _capture(tab_id: int, profile: str | None, payload: dict[str, Any]) -> Shot:
    """One screenshot call to the extension; returns its result dict (error included)."""
    result = ext_send("screenshot", {"tabId": tab_id, **payload}, profile, timeout=SHOT_TIMEOUT_S)
    if not isinstance(result, dict):
        return {"error": str(result)}
    if "error" not in result and not result.get("data"):
        return {"error": "no image data"}
    if "error" not in result:
        try:
            base64.b64decode(result["data"], validate=True)
        except (binascii.Error, ValueError, TypeError):
            return {"error": "the extension sent image data that isn't valid base64"}
    return cast(Shot, result if "error" in result else typed_fields(result, Shot))


def _save(result: Shot, path: str, overwrite: bool, own: bool) -> tuple[int, str | None]:
    """Write the image; (its size in KB, 'Error: ...' text or None)."""
    data = base64.b64decode(result["data"])
    return len(data) // 1024, write_out(path, data, overwrite, own)


def _tile_fields(result: Shot) -> bool:
    """Whether a tile answer has the numbers the tiling loop steps by."""
    return all(isinstance(result.get(k), (int, float)) and not isinstance(result.get(k), bool) for k in ("pageHeight", "tileY", "tileHeight"))


def _describe(result: Shot) -> str:
    """Short capture description for the saved-file line."""
    parts = ["full page" if result.get("fullPage") else ("crop " + json.dumps(result["crop"]) if result.get("crop") else "viewport")]
    if isinstance(v := result.get("viewport"), dict):
        parts.append(f"emulated {v.get('width')}x{v.get('height')}@{v.get('dpr')}{' mobile' if v.get('mobile') else ''}")
    if result.get("mode"):
        parts.append(result["mode"])
    # e.g. the page's scroll position couldn't be put back after a full-page or offscreen capture
    if result.get("warning"):
        parts.append(f"warning: {result['warning']}")
    return ", ".join(parts)


def screenshot(tab_id: int, profile: str | None, full_page: bool = False, fmt: str = "jpeg", path: str | None = None,
               label: str = "screenshot", at: dict[str, Any] | None = None, selector: str | None = None, ref: str | int | None = None,
               clip: dict[str, Any] | None = None, tile: bool = False, overwrite: bool = False) -> Content:
    """Capture a tab via the extension; return ImageContent(s) + saved path(s), or an error TextContent."""
    ext = "jpg" if fmt == "jpeg" else "png"
    payload = {"fullPage": full_page, "format": fmt}
    if not full_page:
        payload.update({k: v for k, v in (("selector", selector), ("ref", ref), ("clip", clip)) if v is not None})
    result = _capture(tab_id, profile, payload)
    if "error" in result:
        return fail(f"Screenshot error: {result['error']}", result)
    for listener in FRAME_LISTENERS:
        try:
            listener(tab_id, profile, result, label, at)
        except Exception:
            # A failing recorder must not cost the caller the screenshot it already has
            traceback.print_exc(file=sys.stderr)
    default_path = not path
    if not path:
        prune_run_dir()
        # A random part: two shots in one second don't collide, and names can't be guessed
        try:
            path = new_tmp_file(f"{SHOT_PREFIX}{tab_id}-{int(time.time())}-", f".{ext}")
        except OSError as e:
            return Failed([text(f"Error: couldn't create a file for the screenshot in {SHOT_DIR}: {e.strerror or e}"),
                           ImageContent(type="image", data=result["data"], mime_type=f"image/{fmt}")])

    if not (full_page and tile and result.get("truncated")):
        kb, err = _save(result, path, overwrite, default_path)
        image = ImageContent(type="image", data=result["data"], mime_type=f"image/{fmt}")
        if err:
            return Failed([text(err), image])
        note = ""
        if result.get("truncated"):
            note = (f", truncated to {result.get('tileHeight')}px of {result.get('pageHeight')}: pass tile=true for all of it "
                    f"or clip/selector for one part")
        return [image, text(f"Saved {path} ({kb} KB, {_describe(result)}{note})")]

    # Tiled full page: one extension call per tile so each gets its own render + timeout
    if not _tile_fields(result):
        return fail(f"Screenshot error: the extension's tile answer lacks pageHeight/tileY/tileHeight: {str(result)[:200]}")
    stem, suffix = os.path.splitext(path)
    if default_path:
        # Tiles go to <stem>_<n>; the empty placeholder that reserved the name isn't one of them
        with contextlib.suppress(OSError):
            os.remove(path)
    out: Content = []
    lines, n, save_failed = [], 0, False
    page_height = result["pageHeight"]
    while True:
        n += 1
        tile_path = f"{stem}_{n}{suffix or '.' + ext}"
        kb, err = _save(result, tile_path, overwrite, default_path)
        y0 = result["tileY"]
        out.append(ImageContent(type="image", data=result["data"], mime_type=f"image/{fmt}"))
        saved = err or f"{tile_path} ({kb} KB)"
        lines.append(f"tile {n}: y {y0}-{y0 + result['tileHeight']} → {saved}")
        if err:
            save_failed = True
            break
        next_y = y0 + result["tileHeight"]
        if next_y >= page_height:
            break
        if n >= MAX_TILES:
            lines.append(f"stopped at {MAX_TILES} tiles ({next_y} of {page_height}px); use clip/selector for the rest")
            break
        result = _capture(tab_id, profile, {**payload, "tileY": next_y})
        if "error" not in result and not _tile_fields(result):
            result = {"error": "the answer lacks pageHeight/tileY/tileHeight"}
        if "error" in result:
            lines.append(f"tile {n + 1} failed at y={next_y}: {result['error']}")
            break
    summary = text(f"Full page {page_height}px in {n} tile(s){', ' + _describe(result) if 'error' not in result and result.get('viewport') else ''}:\n" + "\n".join(lines))
    # A tile that couldn't be saved fails the call (its error text first); a later tile that couldn't be captured doesn't
    return Failed([summary] + out) if save_failed else out + [summary]


@tool("browser_screenshot", "Screenshot a tab (background too): image + saved path. Crop with selector, ref or clip; "
      "full_page up to 8000px, tile=true for all of it as several images.", schema({
    **TAB_ID,
    "full_page": {"type": "boolean", "default": False},
    "tile": {"type": "boolean", "default": False},
    "selector": {"type": "string", "description": "Crop to this element"},
    **REF_PROP,
    "clip": {"type": "object", "description": "CSS px, viewport-relative",
             "properties": {"x": {"type": "number"}, "y": {"type": "number"}, "width": {"type": "number"}, "height": {"type": "number"}},
             "required": ["width", "height"]},
    "format": {"type": "string", "enum": ["jpeg", "png"], "default": "jpeg"},
    "path": {"type": "string", "description": "Absolute; default: the run dir, pruned after a day"},
    "overwrite": {"type": "boolean", "default": False},
}, ["tab_id"]))
async def browser_screenshot(args: Args) -> Content:
    clip = args.get("clip")
    if clip is not None and not (isinstance(clip, dict) and clip.get("width") and clip.get("height")):
        return fail("Error: clip needs width and height (CSS px, viewport-relative)")
    path, overwrite = args.get("path"), bool(args.get("overwrite"))
    # Tiles (<path>_1, _2…) are checked again as each is written
    if path and (err := out_path_error(path, overwrite)):
        return fail(err)
    return screenshot(args["tab_id"], args.get("profile"), args.get("full_page", False), args.get("format", "jpeg"), path,
                      selector=args.get("selector"), ref=args.get("ref"), clip=clip, tile=args.get("tile", False), overwrite=overwrite)


@tool("browser_set_viewport", "Emulate a viewport (width x height CSS px, dpr, mobile) on a tab until reset=true "
      "(the infobar shows meanwhile). No size and no reset: report the current one.", schema({
    **TAB_ID,
    "width": {"type": "integer"},
    "height": {"type": "integer"},
    "dpr": {"type": "number", "default": 1},
    "mobile": {"type": "boolean", "default": False},
    "reset": {"type": "boolean", "default": False},
}, ["tab_id"]))
async def browser_set_viewport(args: Args) -> Content:
    tab_id = args.get("tab_id")
    if not args.get("reset") and (args.get("width") is None) != (args.get("height") is None):
        return fail("Error: give both width and height")
    payload: dict[str, Any] = {"tabId": tab_id, **{k: args[k] for k in ("width", "height", "dpr", "mobile", "reset") if k in args}}
    r = ext_call("setViewport", payload, args, timeout=ACTION_TIMEOUT_S, expect=object)
    if isinstance(r, Failed):
        return r
    return [text(json.dumps(r))]
