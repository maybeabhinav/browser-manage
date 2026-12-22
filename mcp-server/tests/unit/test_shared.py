"""shared/runtime.py and shared/wire.py, both copies (the server's and native-host/bm_shared/), stdlib only: runs on Python 3.9 too. Run: cd mcp-server && uv run python3 tests/unit/test_shared.py (and /usr/bin/python3 tests/unit/test_shared.py)"""

# The host imports its copies under the macOS system Python (3.9): this file stays 3.9-syntax and imports nothing outside
# the standard library, so scripts/test.sh py39 runs it as is.
from __future__ import annotations

import contextlib
import importlib
import json
import os
import shutil
import struct
import sys
import tempfile
import traceback
from typing import Any, Iterator

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.dirname(os.path.dirname(HERE))
NATIVE = os.path.join(os.path.dirname(SERVER), "native-host")
sys.path.insert(0, SERVER)
sys.path.insert(0, NATIVE)

# Each copy as (runtime, wire, contract)
COPIES = {pkg: tuple(importlib.import_module(f"{pkg}.{m}") for m in ("runtime", "wire", "contract"))
          for pkg in ("bm_shared", "browser_manage.shared")}
TMP = tempfile.mkdtemp(prefix="s")


class Foreign:
    """A stat result whose owner is another user (everything else as the real one)."""

    def __init__(self, st: Any) -> None:
        """Wrap st."""
        self._st = st

    def __getattr__(self, name: str) -> Any:
        """st_uid of another user; the rest as is."""
        return self._st.st_uid + 1 if name == "st_uid" else getattr(self._st, name)

    def __getitem__(self, i: int) -> Any:
        """Indexing like a stat_result (index 4 is st_uid)."""
        return self._st.st_uid + 1 if i == 4 else self._st[i]


@contextlib.contextmanager
def foreign(path: str) -> Iterator[None]:
    """os.stat/lstat/fstat report path's inode as another user's while inside (owner checks need no root to test)."""
    st0 = os.lstat(path)
    ident = (st0.st_dev, st0.st_ino)
    saved = os.stat, os.lstat, os.fstat

    def wrap(fn: Any) -> Any:
        def patched(*args: Any, **kwargs: Any) -> Any:
            st = fn(*args, **kwargs)
            return Foreign(st) if (st.st_dev, st.st_ino) == ident else st
        return patched
    os.stat, os.lstat, os.fstat = (wrap(f) for f in saved)  # type: ignore[assignment]
    try:
        yield
    finally:
        os.stat, os.lstat, os.fstat = saved  # type: ignore[assignment]


def raises(exc: Any, fn: Any, *args: Any) -> Any:
    """The exception fn(*args) raised; AssertionError when it raised none."""
    try:
        fn(*args)
    except exc as e:
        return e
    raise AssertionError(f"{getattr(fn, '__name__', fn)}{args!r:.80} raised no {exc}")


def frame(obj: Any) -> bytes:
    """One native messaging frame, built by hand (native-endian length, then BASE's JSON)."""
    data = obj if isinstance(obj, bytes) else json.dumps(obj).encode()
    return struct.pack("=I", len(data)) + data


def check_frames(runtime: Any, wire: Any, C: Any) -> None:
    """[H1] frames come out whole whatever the read sizes (length header split too); nothing until a frame is complete."""
    want = [{"id": "s1-1", "result": "x" * 20000}, {"id": "ping", "result": "pong"}, {"id": 2, "result": "\u00e9\u2028"}]
    stream = b"".join(frame(m) for m in want)
    for size in (1, 3, 7, 4096, len(stream)):
        r = wire.FrameReader()
        got = []
        for i in range(0, len(stream), size):
            r.feed(stream[i:i + size])
            while True:
                body = r.next()
                if body is None:
                    break
                got.append(json.loads(body))
        assert got == want, (size, [str(m)[:40] for m in got])
    r = wire.FrameReader()
    r.feed(frame(want[0])[:-1])
    assert r.next() is None
    assert wire.encode_frame(b'{"a": 1}') == struct.pack("=I", 8) + b'{"a": 1}'
    print("PASS [H1] FrameReader reassembles frames from reads of 1, 3, 7, 4096 bytes or all at once; waits on a partial one")


