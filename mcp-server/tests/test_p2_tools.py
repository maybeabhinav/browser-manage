"""Batch, recording and debug-output tests with the extension mocked. Run: uv run python3 tests/test_p2_tools.py"""

import asyncio
import base64
import contextlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time

# Must be set before ipc/tools import: default screenshot and recording files land here, never in the live dir
os.environ["TAB_MANAGER_DIR"] = tempfile.mkdtemp(prefix="tm-tools-")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import jsonschema  # noqa: E402
from PIL import Image  # noqa: E402

import ipc  # noqa: E402
import tools.capture as capture  # noqa: E402
import tools.actions  # noqa: E402,F401  (registers its tools)
import tools.debug  # noqa: E402,F401  (registers its tools)
import tools.batch  # noqa: E402,F401
import tools.record as record  # noqa: E402
import tools.script as script  # noqa: E402
import tools.sheets as sheets  # noqa: E402
import tools  # noqa: E402
import tools.files  # noqa: E402
from tools import dispatch  # noqa: E402

SHOT_W, SHOT_H, DPR = 1600, 1000, 2
CALLS = []


def fake_jpeg(color):
    """A solid-colour JPEG screenshot as base64."""
    buf = io.BytesIO()
    Image.new("RGB", (SHOT_W, SHOT_H), color).save(buf, "JPEG", quality=90)
    return base64.b64encode(buf.getvalue()).decode()


SHOTS = iter([fake_jpeg(c) for c in [(200, 200, 200), (180, 220, 180), (180, 180, 220), (90, 90, 90), (50, 50, 50)] * 10])
CONSOLE = {"total": 3, "matched": 2, "dropped": 0, "messages": [
    {"ts": 1700000000123, "level": "error", "source": "console", "text": "boom", "url": "https://t/app.js", "line": 10},
    {"ts": 1700000001000, "level": "error", "source": "exception", "text": "TypeError: x"}]}
NETWORK = {"total": 2, "matched": 1, "dropped": 0, "note": "Capture started just now", "requests": [
    {"requestId": "r1", "method": "GET", "url": "https://t/api", "type": "Fetch", "status": 500, "size": 2048, "durationMs": 120}]}


def fake_send(action, payload, timeout=10, profile=None):
    """Stand-in for the extension."""
    CALLS.append((action, payload, profile))
    if payload.get("tabId") == 99:
        raise RuntimeError("extension exploded")
    if action == "screenshot":
        if payload["tabId"] == 404:
            return {"error": "No tab with id: 404"}
        if payload["tabId"] == 405:
            return {"data": "@@ not base64 @@", "format": "jpeg"}
        return {"data": next(SHOTS), "format": "jpeg", "fullPage": False, "dpr": DPR}
    if action == "action":
        if payload.get("action") == "click":
            return {"ok": True, "url": "https://t/", "at": {"x": 100, "y": 50}}
        return {"ok": True, "url": "https://t/"}
    if action == "readConsole":
        return CONSOLE
    if action == "readNetwork":
        if payload.get("requestId"):
            return {"requestId": "r1", "url": "https://t/api", "status": 500, "mime": "application/json", "length": 13, "body": '{"err":"bad"}'}
        return NETWORK
    if action == "debugCapture":
        return {"error": "Console/network capture needs the debugger, which this tab refuses"} if payload["tabId"] == 13 else {"capturing": True, "started": True}
    return {"error": f"unexpected {action}"}


ipc.send_extension_command = fake_send


def run(name, args):
    """Run one tool; its content list."""
    return asyncio.run(dispatch(name, args))


def texts(out):
    """The text parts of a content list."""
    return [c.text for c in out if getattr(c, "type", "") == "text"]


def images(out):
    """The image parts of a content list."""
    return [c for c in out if getattr(c, "type", "") == "image"]


