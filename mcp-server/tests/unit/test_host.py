"""The native host's classes in-process (ExtensionLink, ClientHub, Pending, RegistryFile, Listener, Log, Host), stdlib only: runs on Python 3.9. Run: /usr/bin/python3 mcp-server/tests/unit/test_host.py (or uv run python3)"""

# 3.9-syntax and standard library only, like the host itself (scripts/test.sh py39 runs it under the system Python).
# Real sockets only on paths in a private temp dir; no run dir of a live host is touched (TAB_MANAGER_DIR points here).
from __future__ import annotations

import errno
import io
import json
import os
import selectors
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import traceback
from typing import Any, Callable

HERE = os.path.dirname(os.path.abspath(__file__))
NATIVE = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "native-host")
# Sockets live under TMP and must fit AF_UNIX's 104 bytes: a long TMPDIR falls back to a short dir in /tmp
TMP = tempfile.mkdtemp(prefix="h", dir=None if len(tempfile.gettempdir()) <= 40 else "/tmp")
os.environ["TAB_MANAGER_DIR"] = TMP
sys.path.insert(0, NATIVE)

from bm_host.clients import CLIENT, ClientHub  # noqa: E402
from bm_host.host import Host  # noqa: E402
from bm_host.link import ExtensionLink  # noqa: E402
from bm_host.listener import Listener  # noqa: E402
from bm_host.log import Log  # noqa: E402
from bm_host.pending import Pending  # noqa: E402
from bm_host.registry import RegistryFile  # noqa: E402
from bm_shared import contract as C  # noqa: E402
from bm_shared import runtime, wire  # noqa: E402

LOG = os.path.join(TMP, "tab-manager-host.log")


def frame(obj: Any) -> bytes:
    """One native messaging frame, built by hand."""
    data = obj if isinstance(obj, bytes) else json.dumps(obj).encode()
    return struct.pack("=I", len(data)) + data


