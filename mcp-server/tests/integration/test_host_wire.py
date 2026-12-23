"""The native host as a subprocess, a fake extension on its stdio, the real transport over real sockets (H1-H12, TR1-TR6 end to end). Run: cd mcp-server && uv run python3 tests/integration/test_host_wire.py"""

# The host runs under BM_HOST_PYTHON (HOST_PYTHON), e.g. /usr/bin/python3 (3.9, what the browser may start it with), else
# this interpreter; BM_HOST names another host entry (default: native-host/host.py).
# Every host gets a private run dir of its own under TMPDIR (TAB_MANAGER_DIR), never the live one; socket paths there must
# stay under AF_UNIX's 104 bytes, so the run dirs have short names and the identities are one letter.
import atexit
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
TESTS = os.path.dirname(HERE)
SERVER = os.path.dirname(TESTS)
ROOT = os.path.dirname(SERVER)
NATIVE = os.path.join(ROOT, "native-host")
sys.path.insert(0, SERVER)
sys.path.insert(0, TESTS)
sys.path.insert(0, os.path.join(TESTS, "unit"))

from browser_manage.core.clock import SystemClock  # noqa: E402
from browser_manage.core.reply import ExtFailure, Ok  # noqa: E402
from browser_manage.shared import contract as C  # noqa: E402
from browser_manage.transport.client import ExtensionClient  # noqa: E402
from host_proc import start_host  # noqa: E402
from test_host_names import Browser  # noqa: E402

HOST = os.environ.get("BM_HOST") or os.path.join(NATIVE, "host.py")
HOST_PYTHON = os.environ.get("BM_HOST_PYTHON") or os.environ.get("HOST_PYTHON") or sys.executable
REGISTRY_NAME, LOG_NAME = "tab-manager-registry.json", "tab-manager-host.log"
TOO_LARGE = "request too large: native messaging carries at most 1MB per message to the extension (send less code or smaller files)"
# Ceilings for waits on real processes: far above what each takes (milliseconds), far below a hang
SETTLE_S = 10
EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop"
BIG = 3_000_000
DIRS: list[str] = []
atexit.register(lambda: [shutil.rmtree(d, ignore_errors=True) for d in DIRS])


# A private short dir for run dirs when TMPDIR is too long (removed at exit with the run dirs)
SHORT_ROOT = tempfile.mkdtemp(prefix="bmw", dir="/tmp")
DIRS.append(SHORT_ROOT)


def run_dir(tag: str) -> str:
    """A fresh private run dir with a short name under TMPDIR (its sockets must fit AF_UNIX's 104 bytes)."""
    # Sockets must fit AF_UNIX's 104 bytes: a long TMPDIR (a deep checkout's scratch dir) falls back to a short /tmp dir
    root = tempfile.gettempdir()
    if len(os.path.join(root, f"{tag}999", "tab-manager-e-p.sock").encode()) >= 104:
        root = SHORT_ROOT
    for i in range(1000):
        path = os.path.join(root, f"{tag}{i}")
        try:
            os.mkdir(path, 0o700)
        except FileExistsError:
            continue
        DIRS.append(path)
        if len(os.path.join(path, "tab-manager-e-p.sock").encode()) >= 104:
            raise SystemExit(f"TMPDIR {root} is too long for AF_UNIX socket paths: set a shorter TMPDIR")
        return path
    raise SystemExit(f"no free run dir name under {root}")


def frame(obj: Any) -> bytes:
    """One native messaging frame (native-endian length, then JSON)."""
    data = json.dumps(obj).encode() if not isinstance(obj, bytes) else obj
    return struct.pack("=I", len(data)) + data


