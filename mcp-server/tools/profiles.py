"""Multi-profile tools: list connected profiles, search across them, reload the extension."""

import json

from ipc import get_active_profiles, lookup_profiles, send_extension_command, send_to_entry
from profiles_meta import describe, entry_id, routing_or_error, route_url, config_dir
from tools import tool, schema, text, as_json, urls_error


@tool("browser_list_profiles", "List all active browser profiles connected via extension: id, browser (chrome/brave/edge), display name as the browser shows it (when it can be discovered from the profile directory), and aliases from aliases.json. Any of id, alias or name works as `profile` in other tools.", schema(profile=False))
async def list_profiles(args):
    try:
        return as_json(describe(get_active_profiles()))
    except ValueError as e:  # a broken aliases.json
        return [text(f"Error: {e}")]


@tool("browser_route_urls", "Dry run of the URL routing rules (routing.toml in the config dir): which profile each URL would open in, which rule decided, and whether that target resolves to an active profile. No tab is opened.", schema({
    "urls": {"type": "array", "description": "URLs to route", "items": {"type": "string"}},
}, ["urls"], profile=False))
async def route_urls(args):
    if (err := urls_error(args)):
        return [text(err)]
    routing, err = routing_or_error()
    if err:
        return [text(err)]
    if routing is None:
        return [text(f"No routing config: create {config_dir()}/routing.toml (default = \"<profile>\" plus [[rules]] with host/prefix/pattern and target)")]
    routes = [{"url": u, **route_url(u, routing)} for u in args["urls"]]
    # the same resolution open_tabs will do, so a typo'd or offline target shows up here first
    resolved = lookup_profiles(sorted({r["target"] for r in routes}, key=str), partial=False)
    for r in routes:
        entry, why = resolved[r["target"]]
        r["profile"] = entry_id(entry) if entry else None
        if why:
            r["error"] = why
    return as_json(routes)


@tool("browser_search_all_tabs", "Search tabs across all browsers and profiles by title or URL pattern.", schema({
    "query": {"type": "string", "description": "Search string to match against tab title or URL"},
}, ["query"], profile=False))
async def search_all_tabs(args):
    query = args.get("query", "").lower()
    all_results = []
    for p in get_active_profiles():
        tabs = send_to_entry(p, "getTabs", {}, 10)
        if isinstance(tabs, list):
            for t in tabs:
                if query in t.get('title', '').lower() or query in t.get('url', '').lower():
                    t['profile'] = entry_id(p)
                    all_results.append(t)
    return as_json(all_results)


@tool("browser_reload_extension", "Reload the extension from disk in one profile (what the edge://extensions refresh button does). Use after background.js changes.", schema())
async def reload_extension(args):
    return [text(json.dumps(send_extension_command("reloadExtension", {}, profile=args.get("profile"))))]
