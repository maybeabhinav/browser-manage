"""ClientHub: the MCP servers connected to the socket, each with its request buffer and its reply outbox."""

from __future__ import annotations

import contextlib
import selectors
import socket
import time
from collections.abc import Callable
from typing import Any

from bm_shared import wire
from bm_shared.contract import CLIENT_LINE_MAX_BYTES

from .log import Log

# One read from a client takes at most this much
RECV_BYTES = 1 << 16
# After a failed accept (out of file descriptors) the connection stays queued and the listener readable: pause this long
# so the loop doesn't spin on it
ACCEPT_PAUSE_S = 0.1
# What the selector's key data says a registered socket is
CLIENT = "client"


class ClientHub:
    """Socket clients: requests come in as lines (one JSON object each), replies go out as fast as each client reads."""

    def __init__(self, sel: selectors.BaseSelector, log: Log,
                 on_request: Callable[[socket.socket, dict[str, Any]], None], on_drop: Callable[[socket.socket], None],
                 pause: Callable[[float], None] = time.sleep) -> None:
        """Register clients on sel; on_request gets each request object, on_drop each client that went away."""
        self.sel, self.log = sel, log
        self.on_request, self.on_drop = on_request, on_drop
        self._pause = pause
        # A request line can't grow past this without its newline (H6; anything over the 1 MiB cap is refused anyway)
        self.limit = CLIENT_LINE_MAX_BYTES
        # Per client: the request line still arriving
        self._lines: dict[socket.socket, wire.LineReader] = {}
        # Per client: reply bytes its socket hasn't taken yet; they go out as it drains, never blocking the loop (H8)
        self._outbox: dict[socket.socket, bytearray] = {}

    def __contains__(self, conn: object) -> bool:
        """Whether conn is a connected client."""
        return conn in self._lines

    def __len__(self) -> int:
        """Connected clients."""
        return len(self._lines)

    def accept(self, listener: socket.socket) -> None:
        """Accept a waiting client; a failed accept (e.g. out of file descriptors) is logged, never fatal."""
        try:
            conn, _ = listener.accept()
        except BlockingIOError:
            return
        except OSError as e:
            self.log.line(f"Accept failed: {e}")
            self._pause(ACCEPT_PAUSE_S)
            return
        try:
            conn.setblocking(False)
            self.sel.register(conn, selectors.EVENT_READ, CLIENT)
        except OSError as e:
            self.log.line(f"Couldn't watch a new client: {e}")
            conn.close()
            return
        self._lines[conn] = wire.LineReader(self.limit)

    def drop(self, conn: socket.socket) -> None:
        """Forget a client and any replies still owed to it."""
        with contextlib.suppress(KeyError, ValueError):
            self.sel.unregister(conn)
        conn.close()
        known = self._lines.pop(conn, None) is not None
        self._outbox.pop(conn, None)
        if known:
            self.on_drop(conn)

    def readable(self, conn: socket.socket) -> None:
        """Read what the client sent and hand on each complete request line."""
        try:
            chunk = conn.recv(RECV_BYTES)
        except BlockingIOError:
            return
        except OSError:
            chunk = b""
        if not chunk:
            self.drop(conn)
            return
        try:
            lines = self._lines[conn].feed(chunk)
        except wire.LineTooLong:
            self.log.line(f"Dropped a client whose request passed {self.limit} bytes without a newline")
            self.drop(conn)
            return
        for line in lines:
            # A reply to an earlier line may have dropped the client meanwhile
            if conn not in self._lines:
                return
            self.request(conn, line)

    def request(self, conn: socket.socket, line: bytes) -> None:
        """One request line: an object goes on to on_request; anything else gets an error, and the client stays (H7)."""
        try:
            req = wire.loads(line)
        except (ValueError, RecursionError):
            # RecursionError: nested past the interpreter's limit, which no request needs
            self.reply(conn, None, {"error": "bad request: not JSON"})
            return
        if not isinstance(req, dict):
            self.reply(conn, None, {"error": "bad request: not a JSON object"})
            return
        self.on_request(conn, req)

    def reply(self, conn: socket.socket, client_id: object, result: object) -> None:
        """Queue one reply line and send as much as the client's socket takes right now."""
        if conn not in self._lines:
            return
        self._outbox.setdefault(conn, bytearray()).extend(wire.reply_line(client_id, result))
        self.writable(conn)

    def writable(self, conn: socket.socket) -> None:
        """Send queued reply bytes without blocking; watch for room while some are left; drop a broken client."""
        if conn not in self._lines:
            return
        out = self._outbox.get(conn, bytearray())
        try:
            while out:
                sent = conn.send(out)
                del out[:sent]
        except BlockingIOError:
            pass
        except OSError:
            self.drop(conn)
            return
        events = selectors.EVENT_READ | (selectors.EVENT_WRITE if out else 0)
        if self.sel.get_key(conn).events != events:
            self.sel.modify(conn, events, CLIENT)

    def close(self) -> None:
        """Drop every client."""
        for conn in list(self._lines):
            self.drop(conn)
