"""browser_record through tool calls in one ToolContext: frames, labels, click ring, status, stop, export, restart, keys per profile + tab. Run: cd mcp-server && uv run python3 tests/component/test_record.py"""

# The tool goldens replay one call each, so status/stop/export there never saw a running recording: these checks keep
# one ToolContext (its Recordings) across the calls, as one server process does. Screenshots are real 1600x1000 JPEGs at
# dpr 2 (a different colour each, so the GIF keeps every frame); frames are read back through ctx.recordings.lookup.
import base64
import dataclasses
import io
import itertools
import math
import os
import tempfile
import threading
from typing import Any

import kit

import fakes  # noqa: E402
from PIL import Image  # noqa: E402

from browser_manage.core.results import Failed  # noqa: E402
from browser_manage.files.store import RunDirFiles  # noqa: E402
from browser_manage.tools import record  # noqa: E402
from browser_manage.tools.context import ToolContext  # noqa: E402
from browser_manage.tools.pipeline import run_tool  # noqa: E402
from browser_manage.tools.recordings import record_key  # noqa: E402

SHOT_W, SHOT_H, DPR = 1600, 1000, 2
COLORS = [(200, 200, 200), (180, 220, 180), (180, 180, 220), (90, 90, 90), (50, 50, 50)]
# FakeClock's start (2026-01-01T00:00:00Z) as status prints it under kit's TZ=UTC
STARTED = "started 00:00:00"
NOT_RECORDED = "Error: tab 7 isn't being recorded; use action=start"


def jpeg(color: tuple[int, int, int]) -> str:
    """A solid-colour SHOT_W x SHOT_H JPEG as base64."""
    buf = io.BytesIO()
    Image.new("RGB", (SHOT_W, SHOT_H), color).save(buf, "JPEG", quality=90)
    return base64.b64encode(buf.getvalue()).decode()


JPEGS = [jpeg(c) for c in COLORS]


def entry(profile: str, name: str | None = None) -> dict[str, Any]:
    """A connected profile's registry entry (key edge-<profile>)."""
    return {"browser": "edge", "profile": profile, "name": name, "sock": None, "pid": 1, "last_seen": kit.CLOCK_TIME}


class CountingExtension(fakes.FakeExtension):
    """FakeExtension that also counts profiles() calls (how often a recording key was resolved)."""

    def __post_init__(self) -> None:
        """No profiles() calls yet."""
        super().__post_init__()
        self.profile_lookups = 0

    def profiles(self) -> list[Any]:
        """The connected profiles, counted."""
        self.profile_lookups += 1
        return super().profiles()


def shots() -> Any:
    """A screenshot reply per call, cycling through COLORS (a viewport shot at DPR)."""
    colors = itertools.cycle(JPEGS)
    return lambda _: {"data": next(colors), "format": "jpeg", "fullPage": False, "dpr": DPR}


def acted(p: dict[str, Any]) -> dict[str, Any]:
    """browser_action's answer: a click says where it landed (CSS px)."""
    return {"ok": True, "url": "https://t/", "at": {"x": 100, "y": 50}} if p["action"] == "click" else {"ok": True, "url": "https://t/"}


def port(*profiles: dict[str, Any], shot: Any = None) -> CountingExtension:
    """A port with these connected profiles answering screenshot and action."""
    ext = CountingExtension([], profile_list=list(profiles))
    ext.script("screenshot", shot or shots())
    ext.script("action", acted)
    return ext


def call(ctx: Any, name: str, args: dict[str, Any]) -> tuple[list[Any], bool]:
    """One tool call in ctx: (content as golden content, whether it failed)."""
    out = run_tool(name, args, ctx)
    return kit.golden.content_json(out), isinstance(out, Failed)


def frames(ctx: Any, profile: str, tab_id: int = 7) -> list[Any]:
    """The frames of the recording under (profile key, tab_id)."""
    rec = ctx.recordings.lookup((profile, tab_id), tab_id, any_profile=False)
    assert rec is not None, (profile, tab_id)
    return list(rec.frames)


def is_image(block: Any) -> bool:
    """Whether a golden content block is a JPEG image."""
    return isinstance(block, dict) and block.get("image") == "image/jpeg"


def start_and_act(ctx: Any) -> None:
    """Start recording tab 7 in edge-aaa, then act and screenshot (some of which aren't this recording's)."""
    content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "export"})
    assert failed and content == [NOT_RECORDED], content
    content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "start", "profile": "edge-aaa"})
    assert not failed and content[0] == "Recording tab 7: 1 frame(s); every screenshot of it now adds a frame" and is_image(content[1]), content
    act = {"tab_id": 7, "profile": "edge-aaa"}
    for args in ({"action": "click", "selector": "#go", "screenshot": True}, {"action": "type", "text": "hello", "screenshot": True},
                 {"action": "key", "key": "Enter", "screenshot": False}):  # the last takes no screenshot: no frame
        content, failed = call(ctx, "browser_action", {**act, **args})
        assert not failed, (args, content)
    call(ctx, "browser_screenshot", {"tab_id": 7, "profile": "edge-zzz"})  # another profile's tab 7: not this recording
    call(ctx, "browser_screenshot", {"tab_id": 8, "profile": "edge-aaa"})  # another tab