def log_text() -> str:
    """The log so far."""
    try:
        with open(LOG, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def exit_code(fn: Callable[[], Any]) -> Any:
    """The SystemExit code fn raised; AssertionError when it returned."""
    try:
        fn()
    except SystemExit as e:
        return e.code
    raise AssertionError(f"{fn} did not exit")


def link(out: Any = None) -> tuple[ExtensionLink, int, int]:
    """An ExtensionLink on a fresh pipe (read end as its stdin) writing to out; (link, read fd, write fd)."""
    r, w = os.pipe()
    return ExtensionLink(r, out if out is not None else io.BytesIO(), Log(LOG)), r, w


def drain(lk: ExtensionLink) -> list[Any]:
    """Every complete message buffered now."""
    return list(lk.messages())


# ---------------------------------------------------------------- ExtensionLink

def check_link_frames() -> None:
    """[H1] [H3] frames split anywhere come out whole and in order; undecodable or non-object frames are logged and skipped."""
    want = [{"id": "s1-1", "result": "x" * 20000}, {"id": "ping", "result": "pong"}, {"id": 2, "result": "SECRET-GOOD-12"}]
    stream = frame(want[0]) + frame(want[1]) + frame(b"{SECRET-BAD-31") + frame([1, 2]) + frame("str") + frame(want[2])
    for size in (1, 7, 4096, len(stream)):
        lk, r, w = link()
        before = len(log_text().splitlines())
        got: list[Any] = []
        for i in range(0, len(stream), size):
            lk.feed(stream[i:i + size])
            got.extend(drain(lk))
        os.close(r)
        os.close(w)
        assert got == want, (size, [str(m)[:40] for m in got])
        assert len(log_text().splitlines()) >= before + 3, "each skipped frame is logged"
    assert "SECRET-BAD-31" not in log_text() and "SECRET-GOOD-12" not in log_text(), "the log must never hold message bytes (H12)"
    lk, r, w = link()
    lk.feed(frame(want[0])[:-1])
    assert drain(lk) == []
    lk.feed(frame(want[0])[-1:])
    assert drain(lk) == [want[0]]
    os.close(r)
    os.close(w)
    print("PASS [H1] [H3] [H12] frames split at 1/7/4096 bytes reassemble in order; bad ones logged and skipped; no frame bytes logged")


# Valid JSON nested deeper than json can recurse (RecursionError, not ValueError, on 3.9 and later)
DEEP = 100_000


def deep_frame(rid: str) -> bytes:
    """A reply whose result is nested DEEP levels."""
    return frame(b'{"id": "' + rid.encode() + b'", "result": ' + b"[" * DEEP + b"]" * DEEP + b"}")


def check_link_deep_nesting() -> None:
    """[H3] a reply nested deeper than json can recurse never ends the drain: logged and answered as an error (3.9-3.13), or decoded whole (3.14+)."""
    lk, r, w = link()
    before = len(log_text().splitlines())
    lk.feed(deep_frame("s1-1") + frame({"id": "s1-2", "result": "after"}))
    got = drain(lk)
    # Ids only: comparing a 100000-deep value would itself recurse
    assert [m.get("id") for m in got] == ["s1-1", "s1-2"], [m.get("id") for m in got]
    skipped = isinstance(got[0]["result"], dict)
    assert not skipped or len(log_text().splitlines()) > before, "a skipped frame is logged"
    os.close(r)
    os.close(w)
    how = "logged, its client answered with an error" if skipped else "decoded"
    print(f"PASS [H3] a reply nested {DEEP} deep is {how} under Python {sys.version.split()[0]}; the frame behind it still comes out")


def check_unrelayable_reply() -> None:
    """[H3] [R6-PY-E3] a reply the host can't decode (its id still readable) or can't encode again answers its client with an error at once."""
    lk, r, w = link()
    lk.feed(frame(b'{"id": "s1-7", "result": {SECRET-BAD-77') + frame(b'{"result": 1, "id": "s1-8"') + frame({"id": "s1-9", "result": 9}))
    got = drain(lk)
    os.close(r)
    os.close(w)
    why = "reply could not be relayed: the host couldn't decode the extension's answer (39 bytes)"
    assert got == [{"id": "s1-7", "result": {"error": why, "retryable": False}}, {"id": "s1-9", "result": 9}], got
    assert "SECRET-BAD-77" not in log_text()
    # Decoded, but it can't be encoded again (nested one level past the limit): the client still hears at once
    run = runtime.private_dir(os.path.join(TMP, "r4"))
    h, out, r, w = host(run)
    replies: list[Any] = []

    def reply(conn: Any, client_id: object, result: object) -> None:
        """ClientHub.reply, its first call failing as json.dumps does on a value nested too deep."""
        replies.append((conn, client_id, result))
        if len(replies) == 1:
            raise RecursionError("maximum recursion depth exceeded while encoding a JSON object")
    h.clients.reply = reply
    rid = h.pending.add("client", 41)
    h.handle({"id": rid, "result": [[["deep"]]]})
    os.close(r)
    os.close(w)
    assert replies[1:] == [("client", 41, {"error": "reply could not be relayed: maximum recursion depth exceeded while encoding a JSON object",
                                           "retryable": False})], replies
    assert rid not in h.pending and "Couldn't relay a reply: RecursionError" in log_text()
    print("PASS [H3] [R6-PY-E3] an undecodable reply with a readable id, or one that can't be encoded again: its client gets an error at once")


def check_link_corrupt_length() -> None:
    """[H2] a frame length past 64 MiB exits 1 (a corrupt stream would stall every reply); exactly 64 MiB waits."""
    lk, r, w = link()
    lk.feed(struct.pack("=I", C.MAX_FROM_EXTENSION_BYTES))
    assert drain(lk) == []
    lk, r2, w2 = link()
    lk.feed(struct.pack("=I", C.MAX_FROM_EXTENSION_BYTES + 1))
    assert exit_code(lambda: drain(lk)) == 1
    for fd in (r, w, r2, w2):
        os.close(fd)
    print("PASS [H2] a frame length of 64 MiB + 1 exits 1; a 64 MiB one is waited for")


def check_link_send_cap() -> None:
    """[H4] a message of exactly 1 MiB goes to the extension; one byte more is refused (False, nothing written)."""
    for extra, sent in ((0, True), (1, False)):
        out = io.BytesIO()
        lk, r, w = link(out)
        msg = {"id": "s1-1", "action": "runScript", "payload": ""}
        msg["payload"] = "x" * (C.MAX_TO_EXTENSION_BYTES - len(wire.dumps(msg)) + extra)
        assert lk.send(msg) is sent, extra
        assert out.getvalue() == (frame(wire.dumps(msg)) if sent else b""), (extra, len(out.getvalue()))
        os.close(r)
        os.close(w)
    print("PASS [H4] exactly 1 MiB is sent to the extension; 1 MiB + 1 byte refused, nothing written")


def check_link_epipe_eof() -> None:
    """[H5] EPIPE writing to the extension exits 0; so does stdin EOF (the port closed)."""
    class Broken:
        """A stdout whose reader is gone."""

        def write(self, data: bytes) -> int:
            """EPIPE."""
            raise BrokenPipeError(errno.EPIPE, "Broken pipe")

        def flush(self) -> None:
            """EPIPE."""
            raise BrokenPipeError(errno.EPIPE, "Broken pipe")
    lk, r, w = link(Broken())
    assert exit_code(lambda: lk.send({"id": "ping", "action": "ping", "payload": {}})) == 0
    os.close(w)
    assert exit_code(lk.read) == 0
    os.close(r)
    print("PASS [H5] EPIPE on send exits 0; EOF on stdin exits 0")


# ---------------------------------------------------------------- ClientHub

class Hub:
    """A ClientHub on a real listening socket, pumped by hand."""

    def __init__(self) -> None:
        """Listen in the temp dir."""
        self.sel = selectors.DefaultSelector()
        self.requests: list[tuple[Any, Any]] = []
        self.drops: list[Any] = []
        self.pauses: list[float] = []
        self.hub = ClientHub(self.sel, Log(LOG), lambda conn, req: self.requests.append((conn, req)), self.drops.append,
                             self.pauses.append)
        self.path = os.path.join(TMP, "hub.sock")
        self.listener = Listener()
        self.sock = self.listener.open(self.path)

    def client(self) -> tuple[socket.socket, Any]:
        """A connected client and the hub's end of it."""
        before = set(self.conns())
        c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        c.settimeout(10)
        c.connect(self.path)
        self.hub.accept(self.sock)
        new = [x for x in self.conns() if x not in before]
        assert len(new) == 1, new
        return c, new[0]

    def conns(self) -> list[Any]:
        """The hub's clients the selector watches."""
        return [k.fileobj for k in self.sel.get_map().values() if k.data == CLIENT]

    def pump(self, until: Callable[[], bool], rounds: int = 400) -> bool:
        """Run the clients' events until `until` holds (or rounds run out)."""
        for _ in range(rounds):
            if until():
                return True
            for key, events in self.sel.select(0.02):
                if key.data != CLIENT:
                    continue
                if events & selectors.EVENT_WRITE and key.fileobj in self.conns():
                    self.hub.writable(key.fileobj)
                if events & selectors.EVENT_READ and key.fileobj in self.conns():
                    self.hub.readable(key.fileobj)
        return until()

    def close(self) -> None:
        """Drop everything."""
        self.hub.close()
        self.listener.close()


def pumped(h: Hub, fn: Callable[[], Any], rounds: int = 400) -> Any:
    """fn() in a thread (a client sending or reading) while the hub is pumped; its result, or its exception raised here."""
    box: dict[str, Any] = {}

    def run() -> None:
        try:
            box["value"] = fn()
        except BaseException as e:  # noqa: B036 - handed to the test thread below
            box["error"] = e
    t = threading.Thread(target=run, daemon=True)
    t.start()
    assert h.pump(lambda: not t.is_alive(), rounds), "the client side never finished"
    if "error" in box:
        raise box["error"]
    return box.get("value")


def read_lines(c: socket.socket, n: int) -> list[Any]:
    """n reply lines from a client socket."""
    buf = b""
    while buf.count(b"\n") < n:
        chunk = c.recv(1 << 16)
        assert chunk, f"closed after {buf[:200]!r}"
        buf += chunk
    return [json.loads(x) for x in buf.split(b"\n")[:n]]


def check_hub_bad_lines() -> None:
    """[H7] a line that isn't a JSON object gets `bad request: ...` (id null) and the client stays; an object goes on."""
    h = Hub()
    try:
        c, conn = h.client()
        c.sendall(b'[1]\n{bad\nnull\n{"id": 1, "action": "getTabs", "payload": {}}\n')
        assert pumped(h, lambda: read_lines(c, 3)) == [{"id": None, "result": {"error": "bad request: not a JSON object"}},
                                    {"id": None, "result": {"error": "bad request: not JSON"}},
                                    {"id": None, "result": {"error": "bad request: not a JSON object"}}]
        assert h.pump(lambda: bool(h.requests)), h.requests
        assert h.requests == [(conn, {"id": 1, "action": "getTabs", "payload": {}})] and not h.drops
        h.hub.reply(conn, 1, "ok")
        assert pumped(h, lambda: read_lines(c, 1)) == [{"id": 1, "result": "ok"}]
        c.close()
    finally:
        h.close()
    print("PASS [H7] non-JSON and non-object lines answered with BASE's errors, the client kept; objects handed on")


def check_hub_long_line() -> None:
    """[H6] a client whose line passes 2 MiB without a newline is dropped; one of exactly 2 MiB is kept and read."""
    h = Hub()
    try:
        c, conn = h.client()
        pumped(h, lambda: c.sendall(b"x" * C.CLIENT_LINE_MAX_BYTES))
        h.pump(lambda: False, rounds=20)
        assert not h.drops and conn in h.conns(), "a line of exactly the limit is still a line"
        c.sendall(b"\n")
        assert pumped(h, lambda: read_lines(c, 1)) == [{"id": None, "result": {"error": "bad request: not JSON"}}]
        c2, conn2 = h.client()

        def overlong() -> None:
            """Send one byte past the limit, no newline (the hub may cut us off midway)."""
            try:
                c2.sendall(b"y" * (C.CLIENT_LINE_MAX_BYTES + 1))
            except OSError:
                pass
        threading.Thread(target=overlong, daemon=True).start()
        assert h.pump(lambda: conn2 in h.drops), "a line past the limit must drop its client"
        assert conn2 not in h.conns() and conn in h.conns()
        try:
            end = c2.recv(1)
        except OSError:
            end = b""
        assert end == b"", end
        c.close()
        c2.close()
    finally:
        h.close()
    print("PASS [H6] a line past 2 MiB without a newline drops its client; exactly 2 MiB is kept")


def check_hub_slow_reader() -> None:
    """[H8] replying to a client that doesn't read never blocks: the rest waits in its outbox until it reads."""
    h = Hub()
    big = "x" * 3_000_000

    def stuck(signum: int, frm: Any) -> None:
        """reply() blocked on a full socket."""
        raise AssertionError("ClientHub.reply blocked on a client that doesn't read")
    old = signal.signal(signal.SIGALRM, stuck)
    signal.alarm(20)
    try:
        c, conn = h.client()
        h.hub.reply(conn, 9, big)
        assert h.sel.get_key(conn).events & selectors.EVENT_WRITE, "the rest must wait for the socket to have room"
        got: list[Any] = []
        t = threading.Thread(target=lambda: got.extend(read_lines(c, 1)), daemon=True)
        t.start()
        assert h.pump(lambda: not t.is_alive()), "the reply never finished"
        assert got == [{"id": 9, "result": big}]
        assert not h.sel.get_key(conn).events & selectors.EVENT_WRITE
        c.close()
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old)
        h.close()
    print("PASS [H8] a 3 MB reply to a client that doesn't read returns at once; it drains as the client reads")


