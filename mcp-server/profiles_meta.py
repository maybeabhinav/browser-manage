"""Display names for browser profiles, read from disk."""
import json
import os
import re
import time

import leveldb
from browser_dirs import user_data_dirs

STORAGE_SUBDIR = "Local Extension Settings"
_EXTENSION_ID = re.compile(r"^[a-p]{32}$")

# (browser, profile id, extension id) -> ({directory, user_data_dir} or None, time the entry expires). A profile
# never moves while the process lives, so a hit is kept for good. A miss is kept MISS_TTL_S: long enough that a
# profile the scan cannot place (custom --user-data-dir, sandboxed browser) costs one scan per interval, not one
# per command, and short enough to pick up a profile that writes its storage right after registering. The display
# name is not cached: the user can rename a profile at any time.
_discovered = {}
MISS_TTL_S = 600



# user data dir -> (Local State mtime_ns, names); re-read only when the file changes
_local_state = {}


def local_state_names(user_data_dir: str) -> dict:
    """Profile directory -> the name the browser's profile menu shows, from Local State."""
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


def _storage_dirs(profile_dir: str, extension_id: str | None) -> list:
    """Extension storage dirs to search in a profile: ours when the id is known, else every extension's."""
    base = os.path.join(profile_dir, STORAGE_SUBDIR)
    if extension_id:
        if not _EXTENSION_ID.match(extension_id):  # registry data: never a path component unchecked
            return []
        return [os.path.join(base, extension_id)]
    try:
        return [os.path.join(base, e) for e in os.listdir(base)]
    except OSError:
        return []


def discover_profile(browser: str, profile_id: str, extension_id: str = None) -> dict | None:
    """{name, directory, user_data_dir} of the profile whose extension storage holds `profile_id`, else None."""
    key = (browser, profile_id, extension_id)
    cached = _discovered.get(key)
    if cached and (cached[0] is not None or cached[1] > time.monotonic()):
        location = cached[0]
    else:
        location, searched = _scan_for_profile(browser, profile_id, extension_id)
        if location or searched:
            # a miss is only a miss when some profile was actually searched; an unreadable Local State is not cached
            _discovered[key] = (location, float("inf") if location else time.monotonic() + MISS_TTL_S)
    if location is None:
        return None
    name = local_state_names(location["user_data_dir"]).get(location["directory"], location["directory"])
    return {"name": name, **location}


def _stored_ids(profile_dir: str, extension_id: str | None) -> set:
    """profileId values the extension storage in `profile_dir` holds now."""
    ids = set()
    for storage in _storage_dirs(profile_dir, extension_id):
        value = leveldb.current_value(storage, b"profileId")
        try:
            stored = json.loads(value) if value else None
        except ValueError:
            continue
        if isinstance(stored, str):
            ids.add(stored)
    return ids


def _scan_for_profile(browser: str, profile_id: str, extension_id: str | None) -> tuple:
    """({directory, user_data_dir} of the `browser` profile whose current profileId is `profile_id`, else None; whether any profile was searched)."""
    searched = False
    for udd in user_data_dirs(browser):
        for directory in local_state_names(udd):
            searched = True
            if profile_id in _stored_ids(os.path.join(udd, directory), extension_id):
                return {"directory": directory, "user_data_dir": udd}, searched
    return None, searched


NO_PROFILE_MSG = "No browser profile is connected (is the extension loaded and the native host installed?)"



def entry_id(entry: dict) -> str:
    """'browser-profileid' key of a registry entry."""
    return f"{entry['browser']}-{entry['profile']}"


# Firefox-family browsers keep no Chromium profile data to scan; each runs one profile here, named after the browser
GECKO_NAMES = {"mullvad": {"name": "Mullvad"}, "firefox": {"name": "Firefox"}, "tor": {"name": "Tor"}}


def describe(entries: list) -> list:
    """Registry entries plus id, display name (the popup name, else the browser's own, else None) and profile directory (or None)."""
    out = []
    for p in entries:
        pid = entry_id(p)
        found = discover_profile(p["browser"], p["profile"], p.get("extension_id")) or GECKO_NAMES.get(p["browser"], {})
        out.append(dict(p, id=pid, name=p.get("name") or found.get("name"), directory=found.get("directory")))
    return out


def _by_id(entries: list, wanted_id: str) -> list:
    """Entries whose registry id, or bare profile id, equals `wanted_id` (any case)."""
    w = wanted_id.lower()
    return [p for p in entries if w in (entry_id(p).lower(), p["profile"].lower())]



def _by_name(entries: list, described: list, wanted: str) -> list:
    """Registry entries whose display name (per `described`, same order) equals `wanted` (any case), optionally as browser/name; failing that, whose profile directory does."""
    browser, sep, name = wanted.lower().partition("/")
    if not sep:
        browser, name = None, browser
    if not name:
        return []
    for key in ("name", "directory"):
        found = [p for p, e in zip(entries, described)
                 if (e[key] or "").lower() == name and browser in (None, p["browser"].lower())]
        if found:
            return found
    return []


def _by_id_part(entries: list, wanted: str) -> list:
    """Entries whose id contains `wanted` (any case)."""
    return [p for p in entries if wanted.lower() in entry_id(p).lower()]


def active_list(described: list) -> list:
    return [f"{e['name']} ({e['id']})" if e.get("name") else e["id"] for e in described]


def lookup(entries: list, wanted: str) -> tuple:
    """(entry, None) when `wanted` means exactly one registry entry, else (None, why). Tiers: id (full or bare profile id), display name, profile directory, then a part of an id."""
    if not wanted:
        return None, "Profile is required"
    if not entries:
        return None, NO_PROFILE_MSG
    found = _by_id(entries, wanted)
    if len(found) == 1:
        return found[0], None
    described = None
    if not found:
        described = describe(entries)
        found = _by_name(entries, described, wanted) or _by_id_part(entries, wanted)
    if len(found) == 1:
        return found[0], None
    if len(found) > 1:
        return None, f"Profile '{wanted}' is ambiguous: {[entry_id(p) for p in found]}. Use browser/name or the id."
    return None, f"Profile '{wanted}' not found. Active: {active_list(described)}"