def test_batch():
    CALLS.clear()
    out = run("browser_batch", {"profile": "edge-aaa", "actions": [
        {"tool": "browser_screenshot", "args": {"tab_id": 1}},
        {"tool": "browser_action", "args": {"tab_id": 1, "action": "click", "selector": "#go", "profile": "edge-other", "screenshot": True}},
        {"tool": "browser_screenshot", "args": {"tab_id": 404}},
        {"tool": "browser_screenshot", "args": {"tab_id": 1}},
    ]})
    t = texts(out)
    assert isinstance(out, tools.Failed) and t[0] == "Error: 1 of 4 step(s) failed: [2] browser_screenshot", t
    assert t[1] == "[0] browser_screenshot" and len(images(out)) == 2, t
    assert [c[2] for c in CALLS] == ["edge-aaa", "edge-other", "edge-other", "edge-aaa"], CALLS  # injected unless set
    assert "[2] browser_screenshot FAILED" in t and t[-1].startswith("Stopped at step 2; 1 step(s) not run"), t
    assert len(CALLS) == 4  # step 3 never ran

    out = run("browser_batch", {"stop_on_error": False, "actions": [
        {"tool": "browser_screenshot", "args": {"tab_id": 404}}, {"tool": "browser_batch", "args": {}},
        {"tool": "nope"}, {"tool": "browser_screenshot", "args": {"tab_id": 1}}]})
    t = texts(out)
    assert t[0] == "Error: 3 of 4 step(s) failed: [0] browser_screenshot, [1] browser_batch, [2] nope", t
    assert "[1] browser_batch FAILED" in t and "Error: browser_batch cannot be nested" in t
    assert "[2] nope FAILED" in t and "[3] browser_screenshot" in t and len(images(out)) == 1, t

    # Steps get the schema check a direct call gets, and a step that raises fails alone instead of losing the batch
    with contextlib.redirect_stderr(io.StringIO()) as err:
        out = run("browser_batch", {"stop_on_error": False, "actions": [
            {"tool": "browser_screenshot", "args": {"tab_id": 1, "full_page": "maybe"}}, {"tool": "browser_read_console", "args": {"tab_id": 99}},
            {"tool": "browser_screenshot", "args": {"tab_id": 1}}]})
    assert "RuntimeError: extension exploded" in err.getvalue()  # the traceback is logged to stderr
    t = texts(out)
    assert "[0] browser_screenshot FAILED" in t and "Error: input validation error: 'maybe' is not of type 'boolean'" in t, t
    assert "[1] browser_read_console FAILED" in t and "Error: RuntimeError: extension exploded" in t, t
    assert "[2] browser_screenshot" in t and len(images(out)) == 1, t

    # Only the step's own failure counts: an action whose auto-screenshot failed is a passed step
    out = run("browser_batch", {"actions": [{"tool": "browser_action", "args": {"tab_id": 404, "action": "scroll", "screenshot": True}}]})
    assert not isinstance(out, tools.Failed) and "[0] browser_action" in texts(out) and "Screenshot error: No tab with id: 404" in texts(out), texts(out)
    assert texts(run("browser_batch", {"actions": []}))[0].startswith("Error")
    assert texts(run("browser_batch", {"actions": [{"tool": "browser_screenshot", "args": {"tab_id": 1}}] * 51}))[0].startswith("Error: at most 50")
    print("PASS batch: order, profile injection, stop/continue on error, nesting + unknown refused, step schema check, step exceptions, limits")


