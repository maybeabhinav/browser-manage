"""The browser profile a host runs in: its folder, and the name the browser's profile menu shows for it."""

from __future__ import annotations

import json
import os
import re
from typing import Any

from . import leveldb

STORAGE_SUBDIR = "Local Extension Settings"
PROFILE_ID_KEY = b"profileId"
_EXTENSION_ID = re.compile(r"[a-p]{32}")

# user data dir -> (Local State's mtime, its names)
_local_state: dict[str, tuple[int, dict[str, str]]] = {}


def local_state_names(user_data_dir: str) -> dict[str, str]:
    """Profile folder -> the name the browser's profile menu shows, from Local State (re-read only when it changes)."""
    path = os.path.join(user_data_dir, "Local State")
    try:
        mtime = os.stat(path).st_mtime_ns
        cached = _local_state.get(user_data_dir)
        if cached and cached[0] == mtime:
            return cached[1]
        with open(path, encoding="utf-8") as f:
            state = json.load(f)
    except (OSError, ValueError):
        return {}
    cache = state.get("profile", {}).get("info_cache") if isinstance(state, dict) else None
    if not isinstance(cache, dict):
        return {}
    names = {d: display_name(d, v) for d, v in cache.items() if isinstance(v, dict)}
    _local_state[user_data_dir] = (mtime, names)
    return names


def display_name(directory: str, info: dict[str, Any]) -> str:
    """Chromium shows the account (GAIA) name while the local name is still the default 'Person N'."""
    if info.get("is_using_default_name") and info.get("gaia_name"):
        return str(info["gaia_name"])
    return str(info.get("name") or directory)


def stored_profile_id(profile_dir: str, extension_id: str) -> str | None:
    """The profileId our extension's storage in profile_dir holds now."""
    if not _EXTENSION_ID.fullmatch(extension_id or ""):
        return None
    value = leveldb.current_value(os.path.join(profile_dir, STORAGE_SUBDIR, extension_id), PROFILE_ID_KEY)
    try:
        stored = json.loads(value) if value else None
    except ValueError:
        return None
    return stored if isinstance(stored, str) else None


def find_profile(user_data_dirs: list[str], profile_id: str, extension_id: str | None) -> tuple[str, str] | None:
    """(user data dir, folder) of the profile whose storage of our extension holds profile_id, else None."""
    if not extension_id:
        return None
    for udd in user_data_dirs:
        for directory in local_state_names(udd):
            if stored_profile_id(os.path.join(udd, directory), extension_id) == profile_id:
                return udd, directory
    return None
