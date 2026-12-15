"""A fake AF_UNIX world on a FakeClock for transport tests: hosts by socket path, scripted answers, every exchange recorded."""

# The transport takes a socket factory and a clock (architecture.md §2.3 transport/sock.py `connect=`), so a host that dribbles,
# hangs, resets or closes is a script here and its waits cost no real time: a recv that would block advances the clock
# by what the socket's timeout allows and raises socket.timeout, as a real socket does after that long.
from __future__ import annotations

import errno
import json
import math
import os
import socket
from dataclasses import dataclass, field
from typing import Any, Callable

# A runaway transport (no deadline, no cap) would loop on recv forever: past these it is stopped with an AssertionError
MAX_RECVS = 200_000
MAX_SPAN_S = 100_000


@dataclass
class Answer:
    """What a fake host does with one request: reply (the line, maybe in timed pieces), raw bytes, endless bytes, hang, close or reset."""

    kind: str
    value: Any = None
    at: float = 0.0
    gap: float = 0.0
    pieces: int = 1
    data: bytes = b""


def reply(value: Any, at: float = 0.0, pieces: int = 1, gap: float = 0.0) -> Answer:
    """Answer with {"id", "result": value}: its first piece `at` s after the request, the next ones `gap` s apart."""
    return Answer("reply", value, at, gap, pieces)


def raw(data: bytes, at: float = 0.0) -> Answer:
    """Answer with these exact bytes."""
    return Answer("raw", data=data, at=at)


def chunks(*timed: tuple[float, bytes]) -> Answer:
    """Answer with these byte chunks, each (seconds after the request, bytes)."""
    return Answer("chunks", value=list(timed))


def endless(at: float, gap: float) -> Answer:
    """One byte every `gap` s from `at` on, never a newline: a reply that keeps arriving."""
    return Answer("endless", at=at, gap=gap)


HANG = Answer("hang")
CLOSE = Answer("close")
RESET = Answer("reset")


def as_answer(value: Any) -> Answer:
    """An Answer as is; anything else is a reply with that value."""
    return value if isinstance(value, Answer) else reply(value)


@dataclass
class Exchange:
    """One connection the transport made: where, what it asked, when it started and ended, and how it ended."""

    path: str
    start: float
    action: Any = None
    payload: Any = None
    line: bytes = b""
    end: float | None = None
    outcome: str = "open"
    timeouts: list[Any] = field(default_factory=list)

    @property
    def elapsed(self) -> float:
        """Clock seconds from connect to the end."""
        return (self.end if self.end is not None else math.nan) - self.start


class FakeHost:
    """A host listening at a path: answers per action (FIFO, the last repeating), or in one strict order, or by a function."""

    def __init__(self, path: str, script: Any, refuse: bool = False, connect_error: OSError | None = None,
                 send_error: OSError | None = None, slow: list[tuple[float, float]] | None = None) -> None:
        """script: {action: [answers]} | [(action, answer), ...] (strict order) | fn(request) -> answer."""
        self.path, self.script, self.refuse = path, script, refuse
        self.connect_error, self.send_error = connect_error, send_error
        # (connect_s, send_s) for the next connections, in order; later ones are instant
        self.slow = list(slow or [])
        self.order_left = list(script) if isinstance(script, list) else None
        self.on_request: Callable[[dict[str, Any]], None] | None = None

    def answer(self, request: dict[str, Any]) -> Answer:
        """The answer to one request."""
        if self.on_request:
            self.on_request(request)
        if callable(self.script):
            return as_answer(self.script(request))
        if self.order_left is not None:
            assert self.order_left, f"{self.path}: unexpected extra request {request.get('action')!r} {str(request.get('payload'))[:200]}"
            action, ans = self.order_left.pop(0)
            assert request.get("action") == action, f"{self.path}: expected {action!r}, got {request.get('action')!r}"
            return as_answer(ans)
        queue = self.script.get(request.get("action"))
        assert queue, f"{self.path}: no answer scripted for {request.get('action')!r}"
        return as_answer(queue.pop(0) if len(queue) > 1 else queue[0])


