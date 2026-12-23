"""ExtensionClient: the real ExtensionPort, one action to one profile's extension over its native host's socket."""

# BASE's ipc.send_extension_command, send_to_entry and _after_timeout, with the clock, the run dir and the socket
# factory injected; every text and flag is BASE's. WS5's app.py builds one and hands it to the tools as ToolContext.ext
import os
import stat
import uuid
from collections.abc import Mapping
from enum import Enum
from typing import Any, Literal

from browser_manage.core.clock import Clock
from browser_manage.core.profiles import label
from browser_manage.core.reply import ProfileInfo, Reply, from_wire
from browser_manage.shared import runtime, wire
from browser_manage.shared.contract import (ACTIONS, AFTER_TIMEOUT_S, MAX_TO_EXTENSION_BYTES, PING_TIMEOUT_S,
                                            RECOVER_WAIT_S, RESEND_MAX_S)

from . import profiles
from .budget import budget_s
from .profiles import ProfileEntry
from .sock import Connect, HostClosed, request, unix_connect

# The browser closes the native port on a host-to-extension message over 1MB (the host refuses those too): refused here
# before connecting (TR6)
MAX_REQUEST_BYTES = MAX_TO_EXTENSION_BYTES
# Between pings while a silent extension gets RECOVER_WAIT_S to answer again (a worker restart takes a few seconds)
RECOVER_POLL_S = 1
# A resend needs at least this much of AFTER_TIMEOUT_S left
RESEND_MIN_LEFT_S = 1


class Sentinel(Enum):
    """What send_to answers for a call that got no answer within its wait (never returned to a caller)."""

    TIMED_OUT = "timed out"


TIMED_OUT = Sentinel.TIMED_OUT
# send_to's answer: the extension's value, an {error, ...} dict, or TIMED_OUT
Sent = Any | Literal[Sentinel.TIMED_OUT]


def safe_to_resend(action: str, payload: Mapping[str, Any]) -> bool:
    """Whether sending action again can't act twice: its contract `resend` is safe, or safeUnless a key left unset."""
    spec = ACTIONS.get(action)
    rule = spec["resend"] if spec else None
    if isinstance(rule, dict) and "safeUnless" in rule:
        # readConsole clear=true: a lost one may have emptied the buffer
        return not payload.get(rule["safeUnless"])
    return rule == "safe"


def host_down(entry: ProfileEntry) -> dict[str, Any]:
    """Error for a profile whose native host isn't listening: nothing can answer, so fail at once."""
    return {"error": f"native host for profile {label(entry)} isn't running (browser closed or extension "
                     "reloading); retry in a few seconds", "retryable": True}