def check_hub_accept_failure() -> None:
    """[H8] a failing accept (out of file descriptors) is logged and paused on, never raised."""
    class Refusing:
        """A listener whose accept fails like a process out of fds."""

        def accept(self) -> Any:
            """EMFILE."""
            raise OSError(errno.EMFILE, "Too many open files")
    h = Hub()
    try:
        before = len(log_text().splitlines())
        h.hub.accept(Refusing())  # type: ignore[arg-type]
        assert h.pauses and all(p > 0 for p in h.pauses), h.pauses
        assert len(log_text().splitlines()) > before
    finally:
        h.close()
    print("PASS [H8] accept failing with EMFILE is logged and paused on, not raised")


# ---------------------------------------------------------------- Pending

def check_pending() -> None:
    """[H9] our own ids per request; a reply pops its client once (a late one finds nobody); TTL past MAX_TIMEOUT_S, then expired."""
    t = [1000.0]
    p = Pending(now=lambda: t[0], pid=4321)
    a, b = p.add("c1", 7), p.add("c2", 7)
    assert a != b and a.startswith("s4321-") and b.startswith("s4321-"), (a, b)
    assert p.pop(a) == ("c1", 7) and p.pop(a) is None and p.pop("nobody") is None
    c = p.add("c3", "x")
    t[0] += C.MAX_TIMEOUT_S
    assert p.expire() == 0, "a request is kept at least as long as any client waits for it"
    t[0] = 1000.0 + C.PENDING_TTL_S - 1
    assert p.expire() == 0
    t[0] = 1000.0 + C.PENDING_TTL_S + 1
    assert p.expire() == 2 and p.pop(b) is None and p.pop(c) is None
    d, e = p.add("c4", 1), p.add("c4", 2)
    p.add("c5", 3)
    assert p.drop_client("c4") == 2 and p.pop(d) is None and p.pop(e) is None
    assert C.PENDING_TTL_S > C.MAX_TIMEOUT_S
    print(f"PASS [H9] Pending: unique ids, one pop per reply, kept past MAX_TIMEOUT_S, expired after PENDING_TTL_S ({C.PENDING_TTL_S}s)")


