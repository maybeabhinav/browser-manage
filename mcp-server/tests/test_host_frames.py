"""Host frame reassembly from split stdin chunks, in-process. Run: cd mcp-server && uv run python3 tests/test_host_frames.py"""

import errno
import io
import json
import os
import socket
import struct
import sys
import tempfile
import types

# Must be set before host import: it reads it once, so the log lands here and never in the live run dir
os.environ["TAB_MANAGER_DIR"] = tempfile.mkdtemp(prefix="tm-frames-")
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "native-host"))

import host  # noqa: E402


def frame(obj):
    """One native messaging frame: native-endian length prefix plus JSON."""
    data = json.dumps(obj).encode()
    return struct.pack("=I", len(data)) + data


def main():
    big = {"id": "s1-1", "result": "x" * 20_000}
    want = [big, {"id": "ping", "result": "pong"}, {}, {"id": 2}]
    # The third frame is not JSON: it must come back as {} without stranding the frame queued behind it
    stream = frame(big) + frame(want[1]) + struct.pack("=I", 3) + b"{x}" + frame(want[3])
    for size in (1, 7, 4096, len(stream)):
        h = host.Host()
        got = []
        # Drain after every chunk like the event loop does; size 1 splits every length header
        for i in range(0, len(stream), size):
            h._inbuf.extend(stream[i:i + size])
            while (m := h.next_message()) is not None:
                got.append(m)
        assert got == want, (size, [str(m)[:40] for m in got])
        assert not h._inbuf, (size, len(h._inbuf))
    print("PASS frames reassemble across split reads (1, 7, 4096 bytes, all at once), bad JSON skipped")

    h = host.Host()
    h._inbuf.extend(struct.pack("=I", host.MAX_FROM_EXTENSION_BYTES + 1))
    try:
        h.next_message()
        raise AssertionError("a corrupt frame length must end the host")
    except SystemExit as e:
        assert e.code == 1, e.code
    print("PASS a frame length past 64MB (corrupt stream) exits instead of stalling every reply")

    # The browser closes the port on a message to the extension over 1 MiB: exactly 1 MiB is sent, one byte more refused
    stdout = sys.stdout
    try:
        for extra, sent in ((0, True), (1, False)):
            out = io.BytesIO()
            sys.stdout = types.SimpleNamespace(buffer=out)
            msg = {"id": "s1-1", "action": "echo", "payload": ""}
            msg["payload"] = "x" * (host.MAX_TO_EXTENSION_BYTES - len(json.dumps(msg).encode()) + extra)
            assert host.send_message(msg) is sent, extra
            assert out.getvalue() == (frame(msg) if sent else b""), (extra, len(out.getvalue()))
    finally:
        sys.stdout = stdout
    print("PASS a message of exactly 1 MiB goes to the extension; one byte more is refused")

    class Refusing:
        """A listener whose accept fails like a process out of file descriptors."""

        def accept(self):
            raise OSError(errno.EMFILE, "Too many open files")
    h = host.Host()
    h.listener = Refusing()  # type: ignore[assignment]
    h.accept_client()
    registry, host.REGISTRY_FILE = host.REGISTRY_FILE, os.path.join(host.BASE_DIR, "gone", "registry.json")
    h.update_registry("edge", "x")
    host.REGISTRY_FILE = registry
    with open(host.LOG_FILE) as f:
        log = f.read()
    assert "Accept failed: [Errno 24]" in log and "Registry update failed: [Errno 2]" in log, log[-500:]
    print("PASS a failing accept (EMFILE) and registry write are logged, not raised")

    # The exit hook on a hand-edited registry: a non-dict entry under this host's key is left alone, not an AttributeError
    host.private_dir(host.BASE_DIR)
    with open(host.REGISTRY_FILE, "w") as f:
        json.dump({"edge-x": "corrupt", "edge-y": {"pid": os.getpid()}}, f)
    for profile in ("x", "y"):
        h = host.Host()
        h.identity = {"browser": "edge", "profile": profile}
        h.remove_from_registry()
    with open(host.REGISTRY_FILE) as f:
        assert json.load(f) == {"edge-x": "corrupt"}
    os.remove(host.REGISTRY_FILE)
    print("PASS remove_from_registry skips a non-dict entry and drops its own")


