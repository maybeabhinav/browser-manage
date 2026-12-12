# GENERATED copy of mcp-server/browser_manage/shared/wire.py by scripts/gen/contract.mjs: do not edit; edit the original and regenerate.
"""The wire's two framings, shared by the server and the native host: native-messaging frames and socket lines."""

# Python 3.9-safe and stdlib only: copied to native-host/bm_shared/ like runtime.py. The framing is BASE's, unchanged
# (decision D2): socket `{id, action, payload}\n` -> `{id, result}\n`, one request per connection; native messages
# `{id, action, payload}` -> `{id, result}`, a failure being a top-level `error` key in the result
from __future__ import annotations

import json
import struct
from typing import Any

from .contract import CLIENT_LINE_MAX_BYTES, MAX_FROM_EXTENSION_BYTES, WIRE_PROTOCOL

# What identify carries beside version (D2) and the host writes into the registry entry: contract rules.wireProtocol,
# bumped only by a change both ends must agree on
PROTOCOL = WIRE_PROTOCOL
# A native message: its length as 4 bytes in native byte order, then that many bytes of UTF-8 JSON
_HEADER = struct.Struct("=I")
HEADER_BYTES = _HEADER.size


def dumps(value: Any) -> bytes:
    """value as the wire carries it (json.dumps defaults, UTF-8): the size limits count these bytes."""
    return json.dumps(value).encode("utf-8")


def loads(data: bytes) -> Any:
    """A JSON value from wire bytes; ValueError when they are not JSON (or not UTF-8)."""
    return json.loads(data.decode("utf-8"))


def encode_frame(body: bytes) -> bytes:
    """One native message: the length header, then body."""
    return _HEADER.pack(len(body)) + body


def encode_line(value: Any) -> bytes:
    """One socket line: value's JSON and a newline (JSON text never holds a raw newline)."""
    return dumps(value) + b"\n"


def request_line(rid: object, action: object, payload: object) -> bytes:
    """A request as a client sends it to the host."""
    return encode_line({"id": rid, "action": action, "payload": payload})


def reply_line(rid: object, result: object) -> bytes:
    """A reply as the host sends it back to its client."""
    return encode_line({"id": rid, "result": result})


class FrameTooLong(ValueError):
    """A frame header announcing more bytes than one native message can carry: the stream is corrupt."""

    def __init__(self, length: int, limit: int) -> None:
        """Note the announced length and the limit it passed."""
        super().__init__(f"Frame length {length} is past {limit}")
        self.length, self.limit = length, limit


class FrameReader:
    """Native-messaging frames out of a byte stream that arrives in pieces of any size."""

    def __init__(self, limit: int = MAX_FROM_EXTENSION_BYTES) -> None:
        """Start empty; a frame longer than limit is refused."""
        # Bytes read but not yet a complete frame: a big message (a screenshot) arrives across many reads, and dropping
        # a partial one would desync the whole stream
        self._buf = bytearray()
        self.limit = limit

    def feed(self, data: bytes) -> None:
        """Add bytes as they were read."""
        self._buf.extend(data)

    def next(self) -> bytes | None:
        """The next complete frame's body, or None until all of it has arrived; FrameTooLong for a corrupt length."""
        if len(self._buf) < HEADER_BYTES:
            return None
        (length,) = _HEADER.unpack_from(self._buf)
        if length > self.limit:
            # Waiting for that many bytes would stall every reply behind it
            raise FrameTooLong(length, self.limit)
        end = HEADER_BYTES + length
        if len(self._buf) < end:
            return None
        body = bytes(self._buf[HEADER_BYTES:end])
        del self._buf[:end]
        return body

    def __len__(self) -> int:
        """Bytes buffered (a partial frame)."""
        return len(self._buf)


class LineTooLong(ValueError):
    """More bytes than one request line may have arrived without a newline."""


class LineReader:
    """Newline-terminated lines out of a byte stream; the newline is looked for only in each new chunk."""

    def __init__(self, limit: int = CLIENT_LINE_MAX_BYTES) -> None:
        """Start empty; an unterminated line past limit bytes is refused."""
        self._buf = bytearray()
        self.limit = limit

    def feed(self, chunk: bytes) -> list[bytes]:
        """The lines chunk completes (without newlines); LineTooLong when the unterminated rest passes the limit."""
        start = len(self._buf)
        self._buf.extend(chunk)
        lines = []
        # Only the new chunk can hold a newline the buffer didn't have: rescanning it all is quadratic on big lines
        if b"\n" in chunk:
            at, nl = 0, self._buf.find(b"\n", start)
            while nl != -1:
                lines.append(bytes(self._buf[at:nl]))
                at, nl = nl + 1, self._buf.find(b"\n", nl + 1)
            del self._buf[:at]
        if len(self._buf) > self.limit:
            raise LineTooLong(f"a request passed {self.limit} bytes without a newline")
        return lines

    def __len__(self) -> int:
        """Bytes of the unterminated line so far."""
        return len(self._buf)
