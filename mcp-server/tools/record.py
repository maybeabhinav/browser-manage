"""Record a tab as a storyboard GIF: while recording, every screenshot of that tab becomes a frame."""

# Frames come from screenshots (explicit ones and the auto-screenshot after browser_action), not a
# continuous screencast: hidden tabs never produce frames, and focus-stealing to get them is off-limits.

import atexit
import base64
import io
import math
import os
import shutil
import struct
import sys
import tempfile
import threading
import time
from typing import Any

from PIL import Image, ImageDraw, ImageFont

from ipc import BASE_DIR, private_dir, profile_key, resolve_profile
from tools.files import KEEP_DIRS, RUN_FILE_PREFIXES, new_tmp_file, out_path_error, write_out
from tools.registry import tool
from tools.results import Args, Content, fail, text
from tools.schemas import TAB_ID, schema
from tools.shapes import Shot
from tools import capture

# Default GIFs and frame dirs in the run dir (frame dirs go at exit, so only a crash leaves one): pruned like screenshots
REC_PREFIX = "tab-manager-rec-"
RUN_FILE_PREFIXES.add(REC_PREFIX)
MAX_FRAMES = 300
MAX_WIDTH = 960
FRAME_MS = 800
LAST_FRAME_MS = 2000
# export's fps range: a GIF frame lasts at most 655.35s (a 16-bit count of 10ms), and under 20ms viewers slow it to 100ms
FPS_RANGE = (0.1, 50)
BAR_H = 28
# (profile key, tab_id) -> {active, started, dir, frames: [{file, label, at, dpr, full}], capped}; every tool call runs on
# its own thread, so all access goes through _LOCK
RECORDINGS: dict[tuple[str, int], dict[str, Any]] = {}
_LOCK = threading.Lock()


def _key(profile: str | None, tab_id: int) -> tuple[str, int]:
    """A recording's key: the registry key the profile arg names ('work' and 'edge-54f24d93' are one), else the arg itself."""
    entry = resolve_profile(profile) if profile else None
    return (profile_key(entry) if entry else (profile or "").strip().lower(), tab_id)


def on_capture(tab_id: int, profile: str | None, result: Shot, label: str, at: dict[str, Any] | None) -> None:
    """capture.screenshot listener: append the frame to an active recording of this tab."""
    key = _key(profile, tab_id)
    with _LOCK:
        rec = RECORDINGS.get(key)
        if not rec or not rec["active"]:
            return
        if len(rec["frames"]) >= MAX_FRAMES:
            rec["capped"] = True
            return
        ext = "png" if result.get("format") == "png" else "jpg"
        path = os.path.join(rec["dir"], f"{len(rec['frames']):04d}.{ext}")
        # Under the lock: two screenshots at once would otherwise take the same frame number
        if (err := write_out(path, base64.b64decode(result["data"]), own=True)):
            print(f"browser_record: frame dropped: {err}", file=sys.stderr)
            return
        rec["frames"].append({"file": path, "label": label or "screenshot", "at": at, "dpr": result.get("dpr"), "full": bool(result.get("fullPage"))})


capture.FRAME_LISTENERS.append(on_capture)


