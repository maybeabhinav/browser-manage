"""Host + IPC tests against a fake extension; never touches live hosts. Run: cd mcp-server && uv run python3 tests/test_host_ipc.py"""

import asyncio
import atexit
import base64
import json
import os
import random
import shutil
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import threading
import time

# Short, under /tmp: the host's socket goes in here, and under a long TMPDIR its path would pass AF_UNIX's 104 bytes
# (the host would then use the shared /tmp/tab-manager-<uid> fallback, where parallel runs collide)
TMP = tempfile.mkdtemp(prefix="tm-ipc-", dir="/tmp")
atexit.register(shutil.rmtree, TMP, True)
# Must be set before ipc/tools import: they read it once
os.environ["TAB_MANAGER_DIR"] = TMP
HERE = os.path.dirname(os.path.abspath(__file__))
SERVER_DIR = os.path.dirname(HERE)
HOST = os.path.join(os.path.dirname(SERVER_DIR), "native-host", "host.py")
# The interpreter the host runs under: scripts/test.sh py39 sets it to a Python 3.9 (the macOS system Python)
# BM_HOST_PYTHON / HOST_PYTHON run the host under another interpreter, e.g. /usr/bin/python3 (3.9), which the browser may pick
HOST_PYTHON = os.environ.get("BM_HOST_PYTHON") or os.environ.get("HOST_PYTHON") or sys.executable
sys.path.insert(0, SERVER_DIR)

import ipc  # noqa: E402
import server  # noqa: E402
import tools.record  # noqa: E402

PROFILE = "edge-testprof"
TINY_JPEG = base64.b64encode(b"\xff\xd8\xff\xd9").decode()


def fake_result(action, payload):
    """Plausible extension answers so every tool handler can run end to end."""
    return {
        "echo": payload,
        "big": "x" * 3_000_000,
        "getTabs": [{"id": 1, "url": "https://example.com/", "title": "Example", "groupId": 7, "groupInfo": {"title": "G", "color": "blue"}},
                    {"id": 2, "url": "https://docs.google.com/spreadsheets/d/abc123/edit#gid=0", "title": "Sheet", "groupId": -1}],
        "runScript": {"result": {"B2": '"hi"'}, "type": "object"},
        "getDecisionLog": {"data": []},
        "getDomainStats": {"data": {}},
        "getTabTracking": {"data": {}},
        "getTabsWithMemory": {"tabs": [], "total_memory_mb": 0},
        "openTabs": {"opened": 1, "tabIds": [1]},
        "screenshot": {"data": TINY_JPEG, "format": "jpeg", "fullPage": False},
        "action": {"ok": True, "url": "https://example.com/"},
        "reloadExtension": {"reloading": True},
        "readConsole": {"total": 0, "matched": 0, "messages": []},
        "readNetwork": {"total": 0, "matched": 0, "requests": []},
        "readPage": {"url": "https://example.com/", "title": "Example", "tree": 'link "More" [ref=1]', "nodes": 1, "scroll": {}},
        "findInPage": {"matches": ['link "More" [ref=1]'], "total": 1},
        "getPageText": {"text": "Example Domain", "chars": 14},
        "waitFor": {"ok": True, "matched": "selector", "ms": 0},
        "uploadFiles": {"ok": True, "files": 1, "mode": "cdp"},
        "setViewport": {"ok": True, "viewport": {"width": 390, "height": 844, "dpr": 1, "mobile": False}, "measured": {"width": 390}},
        "download": {"status": 200, "mime": "text/plain", "url": "https://example.com/a.txt", "bytes": 2, "b64": "aGk=", "mode": "page"},
    }.get(action, {"ok": True})