# ---------------------------------------------------------------- RegistryFile

def check_registry() -> None:
    """[H10] put replaces one key; remove_own drops only an entry naming this pid (a non-dict one is left); corrupt reads as {}."""
    d = tempfile.mkdtemp(prefix="g", dir=TMP)
    path = os.path.join(d, "tab-manager-registry.json")
    reg = RegistryFile(path)
    a = {"browser": "e", "profile": "a", "name": None, "sock": "/s", "pid": 11, "last_seen": 1.0}
    reg.put("e-a", a)
    reg.put("e-b", dict(a, profile="b", pid=12))
    assert reg.read() == {"e-a": a, "e-b": dict(a, profile="b", pid=12)}
    reg.remove_own("e-a", 99)
    assert "e-a" in reg.read()
    reg.remove_own("e-a", 11)
    assert list(reg.read()) == ["e-b"]
    reg.edit(lambda r: r.update({"e-x": "corrupt", "e-y": {"pid": 5}}))
    reg.remove_own("e-x", 5)
    reg.remove_own("e-y", 5)
    assert reg.read() == {"e-b": dict(a, profile="b", pid=12), "e-x": "corrupt"}
    assert list(reg.entries()) == ["e-b"]
    for junk in (b"{half", b"[1, 2]", b""):
        with open(path, "wb") as f:
            f.write(junk)
        assert reg.read() == {}, junk
        reg.put("e-c", a)
        assert reg.read() == {"e-c": a}
    assert oct(os.stat(path).st_mode & 0o777) in ("0o600", "0o644") and sorted(os.listdir(d)) == sorted(
        ["tab-manager-registry.json", "tab-manager-registry.json.lock"]), os.listdir(d)
    print("PASS [H10] RegistryFile: put, remove_own only for this pid (non-dict left), corrupt starts over, no temp files left")


