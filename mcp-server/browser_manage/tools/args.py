"""Argument checks before a tool runs: unknown tools and arguments (did-you-mean), shell-typed values coerced (AR1)."""

import contextlib
import difflib
import json
import math
import re
from typing import Any

from browser_manage.core.results import Args

from .registry import REGISTRY, listed

# Argument names agents guess, and the real ones (prepare's did-you-mean, before difflib)
ARG_SYNONYMS = {"script": "code", "ids": "tab_ids", "timeout": "timeout_ms"}
# A tool-specific way to do what an unknown argument meant
ARG_HINTS = {("browser_close_by_ids", "url_contains"):
             "use browser_get_tabs_ext url_contains=… first, then close its tab_ids"}
# Tool names agents guess (browser_ prefix optional), and the real ones (without it)
TOOL_SYNONYMS = {"list_tabs": "get_tabs_ext", "tabs": "get_tabs_ext", "get_tabs": "get_tabs_ext",
                 "close_tabs": "close_by_ids", "snapshot": "read_page", "navigate": "action", "click": "action",
                 "eval": "run_script", "evaluate": "run_script", "execute": "run_script", "download": "download"}
NUMBER_RE = re.compile(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?")
INT_RE = re.compile(r"[+-]?\d+")
# difflib's similarity a guess needs
CLOSE_CUTOFF = 0.6
BOOLS = {"true": True, "1": True, "false": False, "0": False}
TAB_KEYS = ("tab_id", "tab_ids")


def unknown_tool_error(name: str) -> str:
    """'Error: unknown tool ...' with the tool the caller probably meant."""
    names = listed()
    bare = str(name).removeprefix("browser_")
    guess = f"browser_{TOOL_SYNONYMS.get(bare, bare)}"
    if guess not in names:
        close = difflib.get_close_matches(bare, [n.removeprefix("browser_") for n in names], n=1, cutoff=CLOSE_CUTOFF)
        guess = f"browser_{close[0]}" if close else ""
    hint = f" Did you mean {guess}?" if guess else ""
    return f"Error: unknown tool {name}.{hint} (mcp-call browser-manage --tools lists all {len(names)})"


def _arg_hint(name: str, k: str, props: dict[str, Any], several: bool) -> str | None:
    """The did-you-mean for one unknown argument, or None."""
    if (hint := ARG_HINTS.get((name, k))):
        return hint[0].upper() + hint[1:] + "."
    target = ARG_SYNONYMS.get(k)
    if target not in props:
        target = next(iter(difflib.get_close_matches(k, list(props), n=1, cutoff=CLOSE_CUTOFF)), None)
    return f"Did you mean {target!r}{f' for {k!r}' if several else ''}?" if target else None


def _unknown_args_error(name: str, unknown: list[str], s: dict[str, Any]) -> str:
    """'Error: unknown argument ...' with a did-you-mean per argument and the valid ones."""
    props, required = s.get("properties", {}), s.get("required", [])
    hints = [h for k in unknown if (h := _arg_hint(name, k, props, len(unknown) > 1))]
    valid = ", ".join(p + ("*" if p in required else "") for p in props)
    names = ', '.join(map(repr, unknown))
    return " ".join([f"Error: unknown argument{'s' if len(unknown) > 1 else ''} {names} for {name}.",
                     *hints, f"Valid: {valid} (* = required)"])


def _types(prop: Any) -> set[str]:
    """The JSON types a schema property allows."""
    t = prop.get("type") if isinstance(prop, dict) else None
    return {t} if isinstance(t, str) else set(t or ())


def _number(value: Any, integer: bool) -> int | float | None:
    """value as an int ('12', ' 12 ', 12.0) or, unless integer, a number ('1.5'); None when it isn't one."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return (int(value) if value.is_integer() else None) if integer else value
    if not isinstance(value, str):
        return None
    s = value.strip()
    if INT_RE.fullmatch(s):
        # Python refuses int() past 4300 digits: such a string stays one, for the schema check to name
        with contextlib.suppress(ValueError):
            return int(s)
        return None
    if integer or not NUMBER_RE.fullmatch(s):
        return None
    f = float(s)
    return f if math.isfinite(f) else None


def _as_list(value: Any, prop: dict[str, Any]) -> Any:
    """A non-list value for an array property as a list: JSON '[...]', '1,2,3' for ids, else a one-item list."""
    if isinstance(value, str) and value.strip().startswith("["):
        with contextlib.suppress(ValueError):
            value = json.loads(value)
    # "1,2,3" for a list of ids; a lone URL or path (which may hold commas) is a one-item list
    if isinstance(value, str) and "integer" in _types(prop.get("items") or {}):
        return [p.strip() for p in value.split(",") if p.strip()]
    return value if isinstance(value, list) else [value]


def _scalar(value: Any, types: set[str]) -> Any:
    """A scalar converted to the type a property asks for when that is unambiguous, else as is."""
    if isinstance(value, bool):
        return ("true" if value else "false") if "string" in types and "boolean" not in types else value
    for kind in ("integer", "number"):
        if kind in types and (n := _number(value, kind == "integer")) is not None:
            return n
    if "boolean" in types and isinstance(value, (str, int)):
        flag = BOOLS.get(str(value).strip().lower())
        if flag is not None:
            return flag
    if "string" in types and isinstance(value, (int, float)):
        # repr: the shortest text that reads back as the same float (20530.62, not 20530.619999999999)
        return repr(value)
    return value


def coerce(value: Any, prop: dict[str, Any]) -> Any:
    """value converted to the type a schema property asks for when that is unambiguous (what a shell CLI sends)."""
    types = _types(prop)
    if "array" in types and "string" not in types and not isinstance(value, list) and value is not None:
        value = _as_list(value, prop)
    if isinstance(value, list):
        items = prop.get("items")
        if "array" in types and isinstance(items, dict):
            return [coerce(v, items) for v in value]
        return value
    if isinstance(value, dict):
        extra = prop.get("additionalProperties")
        if "object" in types and isinstance(extra, dict):
            return {k: coerce(v, extra) for k, v in value.items()}
        return value
    if value is None:
        return value
    return _scalar(value, types)


def prepare(name: str, args: Args) -> tuple[Args, str | None]:
    """A call's arguments checked against the tool's schema (unknown names refused) and coerced: (args, error)."""
    entry = REGISTRY.get(name)
    if not entry:
        return args, unknown_tool_error(name)
    s = entry.tool.input_schema
    props = s.get("properties", {})
    if s.get("additionalProperties") is False and (unknown := [k for k in args if k not in props]):
        return args, _unknown_args_error(name, unknown, s)
    out = {}
    for k, v in args.items():
        # --tab_id=$T with T unset
        if k in TAB_KEYS and (v is None or (isinstance(v, str) and not v.strip())):
            return args, f"Error: {k} is empty (did a shell variable expand to nothing?)"
        out[k] = coerce(v, props[k]) if k in props else v
    return out, None