class FakeExtension:
    """Drives host.py over its stdin/stdout like the browser does."""

    def __init__(self):
        self.proc = subprocess.Popen([HOST_PYTHON, HOST, "chrome-extension://test/"], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, env={**os.environ, "TAB_MANAGER_DIR": TMP})
        # A frame over the browser's 1MB cap, which would have closed the port
        self.oversized = 0
        self.lock = threading.Lock()
        self.send({"action": "identify", "payload": {"browser": "edge", "profile": "testprof", "name": "Work"}})
        threading.Thread(target=self.loop, daemon=True).start()

    def send(self, msg):
        data = json.dumps(msg).encode()
        with self.lock:
            # An answer thread (a ping reply) can finish after close(): the port is gone, drop it
            if self.proc.stdin.closed:
                return
            self.proc.stdin.write(struct.pack("=I", len(data)) + data)
            self.proc.stdin.flush()

    def close(self):
        """Close the port (stdin EOF), as the browser does when the extension goes away."""
        with self.lock:
            self.proc.stdin.close()

    def read_frame(self):
        head = self.proc.stdout.read(4)
        if len(head) < 4:
            return None
        length = struct.unpack("=I", head)[0]
        if length > 1 << 20:
            self.oversized += 1
        return json.loads(self.proc.stdout.read(length))

    def loop(self):
        while (msg := self.read_frame()) is not None:
            threading.Thread(target=self.answer, args=(msg,), daemon=True).start()

    def answer(self, msg):
        if msg.get("action") == "ping":
            return self.send({"id": "ping", "result": "pong"})
        # Out-of-order replies prove routing is by id, not arrival order
        if msg.get("action") == "echo":
            time.sleep(random.uniform(0, 0.05))
        # Answers after its client gave up
        if msg.get("action") == "slow":
            time.sleep(1)
        self.send({"id": msg["id"], "result": fake_result(msg.get("action"), msg.get("payload"))})


def wait_for(cond, timeout=5):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


def entry():
    return ipc.resolve_profile(PROFILE)


def raw_lines(payload, n):
    """Send raw bytes to the host socket and read n reply lines."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(5)
        s.connect(entry()["sock"])
        s.sendall(payload)
        buf = b""
        while buf.count(b"\n") < n:
            chunk = s.recv(1 << 16)
            assert chunk, f"host closed the socket after {buf!r}"
            buf += chunk
    return [json.loads(line) for line in buf.splitlines()[:n]]


def host_log():
    with open(os.path.join(TMP, "tab-manager-host.log")) as f:
        return f.read()


def check_bad_requests(ext):
    """B2: requests that parse but aren't objects get an error line; the host stays up for the next request."""
    got = raw_lines(b'[1, 2]\nnull\n5\n"x"\n{oops\n{"id": "ok", "action": "echo", "payload": {"a": 1}}\n', 6)
    assert got[:4] == [{"id": None, "result": {"error": "bad request: not a JSON object"}}] * 4, got
    assert got[4] == {"id": None, "result": {"error": "bad request: not JSON"}} and got[5] == {"id": "ok", "result": {"a": 1}}, got
    ext.send([1, 2])  # a non-object message from the extension is skipped too
    assert ipc.send_extension_command("echo", {"alive": 1}, profile=PROFILE) == {"alive": 1}
    print("PASS non-object requests/messages get an error, host keeps serving")


def check_oversized_request(ext):
    """S1: a request past the browser's 1MB message cap gets a clear error instead of costing every client the port."""
    big = {"id": "big", "action": "echo", "payload": {"code": "x" * (1 << 20)}}
    got = raw_lines(json.dumps(big).encode() + b"\n", 1)[0]
    assert got["id"] == "big" and got["result"]["error"].startswith("request too large") and got["result"]["retryable"] is False, got
    r = ipc.send_extension_command("echo", {"code": "x" * (1 << 20)}, profile=PROFILE)
    assert r["error"].startswith("request too large (1024 KB)") and r["retryable"] is False, r
    near = "x" * ((1 << 20) - 200)
    assert ipc.send_extension_command("echo", {"code": near}, profile=PROFILE) == {"code": near}
    assert ext.oversized == 0 and ext.proc.poll() is None, (ext.oversized, ext.proc.returncode)
    print("PASS a request over 1MB is refused with an error (host and client side); one just under it goes through")


def check_registry_unwritable(ext):
    """S2: a registry write that fails (here: the dir turned read-only) is logged; the host keeps serving."""
    os.chmod(TMP, 0o500)
    try:
        ext.send({"action": "rename", "payload": {"name": "Work"}})
        assert wait_for(lambda: "Registry update failed" in host_log()), host_log()[-500:]
        assert ipc.send_extension_command("echo", {"n": "still up"}, profile=PROFILE) == {"n": "still up"}
        assert ext.proc.poll() is None, ext.proc.returncode
    finally:
        os.chmod(TMP, 0o700)
    print("PASS host survives a failed registry write and keeps serving")


def check_late_reply():
    """B1: a reply that comes after its client timed out is logged and dropped, never handed to anyone else."""
    # Socket request ids are 's<pid>-<n>' strings; the non-object message in check_bad_requests logs id None
    late = "Dropped reply for unknown id 's"
    before = host_log().count(late)
    assert ipc.send_to_entry(entry(), "slow", {"late": 1}, timeout=0.3) == {"error": ipc.TIMEOUT_ERROR}
    assert wait_for(lambda: host_log().count(late) > before), "late reply not dropped"
    assert ipc.send_extension_command("echo", {"after": 1}, profile=PROFILE) == {"after": 1}
    assert not [f for f in os.listdir(TMP) if f.endswith("-result.json")], os.listdir(TMP)
    print("PASS late reply after a timeout is dropped; the next request gets its own answer")


