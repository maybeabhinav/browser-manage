"""Connected profiles as tools name them: an entry's key and label, and which entries a profile argument names."""

# Pure functions over the entries ExtensionPort.profiles() lists, so tools (which never import transport/) resolve a
# profile argument exactly as the transport does (transport/profiles.py resolves with these same functions)
from collections.abc import Sequence

from browser_manage.core.reply import ProfileInfo


def key(entry: ProfileInfo) -> str:
    """The registry key of an entry, e.g. 'edge-54f24d93'."""
    return f"{entry.get('browser')}-{entry.get('profile')}"


def label(entry: ProfileInfo) -> str:
    """'work (edge-54f24d93)' for a profile with a name (the popup's, else the browser's own), else 'edge-54f24d93'."""
    name = entry.get("name") or entry.get("browser_name")
    return f"{name} ({key(entry)})" if name else key(entry)


def _by_browser_name(needle: str, entries: Sequence[ProfileInfo]) -> list[ProfileInfo]:
    """The entries without a popup name whose browser calls them needle; failing that, needle read as browser/name."""
    unnamed = [(e, (e.get("browser_name") or "").lower()) for e in entries if not e.get("name")]
    if whole := [e for e, name in unnamed if name == needle]:
        return whole
    browser, _, rest = needle.partition("/")
    return [e for e in entries if rest and e.get("browser") == browser
            and rest == (e.get("name") or e.get("browser_name") or "").lower()]


def could_name(profile: str, entry: ProfileInfo) -> bool:
    """Whether profile is one of entry's names or a part of its key: match picks only from such entries."""
    needle = profile.strip().lower()
    return bool(needle) and (entry.get("name") == needle or needle in key(entry).lower()
                             or bool(_by_browser_name(needle, [entry])))


def match(profile: str, active: Sequence[ProfileInfo], known: Sequence[ProfileInfo] = ()) -> list[ProfileInfo]:
    """The entries profile names: by popup name, else exact key, browser's name, browser/name, a part of the key."""
    # A name means the same profile whether or not it is connected, so names are looked up among the known profiles too
    # (the names file's): the one winner not being active is no match, never the runner-up. Two winners are both
    # returned, active or not. A profile's folder name is not a name: on one Mac the folder "Profile 1" was the work
    # profile while another profile was called "Profile 1"
    needle = profile.strip().lower()
    if not needle:
        return []
    keys = {key(e) for e in active}
    everyone = [*active, *(e for e in known if key(e) not in keys)]
    exact = [e for e in active if key(e).lower() == needle]
    named = [e for e in everyone if e.get("name") == needle]
    if not named and not exact:
        named = _by_browser_name(needle, everyone)
    if named:
        return named if len(named) > 1 or key(named[0]) in keys else []
    return exact or [e for e in active if needle in key(e).lower()]


def is_whole(profile: str, entry: ProfileInfo) -> bool:
    """Whether profile is one of entry's names, its key or its bare id, not just a part of the key."""
    needle = profile.strip().lower()
    return (needle in (entry.get("name"), key(entry).lower(), str(entry.get("profile")).lower())
            or bool(_by_browser_name(needle, [entry])))


def no_profile(active: list[ProfileInfo]) -> str:
    """BASE's refusal of a call that names no profile, listing the live ones by label (no default: never a guess)."""
    return f"no profile given: pass profile (--profile=...), one of {[label(e) for e in active]}"