def host_gone(what: str, action: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    """A host gone mid-call (it restarts on an extension reload): a read may be retried; an action may have run."""
    safe = safe_to_resend(action, payload)
    advice = "retry in a few seconds" if safe else "check the page before retrying: the action may have run"
    return {"error": f"{what} (it restarts on an extension reload); {advice}", "retryable": safe}


def folder_error(folder: str) -> str | None:
    """Why a socket's folder can't be trusted (not this user's own real dir, or others may change it), else None."""
    # Only this user may add, swap or remove the folder's entries, so the socket checked is the one connected to
    st = os.lstat(folder)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        return "its folder is not a directory owned by this user"
    if st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        return "its folder can be changed by other users"
    return None


def decode_reply(line: bytes) -> Any:
    """The result a host's reply line carries, or BASE's error for one that isn't a JSON object."""
    try:
        resp = wire.loads(line)
    except (ValueError, RecursionError) as e:
        return {"error": f"native host sent a bad reply: {e}"}
    if not isinstance(resp, dict):
        return {"error": f"native host sent a bad reply: {str(resp)[:200]}"}
    return resp.get("result")


class ExtensionClient:
    """The real ExtensionPort: the profile's registry entry, its host's socket, and BASE's recovery after a timeout."""

    def __init__(self, clock: Clock, run_dir: str | None = None, connect: Connect = unix_connect,
                 server_version: str | None = None) -> None:
        """A client of the hosts registered in run_dir (default: runtime_dir()); server_version enables D11's hint."""
        self.clock = clock
        self.run_dir = runtime.runtime_dir() if run_dir is None else run_dir
        self.registry_path = runtime.registry_path(self.run_dir)
        self.names_path = runtime.names_path(self.run_dir)
        self.connect = connect
        self.server_version = server_version

    def call(self, action: str, payload: Mapping[str, Any], *, profile: str | None, extra_s: float = 0) -> Reply:
        """Send one action to the profile's extension: Ok(value), or ExtFailure for its errors and the transport's."""
        return from_wire(self.send(action, payload, profile=profile, extra_s=extra_s))

    def profiles(self) -> list[ProfileInfo]:
        """The profiles whose extension is connected now (a stale entry whose host still runs gets a quick ping)."""
        return profiles.active_profiles(profiles.read_registry(self.registry_path), self.clock, self.alive)

    def named(self, profile: str) -> list[ProfileInfo]:
        """The profiles `profile` names: one connected one, none, or several (then connected or not)."""
        return profiles.named(profile, profiles.read_registry(self.registry_path),
                              profiles.read_registry(self.names_path), self.clock, self.alive).matches

    def send(self, action: str, payload: Mapping[str, Any], *, profile: str | None, extra_s: float = 0) -> Any:
        """call()'s raw answer: the extension's value, or an {error, ...} dict as BASE's send_extension_command gave."""
        # The registry is read once per call; only the entries `profile` could name are pinged (profiles.resolve)
        entry = profiles.resolve(profile, profiles.read_registry(self.registry_path),
                                 profiles.read_registry(self.names_path), self.clock, self.alive)
        if isinstance(entry, str):
            return {"error": entry}
        wait = budget_s(action, payload, extra_s)
        result = self.send_to(entry, action, payload, wait)
        if result is TIMED_OUT:
            return self.after_timeout(entry, action, payload, wait)
        return self.skew_hint(entry, result)

    def send_to(self, entry: ProfileEntry, action: str, payload: Mapping[str, Any], wait: float,
                transfer: float | None = None) -> Sent:
        """One request to an entry's host (transfer: as sock.request): its result, TIMED_OUT or an {error}; no raise."""
        sock = entry.get("sock")
        # No sock: an entry left by a host from before sockets (it still has the old cmd_file/result_file fields)
        if not sock:
            return host_down(entry)
        try:
            # The request carries page scripts and the reply page data: only to a socket this user's host made (TR7), in
            # a folder only this user can change (the host's 0700 run dir or /tmp fallback)
            if (why := folder_error(os.path.dirname(sock) or ".")):
                return {"error": f"refusing to connect to {sock}: {why}", "retryable": False}
            if os.stat(sock).st_uid != os.getuid():
                return {"error": f"refusing to connect to {sock}: it belongs to another user", "retryable": False}
        except FileNotFoundError:
            return host_down(entry)
        except (OSError, ValueError) as e:
            # The OS refused the path (no permission, a NUL in it): the same again on a retry
            return {"error": f"native host socket error: {e}", "retryable": False}
        # One request per connection, so the reply needs no matching against this id
        line = wire.request_line(uuid.uuid4().hex, action, payload)
        if len(line) > MAX_REQUEST_BYTES:
            return {"error": f"request too large ({len(line) >> 10} KB): native messaging carries at most 1MB per "
                             "message to the extension (send less code or smaller files)", "retryable": False}
        return self._exchange(entry, line, action, payload, wait, transfer)

    def _exchange(self, entry: ProfileEntry, line: bytes, action: str, payload: Mapping[str, Any], wait: float,
                  transfer: float | None) -> Sent:
        """send_to's socket round trip to the entry's socket, its OS errors as BASE's failures."""
        try:
            return decode_reply(request(str(entry.get("sock")), line, wait, self.clock, self.connect, transfer))
        except (FileNotFoundError, ConnectionRefusedError):
            # The host died or is restarting: no one listens on its socket
            return host_down(entry)
        except TimeoutError:
            return TIMED_OUT
        except HostClosed as e:
            return host_gone(str(e), action, payload)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError) as e:
            # The host died mid-call
            return host_gone(f"native host socket error: {e}", action, payload)
        except (OSError, ValueError) as e:
            # The OS refused the socket (path too long, no permission): the same again on a retry
            return {"error": f"native host socket error: {e}", "retryable": False}

    def alive(self, entry: ProfileEntry) -> bool:
        """Whether the entry's extension answers a ping right now."""
        # transfer=0: a pong trickling in can't stretch a ping past PING_TIMEOUT_S, nor the after-timeout bound
        return bool(self.send_to(entry, "ping", {}, PING_TIMEOUT_S, transfer=0) == "pong")

    def after_timeout(self, entry: ProfileEntry, action: str, payload: Mapping[str, Any], wait: float) -> Any:
        """A call got no answer: say whether the extension itself is alive, and resend a quick read once it is back."""
        # Ping, recovery and resend all fit in AFTER_TIMEOUT_S, so a call on a hung extension takes at most its own wait
        # plus that
        end = self.clock.monotonic() + AFTER_TIMEOUT_S
        safe = safe_to_resend(action, payload)
        if self.alive(entry):
            # The worker answers, so this command is stuck on its tab (busy page, frozen tab), not the extension
            advice = "retrying is safe" if safe else "check the page before retrying: the action may still have run"
            return {"error": f"{action} got no answer within {wait:.0f}s, but the extension is alive (it answered a "
                             f"ping): the tab is busy or the command is stuck on it; {advice}", "extension_alive": True,
                    "retryable": safe}
        age = self.clock.time() - entry.get("last_seen", 0)
        waited = self.clock.monotonic()
        back = self._recover(entry, waited)
        left = end - self.clock.monotonic()
        # Only a read whose wait is at most RESEND_MAX_S is resent: a longer one (a screenshot, page text) would wait as
        # long again for an answer likely as slow, so it reports "retry now" instead
        if back and safe and wait <= RESEND_MAX_S and left > RESEND_MIN_LEFT_S:
            # The resend gets what is left, a reply still arriving included
            again = min(wait, left)
            result = self.send_to(entry, action, payload, again, transfer=left - again)
            if result is not TIMED_OUT:
                return result
        state = f"it answered again after {self.clock.monotonic() - waited:.0f}s" if back else \
            f"still silent after {RECOVER_WAIT_S}s"
        advice = ("retry now" if back else "it usually recovers within a minute; retry in ~30s") if safe else \
            "the command may still run once it recovers (it stays queued), so check the page before retrying"
        return {"error": f"extension unresponsive (last pong {age:.0f}s ago, host pid {entry.get('pid')}): {state}; "
                         f"{advice}", "extension_alive": back, "retryable": safe}

    def _recover(self, entry: ProfileEntry, since: float) -> bool:
        """Ping every RECOVER_POLL_S until the extension answers or RECOVER_WAIT_S passed since `since`; if it did."""
        while self.clock.monotonic() - since < RECOVER_WAIT_S:
            if self.alive(entry):
                return True
            self.clock.sleep(RECOVER_POLL_S)
        return False

    def skew_hint(self, entry: ProfileEntry, result: Any) -> Any:
        """D11: an `Unknown action` error from an extension whose version isn't the server's says to reload it."""
        version = entry.get("ext_version")
        if (self.server_version is None or version is None or version == self.server_version
                or not isinstance(result, dict) or not str(result.get("error", "")).startswith("Unknown action")):
            return result
        hint = f"the extension runs {version}: reload it (browser_reload_extension)"
        return {**result, "error": f"{result['error']}; {hint}"}