def check_frames_and_status() -> None:
    """Frames come from start and screenshots of the recorded tab + profile only (action's screenshot=true labelled), none after stop."""
    ctx = kit.make_ctx(port(entry("aaa"), entry("zzz")))
    start_and_act(ctx)
    got = frames(ctx, "edge-aaa")
    assert [f.label for f in got] == ["start", "click #go", "type 'hello'"], got
    assert got[1].at == {"x": 100, "y": 50} and got[1].dpr == DPR and not got[1].full, got[1]
    assert ctx.recordings.lookup(("edge-zzz", 7), 7, any_profile=False) is None
    content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "status"})
    assert not failed and content == [f"Tab 7: recording, 3 frame(s), {STARTED}"], content
    content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "stop"})
    assert not failed and content == ["Stopped recording tab 7: 3 frame(s) kept; export to write the GIF"], content
    call(ctx, "browser_screenshot", {"tab_id": 7, "profile": "edge-aaa"})
    assert len(frames(ctx, "edge-aaa")) == 3
    content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "status", "profile": "edge-aaa"})
    assert not failed and content == [f"Tab 7: stopped, 3 frame(s), {STARTED}"], content
    ctx.recordings.discard_all(ctx.files)
    print("PASS record: frames from start and from screenshots of the recorded tab + profile only (action screenshot=true labelled "
          "'click #go', \"type 'hello'\", its click point and dpr kept), status counts them, none after stop")


def check_export_gif() -> None:
    """Export: the GIF's frames, size, durations, the red click ring at (120, 60); an existing path needs overwrite."""
    ctx = kit.make_ctx(port(entry("aaa"), entry("zzz")))
    start_and_act(ctx)
    call(ctx, "browser_record", {"tab_id": 7, "action": "stop"})
    path = os.path.join(tempfile.mkdtemp(), "rec.gif")
    export = {"tab_id": 7, "action": "export", "path": path}
    content, failed = call(ctx, "browser_record", export)
    assert not failed and content[0].startswith(f"Saved {path}: 3 frames, ") and content[0].endswith(" KB, 3.6s"), content
    content, failed = call(ctx, "browser_record", export)
    assert failed and content == [f"Error: {path} already exists; pass overwrite=true to replace it"], content
    content, failed = call(ctx, "browser_record", {**export, "overwrite": True})
    assert not failed and content[0].startswith(f"Saved {path}: 3 frames"), content
    gif = Image.open(path)
    assert gif.n_frames == 3 and gif.size == (960, 600 + record.BAR_H), (gif.n_frames, gif.size)
    assert [gif.seek(i) or gif.info["duration"] for i in range(3)] == [800, 800, 2000]
    # Click marker: (100, 50) CSS px x dpr 2 x (960 / 1600) = (120, 60), drawn as a red ring of radius 14
    gif.seek(1)
    ring = gif.convert("RGB").getpixel((120 + record.MARK_RADIUS, 60))
    assert ring[0] > 200 and ring[1] < 100 and ring[2] < 100, ring
    gif.seek(0)
    plain = gif.convert("RGB").getpixel((120 + record.MARK_RADIUS, 60))
    assert abs(plain[0] - plain[1]) < 30, plain  # no marker on the start frame (grey, not red)
    ctx.recordings.discard_all(ctx.files)
    print("PASS record export: GIF of 3 frames 960x628, 800/800/2000 ms, red click ring at (120,60) on the click frame only; "
          "an existing path refused without overwrite, replaced with it")