def check_registry_concurrent() -> None:
    """[H10] hosts editing the registry at once lose no entry (flock'd read-modify-write, atomic replace)."""
    d = tempfile.mkdtemp(prefix="g", dir=TMP)
    path = os.path.join(d, "tab-manager-registry.json")
    code = ("import sys; sys.path.insert(0, sys.argv[1]); from bm_host.registry import RegistryFile; r = RegistryFile(sys.argv[2]); "
            "[r.put(f'{sys.argv[3]}-{j}', {'pid': j, 'last_seen': 1}) for j in range(25)]")
    procs = [subprocess.Popen([sys.executable, "-c", code, NATIVE, path, f"w{i}"]) for i in range(4)]
    assert [p.wait(timeout=60) for p in procs] == [0] * 4
    got = RegistryFile(path).read()
    assert sorted(got) == sorted(f"w{i}-{j}" for i in range(4) for j in range(25)), len(got)
    print("PASS [H10] 4 processes x 25 concurrent puts: all 100 entries kept")


def check_registry_deep() -> None:
    """[H10] [R6-PY-E4] a registry nested past json's recursion limit reads as corrupt ({}), and the next put rewrites it whole."""
    d = tempfile.mkdtemp(prefix="g", dir=TMP)
    path = os.path.join(d, "tab-manager-registry.json")
    deep = b'{"e-a": ' + b"[" * DEEP + b"]" * DEEP + b"}"
    try:
        json.loads(deep)
    except RecursionError:
        pass
    else:
        print(f"PASS [H10] [R6-PY-E4] Python {sys.version.split()[0]} decodes a {DEEP}-deep registry: nothing to recover from")
        return
    with open(path, "wb") as f:
        f.write(deep)
    reg = RegistryFile(path)
    a = {"browser": "e", "profile": "c", "name": None, "sock": "/s", "pid": 11, "last_seen": 1.0}
    assert reg.read() == {} and reg.entries() == {}
    reg.put("e-c", a)
    assert reg.read() == {"e-c": a}
    print(f"PASS [H10] [R6-PY-E4] a {DEEP}-deep registry reads as {{}} (no RecursionError) and the next put rewrites it")


# ---------------------------------------------------------------- Listener

def check_listener() -> None:
    """[H11] a 0600 listening socket; close removes it, unless a newer listener has bound the same path since."""
    path = os.path.join(TMP, "l.sock")
    first = Listener()
    first.open(path)
    assert oct(os.stat(path).st_mode & 0o777) == "0o600"
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:
        c.connect(path)
    second = Listener()
    second.open(path)
    ino = os.stat(path).st_ino
    first.close()
    assert os.path.exists(path) and os.stat(path).st_ino == ino, "the old listener removed the new one's socket"
    second.close()
    assert not os.path.exists(path)
    print("PASS [H11] Listener: 0600 socket; an old listener's close leaves a newer one's socket; the owner's close removes it")


