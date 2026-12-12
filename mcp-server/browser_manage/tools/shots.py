"""Screenshots as tools return them: the capture, a saved file, tiles of a tall page, a recording's frame."""

# Shared by browser_screenshot (capture.py), browser_action's screenshot=true (actions.py) and browser_record's first
# frame (record.py): one routine, so every screenshot of a recorded tab becomes a frame
import base64
import binascii
import json
import os
import sys
import traceback
from dataclasses import dataclass
from typing import Any, cast

from browser_manage.core.numbers import KIB, is_number
from browser_manage.core.reply import ExtFailure
from browser_manage.core.results import Content, Failed, fail, image, text
from browser_manage.files.store import SHOT_PREFIX
from browser_manage.shared.contract import MAX_TILES, ScreenshotReply

from .context import ToolContext, ask_raw, reply_fields
from .recordings import record_key

TILE_KEYS = ("pageHeight", "tileY", "tileHeight")
SHOWN = 200


@dataclass(frozen=True)
class ShotRequest:
    """One screenshot to take: the tab, how (full page, format, crop), where to save it, and its recording caption."""

    tab_id: int
    profile: str | None
    full_page: bool = False
    fmt: str = "jpeg"
    path: str | None = None
    label: str = "screenshot"
    at: Any = None
    selector: str | None = None
    ref: str | int | None = None
    clip: dict[str, Any] | None = None
    tile: bool = False
    overwrite: bool = False

    def payload(self) -> dict[str, Any]:
        """The screenshot payload (no tabId): a crop only when not full page."""
        p: dict[str, Any] = {"fullPage": self.full_page, "format": self.fmt}
        if not self.full_page:
            crop = (("selector", self.selector), ("ref", self.ref), ("clip", self.clip))
            p.update({k: v for k, v in crop if v is not None})
        return p

    def mime(self) -> str:
        """The image's MIME type."""
        return f"image/{self.fmt}"

    def ext(self) -> str:
        """The saved file's extension."""
        return "jpg" if self.fmt == "jpeg" else "png"


def capture(ctx: ToolContext, req: ShotRequest, payload: dict[str, Any]) -> dict[str, Any]:
    """One screenshot call: its typed answer, or {error, ...} for a failure, no image or data that isn't base64."""
    reply = ask_raw(ctx, "screenshot", {"tabId": req.tab_id, **payload}, {"profile": req.profile})
    if isinstance(reply, ExtFailure):
        return reply.wire()
    if not isinstance(reply.value, dict):
        return {"error": str(reply.value)}
    if not (data := reply.value.get("data")):
        return {"error": "no image data"}
    try:
        base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError, TypeError):
        return {"error": "the extension sent image data that isn't valid base64"}
    return cast(dict[str, Any], reply_fields("screenshot", reply.value))


def _record_frame(ctx: ToolContext, req: ShotRequest, shot: ScreenshotReply) -> None:
    """Append the screenshot to a live recording of the tab, if there is one."""
    try:
        if ctx.recordings.records_tab(req.tab_id):
            ctx.recordings.add_frame(record_key(ctx.ext, req.profile, req.tab_id), shot, req.label, req.at, ctx.files)
    except Exception:  # noqa: BLE001 - a failing recorder must not cost the caller the screenshot it already has
        traceback.print_exc(file=sys.stderr)


def _save(ctx: ToolContext, shot: dict[str, Any], path: str, req: ShotRequest, own: bool) -> tuple[int, str | None]:
    """Write the image; (its size in KB, 'Error: ...' text or None)."""
    data = base64.b64decode(shot["data"])
    return len(data) // KIB, ctx.files.write(path, data, overwrite=req.overwrite, own=own)


def _tile_fields(shot: dict[str, Any]) -> bool:
    """Whether a tile answer has the numbers the tiling loop steps by."""
    return all(is_number(shot.get(k)) for k in TILE_KEYS)


def describe(shot: dict[str, Any]) -> str:
    """Short capture description for the saved-file line."""
    crop = "crop " + json.dumps(shot["crop"]) if shot.get("crop") else "viewport"
    parts = ["full page" if shot.get("fullPage") else crop]
    if isinstance(v := shot.get("viewport"), dict):
        mobile = " mobile" if v.get("mobile") else ""
        parts.append(f"emulated {v.get('width')}x{v.get('height')}@{v.get('dpr')}{mobile}")
    if shot.get("mode"):
        parts.append(shot["mode"])
    # e.g. the page's scroll position couldn't be put back after a full-page or offscreen capture
    if shot.get("warning"):
        parts.append(f"warning: {shot['warning']}")
    return ", ".join(parts)


