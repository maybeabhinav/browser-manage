"""Transport to the extension: per-profile Unix socket to the native host."""

import json
import os
import socket
import stat
import sys
import time
import uuid
from typing import Any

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


BASE_DIR = runtime_dir()
REGISTRY_FILE = os.path.join(BASE_DIR, "tab-manager-registry.json")
TIMEOUT_ERROR = "timeout waiting for extension"
# A registry entry as host.py writes it: {browser, profile, name, sock, pid, last_seen}
ProfileEntry = dict[str, Any]


def contract_path(here: str) -> str:
    """contract.json in `here` (ipc.py's dir; a built wheel ships it there), else the checkout's ../extension/contract.json."""
    beside = os.path.join(here, "contract.json")
    return beside if os.path.isfile(beside) else os.path.join(os.path.dirname(here), "extension", "contract.json")


# Every extension action with its traits (inPage, readOnly, keys): extension/contract.json, the one place they are written
# (the extension reads them through its generated src/contract.js). Run from the checkout, the server reads it there; an
# installed wheel (pyproject.toml force-includes it) has its copy beside ipc.py
CONTRACT_FILE = contract_path(os.path.dirname(os.path.abspath(__file__)))
with open(CONTRACT_FILE, encoding="utf-8") as _contract:
    ACTION_CONTRACT: dict[str, dict[str, Any]] = json.load(_contract)["actions"]
# Actions that only read (readOnly), so sending one again after a lost answer can't act twice (readConsole may start
# capture, which is idempotent; readConsole with clear=true is not retried, see _after_timeout)
READ_ONLY_ACTIONS = frozenset(a for a, t in ACTION_CONTRACT.items() if t["readOnly"])
PING_TIMEOUT_S = 3
RECOVER_WAIT_S = 30
# After a lost answer (_after_timeout): a ping (PING_TIMEOUT_S), then up to RECOVER_WAIT_S for a silent extension to answer
# again (a worker restart takes a few seconds), then one resend of a read. All of it fits in AFTER_TIMEOUT_S, so a call on a
# hung extension takes at most its own timeout plus that: 3s + 30s (+ the last ping and sleep, ~4s) leaves the resend at
# least ~8s. Only calls whose timeout is at most RESEND_MAX_S are resent: a longer one (a screenshot, page text) would
# wait as long again for an answer that is likely as slow, so it reports "retry now" instead
AFTER_TIMEOUT_S = 45
RESEND_MAX_S = 30
# Timeout budget, in seconds. An IPC wait must outlast the extension's own waits for the same action, or the agent hears
# "no answer" while the action is still running fine. The extension's waits (extension/src; test_extension_drift checks them):
# every in-page action on a never-loaded tab first waits up to LOAD_WAIT_S for it to load (tabs.js ensureLoaded), one CDP
# command, debugger attach or page script gets CDP_S (util.js CDP_TIMEOUT_MS), an offscreen capture OFFSCREEN_SHOT_S (capture.js)
LOAD_WAIT_S = 20
CDP_S = 8
OFFSCREEN_SHOT_S = 20
# An action with no wait of its own: a few CDP commands. send_extension_command adds LOAD_WAIT_S for IN_PAGE_ACTIONS
DEFAULT_TIMEOUT_S = 10
# Multi-step actions (click/type with their waits, upload, capture start, console/network reads, viewport emulation)
ACTION_TIMEOUT_S = 30
# A screenshot: attach and emulation commands, then an offscreen capture
SHOT_TIMEOUT_S = 2 * CDP_S + OFFSCREEN_SHOT_S + 4
# Moving a whole run_script result or response body (up to 64MB) for out_path
TRANSFER_S = 30
# The longest IPC wait any call gets; host.py keeps a request's bookkeeping longer than this (PENDING_TTL_S). The longest
# call: this plus AFTER_TIMEOUT_S on a hung extension, or plus REPLY_TRANSFER_S while a big answer is still arriving
MAX_TIMEOUT_S = 150
# Extension actions that run inside the tab's page (inPage isn't false): each first waits for a never-loaded tab to load.
# One whose inPage depends on the payload ("payload": debugCapture only for mode=start, waitFor not for url_contains
# alone) counts too: the load wait is then an upper bound, never too short
IN_PAGE_ACTIONS = frozenset(a for a, t in ACTION_CONTRACT.items() if t["inPage"] is not False)
# A registry entry whose host saw no pong for this long is gone (hosts ping every 30s)
STALE_ENTRY_S = 300
# The browser closes the native port on a host-to-extension message over 1MB (host.py refuses those too)
MAX_REQUEST_BYTES = 1 << 20
# A reply must start arriving within the call's timeout; once its bytes flow, each gap may last REPLY_IDLE_S and the
# whole transfer REPLY_TRANSFER_S more (a multi-MB screenshot can still be arriving when the timeout is up)
REPLY_IDLE_S = 5
REPLY_TRANSFER_S = 30


