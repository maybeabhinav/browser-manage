"""Log: the hosts' shared log file, one line per event, moved aside past its size cap."""

# Python 3.9-safe, like all of bm_host: the browser starts the host under the macOS system Python
from __future__ import annotations

import contextlib
import os
import time
from collections.abc import Callable
from typing import cast

# A log past this size is moved to <log>.1, replacing the older one (it gets a line per extension message, and a host
# can run for weeks)
LOG_MAX_BYTES = 5 << 20
# What a logged id or action may show: they come from clients and the extension, and a log line never carries their data
SHOWN_MAX_CHARS = 80


def shown(value: object) -> str:
    """repr(value), cut to SHOWN_MAX_CHARS: an id as a log line shows it."""
    text = repr(value)
    return text if len(text) <= SHOWN_MAX_CHARS else text[:SHOWN_MAX_CHARS] + "..."


def shown_name(value: object) -> str:
    """An action name as a log line shows it: a short printable string as is, anything else as shown() gives it."""
    # Printable only: a newline or another control character in a name could forge a log line of its own
    ok = isinstance(value, str) and len(value) <= SHOWN_MAX_CHARS and value.isprintable()
    return cast(str, value) if ok else shown(value)


class Log:
    """Lines appended to one file every profile's host shares; a log that can't be written never stops a host."""

    def __init__(self, path: str, max_bytes: int = LOG_MAX_BYTES, stamp: Callable[[], str] | None = None) -> None:
        """Log to path; stamp gives each line's time (default: the local HH:MM:SS)."""
        self.path = path
        self.max_bytes = max_bytes
        self._stamp = stamp or (lambda: time.strftime("%H:%M:%S"))

    def line(self, msg: str) -> None:
        """Append one line; past max_bytes the file is moved to <path>.1."""
        with contextlib.suppress(OSError), open(self.path, "ab") as f:
            f.write(f"{self._stamp()} {msg}\n".encode("utf-8", "replace"))
            # Every profile's host appends here: only the file this line went to is moved (another host may just have
            # moved it)
            if f.tell() > self.max_bytes and os.stat(self.path).st_ino == os.fstat(f.fileno()).st_ino:
                os.replace(self.path, self.path + ".1")

    def message(self, verb: str, action: object, mid: object, size: int) -> None:
        """One line about a message: what it was, its id and its size, never what it carries (PV3, H12)."""
        self.line(f"{verb} {shown_name(action)} id={shown(mid)} ({size} bytes)")

    def tighten(self) -> None:
        """Keep the log private (0600): one written before the host's umask was set may not be."""
        with contextlib.suppress(OSError):
            os.chmod(self.path, 0o600)