def _default_path(ctx: ToolContext, req: ShotRequest) -> str | OSError:
    """A new file in the run dir for the shot (older ones pruned first), or the OSError that refused it."""
    ctx.files.prune()
    # A random part: two shots in one second don't collide, and names can't be guessed
    try:
        return ctx.files.new_tmp_file(f"{SHOT_PREFIX}{req.tab_id}-{int(ctx.clock.time())}-", f".{req.ext()}")
    except OSError as e:
        return e


def _one(ctx: ToolContext, req: ShotRequest, shot: dict[str, Any], path: str, own: bool) -> Content:
    """A single image: saved, then the image and a 'Saved <path>' line (a cut full page says how to get the rest)."""
    kb, err = _save(ctx, shot, path, req, own)
    img = image(shot["data"], req.mime())
    if err:
        return Failed([text(err), img])
    note = ""
    if shot.get("truncated"):
        note = (f", truncated to {shot.get('tileHeight')}px of {shot.get('pageHeight')}: pass tile=true for all of it "
                f"or clip/selector for one part")
    return [img, text(f"Saved {path} ({kb} KB, {describe(shot)}{note})")]


def _next_tile(ctx: ToolContext, req: ShotRequest, shot: dict[str, Any], n: int, page_height: Any,
               lines: list[str]) -> tuple[dict[str, Any], bool]:
    """(the next tile's answer, whether tiling stops here): the page's end, MAX_TILES, or a tile that failed."""
    next_y = shot["tileY"] + shot["tileHeight"]
    if next_y >= page_height:
        return shot, True
    if n >= MAX_TILES:
        lines.append(f"stopped at {MAX_TILES} tiles ({next_y} of {page_height}px); use clip/selector for the rest")
        return shot, True
    nxt = capture(ctx, req, {**req.payload(), "tileY": next_y})
    if "error" not in nxt and not _tile_fields(nxt):
        nxt = {"error": "the answer lacks pageHeight/tileY/tileHeight"}
    if "error" in nxt:
        lines.append(f"tile {n + 1} failed at y={next_y}: {nxt['error']}")
        return nxt, True
    return nxt, False


def _tiles(ctx: ToolContext, req: ShotRequest, shot: dict[str, Any], path: str, own: bool) -> Content:
    """A tall page as tiles: one extension call per tile (each gets its own render and wait), each tile saved."""
    if not _tile_fields(shot):
        return fail("Screenshot error: the extension's tile answer lacks pageHeight/tileY/tileHeight: "
                    f"{str(shot)[:SHOWN]}")
    stem, suffix = os.path.splitext(path)
    if own:
        # Tiles go to <stem>_<n>; the empty placeholder that reserved the name isn't one of them
        ctx.files.remove(path)
    page_height = shot["pageHeight"]
    out: Content = []
    lines: list[str] = []
    n, stop, err = 0, False, None
    while not stop:
        n += 1
        tile_path = f"{stem}_{n}{suffix or '.' + req.ext()}"
        kb, err = _save(ctx, shot, tile_path, req, own)
        out.append(image(shot["data"], req.mime()))
        saved = err or f"{tile_path} ({kb} KB)"
        lines.append(f"tile {n}: y {shot['tileY']}-{shot['tileY'] + shot['tileHeight']} → {saved}")
        if err:
            break
        shot, stop = _next_tile(ctx, req, shot, n, page_height, lines)
    view = f", {describe(shot)}" if "error" not in shot and shot.get("viewport") else ""
    summary = text(f"Full page {page_height}px in {n} tile(s){view}:\n" + "\n".join(lines))
    # A tile that couldn't be saved fails the call (its error text first); a later tile that couldn't be captured
    # doesn't
    return Failed([summary, *out]) if err else [*out, summary]


def screenshot(ctx: ToolContext, req: ShotRequest) -> Content:
    """Capture a tab: the image and its saved path (tiles for a tall page with tile=true), or the error."""
    shot = capture(ctx, req, req.payload())
    if "error" in shot:
        return fail(f"Screenshot error: {shot['error']}", shot)
    _record_frame(ctx, req, cast(ScreenshotReply, shot))
    own = not req.path
    path = req.path or _default_path(ctx, req)
    if isinstance(path, OSError):
        return Failed([text(f"Error: couldn't create a file for the screenshot in {ctx.files.run_dir}: "
                            f"{path.strerror or path}"), image(shot["data"], req.mime())])
    if req.full_page and req.tile and shot.get("truncated"):
        return _tiles(ctx, req, shot, path, own)
    return _one(ctx, req, shot, path, own)