def check_stalled_client(sock):
    """S7: a client that never reads its 3MB reply doesn't hold up anyone else."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stalled:
        stalled.connect(sock)
        stalled.sendall(b'{"id": 1, "action": "big", "payload": {}}\n')
        time.sleep(0.3)
        t0 = time.monotonic()
        assert ipc.send_extension_command("echo", {"n": "next"}, profile=PROFILE) == {"n": "next"}
        # Blocked behind the stalled client it would wait out the call timeout (10s); 3s leaves room for a busy runner
        assert time.monotonic() - t0 < 3, time.monotonic() - t0
    print("PASS a stalled client doesn't block other clients")


def check_host_restart(ext, sock):
    """B3: Chrome starts a new host for the profile before the old one exits; the old one's exit keeps the new socket."""
    ext2 = FakeExtension()
    assert wait_for(lambda: (entry() or {}).get("pid") == ext2.proc.pid), entry()
    ext.close()
    assert ext.proc.wait(timeout=5) == 0, ext.proc.returncode
    assert os.path.exists(sock), "old host removed the new host's socket"
    assert entry()["pid"] == ext2.proc.pid, entry()
    assert ipc.send_extension_command("echo", {"n": "new host"}, profile=PROFILE) == {"n": "new host"}
    print("PASS old host exit leaves the new host's socket and registry entry")
    return ext2


