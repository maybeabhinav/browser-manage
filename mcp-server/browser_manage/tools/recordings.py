"""Live tab recordings (browser_record): their frames on disk and state, shared by every call under one lock."""

# Frames come from screenshots (explicit ones and the auto-screenshot after browser_action), not a continuous
# screencast: hidden tabs never produce frames, and focus-stealing to get them is off-limits. Every tool call runs on
# its own pool thread, so all access to the map goes through the lock
import base64
import os
import sys
import threading
from dataclasses import dataclass, field, replace
from typing import Any

from browser_manage.core import profiles
from browser_manage.core.reply import ExtensionPort
from browser_manage.files.store import RunDirFiles
from browser_manage.gen.contract_types import ScreenshotReply

MAX_FRAMES = 300
# (profile key, tab_id): the registry key the profile argument names ('work' and 'edge-54f24d93' are one recording)
Key = tuple[str, int]


@dataclass(frozen=True)
class Frame:
    """One recorded frame: its image file, caption, click point (CSS px), the shot's dpr, whether it was full page."""

    file: str
    label: str
    at: Any
    dpr: Any
    full: bool


@dataclass
class Recording:
    """A tab's recording: whether it takes frames, when it started, its frame dir and frames, whether it hit the cap."""

    active: bool
    started: float
    dir: str
    frames: list[Frame] = field(default_factory=list)
    capped: bool = False


def record_key(ext: ExtensionPort, profile: str | None, tab_id: int) -> Key:
    """A recording's key: the registry key of the one connected profile `profile` names, else the argument itself."""
    entries = profiles.match(profile, ext.profiles()) if profile else []
    return (profiles.key(entries[0]) if len(entries) == 1 else (profile or "").strip().lower(), tab_id)


class Recordings:
    """Every live recording by key; frames are written into the recording's dir as screenshots arrive."""

    def __init__(self) -> None:
        """No recordings."""
        self._recs: dict[Key, Recording] = {}
        self._lock = threading.Lock()

    def records_tab(self, tab_id: int) -> bool:
        """Whether any profile's recording of tab_id exists (a screenshot of another tab needs no key lookup)."""
        with self._lock:
            return any(k[1] == tab_id for k in self._recs)

    def start(self, key: Key, rec: Recording) -> Recording | None:
        """Begin a recording under key; the one it replaced (another start of the tab ran meanwhile), for its folder."""
        with self._lock:
            replaced = self._recs.get(key)
            self._recs[key] = rec
        return replaced

    def frame_count(self, key: Key) -> int:
        """How many frames the recording under key has (0 when there is none)."""
        with self._lock:
            rec = self._recs.get(key)
            return len(rec.frames) if rec else 0

    def add_frame(self, key: Key, shot: ScreenshotReply, label: str, at: Any, files: RunDirFiles) -> None:
        """Append a screenshot to the active recording under key as its next frame (none: nothing happens)."""
        with self._lock:
            rec = self._recs.get(key)
            if not rec or not rec.active:
                return
            if len(rec.frames) >= MAX_FRAMES:
                rec.capped = True
                return
            ext = "png" if shot.get("format") == "png" else "jpg"
            path = os.path.join(rec.dir, f"{len(rec.frames):04d}.{ext}")
            # Under the lock: two screenshots at once would otherwise take the same frame number
            if (err := files.write(path, base64.b64decode(shot.get("data", "")), own=True)):
                print(f"browser_record: frame dropped: {err}", file=sys.stderr)
                return
            rec.frames.append(Frame(path, label or "screenshot", at, shot.get("dpr"), bool(shot.get("fullPage"))))

    def lookup(self, key: Key, tab_id: int, any_profile: bool, stop: bool = False) -> Recording | str | None:
        """A snapshot of the recording for a call (without a profile: the tab's only one); stop pauses it first."""
        with self._lock:
            same_tab = [k for k in self._recs if k[1] == tab_id]
            if any_profile and len(same_tab) > 1:
                return f"Error: tab {tab_id} is recorded in several profiles {[k[0] for k in same_tab]}; pass profile"
            rec = self._recs.get(same_tab[0] if any_profile and same_tab else key)
            if rec and stop:
                rec.active = False
            # A snapshot: frames may keep arriving on other threads while this call reports or exports
            return replace(rec, frames=list(rec.frames)) if rec else None

    def discard(self, key: Key, files: RunDirFiles) -> None:
        """Forget a recording and delete its frame files."""
        with self._lock:
            rec = self._recs.pop(key, None)
        if rec:
            files.release(rec.dir)

    def discard_all(self, files: RunDirFiles) -> None:
        """Delete every recording's frame files (also at exit: frames never outlive the server)."""
        with self._lock:
            keys = list(self._recs)
        for key in keys:
            self.discard(key, files)