def test_record():
    out = run("browser_record", {"tab_id": 7, "action": "export"})
    assert texts(out)[0].startswith("Error: tab 7 isn't being recorded")
    out = run("browser_record", {"tab_id": 7, "action": "start", "profile": "edge-aaa"})
    assert texts(out)[0].startswith("Recording tab 7: 1 frame") and len(images(out)) == 1
    run("browser_action", {"tab_id": 7, "action": "click", "selector": "#go", "profile": "edge-aaa", "screenshot": True})
    run("browser_action", {"tab_id": 7, "action": "type", "text": "hello", "profile": "edge-aaa", "screenshot": True})
    run("browser_action", {"tab_id": 7, "action": "key", "key": "Enter", "profile": "edge-aaa", "screenshot": False})  # no frame
    run("browser_screenshot", {"tab_id": 7, "profile": "edge-zzz"})  # another profile's tab 7: not this recording
    run("browser_screenshot", {"tab_id": 8, "profile": "edge-aaa"})  # another tab
    rec = record.RECORDINGS[("edge-aaa", 7)]
    assert [f["label"] for f in rec["frames"]] == ["start", "click #go", "type 'hello'"], rec["frames"]
    assert rec["frames"][1]["at"] == {"x": 100, "y": 50} and rec["frames"][1]["dpr"] == DPR
    assert "recording, 3 frame(s)" in texts(run("browser_record", {"tab_id": 7, "action": "status"}))[0]

    run("browser_record", {"tab_id": 7, "action": "stop"})
    run("browser_screenshot", {"tab_id": 7, "profile": "edge-aaa"})
    assert len(rec["frames"]) == 3  # stopped: no new frames

    path = os.path.join(tempfile.mkdtemp(prefix="tm-p2-"), "rec.gif")
    out = texts(run("browser_record", {"tab_id": 7, "action": "export", "path": path}))[0]
    assert out.startswith(f"Saved {path}: 3 frames"), out
    out = texts(run("browser_record", {"tab_id": 7, "action": "export", "path": path}))[0]
    assert out == f"Error: {path} already exists; pass overwrite=true to replace it", out
    out = texts(run("browser_record", {"tab_id": 7, "action": "export", "path": path, "overwrite": True}))[0]
    assert out.startswith(f"Saved {path}: 3 frames"), out
    gif = Image.open(path)
    assert gif.n_frames == 3 and gif.width == 960 and gif.height == 600 + record.BAR_H, (gif.n_frames, gif.size)
    assert [gif.seek(i) or gif.info["duration"] for i in range(3)] == [800, 800, 2000]
    # Click marker: (100, 50) CSS px × dpr 2 × (960 / 1600) = (120, 60), drawn as a red ring of radius 14
    gif.seek(1)
    ring = gif.convert("RGB").getpixel((120 + 14, 60))
    assert ring[0] > 200 and ring[1] < 100 and ring[2] < 100, ring
    gif.seek(0)
    plain = gif.convert("RGB").getpixel((120 + 14, 60))
    assert abs(plain[0] - plain[1]) < 30, plain  # no marker on the start frame (grey, not red)
    # fps outside 0.1-50 (PIL raised struct.error for -1 and 0.001) is clamped; the schema refuses it up front
    for fps, ms in ((-1, 10000), (0.001, 10000), (1000, 20)):
        r = record.export_gif(rec["frames"], path, fps=fps, overwrite=True)
        assert "error" not in r and Image.open(path).info["duration"] == ms, (fps, r)
    fps_prop = tools.REGISTRY["browser_record"].tool.input_schema["properties"]["fps"]
    assert (fps_prop["minimum"], fps_prop["maximum"]) == record.FPS_RANGE == (0.1, 50), fps_prop
    # An MCP call checks the schema first (server.py): fps 0 (once "the default") and 60 are refused there, not clamped.
    # NaN passes the schema's bounds, and export refuses it
    for fps in (0, 60, float("nan")):
        refused = False
        try:
            jsonschema.validate({"tab_id": 7, "action": "export", "fps": fps}, tools.REGISTRY["browser_record"].tool.input_schema)
        except jsonschema.ValidationError:
            refused = True
        assert refused == (fps == fps), fps
    out = texts(run("browser_record", {"tab_id": 7, "action": "export", "path": path, "overwrite": True, "fps": float("nan")}))[0]
    assert out == "Error: fps must be a number from 0.1 to 50", out
    # A click point that isn't numbers draws no marker instead of raising (TypeError) out of export
    odd = [{**f, "at": {"x": "a", "y": None}} for f in rec["frames"]] + [{**rec["frames"][1], "at": "x"}]
    assert "error" not in record.export_gif(odd, path, overwrite=True)
    frames_dir = rec["dir"]
    run("browser_record", {"tab_id": 7, "action": "start", "profile": "edge-aaa"})  # restart discards old frames
    assert not os.path.exists(frames_dir) and len(record.RECORDINGS[("edge-aaa", 7)]["frames"]) == 1
    os.remove(path)
    record._discard_all()
    print("PASS record: frames from start/action screenshots only (right tab+profile, not after stop), labels, GIF 3 frames 960px, red click ring at (120,60), durations 800/800/2000")