class OtherDevice:
    """A stat result of the same inode number on another device."""

    def __init__(self, st: Any) -> None:
        """Wrap st."""
        self._st = st

    def __getattr__(self, name: str) -> Any:
        """st_dev of another device; the rest as is."""
        return self._st.st_dev + 1 if name == "st_dev" else getattr(self._st, name)

    def __getitem__(self, i: int) -> Any:
        """Indexing like a stat_result (index 2 is st_dev)."""
        return self._st.st_dev + 1 if i == 2 else self._st[i]


def check_listener_device() -> None:
    """[H11] close removes the socket only when device and inode are both its own: the same inode number elsewhere is not ours."""
    path = os.path.join(TMP, "m.sock")
    lst = Listener()
    lst.open(path)
    ident = (os.stat(path).st_dev, os.stat(path).st_ino)
    saved = os.stat, os.lstat, os.fstat

    def wrap(fn: Any) -> Any:
        def patched(*args: Any, **kwargs: Any) -> Any:
            st = fn(*args, **kwargs)
            return OtherDevice(st) if (st.st_dev, st.st_ino) == ident else st
        return patched
    # A freed inode number reused by a newer host's socket on another file system looks like this
    os.stat, os.lstat, os.fstat = (wrap(f) for f in saved)  # type: ignore[assignment]
    try:
        lst.close()
    finally:
        os.stat, os.lstat, os.fstat = saved  # type: ignore[assignment]
    assert os.path.exists(path), "close removed a socket whose device isn't the one it bound"
    os.unlink(path)
    print("PASS [H11] Listener.close leaves a socket with its inode number but another device")


def check_log_no_forged_lines() -> None:
    """[H12] an action or id holding a newline (a client's or the extension's) can't forge a log line: each event stays one line."""
    path = os.path.join(TMP, "forge.log")
    lg = Log(path)
    lg.message("Received", "evil\nFAKE ACTION LINE", "x\r\nFAKE ID LINE", 5)
    with open(path, newline="") as f:
        text = f.read()
    assert text.count("\n") == 1 and "\r" not in text and text.endswith("\n"), repr(text)
    r, w = os.pipe()
    lk = ExtensionLink(r, io.BytesIO(), Log(path))
    lk.feed(frame({"action": "evil\nFAKE FRAME LINE", "id": "i\nFAKE FRAME ID", "payload": {}}))
    assert drain(lk) == [{"action": "evil\nFAKE FRAME LINE", "id": "i\nFAKE FRAME ID", "payload": {}}]
    os.close(r)
    os.close(w)
    with open(path, newline="") as f:
        lines = f.read().split("\n")
    assert not [ln for ln in lines if ln.startswith("FAKE")], lines
    print("PASS [H12] newlines in an action or id are escaped: no forged log line")


# ---------------------------------------------------------------- Host

def host(run: str, now: Callable[[], float] = lambda: 1000.0, **clocks: Callable[[], float]) -> tuple[Host, io.BytesIO, int, int]:
    """A Host on a fresh link (clocks: its mono=, when given); (host, what it sent the extension, pipe fds)."""
    out = io.BytesIO()
    lk, r, w = link(out)
    h = Host(run, lk, Log(LOG), now=now, **clocks)
    # Never the shared /tmp/tab-manager-<uid>: a long TMPDIR sends sockets to the fallback, which stays inside TMP here
    # (relative to it: main() runs in TMP, so the bound path stays short)
    h.fallback_root = "fb"
    return h, out, r, w


def sent(out: io.BytesIO) -> list[Any]:
    """The messages a host wrote to the extension."""
    data, msgs = out.getvalue(), []
    while data:
        n = struct.unpack("=I", data[:4])[0]
        msgs.append(json.loads(data[4:4 + n]))
        data = data[4 + n:]
    return msgs


def check_host_identify() -> None:
    """[H10] identify registers name (rules.profileName), socket, pid, ext_version/protocol; cleanup removes only its own entry."""
    run = runtime.private_dir(os.path.join(TMP, "r1"))
    h, out, r, w = host(run)
    try:
        h.identify({"browser": "e", "profile": "u", "name": " Day Job ", "version": "4.0.0", "protocol": 1})
        entry = json.load(open(runtime.registry_path(run)))["e-u"]
        assert {k: entry[k] for k in ("browser", "profile", "name", "pid", "ext_version", "protocol")} == \
            {"browser": "e", "profile": "u", "name": "dayjob", "pid": os.getpid(), "ext_version": "4.0.0", "protocol": 1}, entry
        sock = runtime.socket_path(run, runtime.socket_name("e", "u"), "fb")
        assert entry["sock"] == sock and os.path.exists(sock), (entry, sock)
        RegistryFile(runtime.registry_path(run)).put("e-z", {"pid": os.getpid() + 1, "last_seen": 1})
    finally:
        h.cleanup()
    reg = json.load(open(runtime.registry_path(run)))
    assert "e-u" not in reg and "e-z" in reg and not os.path.exists(sock), reg
    h2, out2, r2, w2 = host(run)
    try:
        h2.identify({"browser": "e", "profile": "o", "name": None})
        entry = json.load(open(runtime.registry_path(run)))["e-o"]
        assert "ext_version" not in entry and "protocol" not in entry, entry
    finally:
        h2.cleanup()
    for fd in (r, w, r2, w2):
        os.close(fd)
    print("PASS [H10] identify registers the entry (ext_version/protocol when sent); cleanup removes its own entry and socket only")