def check_log():
    """The host log gets the action and id of each extension message, never its data, and stays bounded while the host runs."""
    h = host.Host()
    h._inbuf.extend(frame({"id": "s9-9", "result": {"text": "SECRET page text"}}) + frame({"action": "identify", "payload": {"browser": "edge"}}))
    while h.next_message() is not None:
        pass
    with open(host.LOG_FILE) as f:
        log = f.read()
    assert "SECRET" not in log and "Received reply id='s9-9'" in log and "Received identify id=None" in log, log[-300:]
    saved = host.LOG_MAX_BYTES
    host.LOG_MAX_BYTES = 2000
    try:
        for i in range(100):
            host.log(f"line {i:03d} " + "x" * 50)
        host.log("last")
    finally:
        host.LOG_MAX_BYTES = saved
    # The line that passed the cap went out with the old log; the next one starts a new log
    sizes = os.path.getsize(host.LOG_FILE), os.path.getsize(host.LOG_FILE + ".1")
    assert sizes[0] <= 2000 and 2000 < sizes[1] < 2100, sizes
    with open(host.LOG_FILE) as f:
        assert f.read().splitlines()[-1].endswith(" last")
    print("PASS host log: action and id only (no page data), moved to .1 past its size cap while running")


def check_private_dirs():
    """private_dir's checks, and the short socket fallback (host only: this file also runs on Python 3.9)."""
    root = tempfile.mkdtemp(prefix="tm-private-")
    new = host.private_dir(os.path.join(root, "a", "b"))
    assert os.stat(new).st_mode & 0o777 == 0o700, oct(os.stat(new).st_mode)
    loose = os.path.join(root, "loose")
    os.mkdir(loose, 0o755)
    os.chmod(loose, 0o755)
    assert host.private_dir(loose) == loose and os.stat(loose).st_mode & 0o777 == 0o700  # ours: tightened
    os.symlink(loose, os.path.join(root, "link"))
    try:
        host.private_dir(os.path.join(root, "link"))
        raise AssertionError("a symlink must be refused")
    except PermissionError:
        pass
    getuid = os.getuid
    os.getuid = lambda: getuid() + 1  # another user's dir
    try:
        host.private_dir(loose)
        raise AssertionError("another user's dir must be refused")
    except PermissionError:
        pass
    finally:
        os.getuid = getuid
    print("PASS private dir: created 0700, ours tightened to 0700, a symlink or another user's dir refused")

    # A runtime dir deep enough that its socket path passes the AF_UNIX limit: the socket goes to the short fallback
    saved = host.BASE_DIR, host.REGISTRY_FILE, host.SOCK_FALLBACK_ROOT
    deep = os.path.join(host.BASE_DIR, "d" * max(1, host.SOCK_PATH_MAX - len(host.BASE_DIR)))
    os.makedirs(deep)
    host.BASE_DIR, host.REGISTRY_FILE = deep, os.path.join(deep, "tab-manager-registry.json")
    host.SOCK_FALLBACK_ROOT = tempfile.mkdtemp(prefix="s", dir="/tmp")
    h = host.Host()
    try:
        h.set_ipc_paths("edge", "x")
        fallback = os.path.join(host.SOCK_FALLBACK_ROOT, f"tab-manager-{os.getuid()}")
        assert h.sock_path == os.path.join(fallback, "tab-manager-edge-x.sock") and os.stat(fallback).st_mode & 0o777 == 0o700, h.sock_path
        with open(host.REGISTRY_FILE) as f:
            assert json.load(f)["edge-x"]["sock"] == h.sock_path
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:
            c.connect(h.sock_path)
    finally:
        h.cleanup()
        os.rmdir(fallback)
        os.rmdir(host.SOCK_FALLBACK_ROOT)
        host.BASE_DIR, host.REGISTRY_FILE, host.SOCK_FALLBACK_ROOT = saved
    print("PASS a socket path past 104 bytes moves to the private short fallback dir, and the registry records it")


if __name__ == "__main__":
    main()
    check_log()
    check_private_dirs()