class FakeNet:
    """The socket factory and the hosts it reaches; `exchanges` lists every connection in order."""

    def __init__(self, clock: Any) -> None:
        """No hosts yet."""
        self.clock = clock
        self.hosts: dict[str, FakeHost] = {}
        self.exchanges: list[Exchange] = []
        self.sockets = 0
        self.factory_error: OSError | None = None

    def host(self, path: str, script: Any, **kw: Any) -> FakeHost:
        """Listen at path."""
        self.hosts[path] = FakeHost(path, script, **kw)
        return self.hosts[path]

    def socket(self, *args: Any, **kwargs: Any) -> FakeSocket:
        """The factory: like socket.socket(AF_UNIX, SOCK_STREAM); given a path, an already connected socket."""
        if self.factory_error:
            raise self.factory_error
        self.sockets += 1
        s = FakeSocket(self)
        if args and isinstance(args[0], (str, bytes)):
            s.settimeout(kwargs.get("timeout", args[1] if len(args) > 1 else None))
            s.connect(args[0])
        return s

    def to(self, path: str) -> list[Exchange]:
        """The exchanges with one path."""
        return [x for x in self.exchanges if x.path == path]

    def actions(self, path: str | None = None) -> list[Any]:
        """The actions asked, in order (of one path, or all)."""
        return [x.action for x in self.exchanges if path is None or x.path == path]


