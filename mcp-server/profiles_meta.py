"""Profile lookup over the registry the native hosts write."""

NO_PROFILE_MSG = "No browser profile is connected (is the extension loaded and the native host installed?)"


def entry_id(entry: dict) -> str:
    """'browser-profileid' key of a registry entry."""
    return f"{entry['browser']}-{entry['profile']}"


def describe(entries: list) -> list:
    """Registry entries plus id and display name: the popup name, else the browser's own, else None."""
    return [dict(p, id=entry_id(p), name=p.get("name") or p.get("browser_name"), directory=p.get("directory")) for p in entries]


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