def check_host_fallback() -> None:
    """[H11] a socket path past 104 bytes goes to the private fallback dir; a fallback dir that isn't ours means no listener, no entry."""
    run = runtime.private_dir(os.path.join(TMP, "d" * 60, "e" * 60))
    h, out, r, w = host(run)
    try:
        h.identify({"browser": "e", "profile": "u", "name": "w", "version": "4.0.0", "protocol": 1})
        want = os.path.join("fb", f"tab-manager-{os.getuid()}", "tab-manager-e-u.sock")
        entry = json.load(open(runtime.registry_path(run)))["e-u"]
        assert os.path.samefile(entry["sock"], want), entry
        assert os.stat(os.path.dirname(want)).st_mode & 0o777 == 0o700
    finally:
        h.cleanup()
    os.makedirs("other")
    os.makedirs("bad")
    os.symlink(os.path.abspath("other"), os.path.join("bad", f"tab-manager-{os.getuid()}"))
    h, out2, r2, w2 = host(run)
    h.fallback_root = "bad"
    try:
        h.identify({"browser": "e", "profile": "v", "name": "w"})
        assert "e-v" not in json.load(open(runtime.registry_path(run))), "a host nobody can reach must not register"
        assert os.listdir("other") == [], os.listdir("other")
    finally:
        h.cleanup()
    for fd in (r, w, r2, w2):
        os.close(fd)
    print("PASS [H11] a long socket path moves to the 0700 fallback dir (registry records it); a symlinked fallback dir: no listener, no entry")


def check_host_reidentify_fails() -> None:
    """[R7-PY-C4] an identify whose socket can't be opened after an earlier one worked: the old entry goes and no pong or ping brings it back."""
    run = runtime.private_dir(os.path.join(TMP, "d" * 60, "f" * 60))
    h, out, r, w = host(run)
    os.makedirs("other2")
    os.makedirs("bad2")
    os.symlink(os.path.abspath("other2"), os.path.join("bad2", f"tab-manager-{os.getuid()}"))
    try:
        h.identify({"browser": "e", "profile": "u", "name": "w"})
        assert "e-u" in json.load(open(runtime.registry_path(run))) and h.listener.sock is not None
        # The fallback dir is someone else's now: the next identify can't listen anywhere
        h.fallback_root = "bad2"
        h.identify({"browser": "e", "profile": "u", "name": "w"})
        assert "e-u" not in json.load(open(runtime.registry_path(run))), "an unreachable host kept its entry"
        h.handle({"id": "ping", "result": "pong"})
        h.heartbeat()
        assert "e-u" not in json.load(open(runtime.registry_path(run))), "a pong wrote the unreachable host's entry again"
        assert all(m.get("id") != "ping" for m in sent(out)), sent(out)
    finally:
        h.cleanup()
    for fd in (r, w):
        os.close(fd)
    print("PASS [R7-PY-C4] a re-identify that can't listen drops the old entry; no pong re-registers it, no ping is sent")


def check_host_late_and_heartbeat() -> None:
    """[H9] [H12] a reply nobody waits for is logged by id (not its result) and dropped; heartbeat pings once identified and expires
    requests past their TTL; last_seen moves only on a pong."""
    run = runtime.private_dir(os.path.join(TMP, "r2"))
    t = [1000.0]
    h, out, r, w = host(run, now=lambda: t[0])
    try:
        h.heartbeat()
        assert sent(out) == [], "no ping before identify"
        h.handle({"id": "s1-99", "result": "SECRET-LATE-77"})
        assert "s1-99" in log_text() and "SECRET-LATE-77" not in log_text()
        h.identify({"browser": "e", "profile": "h", "name": None})
        seen = json.load(open(runtime.registry_path(run)))["e-h"]["last_seen"]
        t[0] += 100
        h.heartbeat()
        assert sent(out)[-1] == {"id": "ping", "action": "ping", "payload": {}}, sent(out)
        assert json.load(open(runtime.registry_path(run)))["e-h"]["last_seen"] == seen, "a ping alone must not move last_seen"
        h.handle({"id": "ping", "result": "pong"})
        assert json.load(open(runtime.registry_path(run)))["e-h"]["last_seen"] == t[0]
    finally:
        h.cleanup()
    os.close(r)
    os.close(w)
    print("PASS [H9] [H12] late reply logged by id only and dropped; heartbeat pings once identified; last_seen moves on a pong")


