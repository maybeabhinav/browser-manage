"""Tab handle names in tab_id / tab_ids resolved to tab ids before a tool runs (one resolveTab per name)."""

import re
from typing import Any

from tools.results import Args, Failed, ext_error, ext_send, fail

# Tab handle names: a letter first, so a shell CLI can't turn one into a number
HANDLE_RE = re.compile(r"[a-z][a-z0-9_.-]{0,39}")


def _resolve_tab(key: str, value: Any, profile: Any, names: dict[str, int]) -> Any:
    """One tab reference as an int: a numeric string converted, a handle name resolved by the extension (Failed when it can't be)."""
    if not isinstance(value, str):
        return value
    s = value.strip()
    if re.fullmatch(r"[+-]?\d+", s):
        try:
            return int(s)
        except ValueError:
            return fail(f"Error: {key} has {len(s.lstrip('+-'))} digits: not a tab id")
    if not s:
        return fail(f"Error: {key} is empty (did a shell variable expand to nothing?)")
    name = s.casefold()
    if not HANDLE_RE.fullmatch(name):
        return fail(f"Error: {key} {value!r} is neither a tab id nor a handle name (a letter, then letters, digits, _ . -; at most 40)")
    if name not in names:
        # Resolving never opens a tab: a handle without an open tab is an error naming browser_tab
        r = ext_send("resolveTab", {"name": name}, profile)
        if (err := ext_error(r, dict)):
            return fail(err, r)
        if not isinstance(r.get("tabId"), int) or isinstance(r.get("tabId"), bool):
            return fail(f"Error: unexpected result: {r}")
        names[name] = r["tabId"]
    return names[name]


def resolve_handles(args: Args) -> Args | Failed:
    """args with handle names in tab_id / tab_ids replaced by tab ids (one resolveTab per name), or the Failed content."""
    out, names = dict(args), dict[str, int]()
    for key in ("tab_id", "tab_ids"):
        if key not in args:
            continue
        given = args[key]
        resolved = []
        for value in given if isinstance(given, list) else [given]:
            tab = _resolve_tab(key, value, args.get("profile"), names)
            if isinstance(tab, Failed):
                return tab
            resolved.append(tab)
        out[key] = resolved if isinstance(given, list) else resolved[0]
    return out
