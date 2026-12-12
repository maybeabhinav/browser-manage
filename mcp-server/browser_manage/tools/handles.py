"""Tab handle names in tab_id / tab_ids resolved to tab ids before a tool runs (one resolveTab per name)."""

import re
from typing import Any

from browser_manage.core.results import Args, Failed, fail
from browser_manage.shared.contract import RULES

from .args import INT_RE, TAB_KEYS
from .context import ToolContext, ask_raw, checked

# Tab handle names: a letter first, so a shell CLI can't turn one into a number (the contract's rule, both sides)
HANDLE_RE = re.compile(RULES["handleName"]["pattern"])


def _resolve_name(ctx: ToolContext, name: str, args: Args) -> int | Failed:
    """A handle name's tab id from the extension (resolving never opens a tab), or Failed."""
    # A handle without an open tab is an error naming browser_tab
    r = checked(ask_raw(ctx, "resolveTab", {"name": name}, args), dict)
    if isinstance(r, Failed):
        return r
    tab = r.get("tabId")
    if not isinstance(tab, int) or isinstance(tab, bool):
        return fail(f"Error: unexpected result: {r}")
    return tab


def _resolve_tab(ctx: ToolContext, key: str, value: Any, args: Args, names: dict[str, int]) -> Any:
    """One tab reference as an int: a numeric string converted, a handle name resolved (Failed when it can't be)."""
    if not isinstance(value, str):
        return value
    s = value.strip()
    if INT_RE.fullmatch(s):
        try:
            return int(s)
        except ValueError:
            return fail(f"Error: {key} has {len(s.lstrip('+-'))} digits: not a tab id")
    if not s:
        return fail(f"Error: {key} is empty (did a shell variable expand to nothing?)")
    name = s.casefold()
    if not HANDLE_RE.fullmatch(name):
        return fail(f"Error: {key} {value!r} is neither a tab id nor a handle name (a letter, then letters, digits, "
                    "_ . -; at most 40)")
    if name not in names:
        tab = _resolve_name(ctx, name, args)
        if isinstance(tab, Failed):
            return tab
        names[name] = tab
    return names[name]


def resolve_handles(args: Args, ctx: ToolContext) -> Args | Failed:
    """args with handle names in tab_id / tab_ids replaced by tab ids (one resolveTab per name), or Failed."""
    out, names = dict(args), dict[str, int]()
    for key in TAB_KEYS:
        if key not in args:
            continue
        given = args[key]
        resolved = []
        for value in given if isinstance(given, list) else [given]:
            tab = _resolve_tab(ctx, key, value, args, names)
            if isinstance(tab, Failed):
                return tab
            resolved.append(tab)
        out[key] = resolved if isinstance(given, list) else resolved[0]
    return out