# The types get_active_profiles holds an entry's fields to (last_seen it needs); NoneType: JSON null
ENTRY_TYPES: dict[str, type | tuple[type, ...]] = {"browser": str, "profile": str, "name": (str, type(None)), "sock": (str, type(None)),
                                                  "pid": int, "last_seen": (int, float)}


def read_registry() -> list[ProfileEntry]:
    """The registry's well-formed entries, stale ones included (get_active_profiles keeps the live ones)."""
    try:
        with open(REGISTRY_FILE) as f:
            # Only a registry this user wrote: another user's could point clients at their socket
            if os.fstat(f.fileno()).st_uid != os.getuid():
                return []
            registry = json.load(f)
    except (OSError, ValueError):
        return []
    if not isinstance(registry, dict):
        return []
    # A hand-edited or corrupt entry (last_seen not a number, a sock that isn't a path: os.stat(5) reads fd 5) is skipped
    # like a stale one
    return [v for v in registry.values() if isinstance(v, dict) and isinstance(v.get('last_seen'), (int, float))
            and all(isinstance(v[k], t) for k, t in ENTRY_TYPES.items() if k in v)]


def get_active_profiles(entries: list[ProfileEntry] | None = None) -> list[ProfileEntry]:
    """Registry entries (or those of `entries`, as read_registry gave them) whose host answered recently, or still runs and answers a ping now."""
    now = time.time()
    # A Mac that slept froze the host and the browser, so last_seen is old though both are back (the next heartbeat, up to
    # HEARTBEAT_S after wake, refreshes it): a stale entry whose host process still runs gets one quick ping instead of
    # being called gone ("Profile 'personal' not found. Active: []" right after wake)
    return [v for v in (read_registry() if entries is None else entries)
            if now - v['last_seen'] < STALE_ENTRY_S or (_host_running(v) and _alive(v))]


def _host_running(entry: ProfileEntry) -> bool:
    """Whether the entry's host process still exists (and is this user's)."""
    pid = entry.get('pid')
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except OSError:  # gone, or another user's (PermissionError): not ours to trust
        return False
    return True


def profile_key(p: ProfileEntry) -> str:
    """Registry key of an entry, e.g. 'edge-54f24d93'."""
    return f"{p.get('browser')}-{p.get('profile')}"


def named_by(profile: str, entries: list[ProfileEntry]) -> list[ProfileEntry]:
    """The entries `profile` could name (popup name, or a part of the key): the only ones match_profiles picks from."""
    needle = profile.strip().lower()
    return [p for p in entries if p.get('name') == needle or needle in profile_key(p).lower()] if needle else []


def match_profiles(profile: str, active: list[ProfileEntry] | None = None) -> list[ProfileEntry]:
    """Active entries (or those of `active`) `profile` names: popup name (e.g. 'work'), else the exact key, else every key containing it."""
    needle = profile.strip().lower()
    if not needle:
        return []
    # Only the entries it could name are checked for life (a stale one gets a ping): a profile whose extension hangs slows
    # the calls naming it, not every call
    active = get_active_profiles(named_by(profile, read_registry())) if active is None else active
    named = [p for p in active if p.get('name') == needle]
    if named:
        return named
    exact = [p for p in active if profile_key(p).lower() == needle]
    return exact or [p for p in active if needle in profile_key(p).lower()]


def resolve_profile(profile: str) -> ProfileEntry | None:
    """The one active entry `profile` names (see match_profiles), or None when none or several match."""
    matches = match_profiles(profile)
    return matches[0] if len(matches) == 1 else None


