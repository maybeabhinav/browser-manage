"""Connected profiles as tools name them: an entry's key and label, and which entries a profile argument names."""

# Pure functions over the entries ExtensionPort.profiles() lists, so tools (which never import transport/) resolve a
# profile argument exactly as the transport does (transport/profiles.py resolves with these same functions)
from browser_manage.core.reply import ProfileInfo


def key(entry: ProfileInfo) -> str:
    """The registry key of an entry, e.g. 'edge-54f24d93'."""
    return f"{entry.get('browser')}-{entry.get('profile')}"


def label(entry: ProfileInfo) -> str:
    """'work (edge-54f24d93)' for a named profile, else 'edge-54f24d93'."""
    return f"{entry['name']} ({key(entry)})" if entry.get("name") else key(entry)


def match(profile: str, active: list[ProfileInfo]) -> list[ProfileInfo]:
    """The entries of `active` `profile` names: popup name ('work'), else the exact key, else every key holding it."""
    needle = profile.strip().lower()
    if not needle:
        return []
    named = [e for e in active if e.get("name") == needle]
    if named:
        return named
    exact = [e for e in active if key(e).lower() == needle]
    return exact or [e for e in active if needle in key(e).lower()]


def no_profile(active: list[ProfileInfo]) -> str:
    """BASE's refusal of a call that names no profile, listing the live ones by label (no default: never a guess)."""
    return f"no profile given: pass profile (--profile=...), one of {[label(e) for e in active]}"
