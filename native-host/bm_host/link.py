"""ExtensionLink: the browser's end of the host, native-messaging frames on stdin and stdout."""

from __future__ import annotations

import contextlib
import os
import re
import sys
from collections.abc import Iterator
from typing import Any, BinaryIO

from bm_shared import wire
from bm_shared.contract import MAX_FROM_EXTENSION_BYTES, MAX_TO_EXTENSION_BYTES

from .log import Log

# One read from the extension takes at most this much
READ_BYTES = 1 << 20
# The id an undecodable reply starts with (the extension sends {id, result} in that order): its client is answered with
# an error at once instead of waiting out its whole budget (and then hearing that the tab is busy)
REPLY_ID = re.compile(rb'\{\s*"id"\s*:\s*"([A-Za-z0-9_-]{1,64})"')
UNRELAYED = "reply could not be relayed: {}"


class ExtensionLink:
    """Frames from the extension (reassembled from reads of any size) and to it (refused past the browser's cap)."""

    def __init__(self, infd: int, out: BinaryIO, log: Log, limit_in: int = MAX_FROM_EXTENSION_BYTES,
                 limit_out: int = MAX_TO_EXTENSION_BYTES) -> None:
        """Read frames from infd (made non-blocking by the caller) and write them to out."""
        self.infd, self.out, self.log = infd, out, log
        self.limit_out = limit_out
        self._frames = wire.FrameReader(limit_in)

    def fileno(self) -> int:
        """The fd the event loop watches."""
        return self.infd

    def read(self) -> None:
        """Pull whatever bytes stdin has into the frame buffer; exit 0 on EOF (the browser closed the port)."""
        try:
            chunk = os.read(self.infd, READ_BYTES)
        except BlockingIOError:
            return
        if chunk == b"":
            # b'' on a non-blocking fd is EOF: the extension's port closed, don't linger as an orphan
            self.log.line("Extension port closed (EOF), exiting")
            sys.exit(0)
        self.feed(chunk)

    def feed(self, data: bytes) -> None:
        """Bytes as they came from the extension."""
        self._frames.feed(data)

    def messages(self) -> Iterator[dict[str, Any]]:
        """Every complete message buffered so far, in order (H1); an undecodable one is logged and skipped (H3)."""
        while True:
            try:
                body = self._frames.next()
            except wire.FrameTooLong as e:
                # A new host starts on the extension's reconnect; this stream can't be resynchronized (H2)
                self.log.line(f"{e}: the stream is corrupt, exiting")
                sys.exit(1)
            if body is None:
                return
            try:
                message = wire.loads(body)
            except (ValueError, RecursionError):
                # RecursionError: JSON nested past the interpreter's limit (~1000 levels: a deep run_script value)
                message = None
            if not isinstance(message, dict):
                # Skipped, not the end of the drain: the frames behind it still go to their clients
                self.log.line(f"Dropped undecodable message ({len(body)} bytes)")
                rid = REPLY_ID.match(body)
                if rid:
                    why = UNRELAYED.format(f"the host couldn't decode the extension's answer ({len(body)} bytes)")
                    yield {"id": rid.group(1).decode(), "result": {"error": why, "retryable": False}}
                continue
            # What arrived, not what it holds: replies carry page text, scripts' results and screenshots
            self.log.message("Received", message.get("action") or "reply", message.get("id"), len(body))
            yield message

    def buffered(self) -> int:
        """Bytes read from the extension that are not yet a whole message."""
        return len(self._frames)

    def send(self, message: dict[str, Any]) -> bool:
        """Write one message to the extension; False (nothing sent) past limit_out bytes (H4); exit 0 on EPIPE (H5)."""
        body = wire.dumps(message)
        if len(body) > self.limit_out:
            # The browser would close the port on it, cutting off every client of the profile
            return False
        try:
            self.out.write(wire.encode_frame(body))
            self.out.flush()
        except BrokenPipeError:
            self.log.line("Extension port broken (EPIPE), exiting")
            # Not os._exit: the exit hook still removes the socket and the registry entry
            self.discard_output()
            sys.exit(0)
        return True

    def discard_output(self) -> None:
        """Point out's fd at /dev/null: the bytes still buffered would fail again in the exit flush, and exit 120."""
        try:
            fd = self.out.fileno()
        except (AttributeError, OSError, ValueError):
            # Not a file (a test's buffer): nothing is flushed to a pipe at exit
            return
        with contextlib.suppress(OSError):
            devnull = os.open(os.devnull, os.O_WRONLY)
            try:
                os.dup2(devnull, fd)
            finally:
                os.close(devnull)