def profile_label(p: ProfileEntry) -> str:
    """'work (edge-54f24d93)' for a named profile, else 'edge-54f24d93'."""
    return f"{p['name']} ({profile_key(p)})" if p.get('name') else profile_key(p)


def host_down_error(entry: ProfileEntry) -> dict[str, Any]:
    """Error for a profile whose native host isn't listening: nothing can answer, so fail at once."""
    return {"error": f"native host for profile {profile_label(entry)} isn't running (browser closed or extension reloading); "
                     "retry in a few seconds", "retryable": True}


def _safe_to_resend(action: str, payload: Any) -> bool:
    """Whether sending action again can't act twice: a read, but not readConsole clear=true (a lost one may have emptied the buffer)."""
    return action in READ_ONLY_ACTIONS and not (isinstance(payload, dict) and payload.get('clear'))


def _host_gone(what: str, action: str, payload: Any) -> dict[str, Any]:
    """Error for a host that went away mid-call (it restarts on an extension reload): a read may be retried, an action may have run."""
    safe = _safe_to_resend(action, payload)
    advice = "retry in a few seconds" if safe else "check the page before retrying: the action may have run"
    return {"error": f"{what} (it restarts on an extension reload); {advice}", "retryable": safe}


def send_to_entry(entry: ProfileEntry, action: str, payload: dict[str, Any], timeout: float = DEFAULT_TIMEOUT_S, transfer: float | None = None) -> Any:
    """Send to one registry entry over its native host's Unix socket (transfer: see _send_to_socket); transport failures come back as {error}."""
    sock = entry.get('sock')
    # No sock: an entry left by a host from before sockets (it still has the old cmd_file/result_file fields)
    if not sock:
        return host_down_error(entry)
    try:
        # The request carries page scripts and the reply page data: only to a socket this user's host made
        if os.stat(sock).st_uid != os.getuid():
            return {"error": f"refusing to connect to {sock}: it belongs to another user", "retryable": False}
        return _send_to_socket(sock, action, payload, timeout, transfer)
    except (FileNotFoundError, ConnectionRefusedError):
        # The host died or is restarting: no one listens on its socket
        return host_down_error(entry)
    except TimeoutError:
        return {"error": TIMEOUT_ERROR}
    except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError) as e:
        # The host died mid-call
        return _host_gone(f"native host socket error: {e}", action, payload)
    except OSError as e:
        # The OS refused the socket (path too long, no permission): the same again on a retry
        return {"error": f"native host socket error: {e}", "retryable": False}


def send_extension_command(action: str, payload: dict[str, Any], timeout: float = DEFAULT_TIMEOUT_S, profile: str | None = None) -> Any:
    """Send a command to the extension of `profile` and return its result (timeout: the action's own budget)."""
    # The registry is read once, and only the entries `profile` could name are checked for life (a stale one gets a quick
    # ping): a profile whose extension hangs slows the calls naming it, not every call. Errors list every live profile
    entries = read_registry()
    # No default: with several profiles a guess acts on the wrong browser
    if not profile:
        return {"error": f"no profile given: pass profile (--profile=...), one of {[profile_label(p) for p in get_active_profiles(entries)]}"}
    candidates = named_by(profile, entries)
    matches = match_profiles(profile, get_active_profiles(candidates))
    if len(matches) > 1:
        # Same rule as no profile: never guess which of several browsers to act on
        return {"error": f"Profile '{profile}' matches several: {[profile_label(p) for p in matches]}; pass a full key or popup name"}
    if not matches:
        # None of the candidates is live (one would have matched), so the live profiles are among the others: no second ping
        others = [p for p in entries if not any(p is c for c in candidates)]
        return {"error": f"Profile '{profile}' not found. Active: {[profile_label(p) for p in get_active_profiles(others)]}"}
    # An in-page action may first wait for a never-loaded tab to load
    timeout = min(timeout + (LOAD_WAIT_S if action in IN_PAGE_ACTIONS else 0), MAX_TIMEOUT_S)
    result = send_to_entry(matches[0], action, payload, timeout)
    if isinstance(result, dict) and result.get('error') == TIMEOUT_ERROR:
        return _after_timeout(matches[0], action, payload, timeout)
    return result


