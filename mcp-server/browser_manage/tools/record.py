"""Record a tab as a storyboard GIF: while recording, every screenshot of that tab becomes a frame."""

# Frames come from screenshots (explicit ones and the auto-screenshot after browser_action), not a continuous
# screencast: hidden tabs never produce frames, and focus-stealing to get them is off-limits (recordings.py)
import io
import math
import struct
from typing import Any

from PIL import Image, ImageDraw, ImageFont

from browser_manage.core.clock import local_time
from browser_manage.core.numbers import KIB, MS_PER_S, clamp_float, is_number
from browser_manage.core.profiles import no_profile
from browser_manage.core.results import Args, Content, fail, text
from browser_manage.files.store import REC_PREFIX

from .context import ToolContext, connected
from .recordings import MAX_FRAMES, Frame, Recording, record_key
from .registry import tool
from .schemas import TAB_ID, schema
from .shots import ShotRequest, screenshot

MAX_WIDTH = 960
FRAME_MS = 800
LAST_FRAME_MS = 2000
# export's fps range: a GIF frame lasts at most 655.35s (a 16-bit count of 10ms), and under 20ms viewers slow it to
# 100ms
FPS_RANGE = (0.1, 50)
BAR_H = 28
LABEL_CHARS = 110
FONT_SIZE = 15
MARK_RADIUS = 14
DOT_RADIUS = 3
MARK_WIDTH = 4
TEXT_OFFSET = (8, 6)
RED = (255, 40, 40)
WHITE = (255, 255, 255)
BAR = (17, 17, 17)
COLORS = 256
Font = ImageFont.ImageFont | ImageFont.FreeTypeFont


def _mark(draw: ImageDraw.ImageDraw, frame: Frame, scale: float) -> None:
    """A red circle where the frame's click landed, when its point and dpr are numbers and it isn't a full page."""
    # `at` is in CSS px of the viewport; screenshots are device px, so it needs dpr. Full-page frames start at the page
    # top, not the viewport, so the point can't be placed there. Numbers only: `at` is what the extension's action
    # answer said (a hand-made or odd one draws no marker)
    at, dpr = frame.at, frame.dpr
    numbers = isinstance(at, dict) and all(is_number(v) for v in (at.get("x"), at.get("y"), dpr))
    if not (numbers and dpr and not frame.full):
        return
    x, y, r = at["x"] * dpr * scale, at["y"] * dpr * scale, MARK_RADIUS
    draw.ellipse([x - r, y - r, x + r, y + r], outline=RED, width=MARK_WIDTH)
    draw.ellipse([x - DOT_RADIUS, y - DOT_RADIUS, x + DOT_RADIUS, y + DOT_RADIUS], fill=RED)