def check_frame_limit(runtime: Any, wire: Any, C: Any) -> None:
    """[H2] a frame length past 64 MiB is a corrupt stream (FrameTooLong); exactly 64 MiB is a frame to wait for."""
    r = wire.FrameReader()
    r.feed(struct.pack("=I", C.MAX_FROM_EXTENSION_BYTES))
    assert r.next() is None
    r = wire.FrameReader()
    r.feed(struct.pack("=I", C.MAX_FROM_EXTENSION_BYTES + 1))
    raises(wire.FrameTooLong, r.next)
    small = wire.FrameReader(limit=10)
    small.feed(struct.pack("=I", 11) + b"x" * 11)
    raises(wire.FrameTooLong, small.next)
    assert wire.MAX_FROM_EXTENSION_BYTES == C.MAX_FROM_EXTENSION_BYTES
    print("PASS [H2] FrameReader: a header of 64 MiB + 1 is FrameTooLong, 64 MiB waits for its bytes (also for a given limit)")


def check_lines(runtime: Any, wire: Any, C: Any) -> None:
    """[H6] lines split anywhere come out whole; an unterminated rest past the limit is LineTooLong, at the limit it waits."""
    reqs = [wire.request_line("a", "getTabs", {}), wire.request_line(7, "x", {"k": "v" * 300}), b"not json\n", b"\n"]
    stream = b"".join(reqs)
    for size in (1, 2, 5, 64, len(stream)):
        r = wire.LineReader()
        got: list[bytes] = []
        for i in range(0, len(stream), size):
            got.extend(r.feed(stream[i:i + size]))
        assert got == [x[:-1] for x in reqs], (size, got)
    r = wire.LineReader(limit=100)
    assert r.feed(b"x" * 100) == []
    assert r.feed(b"\n") == [b"x" * 100]
    r = wire.LineReader(limit=100)
    raises(wire.LineTooLong, r.feed, b"x" * 101)
    r = wire.LineReader(limit=100)
    assert r.feed(b"x" * 60) == []
    raises(wire.LineTooLong, r.feed, b"y" * 41)
    # Several complete lines in one chunk count against no limit; only the unterminated rest does
    r = wire.LineReader(limit=100)
    assert r.feed((b"z" * 90 + b"\n") * 5) == [b"z" * 90] * 5
    assert wire.CLIENT_LINE_MAX_BYTES == C.CLIENT_LINE_MAX_BYTES and wire.LineReader().feed(b"q" * C.CLIENT_LINE_MAX_BYTES) == []
    print("PASS [H6] LineReader: lines split anywhere, several per chunk; an unterminated rest past the limit is LineTooLong")


def check_codecs(runtime: Any, wire: Any, C: Any) -> None:
    """[H4] wire bytes are BASE's json.dumps defaults (the 1 MiB and 64 MiB caps count them); request/reply lines in BASE's shape."""
    for v in ({"a": [1, 2.5, None, True]}, "é", {"code": "x\ny"}, [], 0):
        assert wire.dumps(v) == json.dumps(v).encode("utf-8"), v
        assert wire.loads(wire.dumps(v)) == v
    raises(ValueError, wire.loads, b"{oops")
    raises(ValueError, wire.loads, b"\xff\xfe")
    line = wire.request_line("r1", "getTabs", {"tabId": 5})
    assert line.endswith(b"\n") and line.count(b"\n") == 1, line
    assert list(json.loads(line).items()) == [("id", "r1"), ("action", "getTabs"), ("payload", {"tabId": 5})], line
    out = wire.reply_line(None, {"error": "bad request: not JSON"})
    assert list(json.loads(out).items()) == [("id", None), ("result", {"error": "bad request: not JSON"})] and out.endswith(b"\n"), out
    assert wire.encode_line({"x": "a\nb"}).count(b"\n") == 1
    assert wire.PROTOCOL == 1
    print("PASS [H4] dumps/loads are BASE's json bytes; request and reply lines keep BASE's keys and order; protocol 1")


