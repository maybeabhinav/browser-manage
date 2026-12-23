"""The browser profile a host runs in: its folder, and the name the browser's profile menu shows for it."""

# Reads two things of a browser's: Local State (the profiles' names) and, in each profile, our own extension's storage
# folder. Never another extension's, never anything else (H14)
from __future__ import annotations

import json
import os
import re
from collections.abc import Iterable
from typing import Any

from . import leveldb

LOCAL_STATE = "Local State"
LOCAL_STATE_MAX_BYTES = 32 << 20
STORAGE_SUBDIR = "Local Extension Settings"
PROFILE_ID_KEY = b"profileId"
# A name goes into labels and error texts: one printable line, at most this long
NAME_MAX_CHARS = 64
_EXTENSION_ID = re.compile(r"[a-p]{32}")
_ORIGIN = re.compile(r"chrome-extension://([a-p]{32})/")


def extension_id(argv: Iterable[str]) -> str | None:
    """Our extension's id, from the origin a Chromium browser starts the host with; None without one (Firefox)."""
    return next((m.group(1) for a in argv if (m := _ORIGIN.fullmatch(a))), None)


def display_name(info: dict[str, Any]) -> str | None:
    """Chromium shows the account (GAIA) name while the local name is still the default 'Person N'."""
    name = info.get("gaia_name") if info.get("is_using_default_name") and info.get("gaia_name") else info.get("name")
    if not isinstance(name, str):
        return None
    return "".join(c for c in name if c.isprintable()).strip()[:NAME_MAX_CHARS].strip() or None


def is_folder_name(name: str) -> bool:
    """Whether name is one plain path component: Local State's keys are joined into paths."""
    return name not in ("", ".", "..") and "/" not in name and "\0" not in name


class LocalState:
    """The profiles each user data dir's Local State lists, parsed again only when its mtime changes."""

    def __init__(self) -> None:
        """Nothing read yet."""
        self._read: dict[str, tuple[int, dict[str, str | None]]] = {}

    def names(self, user_data_dir: str) -> dict[str, str | None]:
        """Profile folder -> its name in the browser's menu; {} when Local State is missing, too big or not one."""
        path = os.path.join(user_data_dir, LOCAL_STATE)
        try:
            st = os.stat(path)
            cached = self._read.get(user_data_dir)
            if cached and cached[0] == st.st_mtime_ns:
                return cached[1]
            names = self._parse(path) if st.st_size <= LOCAL_STATE_MAX_BYTES else {}
        except (OSError, ValueError, RecursionError):
            return {}
        self._read[user_data_dir] = (st.st_mtime_ns, names)
        return names

    @staticmethod
    def _parse(path: str) -> dict[str, str | None]:
        """Local State's profile.info_cache as folder -> name."""
        with open(path, encoding="utf-8") as f:
            found: Any = json.load(f)
        for key in ("profile", "info_cache"):
            found = found.get(key) if isinstance(found, dict) else None
        if not isinstance(found, dict):
            return {}
        return {d: display_name(v) for d, v in found.items() if isinstance(v, dict) and is_folder_name(d)}


def stored_profile_id(profile_dir: str, ext_id: str) -> str | None:
    """The profileId our extension's storage in profile_dir holds now."""
    if not _EXTENSION_ID.fullmatch(ext_id):
        return None
    value = leveldb.current_value(os.path.join(profile_dir, STORAGE_SUBDIR, ext_id), PROFILE_ID_KEY)
    try:
        stored = json.loads(value) if value else None
    except (ValueError, RecursionError):
        return None
    return stored if isinstance(stored, str) else None


def find_profile(user_data_dirs: list[str], profile_id: str, ext_id: str | None,
                 state: LocalState) -> tuple[str, str] | None:
    """(user data dir, folder) of the one profile whose storage of our extension holds profile_id, else None."""
    if ext_id is None:
        return None
    found = [(udd, folder) for udd in user_data_dirs for folder in state.names(udd)
             if stored_profile_id(os.path.join(udd, folder), ext_id) == profile_id]
    # Two folders with one id (a copied profile): either name could be the wrong one
    return found[0] if len(found) == 1 else None
