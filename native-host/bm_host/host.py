"""Host: one profile's native messaging host, routing between the extension and the socket clients, and main()."""

from __future__ import annotations

import atexit
import contextlib
import os
import selectors
import socket
import sys
import time
import traceback
from collections.abc import Callable
from typing import Any, cast

from bm_shared import runtime, wire
from bm_shared.contract import HEARTBEAT_S, MAX_TO_EXTENSION_BYTES

from .browser_name import BrowserName
from .browsers import user_data_dirs
from .clients import ClientHub
from .link import UNRELAYED, ExtensionLink
from .listener import Listener
from .log import Log, shown
from .pending import Pending
from .profile_dir import extension_id
from .registry import NamesFile, RegistryFile

# What the selector's key data says a registered fd is (clients: clients.CLIENT)
STDIN, LISTENER, BROWSER_NAME = "stdin", "listener", "browser-name"
# The heartbeat's message id; the extension's answer to it (a pong) refreshes the registry's last_seen
PING_ID = "ping"
# The names file is written when a name changes, and this often so a connected profile's entry never expires
REMEMBER_EVERY_S = 24 * 3600
REQUEST_TOO_LARGE = ("request too large: native messaging carries at most 1MB per message to the extension (send less "
                     "code or smaller files)")


class Host:
    """One host process: the extension's frames, the socket clients, the requests between them, the registry entry."""

    def __init__(self, run_dir: str, link: ExtensionLink, log: Log, sel: selectors.BaseSelector | None = None,
                 now: Callable[[], float] = time.time, mono: Callable[[], float] = time.monotonic) -> None:
        """A host for the private run_dir; it listens once the extension identifies its profile."""
        self.run_dir, self.link, self.log = run_dir, link, log
        self.sel = sel or selectors.DefaultSelector()
        # Wall time stamps the registry's last_seen (clients compare it with theirs); monotonic time runs the TTLs
        self.now, self.mono = now, mono
        self.pid = os.getpid()
        # Where a socket goes when its path in run_dir would be too long (runtime.socket_path)
        self.fallback_root = runtime.SOCK_FALLBACK_ROOT
        self.registry = RegistryFile(runtime.registry_path(run_dir))
        self.known = NamesFile(self.registry, runtime.names_path(run_dir))
        # What the names file last got from this host, and when
        self.remembered: tuple[tuple[str | None, ...], float] | None = None
        self.listener = Listener()
        self.pending: Pending[socket.socket] = Pending(now=mono, pid=self.pid)
        self.clients = ClientHub(self.sel, log, self.forward, self._client_gone)
        # (browser, profile) once identified: the registry key and the socket's name come from it
        self.identity: tuple[str, str] | None = None
        # The name the user gave this profile in the popup ("work"); MCP callers can pass it as --profile
        self.name: str | None = None
        # The browser's own name for the profile; main() gives it our extension's id, without which nothing is read
        self.browser_name = BrowserName()
        # What identify said about the extension (D2); an old extension says neither, and its entry lacks them
        self.ext_version: str | None = None
        self.protocol: int | None = None

    def handle(self, message: dict[str, Any]) -> None:
        """Route one message from the extension: identify, rename, a pong, or a reply to a socket client."""
        mid, action = message.get("id"), message.get("action")
        payload = message.get("payload")
        if not isinstance(payload, dict):
            payload = {}
        if action == "identify":
            self.identify(payload)
        elif action == "rename":
            # The popup renamed this profile: only the registry entry changes, the socket stays up
            self.name = runtime.profile_name(payload.get("name"))
            self.register()
        elif mid == PING_ID:
            # A pong: only a real round trip proves the extension is alive
            self.register()
            if self.identity is not None:
                self.browser_name.look(self.identity)
        else:
            waiting = self.pending.pop(mid)
            if waiting is None:
                # A late answer: its client timed out and left, or the entry expired; nobody waits for it
                self.log.line(f"Dropped reply for unknown id {shown(mid)}")
                return
            self.relay(waiting[0], waiting[1], message.get("result"))

    def relay(self, conn: socket.socket, client_id: object, result: object) -> None:
        """Send a reply to the client waiting for it; one that can't be encoded again answers with an error instead."""
        try:
            self.clients.reply(conn, client_id, result)
        except (ValueError, RecursionError) as e:
            # Decoded, but nested one level too deep to encode again: the client hears it now, not after its budget
            self.log.line(f"Couldn't relay a reply: {type(e).__name__}")
            self.clients.reply(conn, client_id, {"error": UNRELAYED.format(e), "retryable": False})

    def identify(self, payload: dict[str, Any]) -> None:
        """The extension said which browser and profile it is: listen on that profile's socket and register it."""
        self.name = runtime.profile_name(payload.get("name"))
        version, protocol = payload.get("version"), payload.get("protocol")
        self.ext_version = version if isinstance(version, str) else None
        self.protocol = protocol if isinstance(protocol, int) and not isinstance(protocol, bool) else None
        # Both end up in a file name
        browser = runtime.profile_name(payload.get("browser", "unknown")) or "unknown"
        profile = runtime.safe_profile(payload.get("profile", "default"))
        path = runtime.socket_path(self.run_dir, runtime.socket_name(browser, profile), self.fallback_root)
        try:
            self.listen(path)
        except OSError as e:
            # e.g. the fallback dir belongs to someone else: nobody could reach this host, so it isn't registered. On
            # an identify after the first, listen() already closed the old socket: its entry goes too, and no pong
            # writes it again (clients get "not found" at once, not a socket that is gone)
            self.log.line(f"Can't listen on {path}: {e}")
            self.unregister()
            self.identity = None
            return
        self.identity = (browser, profile)
        self.log.line(f"Identity set: {browser}/{profile}")
        self.browser_name.look(self.identity)
        self.recall()
        self.register()

    def listen(self, path: str) -> None:
        """Listen for socket clients at path (instead of any earlier socket); OSError when it can't."""
        self.stop_listening()
        sock = self.listener.open(path)
        self.sel.register(sock, selectors.EVENT_READ, LISTENER)
        self.log.line(f"Listening on {path}")

    def stop_listening(self) -> None:
        """Close the listening socket and remove its file (Listener.close keeps a newer host's)."""
        if self.listener.sock is not None:
            with contextlib.suppress(KeyError, ValueError):
                self.sel.unregister(self.listener.sock)
        self.listener.close()

    def entry(self) -> dict[str, Any]:
        """This profile's registry entry as clients read it."""
        assert self.identity is not None
        entry: dict[str, Any] = {"browser": self.identity[0], "profile": self.identity[1], "name": self.name,
                                 "sock": self.listener.path, "pid": self.pid, "last_seen": self.now()}
        if self.ext_version is not None:
            entry["ext_version"] = self.ext_version
        if self.protocol is not None:
            entry["protocol"] = self.protocol
        if self.browser_name.name is not None:
            entry["browser_name"] = self.browser_name.name
        return entry

    def recall(self) -> None:
        """Start from the browser's name an earlier host found: a call naming the profile right now finds it."""
        assert self.identity is not None
        with contextlib.suppress(OSError):
            old = self.known.entries().get(runtime.entry_key(*self.identity))
            if old is not None:
                self.browser_name.recall(old.get("browser_name"), old.get("folder"))

    def remember(self) -> None:
        """Write this profile's names to the names file when one changed, or once a day; OSError when it can't."""
        assert self.identity is not None
        folder = self.browser_name.folder
        # Without a folder the name is the browser's (Firefox), not this profile's: remembered, every id its add-on ever
        # had would answer to it
        browser_name = self.browser_name.name if folder else None
        names = (*self.identity, self.name, browser_name, folder)
        now = self.now()
        if self.remembered is not None and self.remembered[0] == names and now - self.remembered[1] < REMEMBER_EVERY_S:
            return
        self.known.remember(runtime.entry_key(*self.identity), {
            "browser": self.identity[0], "profile": self.identity[1], "name": self.name,
            "browser_name": browser_name, "folder": folder, "last_seen": now})
        self.remembered = (names, now)

    def register(self) -> None:
        """Write this profile's entry once identified; a failed write is logged, never fatal (the next pong retries)."""
        if self.identity is None:
            return
        try:
            self.registry.put(runtime.entry_key(*self.identity), self.entry())
            self.remember()
        except OSError as e:
            # Disk full or the dir went away: connected clients keep being served
            self.log.line(f"Registry update failed: {e}")

    def unregister(self) -> None:
        """Remove this profile's entry, only while it still names this process (a newer host may own it)."""
        if self.identity is not None:
            with contextlib.suppress(OSError):
                self.registry.remove_own(runtime.entry_key(*self.identity), self.pid)

    def forward(self, conn: socket.socket, req: dict[str, Any]) -> None:
        """Send one client request to the extension under our own id, or refuse one the browser would choke on."""
        rid = self.pending.add(conn, req.get("id"))
        if self.link.send({"id": rid, "action": req.get("action"), "payload": req.get("payload", {})}):
            return
        # Sending it would make the browser close the port: refuse this one request, keep the port for the rest (H4)
        self.pending.pop(rid)
        # repr, as BASE logged it: a client's action is any string, a newline in it included
        self.log.line(f"Refused a {shown(req.get('action'))} request over {MAX_TO_EXTENSION_BYTES} bytes")
        self.clients.reply(conn, req.get("id"), {"error": REQUEST_TOO_LARGE, "retryable": False})

    def _client_gone(self, conn: socket.socket) -> None:
        """A client left: its requests' answers have nowhere to go."""
        self.pending.drop_client(conn)

    def heartbeat(self) -> None:
        """Ping the extension (once identified) and forget requests past their TTL."""
        if self.identity is not None:
            self.link.send({"id": PING_ID, "action": "ping", "payload": {}})
        self.pending.expire()

    def step(self, timeout: float) -> None:
        """One round of the event loop: whatever the extension, the listener and the clients have ready."""
        for key, events in self.sel.select(timeout):
            if key.data == STDIN:
                self.link.read()
                self.drain()
            elif key.data == LISTENER:
                if self.listener.sock is not None:
                    self.clients.accept(self.listener.sock)
            elif key.data == BROWSER_NAME:
                if self.browser_name.take():
                    self.register()
            else:
                self.client_ready(cast(socket.socket, key.fileobj), events)

    def drain(self) -> None:
        """Handle every complete frame (several replies can arrive in one read); one bad frame never ends the host."""
        while True:
            before = self.link.buffered()
            try:
                for message in self.link.messages():
                    self.handle_logged(message)
                return
            except Exception:  # noqa: BLE001 - logged with its traceback
                self.log.line(f"Error reading an extension message:\n{traceback.format_exc()}")
            # The frame that failed was taken off the buffer: go on with the ones behind it, but never spin on one
            if self.link.buffered() >= before:
                return

    def handle_logged(self, message: dict[str, Any]) -> None:
        """handle(), an error this code didn't expect logged instead of raised."""
        try:
            self.handle(message)
        except Exception:  # noqa: BLE001 - logged with its traceback
            # One message this code didn't expect must not end the host for every client
            self.log.line(f"Error handling an extension message:\n{traceback.format_exc()}")

    def client_ready(self, conn: socket.socket, events: int) -> None:
        """A client's socket has room or data; an error this code didn't expect drops that client only."""
        try:
            if events & selectors.EVENT_WRITE:
                self.clients.writable(conn)
            # An earlier event in this batch may have dropped this client
            if events & selectors.EVENT_READ and conn in self.clients:
                self.clients.readable(conn)
        except Exception:  # noqa: BLE001 - logged with its traceback
            # One client this code didn't expect must not end the host for the others
            self.log.line(f"Dropped a client after an unexpected error:\n{traceback.format_exc()}")
            self.clients.drop(conn)

    def run(self) -> None:
        """The event loop over the extension's stdin and the socket, waking at least once per heartbeat."""
        os.set_blocking(self.link.fileno(), False)
        self.sel.register(self.link.fileno(), selectors.EVENT_READ, STDIN)
        self.sel.register(self.browser_name.fileno(), selectors.EVENT_READ, BROWSER_NAME)
        last = (self.now(), self.mono())
        while True:
            self.step(self.until_heartbeat(last))
            if self.until_heartbeat(last) == 0:
                last = (self.now(), self.mono())
                self.heartbeat()

    def until_heartbeat(self, last: tuple[float, float]) -> float:
        """Seconds until the next heartbeat (0: due): HEARTBEAT_S after the last one (wall, monotonic), either clock."""
        # Monotonic: a wall clock stepped back (NTP) can't hold it off for the size of the step. Wall: a Mac's sleep
        # counts (monotonic time stands still meanwhile), so the first ping after wake goes at once
        return max(0.0, min(last[0] + HEARTBEAT_S - self.now(), last[1] + HEARTBEAT_S - self.mono()))

    def cleanup(self) -> None:
        """Exit hook: the socket file and the registry entry go away with the process."""
        self.stop_listening()
        self.unregister()


def main() -> None:
    """Run the host for the browser that started it: private run dir, log, then the event loop until the port closes."""
    # Files the host creates (log, registry, lock) are this user's only: they hold tab URLs and page data
    os.umask(0o077)
    run_dir = runtime.runtime_dir()
    try:
        runtime.private_dir(run_dir)
    except OSError as e:
        # Nowhere private to log: stderr reaches the browser's own log (when it runs with --enable-logging)
        print(f"tab-manager host: can't use {run_dir}: {e}", file=sys.stderr)
        sys.exit(1)
    log = Log(runtime.log_path(run_dir))
    log.tighten()
    log.line(f"=== Host started (protocol {wire.PROTOCOL}) ===")
    host = Host(run_dir, ExtensionLink(sys.stdin.fileno(), sys.stdout.buffer, log), log)
    host.browser_name = BrowserName(extension_id(sys.argv[1:]), user_data_dirs)
    atexit.register(host.cleanup)
    try:
        host.run()
    except Exception:
        log.line(f"CRASH:\n{traceback.format_exc()}")
        raise