def check_socket_path(runtime: Any, wire: Any, C: Any) -> None:
    """[H11] socket names as BASE's; a socket path of 104 bytes or more goes to <fallback>/tab-manager-<uid>/, 103 stays put."""
    name = runtime.socket_name("edge", "54f24d93")
    assert name == "tab-manager-edge-54f24d93.sock", name
    fb = os.path.join(TMP, "fb")
    for total, fallback in ((103, False), (104, True), (150, True)):
        run = "/" + "r" * (total - len(name) - 2)
        assert len(os.path.join(run, name).encode()) == total
        got = runtime.socket_path(run, name, fb)
        want = os.path.join(fb, f"tab-manager-{os.getuid()}", name) if fallback else os.path.join(run, name)
        assert got == want, (total, got)
    assert not os.path.exists(fb), "socket_path only computes the path"
    assert runtime.SOCK_PATH_MAX == 104
    print("PASS [H11] socket_path: under 104 bytes in the run dir, else the per-user fallback dir (computed, not created)")


def check_private_dir(runtime: Any, wire: Any, C: Any) -> None:
    """[H11] private_dir: created 0700, ours tightened to 0700; a symlink, a file or another user's dir refused."""
    root = tempfile.mkdtemp(prefix="p", dir=TMP)
    new = runtime.private_dir(os.path.join(root, "a", "b"))
    assert os.stat(new).st_mode & 0o777 == 0o700, oct(os.stat(new).st_mode)
    loose = os.path.join(root, "loose")
    os.mkdir(loose)
    os.chmod(loose, 0o755)
    assert runtime.private_dir(loose) == loose and os.stat(loose).st_mode & 0o777 == 0o700
    os.symlink(loose, os.path.join(root, "link"))
    raises(PermissionError, runtime.private_dir, os.path.join(root, "link"))
    with open(os.path.join(root, "file"), "w"):
        pass
    raises(OSError, runtime.private_dir, os.path.join(root, "file"))
    with foreign(loose):
        raises(PermissionError, runtime.private_dir, loose)
    print("PASS [H11] private_dir: made 0700, ours tightened; symlink, file and another user's dir refused")


def check_names(runtime: Any, wire: Any, C: Any) -> None:
    """[H10] registry names: popup names per rules.profileName, socket-safe profile ids, keys, the run dir's file names."""
    for given, want in ((" Day Job! ", "dayjob"), ("Work_1-X", "work_1-x"), ("A" * 30, "a" * 24), ("", None), (None, None),
                        ("!!!", None), ("  ", None)):
        assert runtime.profile_name(given) == want, (given, runtime.profile_name(given))
    assert runtime.safe_profile("a/b c.d") == "a-b-c-d" and runtime.safe_profile("x" * 40) == "x" * 32
    assert runtime.entry_key("edge", "54f24d93") == "edge-54f24d93"
    assert runtime.registry_path("/r") == "/r/tab-manager-registry.json" and runtime.log_path("/r") == "/r/tab-manager-host.log"
    saved = os.environ.get("TAB_MANAGER_DIR")
    os.environ["TAB_MANAGER_DIR"] = "/somewhere/tm"
    try:
        assert runtime.runtime_dir() == "/somewhere/tm"
    finally:
        if saved is None:
            os.environ.pop("TAB_MANAGER_DIR")
        else:
            os.environ["TAB_MANAGER_DIR"] = saved
    print("PASS [H10] profile_name (rules.profileName), safe_profile, entry_key, file names; TAB_MANAGER_DIR overrides the run dir")


