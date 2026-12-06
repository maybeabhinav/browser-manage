"""Transport to the extension: per-profile Unix socket to the native host, per-profile file IPC as fallback."""

import json
import os
import socket
import time
import uuid

from profiles_meta import NO_PROFILE_MSG, active_list, describe, load_aliases, lookup

# TAB_MANAGER_DIR is only overridden by tests so they never touch the live hosts
BASE_DIR = os.environ.get("TAB_MANAGER_DIR", "/tmp")
REGISTRY_FILE = os.path.join(BASE_DIR, "tab-manager-registry.json")
FILE_POLL_S = 0.02
TIMEOUT_ERROR = "timeout waiting for extension"


def get_active_profiles() -> list:
    """Read the registry of active browser+profile connections."""
    if not os.path.exists(REGISTRY_FILE):
        return []
    try:
        with open(REGISTRY_FILE, 'r') as f:
            registry = json.load(f)
        now = time.time()
        return [v for v in registry.values() if now - v.get('last_seen', 0) < 300]
    except Exception:
        return []


def lookup_profile(profile: str = None, partial: bool = True) -> tuple:
    """(registry entry, None) or (None, error text). `profile` is an id, alias, display name or (if partial) a part of an id; unset is an error that lists the active profiles."""
    return _resolve(get_active_profiles(), profile, partial, None)


def lookup_profiles(profiles: list, partial: bool = True) -> dict:
    """profile -> what lookup_profile would return, from one read of the registry and of aliases.json."""
    active = get_active_profiles()
    try:
        aliases = load_aliases()
    except ValueError as e:
        return {p: (None, str(e)) for p in profiles}
    return {p: _resolve(active, p, partial, aliases) for p in profiles}


def _resolve(active: list, profile: str, partial: bool, aliases: dict) -> tuple:
    if not active:
        return None, NO_PROFILE_MSG
    if not profile:
        return None, f"no profile given: pass profile (--profile=...), one of {active_list(describe(active, aliases))}"
    return lookup(active, profile, partial, aliases)


def send_to_entry(entry: dict, action: str, payload: dict, timeout: int = 10) -> dict:
    """Send to one registry entry: socket when the host offers one, else file IPC; a timeout names the host."""
    result = _transport(entry, action, payload, timeout)
    if isinstance(result, dict) and result.get('error') == TIMEOUT_ERROR:
        age = time.time() - entry.get('last_seen', 0)
        result['error'] = f"extension unresponsive (last pong {age:.0f}s ago, host pid {entry.get('pid')})"
    return result


def _transport(entry: dict, action: str, payload: dict, timeout: int) -> dict:
    sock = entry.get('sock')
    if sock:
        try:
            return _send_to_socket(sock, action, payload, timeout)
        except (FileNotFoundError, ConnectionRefusedError):
            pass  # host predates sockets or just died: fall back
    return _send_to_ipc(action, payload, entry['cmd_file'], entry['result_file'], timeout)


def send_extension_command(action: str, payload: dict, timeout: int = 10, profile: str = None) -> dict:
    """Send a command to the extension of `profile` and return its result."""
    match, why = lookup_profile(profile)
    if not match:
        return {"error": why}
    return send_to_entry(match, action, payload, timeout)


def _send_to_socket(path: str, action: str, payload: dict, timeout: int) -> dict:
    """One request/response over the host's Unix socket (newline-delimited JSON)."""
    rid = uuid.uuid4().hex
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        s.connect(path)
        s.sendall(json.dumps({"id": rid, "action": action, "payload": payload}).encode('utf-8') + b'\n')
        buf = bytearray()
        try:
            while True:
                chunk = s.recv(1 << 20)
                if not chunk:
                    return {"error": "native host closed the connection"}
                buf.extend(chunk)
                # Only the new chunk can hold the terminator; rescanning the whole buffer is quadratic on big screenshots
                if b'\n' in chunk:
                    break
        except socket.timeout:
            return {"error": TIMEOUT_ERROR}
    resp = json.loads(bytes(buf).split(b'\n', 1)[0])
    return resp.get('result')


def _send_to_ipc(action: str, payload: dict, cmd_path: str, result_path: str, timeout: int) -> dict:
    """Send command via specific IPC file pair."""
    cmd = {"action": action, "payload": payload, "timestamp": time.time()}
    with open(cmd_path, 'w') as f:
        json.dump(cmd, f)
    start = time.time()
    while time.time() - start < timeout:
        if os.path.exists(result_path):
            try:
                with open(result_path, 'r') as f:
                    result = json.load(f)
                if result.get('timestamp', 0) > cmd['timestamp']:
                    os.remove(result_path)
                    return result.get('data', result)
            except Exception:
                pass
        time.sleep(FILE_POLL_S)
    return {"error": TIMEOUT_ERROR}
