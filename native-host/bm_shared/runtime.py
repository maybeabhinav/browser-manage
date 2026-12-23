# GENERATED copy of mcp-server/browser_manage/shared/runtime.py by scripts/gen/contract.mjs: do not edit; edit the original and regenerate.
"""The run dir's layout, shared by the server and the native host: its place, files, socket names, registry entries."""

# Python 3.9-safe and stdlib only: scripts/gen/contract.mjs copies this file to native-host/bm_shared/, which the host
# imports under the macOS system Python. Imports stay relative so the copy works as bm_shared.runtime
from __future__ import annotations

import os
import re
import stat
import sys
from typing import Any

from .contract import RULES

# Every file of the run dir: the registry (one entry per connected profile, written by the hosts), its lock, the hosts'
# shared log, and the per-profile sockets (tab-manager-<browser>-<profile>.sock)
REGISTRY_NAME = "tab-manager-registry.json"
LOCK_SUFFIX = ".lock"
# The names of every profile a host registered lately, connected or not (its entries: a registry entry's fields)
NAMES_NAME = "tab-manager-names.json"
LOG_NAME = "tab-manager-host.log"
SOCK_PREFIX = "tab-manager-"
SOCK_SUFFIX = ".sock"
# AF_UNIX socket paths must stay under this many bytes (macOS; Linux allows 108); longer ones go to a short private dir
SOCK_PATH_MAX = 104
SOCK_FALLBACK_ROOT = "/tmp"
# A socket file name keeps at most this many characters of the profile id
SOCK_PROFILE_MAX = 32
# The types a registry entry's fields must have (a missing one is fine, last_seen excepted); NoneType: JSON null.
# ext_version/protocol are what identify adds (D2); an old extension's entry has neither. browser_name: the browser's
# own name for the profile, once found; folder: the profile's, in the names file only
ENTRY_TYPES: dict[str, type | tuple[type, ...]] = {
    "browser": str, "profile": str, "name": (str, type(None)), "sock": (str, type(None)), "pid": int,
    "last_seen": (int, float), "ext_version": str, "protocol": int,
    "browser_name": (str, type(None)), "folder": (str, type(None)),
}
_NAME_DROP = re.compile(RULES["profileName"]["drop"])
_NAME_MAX = RULES["profileName"]["maxLength"]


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
    """`path`, created 0700 if missing; PermissionError unless it is a real dir owned by this user (then made 0700)."""
    os.makedirs(path, mode=0o700, exist_ok=True)
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        raise PermissionError(f"{path} is not a directory owned by this user; refusing to use it")
    if st.st_mode & 0o077:
        os.chmod(path, 0o700)
    return path


def registry_path(run_dir: str) -> str:
    """The registry file in a run dir."""
    return os.path.join(run_dir, REGISTRY_NAME)


def names_path(run_dir: str) -> str:
    """The remembered profiles' names in a run dir."""
    return os.path.join(run_dir, NAMES_NAME)


def log_path(run_dir: str) -> str:
    """The hosts' log file in a run dir."""
    return os.path.join(run_dir, LOG_NAME)


def profile_name(name: object) -> str | None:
    """A profile name as the popup and the registry keep it (contract rules.profileName), or None if nothing is left."""
    clean = _NAME_DROP.sub("", str(name or "").strip().lower())[:_NAME_MAX]
    return clean or None


def safe_profile(profile: object) -> str:
    """A profile id as it goes into a socket name and a registry key: other than letters and digits becomes '-'."""
    return "".join(c if c.isalnum() else "-" for c in str(profile))[:SOCK_PROFILE_MAX]


def entry_key(browser: str, profile: str) -> str:
    """The registry key of a profile, e.g. 'edge-54f24d93' (both as profile_name/safe_profile left them)."""
    return f"{browser}-{profile}"


def socket_name(browser: str, profile: str) -> str:
    """A profile's socket file name."""
    return f"{SOCK_PREFIX}{entry_key(browser, profile)}{SOCK_SUFFIX}"


def socket_path(run_dir: str, name: str, fallback_root: str = SOCK_FALLBACK_ROOT) -> str:
    """Where a socket goes: the run dir, or <fallback_root>/tab-manager-<uid> once that path is SOCK_PATH_MAX bytes."""
    path = os.path.join(run_dir, name)
    if len(path.encode()) < SOCK_PATH_MAX:
        return path
    # A long home dir: the socket goes to a short private dir (owner-checked before use); the registry records where
    return os.path.join(fallback_root, f"tab-manager-{os.getuid()}", name)


def decode_entry(value: object) -> dict[str, Any] | None:
    """A registry entry if it is well-formed (a dict, last_seen a finite number, every known field of its type)."""
    # A hand-edited or corrupt entry (last_seen not a number, a sock that isn't a path: os.stat(5) reads fd 5) is
    # skipped like a stale one. json reads true, Infinity and NaN too: such a last_seen would never go stale. Compared,
    # not math.isfinite: that raises OverflowError on an int too big for a float
    seen = value.get("last_seen") if isinstance(value, dict) else None
    if not isinstance(value, dict) or isinstance(seen, bool) or not isinstance(seen, (int, float)) \
            or not abs(seen) <= sys.float_info.max:
        return None
    if not all(isinstance(value[k], t) for k, t in ENTRY_TYPES.items() if k in value):
        return None
    return value
