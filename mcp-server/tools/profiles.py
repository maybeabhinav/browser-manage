"""Multi-profile tools: list connected profiles, search across them, reload the extension."""

import json
from typing import Any

from ipc import get_active_profiles, match_profiles, profile_key, profile_label, send_to_entry
from tools.registry import tool
from tools.results import Args, Content, Failed, as_json, ext_call, ext_error, fail, text
from tools.schemas import schema
from tools.shapes import tab_list, tab_row

# An optional filter here, not the target every other tool requires
PROFILE_FILTER = {"profile": {"type": "string", "description": "Only this profile"}}


def _profiles(profile: str | None) -> list[dict[str, Any]] | str:
    """Active profiles, only those `profile` names when given; 'Error: ...' text when it names none."""
    active = get_active_profiles()
    if not profile:
        return active
    return match_profiles(profile, active) or f"Error: Profile '{profile}' not found. Active: {[profile_label(p) for p in active]}"


@tool("browser_list_profiles", "List the connected browser profiles.", schema(PROFILE_FILTER, profile=False))
async def list_profiles(args: Args) -> Content:
    profiles = _profiles(args.get("profile"))
    return fail(profiles) if isinstance(profiles, str) else as_json(profiles)


@tool("browser_search_all_tabs", "Search tabs of every connected profile by title or URL substring.", schema({
    "query": {"type": "string"},
    **PROFILE_FILTER,
}, ["query"], profile=False))
async def search_all_tabs(args: Args) -> Content:
    query = args.get("query", "").lower()
    profiles = _profiles(args.get("profile"))
    if isinstance(profiles, str):
        return fail(profiles)
    all_results = []
    # A profile that didn't answer is named, never left out silently: its tabs would pass for not open
    errors: dict[str, str] = {}
    for p in profiles:
        tabs = send_to_entry(p, "getTabs", {})
        if (err := ext_error(tabs, list)):
            errors[profile_key(p)] = err.removeprefix("Error: ")
            continue
        for t in tab_list(tabs):
            if query in t['title'].lower() or query in t['url'].lower():
                all_results.append({**tab_row(t), 'profile': profile_key(p)})
    if errors and len(errors) == len(profiles):
        return fail(f"Error: no profile answered: {'; '.join(f'{k}: {v}' for k, v in errors.items())}", {"errors": errors})
    return as_json(all_results) + ([text(json.dumps({"errors": errors}))] if errors else [])


@tool("browser_reload_extension", "Reload the extension from disk in one profile (after extension code changes).", schema())
async def reload_extension(args: Args) -> Content:
    result = ext_call("reloadExtension", {}, args, expect=object)
    if isinstance(result, Failed):
        return result
    return [text(json.dumps(result))]