class FakeSocket:
    """One client socket of the fake world (blocking, with an optional timeout, like a real one)."""

    def __init__(self, net: FakeNet) -> None:
        """Not connected yet."""
        self.net, self.clock = net, net.clock
        self.timeout: float | None = None
        self.host: FakeHost | None = None
        self.x: Exchange | None = None
        self.out = b""
        self.chunks: list[tuple[float, bytes]] = []
        self.after = "hang"
        self.endless: tuple[float, float] | None = None
        self.recvs = 0

    # -- socket API
    def settimeout(self, t: float | None) -> None:
        """Like socket.settimeout (None blocks, 0 is non-blocking)."""
        assert t is None or t >= 0, f"negative timeout {t}"
        self.timeout = t
        if self.x:
            self.x.timeouts.append(t)

    def gettimeout(self) -> float | None:
        """The timeout."""
        return self.timeout

    def setblocking(self, flag: bool) -> None:
        """Like socket.setblocking."""
        self.settimeout(None if flag else 0.0)

    def connect(self, path: Any) -> None:
        """Reach the host at path, or fail like the OS does."""
        path = os.fsdecode(path)
        self.x = Exchange(path, self.clock.monotonic(), timeouts=[self.timeout])
        self.net.exchanges.append(self.x)
        host = self.net.hosts.get(path)
        if host is None:
            self._end("missing")
            raise FileNotFoundError(errno.ENOENT, "No such file or directory")
        if host.refuse:
            self._end("refused")
            raise ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused")
        if host.connect_error:
            self._end("error")
            raise host.connect_error
        self.host = host
        connect_s, self.send_s = host.slow.pop(0) if host.slow else (0.0, 0.0)
        self._until(self.clock.monotonic() + connect_s)

    def connect_ex(self, path: Any) -> int:
        """connect, as an errno."""
        try:
            self.connect(path)
        except OSError as e:
            return e.errno or errno.EIO
        return 0

    def sendall(self, data: bytes) -> None:
        """Send the request; once its newline is in, the host's answer is scheduled."""
        assert self.host, "send before connect"
        if self.host.send_error:
            self._end("send error")
            raise self.host.send_error
        self._until(self.clock.monotonic() + self.send_s)
        self.send_s = 0.0
        self.out += bytes(data)
        if b"\n" in self.out and self.x and not self.x.line:
            self._request(self.out[:self.out.index(b"\n")])

    def send(self, data: bytes) -> int:
        """send: everything at once."""
        self.sendall(data)
        return len(data)

    def recv(self, n: int, flags: int = 0) -> bytes:
        """The next bytes of the answer, waiting (on the clock) as long as the timeout allows."""
        self.recvs += 1
        assert self.recvs < MAX_RECVS, "the transport kept reading past every limit (no deadline or cap)"
        assert self.x, "recv before connect"
        assert self.clock.monotonic() - self.x.start < MAX_SPAN_S, "the transport kept waiting past every limit"
        if self.after == "reset" and not self.chunks:
            self._end("reset")
            raise ConnectionResetError(errno.ECONNRESET, "Connection reset by peer")
        if not self.chunks and self.endless:
            t, gap = self.endless
            self.chunks.append((t, b"x"))
            self.endless = (t + gap, gap)
        if self.chunks:
            t, data = self.chunks[0]
            self._until(t)
            piece, rest = data[:n], data[n:]
            if rest:
                self.chunks[0] = (t, rest)
            else:
                self.chunks.pop(0)
            return piece
        if self.after == "close":
            self._end("closed")
            return b""
        self._until(math.inf)
        raise AssertionError("unreachable")

    def recv_into(self, buf: Any, nbytes: int = 0, flags: int = 0) -> int:
        """recv into a buffer."""
        data = self.recv(nbytes or len(buf))
        buf[:len(data)] = data
        return len(data)

    def shutdown(self, how: int) -> None:
        """No-op."""

    def close(self) -> None:
        """Close: the exchange ends here unless it ended already."""
        if self.x and self.x.end is None:
            self._end("closed by client")

    def __enter__(self) -> FakeSocket:
        """Context manager."""
        return self

    def __exit__(self, *exc: Any) -> None:
        """Close on exit."""
        self.close()

    # -- the fake's own
    def _end(self, outcome: str) -> None:
        """Note how and when this exchange ended."""
        if self.x and self.x.end is None:
            self.x.end, self.x.outcome = self.clock.monotonic(), outcome

    def _until(self, t: float) -> None:
        """Wait until clock time t, or as long as the timeout allows (then socket.timeout)."""
        now = self.clock.monotonic()
        if t <= now:
            return
        if self.timeout is None:
            assert t != math.inf, "a blocking recv (no timeout) on a host that never answers would hang forever"
            self.clock.advance(t - now)
            return
        if self.timeout == 0:
            raise BlockingIOError(errno.EAGAIN, "Resource temporarily unavailable")
        if t - now > self.timeout + 1e-9:
            self.clock.advance(self.timeout)
            self._end("timeout")
            raise socket.timeout("timed out")
        self.clock.advance(t - now)

    def _request(self, line: bytes) -> None:
        """Parse the request line and schedule the host's answer."""
        assert self.x and self.host
        self.x.line = line
        try:
            req = json.loads(line)
        except ValueError:
            req = {}
        if isinstance(req, dict):
            self.x.action, self.x.payload = req.get("action"), req.get("payload")
        ans = self.host.answer(req if isinstance(req, dict) else {})
        now = self.clock.monotonic()
        if ans.kind == "reply":
            data = json.dumps({"id": req.get("id") if isinstance(req, dict) else None, "result": ans.value}).encode() + b"\n"
            n = max(1, min(ans.pieces, len(data)))
            step = -(-len(data) // n)
            self.chunks = [(now + ans.at + i * ans.gap, data[i * step:(i + 1) * step]) for i in range(n)]
            self.chunks = [c for c in self.chunks if c[1]]
        elif ans.kind == "raw":
            self.chunks = [(now + ans.at, ans.data)]
        elif ans.kind == "chunks":
            self.chunks = [(now + t, d) for t, d in ans.value]
        elif ans.kind == "endless":
            self.endless = (now + ans.at, ans.gap)
        elif ans.kind in ("close", "reset"):
            self.after = ans.kind
        # hang: nothing comes
