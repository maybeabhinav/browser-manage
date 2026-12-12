"""One request over a host's Unix socket: connect, send a line, read the reply line, within one deadline."""

# Only transport/ opens sockets (spec §1.5); time comes from an injected Clock, so tests drive deadlines on a FakeClock
import socket
from collections.abc import Callable
from typing import Protocol

from browser_manage.shared.contract import REPLY_IDLE_S, REPLY_TRANSFER_S

TIMEOUT_ERROR = "timeout waiting for extension"
# One recv takes at most this much
RECV_BYTES = 1 << 20
# A socket timeout is never set to 0 (that would make it non-blocking)
MIN_TIMEOUT_S = 0.001


class Clock(Protocol):
    """Monotonic and wall-clock seconds and a sleep (core/clock.py's Clock, which the server injects; tests a fake)."""

    def monotonic(self) -> float:
        """Monotonic seconds."""
        ...

    def time(self) -> float:
        """Wall-clock seconds."""
        ...

    def sleep(self, seconds: float) -> None:
        """Wait (a FakeClock only moves)."""
        ...


class Conn(Protocol):
    """What request() needs of a connected socket (socket.socket, or a test's fake)."""

    def settimeout(self, value: float | None) -> None:
        """Timeout of the next blocking call."""
        ...

    def sendall(self, data: bytes) -> None:
        """Send all of data."""
        ...

    def recv(self, bufsize: int) -> bytes:
        """Up to bufsize bytes; b'' at EOF."""
        ...

    def close(self) -> None:
        """Close the connection."""
        ...


# connect(path, timeout) -> a connected Conn; OSError (FileNotFoundError, ConnectionRefusedError, TimeoutError) if not
Connect = Callable[[str, float], Conn]


class HostClosed(ConnectionError):
    """The host closed the connection before a whole reply line arrived."""


def unix_connect(path: str, timeout: float) -> Conn:
    """A Unix stream socket connected to path within timeout seconds."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(timeout)
        s.connect(path)
    except BaseException:
        s.close()
        raise
    return s


def request(path: str, line: bytes, budget: float, clock: Clock, connect: Connect = unix_connect,
            transfer: float | None = None) -> bytes:
    """The reply line (without its newline) to one request line; TimeoutError, HostClosed or another OSError if none."""
    # One deadline for the whole call, not one per recv, so a host dribbling bytes can't hold it open (TR2): the reply
    # must start within budget seconds; once its bytes flow, each gap may last REPLY_IDLE_S, and all of it at most
    # `transfer` (default REPLY_TRANSFER_S) past the budget (a multi-MB screenshot can still be arriving when it is up)
    end = clock.monotonic() + budget
    cap = end + (REPLY_TRANSFER_S if transfer is None else transfer)
    conn = connect(path, budget)
    try:
        conn.settimeout(max(MIN_TIMEOUT_S, end - clock.monotonic()))
        conn.sendall(line)
        buf = bytearray()
        while True:
            left = end - clock.monotonic()
            if left <= 0:
                raise TimeoutError(TIMEOUT_ERROR)
            conn.settimeout(left)
            chunk = conn.recv(RECV_BYTES)
            if not chunk:
                raise HostClosed("native host closed the connection before answering")
            # Only the new chunk can hold the newline: rescanning the whole buffer is quadratic on big screenshots
            nl = chunk.find(b"\n")
            if nl != -1:
                buf.extend(chunk[:nl])
                return bytes(buf)
            buf.extend(chunk)
            # The answer is arriving: give it time while bytes keep coming, within the cap
            end = min(max(end, clock.monotonic() + REPLY_IDLE_S), cap)
    finally:
        conn.close()
