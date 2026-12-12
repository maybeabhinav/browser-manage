#!/usr/bin/env python3
"""Native messaging host for Tab Manager extension."""

# Annotations stay strings: this file must also run on the macOS system Python (3.9)
from __future__ import annotations

import json
import struct
import sys
import os
import time
import fcntl
import socket
import selectors
import stat
import tempfile
import traceback
import atexit
import contextlib
from collections.abc import Callable
from typing import Any, cast

# Duplicated in native-host/host.py and mcp-server/ipc.py (the host can't import the server); test_extension_drift checks they match
def runtime_dir() -> str:
    """The private per-user dir for the registry, its lock, sockets, host log and default output files."""
    # TAB_MANAGER_DIR is only overridden by tests so they never touch the live hosts
    if os.environ.get("TAB_MANAGER_DIR"):
        return os.environ["TAB_MANAGER_DIR"]
    if sys.platform == "darwin":
        return os.path.expanduser("~/Library/Application Support/tab-manager")
    if os.environ.get("XDG_RUNTIME_DIR"):
        return os.path.join(os.environ["XDG_RUNTIME_DIR"], "tab-manager")
    return os.path.expanduser("~/.local/state/tab-manager")


def private_dir(path: str) -> str:
    """`path`, created 0700 if missing; PermissionError unless it is a real directory owned by this user (then made 0700)."""
    os.makedirs(path, mode=0o700, exist_ok=True)
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        raise PermissionError(f"{path} is not a directory owned by this user; refusing to use it")
    if st.st_mode & 0o077:
        os.chmod(path, 0o700)
    return path


# All paths live under one private dir (sockets too, unless their path would be too long)
BASE_DIR = runtime_dir()
LOG_FILE = os.path.join(BASE_DIR, "tab-manager-host.log")
REGISTRY_FILE = os.path.join(BASE_DIR, "tab-manager-registry.json")
# Longer than any client waits for an answer (mcp-server ipc.MAX_TIMEOUT_S), so a slow answer still finds its client
PENDING_TTL_S = 180
# Ping the extension this often; registry last_seen moves only on its pong
HEARTBEAT_S = 30
# A log past this size is moved to <log>.1, replacing the older one (it gets a line per extension message, and a host can run for weeks)
LOG_MAX_BYTES = 5 << 20
# The browser closes the port on a host-to-extension message over 1MB, cutting off every client of the profile
MAX_TO_EXTENSION_BYTES = 1 << 20
# A frame length past this can only be a corrupt stream: the browser sends at most 64MB per message
MAX_FROM_EXTENSION_BYTES = 64 << 20
# A socket request line can't grow past this without its newline (anything over MAX_TO_EXTENSION_BYTES is refused anyway)
MAX_REQUEST_BYTES = 2 << 20
# AF_UNIX socket paths must stay under this many bytes (macOS; Linux allows 108); longer ones go to a short private dir
SOCK_PATH_MAX = 104
SOCK_FALLBACK_ROOT = "/tmp"


def log(msg: str) -> None:
    """Append one line to the log (moved to <log>.1 past LOG_MAX_BYTES); a log that can't be written never takes the host down."""
    with contextlib.suppress(OSError), open(LOG_FILE, 'ab') as f:
        f.write(f"{time.strftime('%H:%M:%S')} {msg}\n".encode('utf-8', 'replace'))
        # Every profile's host appends here: only the file this line went to is moved (another host may just have moved it)
        if f.tell() > LOG_MAX_BYTES and os.stat(LOG_FILE).st_ino == os.fstat(f.fileno()).st_ino:
            os.replace(LOG_FILE, LOG_FILE + '.1')


def tighten_log() -> None:
    """Keep the log private (0600): one written before the host's umask was set may not be."""
    with contextlib.suppress(OSError):
        os.chmod(LOG_FILE, 0o600)


def set_nonblocking(fd: int) -> None:
    """Set file descriptor to non-blocking mode."""
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)


