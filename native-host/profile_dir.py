"""The browser profile a host runs in: its directory and the name the browser's profile menu shows."""

from __future__ import annotations

import json
import os
import re

import leveldb
from browser_dirs import user_data_dirs

STORAGE_SUBDIR = "Local Extension Settings"
_EXTENSION_ID = re.compile(r"^[a-p]{32}$")
GECKO_NAMES = {"mullvad": "Mullvad", "firefox": "Firefox", "tor": "Tor"}

_local_state = {}


def local_state_names(user_data_dir: str) -> dict:
    """Profile directory -> the name the browser's profile menu shows, from Local State (re-read only when it changes)."""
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
    names = {d: _display_name(d, v) for d, v in cache.items() if isinstance(v, dict)}
    _local_state[user_data_dir] = (mtime, names)
    return names


def _display_name(directory: str, info: dict) -> str:
    """Chromium shows the account (GAIA) name while the local name is still the default 'Person N'."""
    if info.get("is_using_default_name") and info.get("gaia_name"):
        return info["gaia_name"]
    return info.get("name") or directory


def stored_profile_id(profile_dir: str, extension_id: str) -> str | None:
    """The profileId our extension's storage in `profile_dir` holds now."""
    if not _EXTENSION_ID.match(extension_id or ""):
        return None
    value = leveldb.current_value(os.path.join(profile_dir, STORAGE_SUBDIR, extension_id), b"profileId")
    try:
        stored = json.loads(value) if value else None
    except ValueError:
        return None
    return stored if isinstance(stored, str) else None


def find_profile(browser: str, profile_id: str, extension_id: str | None) -> dict | None:
    """{directory, user_data_dir} of the `browser` profile whose extension storage holds `profile_id`, else None."""
    if not extension_id:
        return None
    for udd in user_data_dirs(browser):
        for directory in local_state_names(udd):
            if stored_profile_id(os.path.join(udd, directory), extension_id) == profile_id:
                return {"directory": directory, "user_data_dir": udd}
    return None


def display_name(browser: str, location: dict | None) -> str | None:
    """The profile's name in the browser's own menu; a Firefox-family browser is named after itself."""
    if location:
        return local_state_names(location["user_data_dir"]).get(location["directory"], location["directory"])
    return GECKO_NAMES.get(browser)