def wait_for(cond: Any, timeout: float = SETTLE_S) -> bool:
    """Poll cond until it holds or timeout passes."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


class Ext:
    """The browser's end of one host: it starts host.py, identifies, and answers each request by its action."""

    def __init__(self, run: str, profile: str = "p", name: str | None = "work", version: str | None = "4.0.0",
                 protocol: int | None = 1, read: bool = True, identify: bool = True, tag: str = "", browsers: str | None = None,
                 browser: str = "e") -> None:
        """Start the host with TAB_MANAGER_DIR=run; browsers: the user data dir it may look in (default: a missing one)."""
        self.run, self.tag = run, tag
        self.proc = start_host([HOST_PYTHON, HOST, f"chrome-extension://{EXTENSION_ID}/"], run, browsers, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.lock = threading.Lock()
        self.frames: list[tuple[int, Any]] = []
        self.held: dict[str, dict[str, Any]] = {}
        # gather > 0: getTabs requests are held until that many came, then answered last-come first
        self.gather, self.gathered, self.gather_lock = 0, [], threading.Lock()
        if read:
            threading.Thread(target=self.loop, daemon=True).start()
        if identify:
            payload: dict[str, Any] = {"browser": browser, "profile": profile, "name": name}
            if version is not None:
                payload["version"] = version
            if protocol is not None:
                payload["protocol"] = protocol
            self.send({"action": "identify", "payload": payload})

    def write(self, data: bytes) -> None:
        """Raw bytes to the host's stdin (dropped once the port is closed)."""
        with self.lock:
            if self.proc.stdin and not self.proc.stdin.closed:
                self.proc.stdin.write(data)
                self.proc.stdin.flush()

    def send(self, msg: Any) -> None:
        """One message to the host."""
        self.write(frame(msg))

    def close(self) -> None:
        """Close the port (stdin EOF), as the browser does when the extension goes away."""
        with self.lock:
            if self.proc.stdin:
                self.proc.stdin.close()

    def loop(self) -> None:
        """Read the host's frames and answer each in its own thread (so answers can come out of order)."""
        out = self.proc.stdout
        assert out
        while True:
            head = out.read(4)
            if len(head) < 4:
                return
            length = struct.unpack("=I", head)[0]
            msg = json.loads(out.read(length))
            self.frames.append((length, msg))
            threading.Thread(target=self.answer, args=(msg,), daemon=True).start()

    def reply(self, rid: Any, result: Any) -> None:
        """Answer one request."""
        self.send({"id": rid, "result": result})

    def answer(self, msg: dict[str, Any]) -> None:
        """What the extension answers, by action."""
        action, payload, rid = msg.get("action"), msg.get("payload"), msg.get("id")
        if action == "ping":
            return self.reply("ping" if rid == "ping" else rid, "pong")
        if action == "hold":
            self.held[rid] = msg
            return None
        if action == "getTabs" and self.gather:
            return self.answer_gathered(msg)
        if action == "getTabs":
            return self.reply(rid, {"echo": payload, "by": self.tag} if self.tag else payload)
        if action == "split":
            data = frame({"id": rid, "result": payload})
            for piece in (data[:2], data[2:4], data[4:100], data[100:]):
                self.write(piece)
                time.sleep(0.1)
            return None
        results = {"getTabsWithMemory": "x" * BIG, "secret": {"text": "SECRET-RESULT-8231"},
                   "runScript": {"len": len((payload or {}).get("code", ""))}}
        return self.reply(rid, results.get(action, payload))

    def answer_gathered(self, msg: dict[str, Any]) -> None:
        """Hold a getTabs until `gather` of them came, then answer them all in the reverse of the order they came in."""
        with self.gather_lock:
            self.gathered.append(msg)
            batch = list(self.gathered) if len(self.gathered) >= self.gather else []
            if batch:
                self.gathered, self.gather = [], 0
        # Out of order, every time: only routing by id gives each client its own reply
        for m in reversed(batch):
            self.reply(m.get("id"), m.get("payload"))

    def requests(self, action: str) -> list[tuple[int, Any]]:
        """The frames of one action the host sent."""
        return [(n, m) for n, m in self.frames if m.get("action") == action]


def registry(run: str) -> dict[str, Any]:
    """The registry file as it is now ({} while missing or mid-write)."""
    try:
        with open(os.path.join(run, REGISTRY_NAME)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def host_log(run: str) -> str:
    """The hosts' log in a run dir."""
    try:
        with open(os.path.join(run, LOG_NAME), encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def mentions(log: str, rid: str) -> int:
    """How many times the log names this id (s12-3 is not s12-34)."""
    return len(re.findall(r"(?<![\w-])" + re.escape(rid) + r"(?![\w-])", log))


def registered(run: str, key: str, pid: int) -> dict[str, Any] | None:
    """The entry under key once it names pid and its socket exists."""
    e = registry(run).get(key)
    return e if isinstance(e, dict) and e.get("pid") == pid and e.get("sock") and os.path.exists(e["sock"]) else None


def started(ext: Ext, key: str = "e-p") -> dict[str, Any]:
    """Wait for ext's host to register under key."""
    assert wait_for(lambda: registered(ext.run, key, ext.proc.pid)), (registry(ext.run), host_log(ext.run)[-800:])
    e = registered(ext.run, key, ext.proc.pid)
    assert e
    return e


def raw_lines(sock: str, data: bytes, n: int, timeout: float = SETTLE_S) -> list[Any]:
    """Send raw bytes on one connection and read n reply lines."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        s.connect(sock)
        s.sendall(data)
        buf = b""
        while buf.count(b"\n") < n:
            chunk = s.recv(1 << 16)
            assert chunk, f"host closed the socket after {buf[:300]!r}"
            buf += chunk
    return [json.loads(line) for line in buf.split(b"\n")[:n]]


def connect(sock: str, timeout: float = SETTLE_S) -> socket.socket:
    """A raw client connection."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    s.connect(sock)
    return s


def read_line(s: socket.socket) -> Any:
    """One reply line from a raw connection."""
    buf = b""
    while not buf.endswith(b"\n"):
        chunk = s.recv(1 << 16)
        assert chunk, f"closed after {buf[:200]!r}"
        buf += chunk
    return json.loads(buf)


def line(rid: Any, action: str, payload: Any) -> bytes:
    """One request line."""
    return json.dumps({"id": rid, "action": action, "payload": payload}).encode() + b"\n"


def exited(ext: Ext, timeout: float = SETTLE_S) -> int | None:
    """The host's exit status, or None if it still runs after timeout."""
    try:
        return ext.proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        return None


class World:
    """The main host ("e-p", popup name work) and a second profile's ("e-s", home) in one run dir, and a client."""

    def __init__(self) -> None:
        """Start both hosts (the log made 0644 first: the host must tighten it)."""
        self.run = run_dir("i")
        with open(os.path.join(self.run, LOG_NAME), "w") as f:
            f.write("an older line\n")
        os.chmod(os.path.join(self.run, LOG_NAME), 0o644)
        self.ext = Ext(self.run)
        self.entry = started(self.ext)
        self.home = Ext(self.run, profile="s", name="home")
        started(self.home, "e-s")
        self.client = ExtensionClient(clock=time, run_dir=self.run)

    def call(self, action: str, payload: dict[str, Any], profile: str | None = "work") -> Any:
        """ExtensionClient.call; raising fails the test (TR4)."""
        return self.client.call(action, payload, profile=profile)


def check_start(w: World) -> None:
    """[H10] identify: a 0600 socket in the 0700 run dir, the registry entry (with ext_version/protocol), registry and log 0600."""
    e, run = w.entry, w.run
    assert e["sock"] == os.path.join(run, "tab-manager-e-p.sock"), e
    assert {k: e[k] for k in ("browser", "profile", "name", "pid", "ext_version", "protocol")} == \
        {"browser": "e", "profile": "p", "name": "work", "pid": w.ext.proc.pid, "ext_version": "4.0.0", "protocol": 1}, e
    assert isinstance(e["last_seen"], (int, float)) and abs(e["last_seen"] - time.time()) < 60, e
    modes = {p: oct(os.stat(p).st_mode & 0o777) for p in (e["sock"], os.path.join(run, REGISTRY_NAME), os.path.join(run, LOG_NAME))}
    assert set(modes.values()) == {"0o600"}, modes
    assert os.stat(run).st_mode & 0o777 == 0o700, oct(os.stat(run).st_mode)
    py = subprocess.run([HOST_PYTHON, "-c", "import sys; print(sys.version.split()[0])"], capture_output=True, text=True).stdout.strip()
    print(f"PASS [H10] host ({os.path.basename(HOST)}, Python {py}) registered e-p with ext_version/protocol; socket, registry, log 0600")


def check_round_trip(w: World) -> None:
    """[TR4] a call through the real socket and host comes back Ok; profiles() lists both live hosts."""
    got = w.call("getTabs", {"n": 1})
    assert got == Ok({"n": 1}), got
    assert sorted(f"{p['browser']}-{p['profile']}" for p in w.client.profiles()) == ["e-p", "e-s"], w.client.profiles()
    print("PASS [TR4] socket round trip through the real host: Ok(value); both live profiles listed")


def check_names(w: World) -> None:
    """[TR1] a call names its profile by popup name; a rename updates the registry live; no profile fails fast listing them."""
    t0 = time.monotonic()
    got = w.call("getTabs", {}, profile=None)
    assert isinstance(got, ExtFailure) and got.message.startswith("no profile given: pass profile (--profile=...), one of ") and \
        "'work (e-p)'" in got.message and "'home (e-s)'" in got.message and time.monotonic() - t0 < 3, got
    w.ext.send({"action": "rename", "payload": {"name": "Day Job"}})
    assert wait_for(lambda: registry(w.run).get("e-p", {}).get("name") == "dayjob"), registry(w.run)
    assert w.call("getTabs", {"n": "renamed"}, profile="dayjob") == Ok({"n": "renamed"})
    got = w.call("getTabs", {}, profile="work")
    assert isinstance(got, ExtFailure) and got.message.startswith("Profile 'work' not found. Active: "), got
    w.ext.send({"action": "rename", "payload": {"name": "work"}})
    assert wait_for(lambda: registry(w.run).get("e-p", {}).get("name") == "work"), registry(w.run)
    print("PASS [TR1] profile by popup name; a rename moves it live; no profile fails fast listing every live one")


def check_concurrent(w: World) -> None:
    """[H8] [R7-T-5] 20 concurrent clients, answered in the reverse of the order their requests reached the extension, each get their own reply."""
    results: dict[int, Any] = {}
    w.ext.gather = 20

    def worker(i: int) -> None:
        results[i] = w.call("getTabs", {"n": i})
    threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(SETTLE_S * 2)
    assert all(results.get(i) == Ok({"n": i}) for i in range(20)), results
    print("PASS [H8] [R7-T-5] 20 concurrent clients, answered last-come first once all had come: each got its own reply")


def check_big_reply(w: World) -> None:
    """[TR2] a 3 MB reply arrives whole (many reads, one deadline)."""
    got = w.call("getTabsWithMemory", {})
    assert isinstance(got, Ok) and got.value == "x" * BIG, str(got)[:200]
    print("PASS [TR2] a 3 MB reply arrives whole")


def check_bad_requests(w: World) -> None:
    """[H7] lines that aren't JSON objects get `bad request: ...` and the client stays; [H3] a non-object message is skipped."""
    got = raw_lines(w.entry["sock"], b'[1, 2]\nnull\n5\n"x"\n{oops\n' + line("ok", "echo", {"a": 1}), 6)
    assert got[:4] == [{"id": None, "result": {"error": "bad request: not a JSON object"}}] * 4, got
    assert got[4] == {"id": None, "result": {"error": "bad request: not JSON"}} and got[5] == {"id": "ok", "result": {"a": 1}}, got
    w.ext.send([1, 2])
    w.ext.send("text")
    assert w.call("getTabs", {"alive": 1}) == Ok({"alive": 1})
    assert w.ext.proc.poll() is None
    print("PASS [H7] bad request lines answered with BASE's errors on the same connection; [H3] non-object messages skipped")


def check_split_frame(w: World) -> None:
    """[H1] a frame that arrives in pieces (its length header split too) waits for the rest, then routes."""
    payload = {"k": "v" * 5000}
    assert raw_lines(w.entry["sock"], line("sp", "split", payload), 1) == [{"id": "sp", "result": payload}]
    print("PASS [H1] a reply frame written in four pieces (header split) is reassembled and routed")


def check_frames_behind_bad(w: World) -> None:
    """[H3] an undecodable frame is skipped and the frames behind it in the same read still drain."""
    a, b = connect(w.entry["sock"]), connect(w.entry["sock"])
    try:
        a.sendall(line("A", "hold", {}))
        b.sendall(line("B", "hold", {}))
        assert wait_for(lambda: len(w.ext.held) >= 2), w.ext.held
        (ra, ma), (rb, mb) = [(rid, m) for rid, m in w.ext.held.items()][:2]
        w.ext.held.clear()
        w.ext.write(frame({"id": ra, "result": "first"}) + struct.pack("=I", 3) + b"{x}" + frame([1, 2]) + frame({"id": rb, "result": "second"}))
        got = {read_line(a)["result"], read_line(b)["result"]}
        assert got == {"first", "second"}, got
    finally:
        a.close()
        b.close()
    assert w.ext.proc.poll() is None
    print("PASS [H3] an undecodable and a non-object frame between two replies: both replies still delivered")


def check_oversized(w: World) -> None:
    """[H4] a request over 1 MiB is refused per request (the port stays); [TR6] the client refuses it before connecting."""
    s = connect(w.entry["sock"])
    try:
        s.sendall(line("big", "echo", {"code": "x" * C.MAX_TO_EXTENSION_BYTES}))
        assert read_line(s) == {"id": "big", "result": {"error": TOO_LARGE, "retryable": False}}
        s.sendall(line("after", "echo", {"n": 2}))
        assert read_line(s) == {"id": "after", "result": {"n": 2}}
    finally:
        s.close()
    got = w.call("runScript", {"tabId": 1, "code": "x" * C.MAX_TO_EXTENSION_BYTES})
    assert isinstance(got, ExtFailure) and got.message.startswith("request too large (1024 KB): ") and got.fields == {"retryable": False}, got
    near = C.MAX_TO_EXTENSION_BYTES - 300
    assert w.call("runScript", {"tabId": 1, "code": "x" * near}) == Ok({"len": near})
    assert max(n for n, _ in w.ext.frames) <= C.MAX_TO_EXTENSION_BYTES and w.ext.proc.poll() is None
    print("PASS [H4] [TR6] over 1 MiB: refused by the host per request (BASE text, client kept) and by the client before connecting")


def check_exact_cap() -> None:
    """[H4] a message to the extension of exactly 1 MiB goes; one byte more is refused (the browser would close the port)."""
    ext = Ext(run_dir("q"), profile="q")
    try:
        sock = started(ext, "e-q")["sock"]
        s = connect(sock)
        s.sendall(line(1, "echo", {"code": ""}))
        assert read_line(s)["result"] == {"code": ""}
        base = ext.requests("echo")[-1][0]
        fill = "x" * (C.MAX_TO_EXTENSION_BYTES - base)
        s.sendall(line(2, "echo", {"code": fill}))
        assert read_line(s)["result"] == {"code": fill}
        assert ext.requests("echo")[-1][0] == C.MAX_TO_EXTENSION_BYTES, ext.requests("echo")[-1][0]
        s.sendall(line(3, "echo", {"code": fill + "x"}))
        assert read_line(s) == {"id": 3, "result": {"error": TOO_LARGE, "retryable": False}}
        assert len(ext.requests("echo")) == 2 and ext.proc.poll() is None
        s.close()
    finally:
        ext.close()
        exited(ext)
    print("PASS [H4] exactly 1 MiB to the extension is sent; 1 MiB + 1 byte is refused, the port kept")


def check_long_line(w: World) -> None:
    """[H6] a client whose line passes 2 MiB without a newline is dropped; the others carry on."""
    s = connect(w.entry["sock"])
    try:
        try:
            s.sendall(b"x" * (C.CLIENT_LINE_MAX_BYTES + 4096))
            end = s.recv(1 << 16)
        except socket.timeout:
            raise AssertionError("the host kept a client whose line passed the limit without a newline") from None
        except OSError:
            end = b""
        assert end == b"", end[:100]
    finally:
        s.close()
    assert w.call("getTabs", {"n": "after"}) == Ok({"n": "after"})
    print("PASS [H6] a line past 2 MiB without a newline drops that client; the next call is served")


def check_stalled_reader(w: World) -> None:
    """[H8] a client that never reads its 3 MB reply holds up nobody else."""
    s = connect(w.entry["sock"])
    try:
        s.sendall(line(1, "getTabsWithMemory", {}))
        assert wait_for(lambda: w.ext.requests("getTabsWithMemory"))
        time.sleep(0.3)
        t0 = time.monotonic()
        assert w.call("getTabs", {"n": "next"}) == Ok({"n": "next"})
        # Behind the stalled client it would wait out the call's whole budget (10 s)
        assert time.monotonic() - t0 < 3, time.monotonic() - t0
    finally:
        s.close()
    print("PASS [H8] a client that never reads a 3 MB reply doesn't block another client")


def check_late_reply(w: World) -> None:
    """[H9] a reply whose client left is logged by id and dropped, never handed to anyone else."""
    w.ext.held.clear()
    s = connect(w.entry["sock"])
    s.sendall(line("late", "hold", {}))
    assert wait_for(lambda: w.ext.held)
    rid = next(iter(w.ext.held))
    w.ext.held.clear()
    s.close()
    other = connect(w.entry["sock"], timeout=0.5)
    before = mentions(host_log(w.run), rid)
    w.ext.reply(rid, {"late": True})
    assert wait_for(lambda: mentions(host_log(w.run), rid) > before), host_log(w.run)[-500:]
    try:
        stray = other.recv(1 << 16)
    except socket.timeout:
        stray = b""
    other.close()
    assert stray == b"", stray
    assert w.call("getTabs", {"after": 1}) == Ok({"after": 1})
    print("PASS [H9] a late reply (its client gone) is logged by id and dropped; the next call gets its own answer")


def check_log_privacy(w: World) -> None:
    """[H12] the log gets actions, ids and sizes, never payload, result or bad-line bytes."""
    lines = len(host_log(w.run).splitlines())
    s = connect(w.entry["sock"])
    try:
        s.sendall(line("sec", "secret", {"code": "SECRET-PAYLOAD-4417"}))
        assert read_line(s)["result"] == {"text": "SECRET-RESULT-8231"}
        s.sendall(b"{SECRET-LINE-5530\n")
        assert read_line(s)["result"]["error"] == "bad request: not JSON"
    finally:
        s.close()
    w.ext.write(frame(b"{SECRET-FRAME-9902"))
    assert w.call("getTabs", {"n": "SECRET-ARG-1234"}) == Ok({"n": "SECRET-ARG-1234"})
    log = host_log(w.run)
    leaked = [x for x in ("SECRET-PAYLOAD-4417", "SECRET-RESULT-8231", "SECRET-LINE-5530", "SECRET-FRAME-9902", "SECRET-ARG-1234") if x in log]
    # Not vacuous: the host did log these messages (by id and size)
    assert not leaked and len(log.splitlines()) >= lines + 3, (leaked, log[-600:])
    print("PASS [H12] the host logged these messages by id and size, with no payload, result, bad line or bad frame bytes")


def check_deep_reply(w: World) -> None:
    """[H3] [R6-PY-E3] a reply nested deeper than json can recurse never takes the host down: its client gets an error (3.9-3.13) or all of it (3.14+)."""
    w.ext.held.clear()
    s = connect(w.entry["sock"], timeout=1)
    s.sendall(line("deep", "hold", {}))
    assert wait_for(lambda: w.ext.held)
    rid = next(iter(w.ext.held))
    w.ext.held.clear()
    depth = 100_000
    w.ext.write(frame(b'{"id": "' + rid.encode() + b'", "result": ' + b"[" * depth + b"]" * depth + b"}"))
    assert w.call("getTabs", {"after": "deep"}) == Ok({"after": "deep"})
    assert w.ext.proc.poll() is None, (w.ext.proc.returncode, host_log(w.run)[-600:])
    try:
        got = s.recv(1 << 16)
    except socket.timeout:
        got = b""
    s.close()
    error = b'{"id": "deep", "result": {"error": "reply could not be relayed: '
    assert got.startswith(error) or got.startswith(b'{"id": "deep", "result": [[['), got[:200]
    print(f"PASS [H3] [R6-PY-E3] a reply nested 100000 deep is {'answered as an error' if got.startswith(error) else 'relayed'}; "
          "the host stays up and the next call is answered")


def check_forged_log(w: World) -> None:
    """[H12] a newline in an action (a client's refused request, or an extension message) can't forge a host log line."""
    s = connect(w.entry["sock"])
    try:
        s.sendall(line("big", "evil\nFAKE CLIENT LINE", {"code": "x" * C.MAX_TO_EXTENSION_BYTES}))
        assert read_line(s) == {"id": "big", "result": {"error": TOO_LARGE, "retryable": False}}
    finally:
        s.close()
    w.ext.send({"action": "evil\nFAKE EXT LINE", "id": "e\nFAKE EXT ID", "payload": {}})
    assert w.call("getTabs", {"n": "forge"}) == Ok({"n": "forge"})
    forged = [ln for ln in host_log(w.run).splitlines() if ln.startswith("FAKE")]
    assert not forged, forged
    print("PASS [H12] newlines in a client's or the extension's action don't forge host log lines")


def check_registry_unwritable(w: World) -> None:
    """[H10] a registry write that fails (the run dir turned read-only) is logged; the host keeps serving."""
    before = len(host_log(w.run).splitlines())
    os.chmod(w.run, 0o500)
    try:
        w.ext.send({"action": "rename", "payload": {"name": "Work"}})
        assert wait_for(lambda: any("registry" in ln.lower() for ln in host_log(w.run).splitlines()[before:])), host_log(w.run)[-500:]
        assert w.call("getTabs", {"n": "still up"}) == Ok({"n": "still up"})
        assert w.ext.proc.poll() is None
    finally:
        os.chmod(w.run, 0o700)
    print("PASS [H10] a failed registry write is logged, the host keeps serving")


def check_old_extension(w: World) -> None:
    """[H10] an extension that sends no version/protocol (BASE's) still registers and is served; its entry lacks both."""
    old = Ext(w.run, profile="o", name="old", version=None, protocol=None, tag="old")
    try:
        e = started(old, "e-o")
        assert "ext_version" not in e and "protocol" not in e, e
        assert w.call("getTabs", {"n": 1}, profile="old") == Ok({"echo": {"n": 1}, "by": "old"})
    finally:
        old.close()
        assert exited(old) == 0
    print("PASS [H10] BASE's extension (identify without version/protocol) registers without them and is served")


def check_restart(w: World) -> None:
    """[H11] [H10] the browser starts a new host for the profile before the old one exits: the old one's exit keeps the new socket and entry."""
    sock = w.entry["sock"]
    new = Ext(w.run, tag="new")
    assert wait_for(lambda: registered(w.run, "e-p", new.proc.pid)), registry(w.run)
    w.ext.close()
    assert exited(w.ext) == 0, w.ext.proc.returncode
    assert os.path.exists(sock), "the old host removed the new host's socket"
    assert registry(w.run)["e-p"]["pid"] == new.proc.pid, registry(w.run)
    assert w.call("getTabs", {"n": 1}) == Ok({"echo": {"n": 1}, "by": "new"})
    w.ext = new
    print("PASS [H11] [H10] an old host's exit leaves the new host's socket and registry entry")


def check_eof(w: World) -> None:
    """[H10] stdin EOF exits 0 and removes this host's socket and entry only (another profile's stays)."""
    sock = registry(w.run)["e-p"]["sock"]
    w.ext.close()
    assert exited(w.ext) == 0, w.ext.proc.returncode
    assert not os.path.exists(sock), "socket left behind"
    reg = registry(w.run)
    assert "e-p" not in reg and reg.get("e-s", {}).get("pid") == w.home.proc.pid, reg
    w.home.close()
    assert exited(w.home) == 0
    assert "e-s" not in registry(w.run)
    print("PASS [H10] EOF exits 0, removing this host's socket and entry; another profile's entry stays until its own exit")


def check_epipe() -> None:
    """[H5] a broken stdout (the browser went away mid-write) exits 0."""
    ext = Ext(run_dir("r"), profile="r", read=False)
    try:
        sock = started(ext, "e-r")["sock"]
        assert ext.proc.stdout
        ext.proc.stdout.close()
        s = connect(sock)
        s.sendall(line(1, "echo", {"x": 1}))
        assert exited(ext) == 0, ext.proc.returncode
        s.close()
    finally:
        if ext.proc.poll() is None:
            ext.proc.kill()
    print("PASS [H5] EPIPE on stdout exits 0")


def check_corrupt_length() -> None:
    """[H2] a frame length past 64 MiB is a corrupt stream: exit 1; one of exactly 64 MiB is waited for."""
    ext = Ext(run_dir("c"), profile="c")
    try:
        started(ext, "e-c")
        ext.write(struct.pack("=I", C.MAX_FROM_EXTENSION_BYTES))
        time.sleep(0.5)
        assert ext.proc.poll() is None, "a 64 MiB frame length is legal: the host must wait for its bytes"
    finally:
        ext.close()
        exited(ext)
    ext = Ext(run_dir("c"), profile="c")
    try:
        started(ext, "e-c")
        ext.write(struct.pack("=I", C.MAX_FROM_EXTENSION_BYTES + 1))
        assert exited(ext) == 1, ext.proc.returncode
    finally:
        if ext.proc.poll() is None:
            ext.proc.kill()
    print("PASS [H2] a frame length of 64 MiB + 1 exits 1; exactly 64 MiB is waited for")


def check_bad_run_dir() -> None:
    """Host main(): a run dir that isn't a private dir of ours (a symlink, a file) exits 1 with a reason on stderr."""
    base = run_dir("b")
    real = os.path.join(base, "real")
    os.mkdir(real, 0o700)
    link, plain = os.path.join(base, "link"), os.path.join(base, "file")
    os.symlink(real, link)
    with open(plain, "w"):
        pass
    for bad in (link, plain):
        ext = Ext(bad, identify=False)
        code = exited(ext)
        err = ext.proc.stderr.read().decode() if ext.proc.stderr else ""
        assert code == 1 and bad in err, (bad, code, err)
        assert not os.path.exists(os.path.join(real, REGISTRY_NAME)) and not os.listdir(real), os.listdir(real)
    print("PASS host main: a symlinked or non-directory run dir exits 1 naming it on stderr, nothing written")


def check_browser_name() -> None:
    """[H13] [H15] the browser's own name for the profile reaches the registry without a pong, and a call can use it, whatever its case."""
    run, browser = run_dir("n"), Browser({"Profile 1": "Emergent"})
    DIRS.append(browser.udd)
    browser.make("Profile 1", "p", ext_id=EXTENSION_ID)
    ext = Ext(run, name=None, browsers=browser.udd)
    try:
        started(ext)
        assert wait_for(lambda: registry(run)["e-p"].get("browser_name") == "Emergent"), registry(run)
        client = ExtensionClient(clock=SystemClock(), run_dir=run)
        assert client.call("getTabs", {"n": 1}, profile="emergent") == Ok({"n": 1})
        assert client.call("getTabs", {"n": 1}, profile="e/Emergent") == Ok({"n": 1})
        got = client.call("getTabs", {}, profile="Profile 1")
        assert isinstance(got, ExtFailure) and got.message == "Profile 'Profile 1' not found. Active: ['Emergent (e-p)']", got
        assert os.stat(os.path.join(run, "tab-manager-names.json")).st_mode & 0o777 == 0o600
    finally:
        ext.close()
        exited(ext)
    print("PASS [H13] [H15] real host: the browser's name is found beside the loop, registered at once and usable; the folder name isn't")


def check_added_again() -> None:
    """[H15] [NM1] an add-on without a known folder (Firefox) added again keeps its popup name; offline, no other browser gets it."""
    run, chrome = run_dir("f"), Browser({"Default": "Research"})
    DIRS.append(chrome.udd)
    chrome.make("Default", "c", ext_id=EXTENSION_ID)
    client = ExtensionClient(clock=SystemClock(), run_dir=run)
    running: list[Ext] = []

    def host(profile: str, **kw: Any) -> Ext:
        ext = Ext(run, profile, **{"name": "research", "browser": "firefox", **kw})
        running.append(ext)
        started(ext, f"{kw.get('browser', 'firefox')}-{profile}")
        return ext

    def stop(ext: Ext) -> None:
        running.remove(ext)
        ext.close()
        exited(ext)
    try:
        stop(host("old"))
        new = host("new")
        assert client.call("getTabs", {"n": 2}, profile="research") == Ok({"n": 2}), "the old id made it ambiguous"
        twin = host("two")
        got = client.call("getTabs", {}, profile="research")
        assert isinstance(got, ExtFailure) and "matches several" in got.message, got
        stop(new)
        stop(twin)
        host("c", browser="chrome", name=None, browsers=chrome.udd)
        assert wait_for(lambda: registry(run)["chrome-c"].get("browser_name") == "Research"), registry(run)
        got = client.call("getTabs", {}, profile="research")
        assert isinstance(got, ExtFailure) and got.message == "Profile 'research' not found. Active: ['Research (chrome-c)']", got
    finally:
        for ext in list(running):
            stop(ext)
    print("PASS [H15] [NM1] an add-on added again is found by its popup name; two online are ambiguous; offline, no other profile is taken")


def main() -> None:
    """Run every check against one long-lived pair of hosts, then the ones that need their own host; list the failures."""
    failed = []
    w = World()
    checks: list[Any] = [check_start, check_round_trip, check_names, check_concurrent, check_big_reply, check_bad_requests,
                         check_split_frame, check_frames_behind_bad, check_oversized, check_long_line, check_stalled_reader,
                         check_late_reply, check_log_privacy, check_deep_reply, check_forged_log, check_registry_unwritable, check_old_extension, check_restart,
                         check_eof]
    for check in checks:
        try:
            check(w)
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    for solo in (check_exact_cap, check_epipe, check_corrupt_length, check_bad_run_dir, check_browser_name, check_added_again):
        try:
            solo()
        except Exception:
            failed.append(solo.__name__)
            print(f"FAIL {solo.__name__}\n{traceback.format_exc()}")
    for ext in (w.ext, w.home):
        if ext.proc.poll() is None:
            ext.close()
            exited(ext)
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