def _render(frame: dict[str, Any], width: int, height: int, index: int, total: int, font: ImageFont.ImageFont | ImageFont.FreeTypeFont) -> Image.Image:
    """One GIF frame: screenshot fitted into width×height, click marker, label bar."""
    im = Image.open(frame["file"]).convert("RGB")
    scale = min(width / im.width, height / im.height, 1.0)
    if scale < 1.0:
        im = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))), Image.Resampling.LANCZOS)
    draw = ImageDraw.Draw(im)
    # `at` is in CSS px of the viewport; screenshots are device px, so it needs dpr. Full-page frames start at the
    # page top, not the viewport, so the point can't be placed there.
    at, dpr = frame.get("at"), frame.get("dpr")
    # Numbers only: `at` is what the extension's action answer said (a hand-made or odd one draws no marker)
    if isinstance(at, dict) and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in (at.get("x"), at.get("y"), dpr)) \
            and dpr and not frame["full"]:
        x, y, r = at["x"] * dpr * scale, at["y"] * dpr * scale, 14
        draw.ellipse([x - r, y - r, x + r, y + r], outline=(255, 40, 40), width=4)
        draw.ellipse([x - 3, y - 3, x + 3, y + 3], fill=(255, 40, 40))
    canvas = Image.new("RGB", (width, height + BAR_H), (17, 17, 17))
    canvas.paste(im, ((width - im.width) // 2, 0))
    ImageDraw.Draw(canvas).text((8, height + 6), f"{index + 1}/{total}  {frame['label']}"[:110], fill=(255, 255, 255), font=font)
    return canvas.quantize(colors=256, method=Image.Quantize.FASTOCTREE)


def export_gif(frames: list[dict[str, Any]], path: str, fps: float | None = None, overwrite: bool = False, own: bool = False) -> dict[str, Any]:
    """Write the frames as an animated GIF; returns path, frames, size and duration (or {error})."""
    lo, hi = FPS_RANGE
    # fps is clamped to FPS_RANGE below (the tool's schema refuses others first), but NaN (JSON allows it) passes the
    # schema's minimum and maximum and no clamp makes it a number
    if fps is not None and math.isnan(fps):
        return {"error": f"Error: fps must be a number from {lo} to {hi}"}
    try:
        first = Image.open(frames[0]["file"])
        width = min(MAX_WIDTH, first.width)
        height = round(first.height * width / first.width)
        font = ImageFont.load_default(size=15)
        images = [_render(f, width, height, i, len(frames), font) for i, f in enumerate(frames)]
    except (OSError, ValueError) as e:
        # e.g. a restart of this recording deleted the frames meanwhile (PIL's errors for a bad image are ValueErrors too)
        return {"error": f"Error: couldn't read the recorded frames: {e}"}
    per = round(1000 / min(max(fps, lo), hi)) if fps else FRAME_MS
    durations = [per] * (len(images) - 1) + [LAST_FRAME_MS]
    buf = io.BytesIO()
    try:
        images[0].save(buf, format="GIF", save_all=True, append_images=images[1:], duration=durations, loop=0, optimize=True)
    except (OSError, ValueError, struct.error) as e:
        return {"error": f"Error: couldn't make the GIF: {e}"}
    data = buf.getvalue()
    if (err := write_out(path, data, overwrite, own)):
        return {"error": err}
    return {"path": path, "frames": len(images), "kb": len(data) // 1024, "seconds": sum(durations) / 1000}


def _discard(key: tuple[str, int]) -> None:
    """Forget a recording and delete its frame files."""
    with _LOCK:
        rec = RECORDINGS.pop(key, None)
    if rec:
        shutil.rmtree(rec["dir"], ignore_errors=True)
        KEEP_DIRS.discard(rec["dir"])


@atexit.register
def _discard_all() -> None:
    """Delete every recording's frame files (also at exit: frames never outlive the server)."""
    for key in list(RECORDINGS):
        _discard(key)


@tool("browser_record", "Record what happens in a tab as a GIF storyboard. start grabs a first frame; "
      "after that every screenshot of the tab (including the automatic one after each browser_action) "
      "becomes a labelled frame, with a red circle where clicks landed. stop pauses, "
      "export writes the GIF (≤960px wide, ~0.8s per frame), status reports frame count. No video: "
      "frames only appear when screenshots are taken.", schema({
    **TAB_ID,
    "action": {"type": "string", "enum": ["start", "stop", "export", "status"]},
    "path": {"type": "string", "description": "export: output .gif path; default tab-manager-rec-<tab_id>-<ts>-<random>.gif in the "
                                              "private runtime dir (~/Library/Application Support/tab-manager on macOS); not a hidden path or under ~/Library"},
    "overwrite": {"type": "boolean", "description": "export: replace an existing file at path (refused otherwise)", "default": False},
    "fps": {"type": "number", "minimum": FPS_RANGE[0], "maximum": FPS_RANGE[1],
            "description": "export: frames per second (default 1.25, i.e. 0.8s per frame)"},
}, ["tab_id", "action"]), hidden=True)
async def browser_record(args: Args) -> Content:
    tab_id, profile, action = args["tab_id"], args.get("profile"), args.get("action")
    key = _key(profile, tab_id)
    if action == "start":
        _discard(key)
        try:
            # Named for this server's pid: another server pruning the shared dir leaves it alone while this one runs
            frames_dir = tempfile.mkdtemp(prefix=f"{REC_PREFIX}{tab_id}-p{os.getpid()}-", dir=private_dir(BASE_DIR))
        except OSError as e:
            return fail(f"Error: couldn't create a folder for the frames in {BASE_DIR}: {e.strerror or e}")
        # However long it runs, pruning leaves it alone
        KEEP_DIRS.add(frames_dir)
        with _LOCK:
            RECORDINGS[key] = {"active": True, "started": time.time(), "frames": [], "capped": False, "dir": frames_dir}
        shot = capture.screenshot(tab_id, profile, label="start")
        with _LOCK:
            n = len(RECORDINGS[key]["frames"]) if key in RECORDINGS else 0
        return [text(f"Recording tab {tab_id}: {n} frame(s); every screenshot of it now adds a frame")] + shot
    with _LOCK:
        same_tab = [k for k in RECORDINGS if k[1] == tab_id]
        if not profile and len(same_tab) > 1:
            return fail(f"Error: tab {tab_id} is recorded in several profiles {[k[0] for k in same_tab]}; pass profile")
        # No profile: the one recording of this tab (start needs one; stop, status and export can do without)
        rec = RECORDINGS.get(same_tab[0] if not profile and same_tab else key)
        if rec and action == "stop":
            rec["active"] = False
        # A snapshot: frames may keep arriving on other threads while this call reports or exports
        state = rec and {**rec, "frames": list(rec["frames"])}
    if not state:
        return fail(f"Error: tab {tab_id} isn't being recorded; use action=start")
    if action == "stop":
        return [text(f"Stopped recording tab {tab_id}: {len(state['frames'])} frame(s) kept; export to write the GIF")]
    if action == "status":
        return [text(f"Tab {tab_id}: {'recording' if state['active'] else 'stopped'}, {len(state['frames'])} frame(s)"
                     f"{f', capped at {MAX_FRAMES}' if state['capped'] else ''}, started {time.strftime('%H:%M:%S', time.localtime(state['started']))}")]
    if action == "export":
        if not state["frames"]:
            return fail("Error: no frames recorded yet")
        given, overwrite = args.get("path"), bool(args.get("overwrite"))
        if given and (err := out_path_error(given, overwrite)):
            return fail(err)
        try:
            path = given or new_tmp_file(f"{REC_PREFIX}{tab_id}-{int(time.time())}-", ".gif")
        except OSError as e:
            return fail(f"Error: couldn't create a file for the GIF in {BASE_DIR}: {e.strerror or e}")
        r = export_gif(state["frames"], path, args.get("fps"), overwrite, own=not given)
        if "error" in r:
            return fail(r["error"])
        return [text(f"Saved {r['path']}: {r['frames']} frames, {r['kb']} KB, {r['seconds']:.1f}s")]
    return fail(f"Error: unknown action {action!r}")