def _render(frame: Frame, size: tuple[int, int], index: int, total: int, font: Font) -> Image.Image:
    """One GIF frame: the screenshot fitted into size, its click marker, a label bar."""
    width, height = size
    im = Image.open(frame.file).convert("RGB")
    scale = min(width / im.width, height / im.height, 1.0)
    if scale < 1.0:
        im = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))), Image.Resampling.LANCZOS)
    _mark(ImageDraw.Draw(im), frame, scale)
    canvas = Image.new("RGB", (width, height + BAR_H), BAR)
    canvas.paste(im, ((width - im.width) // 2, 0))
    label = f"{index + 1}/{total}  {frame.label}"[:LABEL_CHARS]
    ImageDraw.Draw(canvas).text((TEXT_OFFSET[0], height + TEXT_OFFSET[1]), label, fill=WHITE, font=font)
    return canvas.quantize(colors=COLORS, method=Image.Quantize.FASTOCTREE)


def _images(frames: list[Frame]) -> list[Image.Image] | str:
    """The frames rendered at the first one's size (at most MAX_WIDTH wide), or the error text."""
    try:
        first = Image.open(frames[0].file)
        width = min(MAX_WIDTH, first.width)
        height = round(first.height * width / first.width)
        font = ImageFont.load_default(size=FONT_SIZE)
        return [_render(f, (width, height), i, len(frames), font) for i, f in enumerate(frames)]
    except (OSError, ValueError) as e:
        # e.g. a restart of this recording deleted the frames meanwhile (PIL's errors for a bad image are ValueErrors
        # too)
        return f"Error: couldn't read the recorded frames: {e}"


def export_gif(ctx: ToolContext, frames: list[Frame], path: str, fps: float | None, overwrite: bool,
               own: bool) -> dict[str, Any]:
    """Write the frames as an animated GIF; returns path, frames, size and duration (or {error})."""
    lo, hi = FPS_RANGE
    # fps is clamped to FPS_RANGE below (the tool's schema refuses others first), but NaN (JSON allows it) passes the
    # schema's minimum and maximum and no clamp makes it a number
    if fps is not None and math.isnan(fps):
        return {"error": f"Error: fps must be a number from {lo} to {hi}"}
    images = _images(frames)
    if isinstance(images, str):
        return {"error": images}
    per = round(MS_PER_S / clamp_float(fps, lo, hi)) if fps else FRAME_MS
    durations = [per] * (len(images) - 1) + [LAST_FRAME_MS]
    buf = io.BytesIO()
    try:
        images[0].save(buf, format="GIF", save_all=True, append_images=images[1:], duration=durations, loop=0,
                       optimize=True)
    except (OSError, ValueError, struct.error) as e:
        return {"error": f"Error: couldn't make the GIF: {e}"}
    data = buf.getvalue()
    if (err := ctx.files.write(path, data, overwrite=overwrite, own=own)):
        return {"error": err}
    return {"path": path, "frames": len(images), "kb": len(data) // KIB, "seconds": sum(durations) / MS_PER_S}


def _start(args: Args, ctx: ToolContext, key: tuple[str, int]) -> Content:
    """Start recording the tab (an old recording of it discarded) and grab a first frame."""
    tab_id, profile = args["tab_id"], args.get("profile")
    ctx.recordings.discard(key, ctx.files)
    try:
        # Named for this server's pid: another server pruning the shared dir leaves it alone while this one runs
        frames_dir = ctx.files.new_tmp_dir(f"{REC_PREFIX}{tab_id}-p{ctx.files.pid}-")
    except OSError as e:
        return fail(f"Error: couldn't create a folder for the frames in {ctx.files.run_dir}: {e.strerror or e}")
    if (replaced := ctx.recordings.start(key, Recording(True, ctx.clock.time(), frames_dir))):
        # A start of the same tab that ran at the same time (after the discard above): its folder would never be pruned
        ctx.files.release(replaced.dir)
    shot = screenshot(ctx, ShotRequest(tab_id, profile, label="start"))
    n = ctx.recordings.frame_count(key)
    # A failed first screenshot doesn't fail the start: its error is shown, the recording runs
    return [text(f"Recording tab {tab_id}: {n} frame(s); every screenshot of it now adds a frame"), *shot]


def _export(args: Args, ctx: ToolContext, state: Recording) -> Content:
    """Write the recording's frames as a GIF (to path, else a new file in the run dir)."""
    tab_id = args["tab_id"]
    if not state.frames:
        return fail("Error: no frames recorded yet")
    given, overwrite = args.get("path"), bool(args.get("overwrite"))
    if given and (err := ctx.files.out_path_error(given, overwrite)):
        return fail(err)
    try:
        path = given or ctx.files.new_tmp_file(f"{REC_PREFIX}{tab_id}-{int(ctx.clock.time())}-", ".gif")
    except OSError as e:
        return fail(f"Error: couldn't create a file for the GIF in {ctx.files.run_dir}: {e.strerror or e}")
    r = export_gif(ctx, state.frames, path, args.get("fps"), overwrite, own=not given)
    if "error" in r:
        return fail(r["error"])
    return [text(f"Saved {r['path']}: {r['frames']} frames, {r['kb']} KB, {r['seconds']:.1f}s")]


def _status(tab_id: int, state: Recording) -> Content:
    """Whether the tab is recording, its frame count, the cap, when it started."""
    capped = f", capped at {MAX_FRAMES}" if state.capped else ""
    return [text(f"Tab {tab_id}: {'recording' if state.active else 'stopped'}, {len(state.frames)} frame(s){capped}, "
                 f"started {local_time('%H:%M:%S', state.started)}")]


@tool("browser_record", "Record what happens in a tab as a GIF storyboard. start grabs a first frame; "
      "after that every screenshot of the tab (including the automatic one after each browser_action) "
      "becomes a labelled frame, with a red circle where clicks landed. stop pauses, "
      "export writes the GIF (≤960px wide, ~0.8s per frame), status reports frame count. No video: "
      "frames only appear when screenshots are taken.", schema({
          **TAB_ID,
          "action": {"type": "string", "enum": ["start", "stop", "export", "status"]},
          "path": {"type": "string",
                   "description": "export: output .gif path; default tab-manager-rec-<tab_id>-<ts>-<random>.gif in the "
                                  "private runtime dir (~/Library/Application Support/tab-manager on macOS); not a "
                                  "hidden path or under ~/Library"},
          "overwrite": {"type": "boolean", "default": False,
                        "description": "export: replace an existing file at path (refused otherwise)"},
          "fps": {"type": "number", "minimum": FPS_RANGE[0], "maximum": FPS_RANGE[1],
                  "description": "export: frames per second (default 1.25, i.e. 0.8s per frame)"},
      }, ["tab_id", "action"]), hidden=True)
def browser_record(args: Args, ctx: ToolContext) -> Content:
    tab_id, profile, action = args["tab_id"], args.get("profile"), args.get("action")
    if action == "start" and not str(profile or "").strip():
        # A recording is kept per profile: one started without it would never get the frames of screenshots naming one
        return fail(f"Error: {no_profile(connected(ctx))}")
    key = record_key(ctx.ext, profile, tab_id)
    if action == "start":
        return _start(args, ctx, key)
    # No profile: the one recording of this tab (start needs one; stop, status and export can do without)
    state = ctx.recordings.lookup(key, tab_id, any_profile=not profile, stop=action == "stop")
    if isinstance(state, str):
        return fail(state)
    if not state:
        return fail(f"Error: tab {tab_id} isn't being recorded; use action=start")
    if action == "stop":
        return [text(f"Stopped recording tab {tab_id}: {len(state.frames)} frame(s) kept; export to write the GIF")]
    if action == "status":
        return _status(tab_id, state)
    if action == "export":
        return _export(args, ctx, state)
    return fail(f"Error: unknown action {action!r}")