def main():
    print("host runs under", subprocess.run([HOST_PYTHON, "-c", "import sys; print(sys.version.split()[0])"], capture_output=True, text=True).stdout.strip())
    ext = FakeExtension()
    assert wait_for(lambda: entry() and entry().get("sock") and os.path.exists(entry()["sock"])), "host never registered a socket"
    sock = entry()["sock"]
    assert oct(os.stat(sock).st_mode & 0o777) == "0o600", oct(os.stat(sock).st_mode & 0o777)
    print("PASS socket registered with 0600:", sock)
    for f in (ipc.REGISTRY_FILE, os.path.join(TMP, "tab-manager-host.log")):
        assert os.stat(f).st_mode & 0o777 == 0o600, (f, oct(os.stat(f).st_mode & 0o777))
    print("PASS registry and log are 0600 (host umask 077)")

    r = ipc.send_extension_command("echo", {"hello": "world"}, profile=PROFILE)
    assert r == {"hello": "world"}, r
    print("PASS socket round trip")

    t0 = time.monotonic()
    r = ipc.send_extension_command("echo", {})
    assert "no profile given" in r.get("error", "") and "work (edge-testprof)" in r["error"] and time.monotonic() - t0 < 3, r
    print("PASS no profile fails fast and lists the active ones by name")

    assert ipc.send_extension_command("echo", {"n": "named"}, profile="work") == {"n": "named"}
    ext.send({"action": "rename", "payload": {"name": "Day Job"}})
    assert wait_for(lambda: (entry() or {}).get("name") == "dayjob"), entry()
    assert ipc.send_extension_command("echo", {"n": "renamed"}, profile="dayjob") == {"n": "renamed"}
    assert "Profile 'work' not found" in ipc.send_extension_command("echo", {}, profile="work").get("error", "")
    print("PASS --profile by popup name; a rename updates the registry live")

    results = {}
    def worker(i):
        results[i] = ipc.send_extension_command("echo", {"n": i}, profile=PROFILE)
    threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert all(results[i] == {"n": i} for i in range(20)), results
    print("PASS 20 concurrent clients each got their own reply")

    big = ipc.send_extension_command("big", {}, timeout=30, profile=PROFILE)
    assert isinstance(big, str) and len(big) == 3_000_000
    print("PASS 3MB response")

    def bench(fn, n=30):
        ts = []
        for i in range(n):
            t0 = time.perf_counter()
            fn(i)
            ts.append((time.perf_counter() - t0) * 1000)
        return statistics.median(ts)
    sock_ms = bench(lambda i: ipc.send_extension_command("fast", {"i": i}, profile=PROFILE))
    print(f"PASS latency median: socket {sock_ms:.1f}ms")

    # No socket to talk to (old file-IPC entry, or the host is gone): fail at once, no ping and no 30s recover wait
    old_entry = {"browser": "edge", "profile": "ghost", "name": None, "cmd_file": "/x-cmd.json", "result_file": "/x-result.json",
                 "pid": 1, "last_seen": time.time()}
    dead_entry = {**old_entry, "profile": "dead", "sock": os.path.join(TMP, "missing.sock")}
    for e in (old_entry, dead_entry):
        r = ipc.send_to_entry(e, "echo", {})
        assert "isn't running" in r["error"] and r["retryable"] is True, r
    with open(ipc.REGISTRY_FILE) as f:
        reg = json.load(f)
    with open(ipc.REGISTRY_FILE, "w") as f:
        json.dump({**reg, "edge-dead": dead_entry}, f)
    t0 = time.monotonic()
    r = ipc.send_extension_command("getTabs", {}, profile="edge-dead")
    assert "native host for profile edge-dead isn't running" in r["error"] and r["retryable"] and time.monotonic() - t0 < 3, r
    with open(ipc.REGISTRY_FILE, "w") as f:
        json.dump(reg, f)
    print("PASS host not running: clear retryable error at once (old file-IPC entry, missing socket)")

    names = [t.name for t in asyncio.run(server.list_tools())]
    assert len(names) == 24, len(names)  # listed tools (hidden ones are callable but not listed)
    # Caller paths go outside the run dir (TMP): the path policy refuses them there
    out_dir = tempfile.mkdtemp(prefix="tm-ipc-out-")
    shot = os.path.join(out_dir, "shot.jpg")
    args = {
        "browser_create_group": {"name": "G", "tab_ids": [1]},
        "browser_search_all_tabs": {"query": "example"}, "browser_smart_cleanup": {"check_prs": False},
        "browser_close_by_ids": {"tab_ids": [1]}, "browser_open_tabs": {"urls": ["https://example.com/"], "group": "G"},
        "browser_run_script": {"tab_id": 1, "code": "1"}, "browser_screenshot": {"tab_id": 1, "path": shot},
        "browser_action": {"tab_id": 1, "action": "scroll", "screenshot": False},
        "browser_debug": {"tab_id": 1}, "browser_read_console": {"tab_id": 1}, "browser_read_network": {"tab_id": 1},
        "browser_batch": {"actions": [{"tool": "browser_get_tabs_ext", "args": {}}]}, "browser_record": {"tab_id": 1, "action": "start"},
        "browser_read_page": {"tab_id": 1}, "browser_find": {"tab_id": 1, "query": "more"}, "browser_get_page_text": {"tab_id": 1},
        "browser_wait_for": {"tab_id": 1, "selector": "a", "timeout_ms": 1000}, "browser_upload": {"tab_id": 1, "selector": "input", "paths": [__file__]},
        "browser_set_viewport": {"tab_id": 1, "width": 390, "height": 844}, "browser_close_group": {"name": "G"},
        "browser_sheets_write": {"tab_id": 2, "cells": {"B2": "hi"}}, "browser_tab": {"name": "ex", "url": "https://example.com/"},
        "browser_download": {"tab_id": 1, "url": "https://example.com/a.txt", "out_path": os.path.join(out_dir, "dl.txt")},
        "browser_tab_report": {"kind": "cleanup", "check_prs": False},
    }
    # Hidden tools too: still callable through the registry
    for n in names + [n for n, e in server.REGISTRY.items() if e.hidden]:
        out = asyncio.run(server.call_tool(n, {"profile": PROFILE, **args.get(n, {})}))
        assert isinstance(out, list) and out, (n, out)
        bad = [c.text for c in out if getattr(c, "text", "").startswith(("Error", "Screenshot error"))]
        assert not bad and not isinstance(out, tools.Failed), (n, bad)
        # A tool can also fail without an "Error" prefix (sheets_write aborts a cell, ok:false): not with these answers
        failed = [c.text for c in out if '"ok": false' in getattr(c, "text", "") or "aborted" in getattr(c, "text", "")]
        assert not failed, (n, failed)
    tools.record._discard_all()
    print(f"PASS all {len(names)} listed tools and the hidden ones dispatch through the registry")

    check_bad_requests(ext)
    check_oversized_request(ext)
    check_registry_unwritable(ext)
    check_late_reply()
    check_stalled_client(sock)
    ext2 = check_host_restart(ext, sock)

    ext2.close()
    assert ext2.proc.wait(timeout=5) == 0, ext2.proc.returncode
    assert not os.path.exists(sock), "socket left behind"
    assert entry() is None, "registry entry left behind"
    print("PASS EOF exits host, removes socket and registry entry")


if __name__ == "__main__":
    main()
