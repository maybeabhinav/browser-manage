"""The registry as the server reads it: well-formed, owner-checked entries; which are live; which one a call names."""

import json
import os
from collections.abc import Callable
from typing import cast

from browser_manage.core.reply import ProfileInfo
from browser_manage.shared import runtime
from browser_manage.shared.contract import STALE_ENTRY_S

from .sock import Clock

# A registry entry as the host writes it: {browser, profile, name, sock, pid, last_seen, ext_version?, protocol?}
ProfileEntry = ProfileInfo
# alive(entry): whether the entry's extension answers a ping now (ExtensionClient's, over the entry's socket)
Alive = Callable[[ProfileEntry], bool]


def read_registry(path: str) -> list[ProfileEntry]:
    """The registry's well-formed entries, stale ones included; none unless this user owns the file (TR1)."""
    try:
        with open(path, encoding="utf-8") as f:
            # Only a registry this user wrote: another user's could point clients at their socket
            if os.fstat(f.fileno()).st_uid != os.getuid():
                return []
            registry = json.load(f)
    except (OSError, ValueError):
        return []
    if not isinstance(registry, dict):
        return []
    return [cast(ProfileEntry, e) for v in registry.values() if (e := runtime.decode_entry(v)) is not None]


def host_running(entry: ProfileEntry) -> bool:
    """Whether the entry's host process still exists (and is this user's)."""
    pid = entry.get("pid")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except OSError:  # gone, or another user's (PermissionError): not ours to trust
        return False
    return True


def active_profiles(entries: list[ProfileEntry], clock: Clock, alive: Alive,
                    running: Callable[[ProfileEntry], bool] = host_running) -> list[ProfileEntry]:
    """The entries whose host answered recently, or still runs and whose extension answers a ping now."""
    now = clock.time()
    # A Mac that slept froze the host and the browser, so last_seen is old though both are back (the next heartbeat, up
    # to HEARTBEAT_S after wake, refreshes it): a stale entry whose host process still runs gets one quick ping instead
    # of being called gone ("Profile 'personal' not found. Active: []" right after wake)
    return [e for e in entries if now - e["last_seen"] < STALE_ENTRY_S or (running(e) and alive(e))]


def key(entry: ProfileEntry) -> str:
    """The registry key of an entry, e.g. 'edge-54f24d93'."""
    return f"{entry.get('browser')}-{entry.get('profile')}"


def label(entry: ProfileEntry) -> str:
    """'work (edge-54f24d93)' for a named profile, else 'edge-54f24d93'."""
    return f"{entry['name']} ({key(entry)})" if entry.get("name") else key(entry)


def named_by(profile: str, entries: list[ProfileEntry]) -> list[ProfileEntry]:
    """The entries `profile` could name (popup name, or a part of the key): the only ones match picks from."""
    needle = profile.strip().lower()
    return [e for e in entries if e.get("name") == needle or needle in key(e).lower()] if needle else []


def match(profile: str, active: list[ProfileEntry]) -> list[ProfileEntry]:
    """The entries of `active` `profile` names: popup name ('work'), else the exact key, else every key holding it."""
    needle = profile.strip().lower()
    if not needle:
        return []
    named = [e for e in active if e.get("name") == needle]
    if named:
        return named
    exact = [e for e in active if key(e).lower() == needle]
    return exact or [e for e in active if needle in key(e).lower()]


def resolve(profile: str | None, entries: list[ProfileEntry], clock: Clock, alive: Alive,
            running: Callable[[ProfileEntry], bool] = host_running) -> ProfileEntry | str:
    """The one live entry `profile` names, or BASE's error text for none given, several, or none live (TR1)."""
    # Only the entries `profile` could name are checked for life (a stale one gets a quick ping): a profile whose
    # extension hangs slows the calls naming it, not every call. Errors list every live profile
    if not profile:
        # No default: with several profiles a guess acts on the wrong browser
        live = active_profiles(entries, clock, alive, running)
        return f"no profile given: pass profile (--profile=...), one of {[label(e) for e in live]}"
    candidates = named_by(profile, entries)
    matches = match(profile, active_profiles(candidates, clock, alive, running))
    if len(matches) > 1:
        # Same rule as no profile: never guess which of several browsers to act on
        return f"Profile '{profile}' matches several: {[label(e) for e in matches]}; pass a full key or popup name"
    if not matches:
        # None of the candidates is live (one would have matched), so the live profiles are among the others: the
        # candidates aren't pinged twice
        others = [e for e in entries if not any(e is c for c in candidates)]
        live = active_profiles(others, clock, alive, running)
        return f"Profile '{profile}' not found. Active: {[label(e) for e in live]}"
    return matches[0]