def test_record_keys():
    # Same tab id in two profiles, one name a substring of the other: two recordings, each gets only its own frames
    for p in ("edge-aaa", "edge-aaab"):
        run("browser_record", {"tab_id": 7, "action": "start", "profile": p})
    run("browser_screenshot", {"tab_id": 7, "profile": "edge-aaab"})
    assert [len(record.RECORDINGS[(p, 7)]["frames"]) for p in ("edge-aaa", "edge-aaab")] == [1, 2], record.RECORDINGS
    assert texts(run("browser_record", {"tab_id": 7, "action": "status"}))[0].startswith("Error: tab 7 is recorded in several profiles")
    run("browser_record", {"tab_id": 7, "action": "stop", "profile": "edge-aaa"})
    assert "recording, 2 frame(s)" in texts(run("browser_record", {"tab_id": 7, "action": "status", "profile": "edge-aaab"}))[0]
    # A profile arg names its registry entry: 'work' and the key it resolves to are one recording
    resolve = record.resolve_profile
    record.resolve_profile = lambda p: {"browser": "edge", "profile": "54f24d93"} if p in ("work", "edge-54f24d93") else None
    assert record._key("work", 7) == record._key("edge-54f24d93", 7) == ("edge-54f24d93", 7) != record._key("edge-aaa", 7)
    record.resolve_profile = resolve
    # Frames from many threads at once: each gets its own number and file
    rec = record.RECORDINGS[("edge-aaab", 7)]
    shot = {"data": fake_jpeg((10, 10, 10)), "format": "jpeg"}
    threads = [threading.Thread(target=record.on_capture, args=(7, "edge-aaab", shot, f"t{i}", None)) for i in range(20)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    files = [f["file"] for f in rec["frames"]]
    assert len(files) == 22 and len(set(files)) == 22 and all(os.path.exists(f) for f in files), files
    dirs = [r["dir"] for r in record.RECORDINGS.values()]
    record._discard_all()
    assert not record.RECORDINGS and not any(os.path.exists(d) for d in dirs)
    print("PASS record keys: per profile + tab (no substring collisions, popup name = its key), 20 concurrent frames all kept, cleanup")


def test_shot_paths():
    shots = [texts(run("browser_screenshot", {"tab_id": 3}))[0] for _ in range(2)]
    paths = [re.match(r"Saved (\S+) ", t)[1] for t in shots]
    assert paths[0] != paths[1], paths  # same tab, same second: still two files
    for p in paths:
        assert os.path.dirname(p) == capture.SHOT_DIR and os.path.basename(p).startswith("tab-manager-shot-3-"), p
        assert os.stat(p).st_mode & 0o777 == 0o600 and os.path.getsize(p) > 0, p
        os.remove(p)
    # A given path: never over an existing file without overwrite, never hidden; the server's own default files are exempt
    d = tempfile.mkdtemp(prefix="tm-p2-")
    shot = os.path.join(d, "s.jpg")
    assert texts(run("browser_screenshot", {"tab_id": 3, "path": shot}))[0].startswith(f"Saved {shot} ")
    assert texts(run("browser_screenshot", {"tab_id": 3, "path": shot}))[0] == f"Error: {shot} already exists; pass overwrite=true to replace it"
    assert texts(run("browser_screenshot", {"tab_id": 3, "path": shot, "overwrite": True}))[0].startswith(f"Saved {shot} ")
    os.mkdir(os.path.join(d, ".hidden"))
    out = texts(run("browser_screenshot", {"tab_id": 3, "path": os.path.join(d, ".hidden", "s.jpg")}))[0]
    assert out.startswith("Error: refusing to write") and "hidden" in out, out
    saved = tools.files.BASE_DIR, capture.SHOT_DIR
    tools.files.BASE_DIR = capture.SHOT_DIR = os.path.join(d, ".hidden", "run")
    out = texts(run("browser_screenshot", {"tab_id": 3}))[0]
    tools.files.BASE_DIR, capture.SHOT_DIR = saved
    assert out.startswith(f"Saved {os.path.join(d, '.hidden', 'run')}/tab-manager-shot-3-"), out
    print("PASS default screenshot paths: unguessable, unique per shot, 0600; given paths need overwrite=true and mustn't be hidden; own files exempt")


def test_prune():
    # Default-path files older than a day go: screenshots, default GIFs and frame dirs a crash left; a live recording stays.
    # tools.files prunes the run dir; capture and record register their file prefixes there
    assert tools.files.RUN_FILE_PREFIXES == {capture.SHOT_PREFIX, record.REC_PREFIX}, tools.files.RUN_FILE_PREFIXES
    run("browser_record", {"tab_id": 9, "action": "start", "profile": "edge-aaa"})
    live = record.RECORDINGS[("edge-aaa", 9)]["dir"]
    old_shot, old_gif, new_gif = (os.path.join(capture.SHOT_DIR, n) for n in ("tab-manager-shot-1-1-x.jpg", "tab-manager-rec-1-1-x.gif", "tab-manager-rec-2-2-y.gif"))
    orphan = os.path.join(capture.SHOT_DIR, "tab-manager-rec-3-zz")
    # Frame dirs named for the server that owns them: another live server's (here the test's parent process) stays,
    # one of a server that is gone (a pid past any pid_max) goes
    others, gone = (os.path.join(capture.SHOT_DIR, f"tab-manager-rec-4-p{pid}-zz") for pid in (os.getppid(), 2**22 + 1))
    for dir_ in (orphan, others, gone):
        os.mkdir(dir_)
    for f in (old_shot, old_gif, new_gif, os.path.join(orphan, "0000.jpg")):
        open(f, "wb").close()
    day_ago = time.time() - tools.files.RUN_FILE_TTL_S - 60
    for f in (old_shot, old_gif, orphan, live, others, gone):
        os.utime(f, (day_ago, day_ago))
    run("browser_screenshot", {"tab_id": 3})
    assert not any(os.path.exists(f) for f in (old_shot, old_gif, orphan, gone)), os.listdir(capture.SHOT_DIR)
    assert os.path.exists(new_gif) and os.path.isdir(live) and record.RECORDINGS[("edge-aaa", 9)]["frames"], os.listdir(capture.SHOT_DIR)
    assert os.path.isdir(others) and f"-p{os.getpid()}-" in live, (os.listdir(capture.SHOT_DIR), live)
    os.remove(new_gif)
    os.rmdir(others)
    record._discard_all()
    print("PASS prune: day-old default screenshots, GIFs and orphaned frame dirs deleted; newer files and live recordings kept, "
          "also another live server's")


def test_shot_errors():
    t = texts(run("browser_screenshot", {"tab_id": 405}))
    assert t == ["Screenshot error: the extension sent image data that isn't valid base64"], t
    saved = tools.files.BASE_DIR, capture.SHOT_DIR
    # A dir that can't be created: its parent is a file
    blocker = os.path.join(tempfile.mkdtemp(prefix="tm-p2-"), "file")
    open(blocker, "w").close()
    tools.files.BASE_DIR = capture.SHOT_DIR = os.path.join(blocker, "gone")
    out = run("browser_screenshot", {"tab_id": 3})
    tools.files.BASE_DIR, capture.SHOT_DIR = saved
    assert len(images(out)) == 1 and texts(out)[0].startswith("Error: couldn't create a file for the screenshot in"), texts(out)
    print("PASS screenshot errors come back as text: bad base64, no dir for the default file (image still returned)")


def test_shot_tiles():
    """Tiled full page: one call per tile, stepping by tileHeight; a lost later tile, the tile cap and a bad answer."""
    shot = fake_jpeg((10, 20, 30))
    plan = {}  # tileY -> the extension's answer for that tile (default: a good tile)
    sent = []

    def tile_send(action, payload, timeout=10, profile=None):
        """A page plan["height"] px tall, captured 1000px per tile."""
        sent.append(payload.get("tileY"))
        y = payload.get("tileY", 0)
        if y in plan:
            return plan[y]
        return {"data": shot, "format": "jpeg", "fullPage": True, "truncated": True, "pageHeight": plan["height"], "tileY": y, "tileHeight": 1000}
    ipc.send_extension_command = tile_send
    d = tempfile.mkdtemp(prefix="tm-p2-")
    try:
        # 3500px: tiles at 0, 1000, 2000; the 4th fails. The call still succeeds with the 3 it has, and says what was lost
        plan.update(height=3500)
        plan[3000] = {"error": "No tab with id: 1"}
        out = run("browser_screenshot", {"tab_id": 1, "full_page": True, "tile": True, "path": os.path.join(d, "page.jpg")})
        assert not isinstance(out, tools.Failed) and len(images(out)) == 3 and sent == [None, 1000, 2000, 3000], (texts(out), sent)
        kb = len(base64.b64decode(shot)) // 1024
        assert texts(out) == ["Full page 3500px in 3 tile(s):\n" + "\n".join(
            [f"tile {n}: y {y}-{y + 1000} → {os.path.join(d, f'page_{n}.jpg')} ({kb} KB)" for n, y in ((1, 0), (2, 1000), (3, 2000))]
            + ["tile 4 failed at y=3000: No tab with id: 1"])], texts(out)
        assert sorted(os.listdir(d)) == ["page_1.jpg", "page_2.jpg", "page_3.jpg"], os.listdir(d)  # no file at the given path itself
        # The page ends exactly at a tile edge: no extra call
        plan.clear()
        plan.update(height=2000)
        sent.clear()
        out = run("browser_screenshot", {"tab_id": 1, "full_page": True, "tile": True, "path": os.path.join(d, "even.jpg")})
        assert len(images(out)) == 2 and sent == [None, 1000] and texts(out)[0].startswith("Full page 2000px in 2 tile(s):"), texts(out)
        # A feed: stops at MAX_TILES and says how far it got
        plan.update(height=50_000)
        sent.clear()
        out = run("browser_screenshot", {"tab_id": 1, "full_page": True, "tile": True, "path": os.path.join(d, "feed.jpg")})
        # 10 tiles, written out: a changed cap (each tile is an extension call and an image in the reply) changes this test too
        assert len(images(out)) == 10 and len(sent) == 10, (len(images(out)), sent)
        assert texts(out)[0].endswith("stopped at 10 tiles (10000 of 50000px); use clip/selector for the rest"), texts(out)
        # A later tile answer without the numbers to step by ends the loop; a first one without them fails the call
        plan[1000] = {"data": shot, "format": "jpeg"}
        out = run("browser_screenshot", {"tab_id": 1, "full_page": True, "tile": True, "path": os.path.join(d, "odd.jpg")})
        assert len(images(out)) == 1 and texts(out)[0].endswith("tile 2 failed at y=1000: the answer lacks pageHeight/tileY/tileHeight"), texts(out)
        plan[0] = {"data": shot, "format": "jpeg", "truncated": True}
        out = run("browser_screenshot", {"tab_id": 1, "full_page": True, "tile": True, "path": os.path.join(d, "bad.jpg")})
        assert isinstance(out, tools.Failed) and texts(out)[0].startswith("Screenshot error: the extension's tile answer lacks"), texts(out)
        # A tile that can't be saved (its file exists, no overwrite) fails the call, its error first
        plan.clear()
        plan.update(height=3000)
        open(os.path.join(d, "taken_2.jpg"), "w").close()
        out = run("browser_screenshot", {"tab_id": 1, "full_page": True, "tile": True, "path": os.path.join(d, "taken.jpg")})
        assert isinstance(out, tools.Failed) and len(images(out)) == 2, texts(out)
        assert texts(out)[0].endswith(f"tile 2: y 1000-2000 → Error: {os.path.join(d, 'taken_2.jpg')} already exists; pass overwrite=true to replace it"), texts(out)
        # Default path: the tiles take the reserved name's stem, and the empty placeholder is removed
        plan.update(height=1500)
        out = run("browser_screenshot", {"tab_id": 6, "full_page": True, "tile": True})
        tiles = re.findall(r"→ (\S+_\d\.jpg) ", texts(out)[0])
        assert len(tiles) == 2 and all(os.path.getsize(t) > 0 for t in tiles), texts(out)
        stem = tiles[0][:-len("_1.jpg")]
        assert not os.path.exists(stem + ".jpg") and os.path.basename(stem).startswith("tab-manager-shot-6-"), stem
        for t in tiles:
            os.remove(t)
    finally:
        ipc.send_extension_command = fake_send
        shutil.rmtree(d, ignore_errors=True)
    print("PASS tiled full page: steps by tileHeight, a lost later tile keeps the rest, MAX_TILES cap, bad tile answers, save failure, default-path tiles")


def test_sheets_steps():
    state = {"box": "", "enter_fails": True, "sent": []}

    def sheets_send(action, payload, timeout=10, profile=None):
        """A sheet whose commit Enter fails on the first pass only."""
        state["sent"].append((action, payload.get("action"), payload.get("key")))
        if action == "getTabs":
            return [{"id": 5, "url": "https://docs.google.com/spreadsheets/d/abc/edit#gid=0"}]
        if action == "action":
            if payload.get("selector") == "#t-name-box":
                state["box"] = payload["text"]
            if payload.get("key") == "Enter" and state.get("always_fail"):
                return {"error": "Debugger is not attached to the tab"}
            if payload.get("key") == "Enter" and state["box"] == "editing":
                if state["enter_fails"]:
                    state["enter_fails"] = False
                    return {"error": "Debugger is not attached to the tab"}
                state["landed"] = True
            if payload.get("selector") == "#waffle-rich-text-editor":
                state["box"] = "editing"
            return {"ok": True}
        code = payload.get("code", "")
        if "t-name-box" in code:
            return {"result": "B2" if state["box"] in ("B2", "editing") else state["box"]}
        if "ClipboardEvent" in code:
            return {"result": "hi"}
        if "gviz" in code:
            return {"result": {"B2": '"hi"' if state.get("landed") else ""}}
        return {"result": None}
    ipc.send_extension_command = sheets_send
    sheets.SAVE_WAIT_S = 0
    summary, report = texts(run("browser_sheets_write", {"tab_id": 5, "cells": {"B2": "hi"}}))
    assert summary == "1/1 cells landed" and json.loads(report)["ok"], (summary, report)
    assert sum(1 for a in state["sent"] if a[2] == "Enter") == 4, state["sent"]  # failed commit, then the retry pass
    state.update(box="", landed=False, always_fail=True)
    out = run("browser_sheets_write", {"tab_id": 5, "cells": {"B2": "hi"}})
    summary, report = texts(out)
    cell = json.loads(report)["cells"]["B2"]
    assert isinstance(out, tools.Failed) and summary.startswith("Error: 0/1 cells landed"), summary
    assert not cell["landed"] and cell["failed"].startswith("Enter in the name box failed: Error: Debugger"), cell
    assert "a step failed for ['B2']: Enter in the name box failed" in summary, summary
    # In a batch, a write where no cell landed is a failed step (the flag, not the text)
    out = run("browser_batch", {"actions": [{"tool": "browser_sheets_write", "args": {"tab_id": 5, "cells": {"B2": "hi"}}},
                                            {"tool": "browser_debug", "args": {"tab_id": 1}}]})
    assert isinstance(out, tools.Failed) and "[0] browser_sheets_write FAILED" in texts(out) and "[1] browser_debug" not in texts(out), texts(out)
    ipc.send_extension_command = fake_send
    print("PASS sheets: a failed step stops the cell with its error (reported as failed) and the cell is retried once")


def test_debug_output():
    t = texts(run("browser_read_console", {"tab_id": 1}))[0]
    assert t.splitlines()[0] == "2 of 3 console messages", t
    assert "error   boom  (https://t/app.js:10)" in t and "[exception] TypeError: x" in t, t
    t = texts(run("browser_read_network", {"tab_id": 1, "only_failed": True}))[0]
    assert "Note: Capture started just now" in t and "r1  GET    500" in t and "2.0KB" in t and "120ms" in t, t
    t = texts(run("browser_read_network", {"tab_id": 1, "request_id": "r1"}))[0]
    assert t.startswith("500 application/json https://t/api (13 chars)") and t.endswith('{"err":"bad"}'), t
    # out_path writes one response body: without request_id it is an error, never a success that wrote nothing
    n, p = len(CALLS), os.path.join(tempfile.mkdtemp(prefix="tm-p2-"), "net.json")
    out = run("browser_read_network", {"tab_id": 1, "out_path": p})
    assert isinstance(out, tools.Failed) and texts(out)[0].startswith("Error: out_path needs request_id"), texts(out)
    assert len(CALLS) == n and not os.path.exists(p), CALLS[n:]
    # A path the policy refuses is refused before the extension is asked for the (up to 60 MB) body
    for bad in ("net.json", os.path.join(os.path.dirname(p), "no-such-dir", "net.json")):
        out = run("browser_read_network", {"tab_id": 1, "request_id": "r1", "out_path": bad})
        assert isinstance(out, tools.Failed) and texts(out)[0].startswith("Error: out_path must be an absolute path"), (bad, texts(out))
    assert len(CALLS) == n, CALLS[n:]
    assert texts(run("browser_debug", {"tab_id": 13, "action": "start"}))[0].startswith("Error: Console/network capture needs the debugger")
    assert json.loads(texts(run("browser_debug", {"tab_id": 1, "action": "start", "reload": True}))[0]) == {"capturing": True, "started": True}
    sent = [c for c in CALLS if c[0] == "debugCapture"][-1][1]
    assert sent == {"tabId": 1, "mode": "start", "reload": True, "durationMs": 0}, sent
    print("PASS debug tools: console/network formatting, body view, out_path without request_id refused, blocked-tab error, start payload")


def test_run_script_raw():
    answer = [None]
    sent = []
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: (sent.append((action, payload, timeout)), answer[0])[1]

    def raw(value):
        """run_script raw=true's content for the extension answering `value`."""
        answer[0] = value
        return run("browser_run_script", {"tab_id": 1, "code": "x", "raw": True, "profile": "p"})
    rows = '[{"a":1,"b":"x\\ny"}]'
    assert texts(raw({"result": rows, "type": "string", "woke": "tab was frozen"})) == [rows]  # verbatim, no envelope, no woke
    assert texts(raw({"result": {"k": [1, 2], "s": "é"}, "type": "object"})) == ['{"k":[1,2],"s":"é"}']
    assert texts(raw({"result": [1, None], "type": "object"})) == ["[1,null]"]
    assert texts(raw({"result": 42, "type": "number"})) == ["42"] and texts(raw({"result": False, "type": "boolean"})) == ["false"]
    assert texts(raw({"result": None, "type": "object"})) == ["null"]
    assert texts(raw({"type": "undefined"})) == [""]
    assert texts(raw({"result": "NaN", "type": "number", "unserializable": True})) == ["NaN"]
    # A cut string comes as its JSON text cut short: printed decoded, plus a note how to get all of it
    out = texts(raw({"result": '"line 1\\nline 2 caf\\u00', "truncated": True, "length": 81234, "type": "string"}))
    assert out == ["line 1\nline 2 caf", "[truncated: 23 of 81234 chars; rerun with out_path=/abs/file for all of it]"], out
    out = texts(raw({"result": '{"rows":[1,2', "truncated": True, "length": 90000, "type": "object"}))
    assert out == ['{"rows":[1,2', "[truncated: 12 of 90000 chars; rerun with out_path=/abs/file for all of it]"], out
    # Default output: the envelope, unchanged, with a hint once it was cut
    answer[0] = {"result": "abc", "truncated": True, "length": 99, "type": "string"}
    assert json.loads(texts(run("browser_run_script", {"tab_id": 1, "code": "x", "profile": "p"}))[0])["hint"] == "rerun with out_path=/abs/file"
    answer[0] = {"result": 1, "type": "number"}
    assert json.loads(texts(run("browser_run_script", {"tab_id": 1, "code": "x", "profile": "p"}))[0]) == {"result": 1, "type": "number"}
    assert sent[-1][1]["timeoutMs"] == script.SCRIPT_TIMEOUT_MS == 20000 and sent[-1][2] > 20, sent[-1]
    # raw has no effect with out_path: the one-line summary stays
    path = os.path.join(tempfile.mkdtemp(prefix="tm-p2-"), "r.txt")
    answer[0] = {"result": "hello", "type": "string"}
    assert json.loads(texts(run("browser_run_script", {"tab_id": 1, "code": "x", "raw": True, "out_path": path, "profile": "p"}))[0])["path"] == path
    # A non-dict answer is an error, not passed on as the result
    for odd in ("oops", [1], None):
        out = raw(odd)
        assert isinstance(out, tools.Failed) and texts(out)[0].startswith("Error: unexpected result"), (odd, texts(out))
    # info=true: the allowlist and recent runs, no tab_id/code needed; neither given otherwise is an error
    answer[0] = {"allowlist": ["*"], "recent": [{"url": "https://t/", "ok": True}]}
    out = run("browser_run_script", {"info": True, "profile": "p"})
    assert json.loads(texts(out)[0]) == answer[0] and sent[-1][0] == "getScriptInfo", (texts(out), sent[-1])
    assert texts(run("browser_run_script", {"profile": "p"}))[0].startswith("Error: tab_id (integer) and code")
    assert "required" not in tools.REGISTRY["browser_run_script"].tool.input_schema
    assert tools.REGISTRY["browser_script_info"].hidden and not isinstance(run("browser_script_info", {"profile": "p"}), tools.Failed)
    ipc.send_extension_command = fake_send
    print("PASS run_script raw: string verbatim, object/array compact, literals, undefined empty, NaN text, cut + note; envelope hint; non-dict error; info")


def test_action_observe():
    CALLS.clear()
    out = run("browser_action", {"tab_id": 1, "action": "click", "selector": "#go", "profile": "p", "expect_text": "Saved",
                                 "timeout_ms": 5000, "paint": False, "wait": 1000})
    assert [c[0] for c in CALLS] == ["action"] and not images(out), CALLS  # no screenshot unless asked
    sent = CALLS[-1][1]
    assert sent == {"action": "click", "selector": "#go", "wait": 1000, "allowFocus": False, "timeoutMs": 5000, "paint": False, "report": True,
                    "expectGone": False, "waitUntil": "load", "expectText": "Saved", "tabId": 1}, sent
    run("browser_action", {"tab_id": 1, "action": "navigate", "url": "https://t/b", "profile": "p", "wait_until": "none", "report": False,
                           "expect_selector": "#x", "expect_url": "/b", "expect_gone": True})
    sent = CALLS[-1][1]
    assert {k: sent[k] for k in ("waitUntil", "report", "expectSelector", "expectUrl", "expectGone", "timeoutMs")} == \
        {"waitUntil": "none", "report": False, "expectSelector": "#x", "expectUrl": "/b", "expectGone": True, "timeoutMs": 15000}, sent
    assert not {"wait_until", "timeout_ms", "expect_text", "expect_selector", "expect_url", "expect_gone", "screenshot", "allow_focus"} & set(sent), sent
    out = run("browser_action", {"tab_id": 1, "action": "click", "selector": "#go", "profile": "p", "screenshot": True})
    assert [c[0] for c in CALLS[-2:]] == ["action", "screenshot"] and len(images(out)) == 1, CALLS[-2:]

    # IPC budget: the action's own time plus the load/expect budget and the settle wait
    budgets = []
    ipc.send_extension_command = lambda a, p, timeout=10, profile=None: (budgets.append(timeout), {"ok": True})[1]
    run("browser_action", {"tab_id": 1, "action": "click", "x": 1, "y": 1, "profile": "p", "timeout_ms": 60000, "wait": 30000})
    assert budgets == [30 + 60 + 30], budgets

    # An expectation that wasn't met: isError, the extension's error first, then changed/expect/url/title as JSON
    ipc.send_extension_command = lambda a, p, timeout=10, profile=None: {
        "error": 'click done, but expect_text "Saved" did not appear within 15000ms. The click was sent; don\'t repeat it blindly.',
        "changed": {"nothing": True}, "expect": {"met": False, "last": {"text": False}}, "url": "https://t/", "title": "T"}
    out = run("browser_action", {"tab_id": 1, "action": "click", "selector": "#go", "profile": "p", "expect_text": "Saved", "screenshot": True})
    assert isinstance(out, tools.Failed) and texts(out)[0].startswith('Error: click done, but expect_text "Saved" did not appear'), texts(out)
    assert json.loads(texts(out)[1]) == {"changed": {"nothing": True}, "expect": {"met": False, "last": {"text": False}}, "url": "https://t/", "title": "T"}
    assert not images(out)
    ipc.send_extension_command = fake_send
    print("PASS browser_action: settle/expect/report args as camelCase payload (defaults filled), budget, screenshot only on request, expect failure isError with changed")


test_batch()
test_action_observe()
test_run_script_raw()
test_record()
test_record_keys()
test_shot_paths()
test_prune()
test_shot_errors()
test_shot_tiles()
test_sheets_steps()
test_debug_output()
