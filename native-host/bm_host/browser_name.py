"""BrowserName: the name the browser gives this host's profile, looked up beside the event loop."""

from __future__ import annotations

import contextlib
import os
import threading
from collections.abc import Callable

from .profile_dir import LocalState, find_profile

# A Firefox-family browser is called after itself: its profiles' storage isn't read
GECKO_NAMES = {"mullvad": "Mullvad", "firefox": "Firefox", "tor": "Tor"}
# After a search that found nothing the next waits twice as many look() calls (heartbeats) as the last, up to this
MAX_WAIT = 64

# (browser, profile id), as the host's identity
Identity = tuple[str, str]


class BrowserName:
    """The profile's folder (found once) and name (read again when Local State changes); no caller waits (H13)."""

    def __init__(self, ext_id: str | None = None, user_data_dirs: Callable[[str], list[str]] = lambda _: []) -> None:
        """Look for ext_id's storage under user_data_dirs(browser); without an id nothing is read."""
        self.ext_id, self.user_data_dirs = ext_id, user_data_dirs
        self.identity: Identity | None = None
        self.name: str | None = None
        # The profile's folder: tells the same profile under a new id (the extension re-added), never a name itself
        self.folder: str | None = None
        # The thread's own: what it found, and Local State as it last read it
        self._place: tuple[str, str] | None = None
        self._state = LocalState()
        self._thread: threading.Thread | None = None
        self._found: tuple[Identity, tuple[str, str] | None, str | None] | None = None
        self._skip, self._wait = 0, 1
        # The thread writes a byte when it is done, so the event loop wakes for the result
        self._done, self._signal = os.pipe()
        os.set_blocking(self._done, False)

    def fileno(self) -> int:
        """The fd that is readable once a lookup finished."""
        return self._done

    def look(self, identity: Identity) -> None:
        """Start a lookup for identity unless one runs, or the last ones found nothing and it isn't time again."""
        if identity != self.identity:
            self.identity, self.folder, self._place = identity, None, None
            self.name = GECKO_NAMES.get(identity[0])
            self._skip, self._wait = 0, 1
        if self.ext_id is None or self._thread is not None:
            return
        if self._skip > 0:
            self._skip -= 1
            return
        # A daemon: the host exits without waiting for a slow disk
        self._thread = threading.Thread(target=self._run, args=(identity, self._place), daemon=True)
        self._thread.start()

    def recall(self, name: str | None, folder: str | None) -> None:
        """What an earlier host found for this identity: it holds until a lookup says otherwise."""
        self.name, self.folder = name or self.name, folder

    def _run(self, identity: Identity, place: tuple[str, str] | None) -> None:
        """The thread: find the profile's folder unless known, then its name."""
        name = None
        try:
            place = place or find_profile(self.user_data_dirs(identity[0]), identity[1], self.ext_id, self._state)
            name = self._state.names(place[0]).get(place[1]) if place else None
        except (OSError, ValueError):
            # e.g. a malformed $BROWSER_MANAGE_USER_DATA_DIRS: no name
            place = None
        finally:
            self._found = (identity, place, name)
            os.write(self._signal, b"x")

    def take(self) -> bool:
        """Take a finished lookup's result; whether the name or the folder changed."""
        with contextlib.suppress(BlockingIOError):
            os.read(self._done, 1)
        found, self._found, self._thread = self._found, None, None
        if found is None or self.identity is None:
            return False
        identity, place, name = found
        if identity != self.identity:
            # The extension identified as another profile meanwhile
            self.look(self.identity)
            return False
        if place is None:
            self._skip, self._wait = self._wait - 1, min(self._wait * 2, MAX_WAIT)
            return False
        self._place = place
        before = (self.name, self.folder)
        # Local State unreadable for a moment: the name it gave before stays
        self.name, self.folder = name or self.name, os.path.join(*place)
        return before != (self.name, self.folder)