def check_host_clocks() -> None:
    """[H9] [R6-PY-C3] Pending's TTL runs on the monotonic clock (a wall jump expires nothing); a heartbeat is due once either clock moved HEARTBEAT_S."""
    run = runtime.private_dir(os.path.join(TMP, "r3"))
    wall, mono = [1000000.0], [500.0]
    h, out, r, w = host(run, now=lambda: wall[0], mono=lambda: mono[0])
    rid = h.pending.add("client", 1)
    wall[0] += 3600
    h.heartbeat()
    assert rid in h.pending, "a wall-clock jump (sleep, NTP) expired a request its client still waits for"
    mono[0] += C.PENDING_TTL_S + 1
    h.heartbeat()
    assert rid not in h.pending
    # The loop, each select waiting its whole timeout: after step 2 the wall clock steps back an hour (NTP), in step 4
    # the Mac sleeps 10 minutes (the wall clock jumps, the monotonic one stands still)
    waits: list[float] = []
    pings: list[float] = []
    h.heartbeat = lambda: pings.append(mono[0])

    def step(timeout: float) -> None:
        """One select that waits its whole timeout, then what happened to the clocks meanwhile."""
        waits.append(timeout)
        mono[0] += 1 if len(waits) == 4 else timeout
        wall[0] += {2: timeout - 3600, 4: 1 + 600}.get(len(waits), timeout)
        if len(waits) == 6:
            raise SystemExit
    h.step = step
    try:
        exit_code(h.run)
    finally:
        h.cleanup()
        os.close(r)
        os.close(w)
    assert waits == [C.HEARTBEAT_S] * 6, waits
    assert len(pings) == 5, f"heartbeats after steps 1-5 (the one after the sleep at once), got {len(pings)}: {pings}"
    print("PASS [H9] [R6-PY-C3] Pending expires on monotonic time only; heartbeats every HEARTBEAT_S through a wall step back, and at once after a sleep")


# ---------------------------------------------------------------- Log

def check_log() -> None:
    """[H12] a message line names verb, action, id and size only (cut to a bounded length); the log rotates past its cap; tighten 0600."""
    path = os.path.join(TMP, "x.log")
    lg = Log(path)
    lg.message("Received", "getTabs", "s1-1", 1234)
    lg.message("Received", "a" * 5000, "b" * 5000, 7)
    with open(path) as f:
        lines = f.read().splitlines()
    assert "getTabs" in lines[0] and "s1-1" in lines[0] and "1234" in lines[0], lines[0]
    assert len(lines[1]) < 400, len(lines[1])
    small = os.path.join(TMP, "small.log")
    lg = Log(small, max_bytes=2000)
    for i in range(100):
        lg.line(f"line {i:03d} " + "x" * 50)
    lg.line("last")
    sizes = os.path.getsize(small), os.path.getsize(small + ".1")
    assert sizes[0] <= 2000 and 2000 < sizes[1] < 2200, sizes
    with open(small) as f:
        assert f.read().splitlines()[-1].endswith("last")
    os.chmod(small, 0o644)
    lg.tighten()
    assert os.stat(small).st_mode & 0o777 == 0o600
    print("PASS [H12] log lines: verb, action, id, size (bounded); rotated to .1 past the cap; tightened to 0600")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    print(f"host classes under Python {sys.version.split()[0]}")
    cwd = os.getcwd()
    os.chdir(TMP)
    checks = (check_link_frames, check_link_deep_nesting, check_unrelayable_reply, check_link_corrupt_length, check_link_send_cap, check_link_epipe_eof, check_hub_bad_lines,
              check_hub_long_line, check_hub_slow_reader, check_hub_accept_failure, check_pending, check_registry, check_registry_deep,
              check_registry_concurrent, check_listener, check_listener_device, check_log_no_forged_lines, check_host_identify, check_host_fallback, check_host_reidentify_fails, check_host_late_and_heartbeat,
              check_host_clocks,
              check_log)
    try:
        for check in checks:
            try:
                check()
            except Exception:
                failed.append(check.__name__)
                print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    finally:
        os.chdir(cwd)
        shutil.rmtree(TMP, ignore_errors=True)
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