def check_fps() -> None:
    """fps outside 0.1-50 is clamped by export_gif; the schema refuses it first (0, 60), NaN passes the schema and is refused."""
    ctx = kit.make_ctx(port(entry("aaa"), entry("zzz")))
    start_and_act(ctx)
    path = os.path.join(tempfile.mkdtemp(), "rec.gif")
    got = frames(ctx, "edge-aaa")
    # PIL raised struct.error for -1 and 0.001 before the clamp
    for fps, ms in ((-1, 10000), (0.001, 10000), (1000, 20)):
        r = record.export_gif(ctx, got, path, fps, overwrite=True, own=False)
        assert "error" not in r and Image.open(path).info["duration"] == ms, (fps, r)
    fps_prop = kit.input_schema("browser_record")["properties"]["fps"]
    assert (fps_prop["minimum"], fps_prop["maximum"]) == record.FPS_RANGE == (0.1, 50), fps_prop
    export = {"tab_id": 7, "action": "export", "path": path, "overwrite": True}
    for fps, want in ((0, "Input validation error: 0 is less than the minimum of 0.1"),
                      (60, "Input validation error: 60 is greater than the maximum of 50"),
                      (math.nan, "Error: fps must be a number from 0.1 to 50")):
        content, failed = call(ctx, "browser_record", {**export, "fps": fps})
        assert failed and content == [want], (fps, content)
    # A click point that isn't numbers draws no marker instead of raising (TypeError) out of export
    odd = [dataclasses.replace(f, at={"x": "a", "y": None}) for f in got] + [dataclasses.replace(got[1], at="x")]
    r = record.export_gif(ctx, odd, path, None, overwrite=True, own=False)
    assert "error" not in r and r["frames"] == 4, r
    ctx.recordings.discard_all(ctx.files)
    print("PASS record fps: -1 / 0.001 / 1000 clamped to 10000 / 10000 / 20 ms a frame; the schema refuses 0 and 60, NaN gets BASE's "
          "text; odd click points draw no marker")


def check_restart() -> None:
    """start on a recorded tab discards the old frames (their folder deleted) and begins again with one frame."""
    ctx = kit.make_ctx(port(entry("aaa"), entry("zzz")))
    start_and_act(ctx)
    rec = ctx.recordings.lookup(("edge-aaa", 7), 7, any_profile=False)
    assert rec is not None and os.path.isdir(rec.dir) and len(rec.frames) == 3, rec
    content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "start", "profile": "edge-aaa"})
    assert not failed and content[0].startswith("Recording tab 7: 1 frame(s)"), content
    assert not os.path.exists(rec.dir) and [f.label for f in frames(ctx, "edge-aaa")] == ["start"]
    ctx.recordings.discard_all(ctx.files)
    print("PASS record restart: the old frames' folder is deleted and the new recording has only its start frame")


def check_keys_per_profile() -> None:
    """Same tab id in two profiles (one key a substring of the other): two recordings, each with its own frames; no profile is ambiguous."""
    ctx = kit.make_ctx(port(entry("aaa"), entry("aaab")))
    for p in ("edge-aaa", "edge-aaab"):
        content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "start", "profile": p})
        assert not failed, (p, content)
    call(ctx, "browser_screenshot", {"tab_id": 7, "profile": "edge-aaab"})
    assert [ctx.recordings.frame_count((p, 7)) for p in ("edge-aaa", "edge-aaab")] == [1, 2]
    content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "status"})
    assert failed and content == ["Error: tab 7 is recorded in several profiles ['edge-aaa', 'edge-aaab']; pass profile"], content
    call(ctx, "browser_record", {"tab_id": 7, "action": "stop", "profile": "edge-aaa"})
    content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "status", "profile": "edge-aaab"})
    assert not failed and content == [f"Tab 7: recording, 2 frame(s), {STARTED}"], content
    ctx.recordings.discard_all(ctx.files)
    print("PASS record keys: per profile + tab (edge-aaa and edge-aaab apart), no profile with two recordings of the tab is an error")


def check_start_needs_profile() -> None:
    """[R6-PY-C4] start without a profile (or a blank one) is refused with the text the transport gives any call without one: no recording, folder or screenshot."""
    ext = port(entry("aaa"), entry("54f24d93", "work"))
    ctx = kit.make_ctx(ext)
    folders = [n for n in os.listdir(kit.RUN) if n.startswith(record.REC_PREFIX)]
    for none in ({}, {"profile": ""}, {"profile": "  "}):
        content, failed = call(ctx, "browser_record", {"tab_id": 7, "action": "start", **none})
        assert failed and content == ["Error: no profile given: pass profile (--profile=...), one of ['edge-aaa', 'work (edge-54f24d93)']"], content
    assert ext.calls == [] and not ctx.recordings.records_tab(7), ext.call_log
    assert [n for n in os.listdir(kit.RUN) if n.startswith(record.REC_PREFIX)] == folders, os.listdir(kit.RUN)
    print("PASS [R6-PY-C4] record start without a profile: refused (the transport's no-profile text); no recording, frames folder or screenshot")