@contextlib.contextmanager
def environ(**values: str | None) -> Iterator[None]:
    """Environment variables set (None: unset) for the block, then restored."""
    saved = {k: os.environ.get(k) for k in values}
    try:
        for k, v in values.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        yield
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def check_runtime_dir_defaults(runtime: Any, wire: Any, C: Any) -> None:
    """runtime_dir's default: ~/Library/Application Support/tab-manager on macOS, else $XDG_RUNTIME_DIR/tab-manager or ~/.local/state/tab-manager."""
    # sys.platform isn't faked: each platform checks its own branch (CI runs this file on macOS and Linux). HOME points
    # at a scratch path, so the paths are only computed, never the real ~/Library
    home, xdg = os.path.join(TMP, "home"), os.path.join(TMP, "xdg")
    with environ(TAB_MANAGER_DIR=None, HOME=home, XDG_RUNTIME_DIR=xdg):
        with_xdg = runtime.runtime_dir()
    with environ(TAB_MANAGER_DIR=None, HOME=home, XDG_RUNTIME_DIR=None):
        without = runtime.runtime_dir()
    with environ(TAB_MANAGER_DIR="/somewhere/tm", HOME=home, XDG_RUNTIME_DIR=xdg):
        assert runtime.runtime_dir() == "/somewhere/tm"
    assert not os.path.exists(home) and not os.path.exists(xdg), "runtime_dir only computes the path"
    if sys.platform == "darwin":
        want = os.path.join(home, "Library", "Application Support", "tab-manager")
        assert with_xdg == without == want, (with_xdg, without)
        print("PASS runtime_dir on macOS: ~/Library/Application Support/tab-manager (XDG_RUNTIME_DIR ignored); TAB_MANAGER_DIR wins")
        return
    assert with_xdg == os.path.join(xdg, "tab-manager"), with_xdg
    assert without == os.path.join(home, ".local", "state", "tab-manager"), without
    print(f"PASS runtime_dir on {sys.platform}: $XDG_RUNTIME_DIR/tab-manager, else ~/.local/state/tab-manager; TAB_MANAGER_DIR wins")


def check_decode_entry(runtime: Any, wire: Any, C: Any) -> None:
    """[TR1] [H10] a registry entry is used only when well-formed: a dict, last_seen a number, every known field of its type."""
    good = {"browser": "edge", "profile": "a1", "name": None, "sock": "/r/s.sock", "pid": 12, "last_seen": 1.5,
            "ext_version": "4.0.0", "protocol": 1}
    assert runtime.decode_entry(good) == good
    assert runtime.decode_entry({"last_seen": 3, "browser": "edge", "profile": "x"}) is not None
    bad = [dict(good, last_seen="yesterday"), dict(good, last_seen=None), {k: v for k, v in good.items() if k != "last_seen"},
           dict(good, pid="12"), dict(good, sock=5), dict(good, name=7), dict(good, browser=None), dict(good, ext_version=4),
           dict(good, protocol="1"), "corrupt", None, [good], 5]
    for b in bad:
        assert runtime.decode_entry(b) is None, b
    print("PASS [TR1] [H10] decode_entry keeps well-formed entries (ext_version/protocol typed too), drops the rest")


def check_decode_entry_finite(runtime: Any, wire: Any, C: Any) -> None:
    """[R7-PY-C5] a last_seen json reads as true, Infinity or NaN (a hand-edited registry) makes no entry: it would never go stale."""
    for seen in ("true", "false", "Infinity", "-Infinity", "NaN", "1e999"):
        entry = json.loads('{"browser": "edge", "profile": "a1", "sock": "/r/s.sock", "pid": 12, "last_seen": %s}' % seen)
        assert runtime.decode_entry(entry) is None, seen
    assert runtime.decode_entry({"browser": "edge", "profile": "a1", "last_seen": 0}) is not None
    print("PASS [R7-PY-C5] decode_entry drops a last_seen of true/false, Infinity or NaN; 0 is a time")


def check_decode_entry_huge(runtime: Any, wire: Any, C: Any) -> None:
    """[TR1] [H10] [R8-P5] a last_seen too big for a float (a damaged registry) makes no entry, and no OverflowError."""
    for seen in (10**400, -10**400):
        assert runtime.decode_entry({"browser": "edge", "profile": "a1", "last_seen": seen}) is None, seen > 0
    print("PASS [TR1] [H10] [R8-P5] decode_entry drops a last_seen of +/-10**400")


def main() -> None:
    """Every check on both copies; list the failures at the end."""
    failed = []
    checks = (check_frames, check_frame_limit, check_lines, check_codecs, check_socket_path, check_private_dir, check_names,
              check_runtime_dir_defaults, check_decode_entry, check_decode_entry_finite, check_decode_entry_huge)
    try:
        for pkg, mods in COPIES.items():
            print(f"-- {pkg} (Python {sys.version.split()[0]})")
            for check in checks:
                try:
                    check(*mods)
                except Exception:
                    failed.append(f"{pkg}: {check.__name__}")
                    print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