def send_message(message: dict[str, Any]) -> bool:
    """Send a message to stdout (native messaging protocol); False if it's over the browser's 1MB cap; exit if the port is dead."""
    encoded = json.dumps(message).encode('utf-8')
    if len(encoded) > MAX_TO_EXTENSION_BYTES:
        return False
    try:
        sys.stdout.buffer.write(struct.pack('=I', len(encoded)))
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()
    except BrokenPipeError:
        log("Extension port broken (EPIPE), exiting")
        sys.exit(0)
    return True


def profile_name(name: object) -> str | None:
    """A profile name as the registry keeps it (lowercase letters, digits, - and _, max 24), or None."""
    clean = ''.join(c for c in str(name or '').strip().lower() if c.isalnum() or c in '-_')[:24]
    return clean or None


def _edit_registry(fn: Callable[[dict[str, Any]], None]) -> None:
    """Read-modify-write the registry under an exclusive lock (one host per profile runs concurrently)."""
    with open(REGISTRY_FILE + '.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        registry = {}
        try:
            with open(REGISTRY_FILE) as f:
                registry = json.load(f)
        except (FileNotFoundError, ValueError):
            pass  # missing or corrupt: start over; every live host re-registers on its next pong
        if not isinstance(registry, dict):
            registry = {}
        fn(registry)
        # Write a temp file and rename it over the registry, so readers (ipc.py reads without the lock) never see half a file
        fd, tmp = tempfile.mkstemp(dir=BASE_DIR, prefix='tab-manager-registry.', suffix='.tmp')
        try:
            with os.fdopen(fd, 'w') as f:
                json.dump(registry, f)
            os.replace(tmp, REGISTRY_FILE)
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(tmp)


class Host:
    """One host process: extension stdin framing, MCP socket clients and registry entry."""

    def __init__(self) -> None:
        """Start with no listener until the extension identifies itself."""
        # Per-profile socket path (set after identify message), and its inode so exit removes only our own socket
        self.sock_path: str | None = None
        self.sock_ino: int | None = None
        self.identity: dict[str, Any] | None = None

        self.sel = selectors.DefaultSelector()
        self.listener: socket.socket | None = None
        # Per socket client: bytes received but not yet a full newline-terminated request
        self.clients: dict[socket.socket, bytearray] = {}
        # Per socket client: response bytes its socket hasn't taken yet; they go out as it drains, never blocking the loop
        self.outbox: dict[socket.socket, bytearray] = {}
        # Extension request id we assigned -> (client socket, the client's own id, sent_at)
        self.pending: dict[str, tuple[socket.socket, object, float]] = {}
        self._next_id = 0
        # Name the user gave this profile in the popup ("work"); MCP callers can pass it as --profile
        self.name: str | None = None

        # Bytes read from the extension but not yet a complete frame; large messages (screenshots)
        # arrive across many reads, and dropping a partial read would desync the whole stream
        self._inbuf = bytearray()

    def read_stdin(self) -> None:
        """Pull whatever bytes stdin has into the frame buffer; exit on EOF."""
        try:
            chunk = os.read(sys.stdin.fileno(), 1 << 20)
            # b'' on a non-blocking fd is EOF: extension port closed, don't linger as an orphan
            if chunk == b'':
                log("Extension port closed (EOF), exiting")
                sys.exit(0)
            self._inbuf.extend(chunk)
        except BlockingIOError:
            pass

    def next_message(self) -> dict[str, Any] | None:
        """Pop the next complete message from the frame buffer, or None if one hasn't fully arrived yet."""
        if len(self._inbuf) < 4:
            return None
        length = struct.unpack('=I', self._inbuf[:4])[0]
        if length > MAX_FROM_EXTENSION_BYTES:
            # Waiting for that many bytes would stall every reply behind it; a new host starts on the extension's reconnect
            log(f"Frame length {length} is past {MAX_FROM_EXTENSION_BYTES}: the stream is corrupt, exiting")
            sys.exit(1)
        if len(self._inbuf) < 4 + length:
            return None
        raw = bytes(self._inbuf[4:4 + length])
        del self._inbuf[:4 + length]
        try:
            message = json.loads(raw.decode('utf-8'))
        except ValueError:
            message = None
        if not isinstance(message, dict):
            log(f"Dropped undecodable message ({length} bytes)")
            # Not None: the drain loop stops on None and would strand any frames queued behind this one
            return {}
        # What arrived, not what it holds: replies carry page text, scripts' results and screenshots
        log(f"Received {message.get('action') or 'reply'} id={message.get('id')!r} ({length} bytes)")
        return message

    def set_ipc_paths(self, browser: object, profile: object) -> None:
        """Set the socket path from the browser and profile identity, listen on it and register."""
        # Both end up in a file name
        browser = profile_name(browser) or 'unknown'
        safe_profile = ''.join(c if c.isalnum() else '-' for c in str(profile))[:32]
        name = f"tab-manager-{browser}-{safe_profile}.sock"
        path = os.path.join(BASE_DIR, name)
        try:
            if len(path.encode()) >= SOCK_PATH_MAX:
                # A long home dir: the socket goes to a short private dir; the registry records where
                path = os.path.join(private_dir(os.path.join(SOCK_FALLBACK_ROOT, f"tab-manager-{os.getuid()}")), name)
            self.open_listener(path)
        except OSError as e:
            # e.g. the fallback dir belongs to someone else: nobody could reach this host, so don't register it
            log(f"Can't listen on {path}: {e}")
            return
        self.identity = {"browser": browser, "profile": safe_profile}
        log(f"Identity set: {browser}/{safe_profile}")
        self.update_registry(browser, safe_profile)

    def open_listener(self, path: str) -> None:
        """Listen for MCP server clients on a 0600 Unix socket (replaces any stale socket at that path)."""
        self.close_listener()
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old = os.umask(0o177)
        try:
            s.bind(path)
        except OSError:
            s.close()
            raise
        finally:
            os.umask(old)
        s.listen(32)
        s.setblocking(False)
        self.sel.register(s, selectors.EVENT_READ, 'listener')
        self.listener, self.sock_path, self.sock_ino = s, path, os.stat(path).st_ino
        log(f"Listening on {path}")

    def close_listener(self) -> None:
        """Stop listening and remove our socket file, unless a newer host has replaced it at the same path."""
        if self.listener:
            with contextlib.suppress(KeyError, ValueError):
                self.sel.unregister(self.listener)
            self.listener.close()
            self.listener = None
        if self.sock_path:
            # Chrome starts the new host before the old one exits; the new one has rebound this path, so leave its socket
            with contextlib.suppress(OSError):
                if os.stat(self.sock_path).st_ino == self.sock_ino:
                    os.unlink(self.sock_path)
            self.sock_path = self.sock_ino = None

    def update_registry(self, browser: str, profile: str) -> None:
        """Register this profile in the shared registry; a failed write is logged, never fatal."""
        def put(r: dict[str, Any]) -> None:
            r[f"{browser}-{profile}"] = {"browser": browser, "profile": profile, "name": self.name, "sock": self.sock_path,
                                         "pid": os.getpid(), "last_seen": time.time()}
        try:
            _edit_registry(put)
        except OSError as e:
            # Disk full or the dir went away: connected clients keep being served, and the next pong tries again
            log(f"Registry update failed: {e}")

    def remove_from_registry(self) -> None:
        """Remove this profile from the registry on exit."""
        if not self.identity:
            return
        # Only remove our own entry: a newer host for the same profile may already have replaced it
        key = f"{self.identity['browser']}-{self.identity['profile']}"

        def drop(r: dict[str, Any]) -> None:
            # A hand-edited entry may be anything: only a dict naming this process is ours
            entry = r.get(key)
            if isinstance(entry, dict) and entry.get('pid') == os.getpid():
                r.pop(key, None)
        with contextlib.suppress(OSError):
            _edit_registry(drop)

    def cleanup(self) -> None:
        """Exit hook: socket file and registry entry go away with the process."""
        self.close_listener()
        self.remove_from_registry()

    def accept_client(self) -> None:
        """Accept a waiting MCP server connection; a failed accept (e.g. out of file descriptors) is logged, never fatal."""
        if self.listener is None:
            return
        try:
            conn, _ = self.listener.accept()
        except BlockingIOError:
            return
        except OSError as e:
            log(f"Accept failed: {e}")
            # EMFILE leaves the connection queued and the listener readable: pause so the loop doesn't spin on it
            time.sleep(0.1)
            return
        try:
            conn.setblocking(False)
            self.sel.register(conn, selectors.EVENT_READ, 'client')
        except OSError as e:
            log(f"Couldn't watch a new client: {e}")
            conn.close()
            return
        self.clients[conn] = bytearray()

    def drop_client(self, conn: socket.socket) -> None:
        """Forget a client and any responses still owed to it."""
        with contextlib.suppress(KeyError, ValueError):
            self.sel.unregister(conn)
        conn.close()
        self.clients.pop(conn, None)
        self.outbox.pop(conn, None)
        for rid in [rid for rid, (c, _, _) in self.pending.items() if c is conn]:
            self.pending.pop(rid, None)

    def read_client(self, conn: socket.socket) -> None:
        """Read newline-delimited requests {id, action, payload} and forward each to the extension."""
        try:
            chunk = conn.recv(1 << 16)
        except BlockingIOError:
            return
        except OSError:
            chunk = b''
        if not chunk:
            self.drop_client(conn)
            return
        buf = self.clients[conn]
        buf.extend(chunk)
        # Only the new chunk can complete a line; a reply to a bad line may have dropped the client meanwhile
        if b'\n' in chunk:
            while conn in self.clients and (nl := buf.find(b'\n')) != -1:
                line = bytes(buf[:nl])
                del buf[:nl + 1]
                self.forward_request(conn, line)
        elif len(buf) > MAX_REQUEST_BYTES:
            log(f"Dropped a client whose request passed {MAX_REQUEST_BYTES} bytes without a newline")
            self.drop_client(conn)

    def forward_request(self, conn: socket.socket, line: bytes) -> None:
        """Send one request line to the extension under our own id, or answer a malformed one with an error."""
        try:
            req = json.loads(line)
        except ValueError:
            self.reply(conn, None, {'error': 'bad request: not JSON'})
            return
        if not isinstance(req, dict):
            self.reply(conn, None, {'error': 'bad request: not a JSON object'})
            return
        # Our own ids: client ids could collide across clients
        self._next_id += 1
        rid = f"s{os.getpid()}-{self._next_id}"
        self.pending[rid] = (conn, req.get('id'), time.time())
        if not send_message({'id': rid, 'action': req.get('action'), 'payload': req.get('payload', {})}):
            # Sending it would make the browser close the port: refuse this one request, keep the port for the rest
            self.pending.pop(rid, None)
            log(f"Refused a {req.get('action')!r} request over {MAX_TO_EXTENSION_BYTES} bytes")
            self.reply(conn, req.get('id'), {'error': "request too large: native messaging carries at most 1MB per message to the "
                                                      "extension (send less code or smaller files)", 'retryable': False})

    def reply(self, conn: socket.socket, client_id: object, result: object) -> None:
        """Queue one newline-terminated response and send as much as the client's socket takes right now."""
        if conn not in self.clients:
            return
        self.outbox.setdefault(conn, bytearray()).extend(json.dumps({'id': client_id, 'result': result}).encode('utf-8') + b'\n')
        self.flush_client(conn)

    def flush_client(self, conn: socket.socket) -> None:
        """Send queued response bytes without blocking; watch for room while some are left; drop a broken client."""
        if conn not in self.clients:
            return
        out = self.outbox.get(conn, bytearray())
        try:
            while out:
                sent = conn.send(out)
                del out[:sent]
        except BlockingIOError:
            pass
        except OSError:
            self.drop_client(conn)
            return
        events = selectors.EVENT_READ | (selectors.EVENT_WRITE if out else 0)
        if self.sel.get_key(conn).events != events:
            self.sel.modify(conn, events, 'client')

    def handle_extension_message(self, message: dict[str, Any]) -> None:
        """Route one message from the extension: identify, rename, pong, or a reply to a socket client."""
        mid = message.get('id')
        payload = message.get('payload')
        if not isinstance(payload, dict):
            payload = {}
        if message.get('action') == 'identify':
            self.name = profile_name(payload.get('name'))
            self.set_ipc_paths(payload.get('browser', 'unknown'), payload.get('profile', 'default'))
        elif message.get('action') == 'rename':
            # The popup renamed this profile: only the registry entry changes, the socket stays up
            self.name = profile_name(payload.get('name'))
            if self.identity:
                self.update_registry(self.identity['browser'], self.identity['profile'])
        elif mid == 'ping':
            # Pong: only a real round-trip proves the extension is alive
            if self.identity:
                self.update_registry(self.identity['browser'], self.identity['profile'])
        elif mid in self.pending:
            conn, client_id, _ = self.pending.pop(mid)
            self.reply(conn, client_id, message.get('result'))
        else:
            # A late answer: its client timed out and left, or the entry expired; nobody is waiting for it
            log(f"Dropped reply for unknown id {mid!r}")

    def expire_pending(self) -> None:
        """Drop bookkeeping for requests the extension never answered."""
        now = time.time()
        for rid in [rid for rid, (_, _, t) in self.pending.items() if now - t > PENDING_TTL_S]:
            self.pending.pop(rid, None)

    def run(self) -> None:
        """Event loop over stdin (extension) and the Unix socket (MCP server), waking at least once per heartbeat."""
        last_heartbeat = time.time()
        # Set stdin to non-blocking
        set_nonblocking(sys.stdin.buffer.fileno())
        self.sel.register(sys.stdin.fileno(), selectors.EVENT_READ, 'stdin')
        log("Set stdin to non-blocking")

        while True:
            for key, events in self.sel.select(timeout=max(0.0, last_heartbeat + HEARTBEAT_S - time.time())):
                if key.data == 'stdin':
                    self.read_stdin()
                    # Drain every complete frame: several replies can arrive in one read
                    while (message := self.next_message()) is not None:
                        try:
                            self.handle_extension_message(message)
                        except Exception:
                            # One message this code didn't expect must not end the host for every client
                            log(f"Error handling an extension message:\n{traceback.format_exc()}")
                elif key.data == 'listener':
                    self.accept_client()
                else:
                    conn = cast(socket.socket, key.fileobj)
                    try:
                        # An earlier event in this batch may have dropped this client
                        if events & selectors.EVENT_WRITE:
                            self.flush_client(conn)
                        if events & selectors.EVENT_READ and conn in self.clients:
                            self.read_client(conn)
                    except Exception:
                        log(f"Dropped a client after an unexpected error:\n{traceback.format_exc()}")
                        self.drop_client(conn)

            # Ping extension every HEARTBEAT_S; registry last_seen updates only on pong
            now = time.time()
            if now - last_heartbeat >= HEARTBEAT_S:
                last_heartbeat = now
                if self.identity:
                    send_message({'id': 'ping', 'action': 'ping', 'payload': {}})
                self.expire_pending()


def main() -> None:
    """Create the one Host, tie its cleanup to process exit, and run its event loop."""
    # Files the host creates (log, registry, lock) are this user's only: they hold tab URLs and page data
    os.umask(0o077)
    try:
        private_dir(BASE_DIR)
    except OSError as e:
        # Nowhere private to log: stderr reaches the browser's own log (when it runs with --enable-logging)
        print(f"tab-manager host: can't use {BASE_DIR}: {e}", file=sys.stderr)
        sys.exit(1)
    tighten_log()
    log("=== Host started ===")
    host = Host()
    atexit.register(host.cleanup)
    try:
        host.run()
    except Exception as e:
        log(f"CRASH: {e}")
        log(traceback.format_exc())
        raise


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        log(f"TOP LEVEL CRASH: {e}")
        log(traceback.format_exc())