def _alive(entry: ProfileEntry) -> bool:
    """Whether the extension answers a ping right now."""
    reply: object = send_to_entry(entry, 'ping', {}, PING_TIMEOUT_S)
    return reply == 'pong'


def _after_timeout(entry: ProfileEntry, action: str, payload: dict[str, Any], timeout: float) -> Any:
    """A command got no answer: say whether the extension itself is alive, and retry a quick read once it is back (within AFTER_TIMEOUT_S)."""
    end = time.monotonic() + AFTER_TIMEOUT_S
    safe = _safe_to_resend(action, payload)
    if _alive(entry):
        # The worker answers, so this command is stuck on its tab (busy page, frozen tab), not the extension
        advice = "retrying is safe" if safe else "check the page before retrying: the action may still have run"
        return {"error": f"{action} got no answer within {timeout:.0f}s, but the extension is alive (it answered a ping): "
                         f"the tab is busy or the command is stuck on it; {advice}", "extension_alive": True, "retryable": safe}
    age = time.time() - entry.get('last_seen', 0)
    waited = time.monotonic()
    back = False
    while time.monotonic() - waited < RECOVER_WAIT_S:
        if _alive(entry):
            back = True
            break
        time.sleep(1)
    left = end - time.monotonic()
    if back and safe and timeout <= RESEND_MAX_S and left > 1:
        # The resend gets what is left of the budget, a reply still arriving included
        wait = min(timeout, left)
        result = send_to_entry(entry, action, payload, wait, transfer=left - wait)
        if not (isinstance(result, dict) and result.get('error') == TIMEOUT_ERROR):
            return result
    state = f"it answered again after {time.monotonic() - waited:.0f}s" if back else f"still silent after {RECOVER_WAIT_S}s"
    advice = ("retry now" if back else "it usually recovers within a minute; retry in ~30s") if safe else \
        "the command may still run once it recovers (it stays queued), so check the page before retrying"
    return {"error": f"extension unresponsive (last pong {age:.0f}s ago, host pid {entry.get('pid')}): {state}; {advice}",
            "extension_alive": back, "retryable": safe}


def _send_to_socket(path: str, action: str, payload: dict[str, Any], timeout: float, transfer: float | None = None) -> Any:
    """One request/response over the host's Unix socket (newline-delimited JSON); socket errors raise. transfer: see below."""
    # One request per connection, so the reply needs no matching against this id
    rid = uuid.uuid4().hex
    line = json.dumps({"id": rid, "action": action, "payload": payload}).encode('utf-8') + b'\n'
    if len(line) > MAX_REQUEST_BYTES:
        return {"error": f"request too large ({len(line) >> 10} KB): native messaging carries at most 1MB per message to the "
                         "extension (send less code or smaller files)", "retryable": False}
    # A deadline for the whole call, not per recv: a host dribbling bytes can't hold it open indefinitely
    end = time.monotonic() + timeout
    # A reply still arriving may add up to `transfer` (default REPLY_TRANSFER_S) past the timeout
    cap = end + (REPLY_TRANSFER_S if transfer is None else transfer)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        s.connect(path)
        s.settimeout(max(0.001, end - time.monotonic()))
        s.sendall(line)
        buf = bytearray()
        while True:
            left = end - time.monotonic()
            if left <= 0:
                raise TimeoutError(TIMEOUT_ERROR)
            s.settimeout(left)
            chunk = s.recv(1 << 20)
            if not chunk:
                return _host_gone("native host closed the connection before answering", action, payload)
            buf.extend(chunk)
            # Only the new chunk can hold the terminator; rescanning the whole buffer is quadratic on big screenshots
            if b'\n' in chunk:
                break
            # The answer is arriving: give it time while bytes keep coming, within the cap
            end = min(max(end, time.monotonic() + REPLY_IDLE_S), cap)
    try:
        resp = json.loads(buf[:buf.index(b'\n')])
    except ValueError as e:
        return {"error": f"native host sent a bad reply: {e}"}
    if not isinstance(resp, dict):
        return {"error": f"native host sent a bad reply: {str(resp)[:200]}"}
    return resp.get('result')
