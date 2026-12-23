"""Multi-profile tools: list connected profiles, search across them, reload the extension."""

import json

from browser_manage.core import profiles
from browser_manage.core.reply import ProfileInfo
from browser_manage.core.results import Args, Content, Failed, as_json, fail, text, text_of

from .context import ToolContext, ask, ask_raw, checked, connected
from .registry import tool
from .schemas import schema
from .shapes import tab_list, tab_row

# An optional filter here, not the target every other tool requires
PROFILE_FILTER = {"profile": {"type": "string", "description": "Only this profile"}}
# Registry fields the new host adds (D2): left out of the listing, so it stays BASE's on a live registry
WIRE_FIELDS = ("ext_version", "protocol")


def _profiles(ctx: ToolContext, profile: str | None) -> list[ProfileInfo] | str:
    """Connected profiles, only those `profile` names when given; 'Error: ...' text when it names none."""
    active = connected(ctx)
    if not profile:
        return active
    # Of several it names, some may only be remembered, not connected
    keys = {profiles.key(p) for p in active}
    return [p for p in ctx.ext.named(profile) if profiles.key(p) in keys] or \
        f"Error: Profile '{profile}' not found. Active: {[profiles.label(p) for p in active]}"


@tool("browser_list_profiles", "List the connected browser profiles.", schema(PROFILE_FILTER, profile=False))
def list_profiles(args: Args, ctx: ToolContext) -> Content:
    found = _profiles(ctx, args.get("profile"))
    if isinstance(found, str):
        return fail(found)
    return as_json([{k: v for k, v in p.items() if k not in WIRE_FIELDS} for p in found])


@tool("browser_search_all_tabs", "Search tabs of every connected profile by title or URL substring.", schema({
    "query": {"type": "string"},
    **PROFILE_FILTER,
}, ["query"], profile=False))
def search_all_tabs(args: Args, ctx: ToolContext) -> Content:
    query = args.get("query", "").lower()
    found = _profiles(ctx, args.get("profile"))
    if isinstance(found, str):
        return fail(found)
    matches = []
    # A profile that didn't answer is named, never left out silently: its tabs would pass for not open
    errors: dict[str, str] = {}
    for p in found:
        key = profiles.key(p)
        tabs = checked(ask_raw(ctx, "getTabs", {}, {"profile": key}), list)
        if isinstance(tabs, Failed):
            errors[key] = text_of(tabs).removeprefix("Error: ")
            continue
        matches += [{**tab_row(t), 'profile': key} for t in tab_list(tabs)
                    if query in t['title'].lower() or query in t['url'].lower()]
    if errors and len(errors) == len(found):
        why = '; '.join(f'{k}: {v}' for k, v in errors.items())
        return fail(f"Error: no profile answered: {why}", {"errors": errors})
    return as_json(matches) + ([text(json.dumps({"errors": errors}))] if errors else [])


@tool("browser_reload_extension", "Reload the extension from disk in one profile (after extension code changes).",
      schema())
def reload_extension(args: Args, ctx: ToolContext) -> Content:
    result = ask(ctx, "reloadExtension", {}, args, expect=object)
    if isinstance(result, Failed):
        return result
    return [text(json.dumps(result))]