def check_key_names_profile() -> None:
    """A profile argument names its connected entry (rewrite-notes WS5 decision 7): 'work' and edge-54f24d93 are one recording."""
    ext = port(entry("aaa"), entry("54f24d93", "work"))
    ctx = kit.make_ctx(ext)
    assert record_key(ext, "work", 7) == record_key(ext, "EDGE-54f24d93", 7) == ("edge-54f24d93", 7) != record_key(ext, "edge-aaa", 7)
    assert record_key(ext, " Edge-Gone ", 7) == ("edge-gone", 7)
    call(ctx, "browser_record", {"tab_id": 9, "action": "start", "profile": "work"})
    call(ctx, "browser_screenshot", {"tab_id": 9, "profile": "edge-54f24d93"})
    content, failed = call(ctx, "browser_record", {"tab_id": 9, "action": "status", "profile": "edge-54f24d93"})
    assert not failed and content == [f"Tab 9: recording, 2 frame(s), {STARTED}"], content
    # rewrite-notes WS5 decision 7: the key resolves against ExtensionPort.profiles(), and only when a recording of the
    # tab exists (BASE resolved it on every screenshot)
    before = ext.profile_lookups
    call(ctx, "browser_screenshot", {"tab_id": 8, "profile": "work"})
    assert ext.profile_lookups == before, (before, ext.profile_lookups)
    call(ctx, "browser_screenshot", {"tab_id": 9, "profile": "work"})
    assert ext.profile_lookups == before + 1 and ctx.recordings.frame_count(("edge-54f24d93", 9)) == 3
    ctx.recordings.discard_all(ctx.files)
    print("PASS record keys (WS5 decision 7): 'work' and its key are one recording (case-folded; an unconnected name keys as itself); profiles are "
          "looked up only for a screenshot of a recorded tab")


def check_concurrent_frames() -> None:
    """20 screenshots of a recorded tab at once each become a frame with its own number and file; discard_all deletes every folder."""
    ext = port(entry("aaa"), entry("aaab"), shot={"data": JPEGS[3], "format": "jpeg", "fullPage": False, "dpr": DPR})
    ctx = kit.make_ctx(ext)
    for p in ("edge-aaa", "edge-aaab"):
        call(ctx, "browser_record", {"tab_id": 7, "action": "start", "profile": p})
    call(ctx, "browser_screenshot", {"tab_id": 7, "profile": "edge-aaab"})
    results: list[bool] = []
    threads = [threading.Thread(target=lambda: results.append(call(ctx, "browser_screenshot", {"tab_id": 7, "profile": "edge-aaab"})[1]))
               for _ in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    files = [f.file for f in frames(ctx, "edge-aaab")]
    assert results == [False] * 20 and len(files) == 22 and len(set(files)) == 22 and all(os.path.exists(f) for f in files), files
    dirs = [r.dir for k in (("edge-aaa", 7), ("edge-aaab", 7)) if (r := ctx.recordings.lookup(k, 7, any_profile=False))]
    assert len(dirs) == 2, dirs
    ctx.recordings.discard_all(ctx.files)
    assert not ctx.recordings.records_tab(7) and not any(os.path.exists(d) for d in dirs), dirs
    print("PASS record: 20 concurrent screenshots all kept (22 frames, 22 files), discard_all deletes every recording and its folder")


class StartsMeet(RunDirFiles):
    """Run-dir files whose new frame folders wait until every concurrent start has made one (they all passed the discard)."""

    def __init__(self, starts: int) -> None:
        """Files in kit's run dir; a barrier for this many starts."""
        super().__init__(kit.RUN, clock=fakes.FakeClock())
        self.barrier = threading.Barrier(starts, timeout=120)

    def new_tmp_dir(self, prefix: str) -> str:
        """A new frame folder, once every start has one."""
        path = super().new_tmp_dir(prefix)
        self.barrier.wait()
        return path


def check_concurrent_starts() -> None:
    """[R6-REC] 8 starts of one tab at once leave one recording and one frames folder (the replaced ones' deleted); discard_all leaves none."""
    files = StartsMeet(8)
    ctx = ToolContext(ext=port(entry("aaa")), clock=fakes.FakeClock(), files=files)
    prefix = f"{record.REC_PREFIX}9-p{files.pid}-"
    results: list[bool] = []
    threads = [threading.Thread(target=lambda: results.append(call(ctx, "browser_record", {"tab_id": 9, "action": "start", "profile": "edge-aaa"})[1]))
               for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    folders = [n for n in os.listdir(kit.RUN) if n.startswith(prefix)]
    assert results == [False] * 8 and len(folders) == 1, (results, folders)
    rec = ctx.recordings.lookup(("edge-aaa", 9), 9, any_profile=False)
    assert rec is not None and os.path.basename(rec.dir) == folders[0], (rec, folders)
    ctx.recordings.discard_all(files)
    assert [n for n in os.listdir(kit.RUN) if n.startswith(prefix)] == [], os.listdir(kit.RUN)
    print("PASS [R6-REC] 8 concurrent starts of a tab: one recording, one frames folder (the 7 replaced deleted); none after discard_all")


def main() -> None:
    """Run every check."""
    kit.checks(check_frames_and_status, check_export_gif, check_fps, check_restart, check_keys_per_profile, check_start_needs_profile,
               check_key_names_profile, check_concurrent_starts,
               check_concurrent_frames)


if __name__ == "__main__":
    main()
