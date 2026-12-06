"""Tab listing, closing, grouping, opening and memory/activity tools."""

import json

from ipc import send_extension_command, send_to_entry, lookup_profile, lookup_profiles
from profiles_meta import routing_or_error, route_url, entry_id
from tools import tool, schema, dispatch, text, as_json, ext_result, ext_error, urls_error, TAB_IDS


def _close_timeout(n: int) -> float:
    """IPC wait for closing n tabs: Edge resolves one tabs.remove only after every tab is gone (50 took >10s)."""
    return min(10 + 0.5 * n, 120)


@tool("browser_create_group", "Create a tab group with specified tabs via extension.", schema({
    "name": {"type": "string", "description": "Name for the tab group"},
    "color": {"type": "string", "description": "Color: grey, blue, red, yellow, green, pink, purple, cyan, orange", "default": "blue"},
    "tab_ids": {**TAB_IDS, "description": "Chrome tab IDs to group"},
}, ["name", "tab_ids"]))
async def create_group(args):
    profile, group_name, tab_ids = args.get("profile"), args.get("name"), args.get("tab_ids", [])
    if not group_name or not tab_ids:
        return [text("Error: name and tab_ids are required")]
    # Check for existing group with same name first
    existing = send_extension_command("getTabs", {}, profile=profile)
    if isinstance(existing, list):
        for t in existing:
            gi = t.get('groupInfo')
            if gi and gi.get('title') == group_name:
                result = send_extension_command("addToGroup", {"groupId": t['groupId'], "tabIds": tab_ids}, profile=profile)
                if (err := ext_error(result)):
                    return [text(err)]
                return [text(f"Added {len(tab_ids)} tabs to existing group '{group_name}'")]
    result = send_extension_command("createGroup", {"name": group_name, "color": args.get("color", "blue"), "tabIds": tab_ids}, profile=profile)
    if (err := ext_error(result)):
        return [text(err)]
    return [text(f"Created group '{group_name}' with {len(tab_ids)} tabs")]


@tool("browser_get_tabs_ext", "Get tabs via extension with Chrome tab IDs (required for grouping). Optional filters: group title, URL substring.", schema({
    "group": {"type": "string", "description": "Only tabs in groups with this exact title"},
    "url_contains": {"type": "string", "description": "Only tabs whose URL contains this substring"},
}))
async def get_tabs_ext(args):
    result = send_extension_command("getTabs", {}, profile=args.get("profile"))
    if not isinstance(result, list):
        return ext_result(result)
    group, needle = args.get("group"), args.get("url_contains")
    if group is not None:
        result = [t for t in result if (t.get("groupInfo") or {}).get("title") == group]
    if needle:
        result = [t for t in result if needle in (t.get("url") or "")]
    return as_json(result)


@tool("browser_close_group", "Close every tab in the tab group(s) titled `name` (e.g. clean up the tabs an agent opened with browser_open_tabs group=...). Refuses a name that matches no group.", schema({
    "name": {"type": "string", "description": "Exact group title"},
}, ["name"]))
async def close_group(args):
    profile, name = args.get("profile"), args.get("name")
    if not isinstance(name, str) or not name:
        return [text("Error: name (group title) is required")]
    tabs = send_extension_command("getTabs", {}, profile=profile)
    if not isinstance(tabs, list):
        return ext_result(tabs)
    ids = [t["id"] for t in tabs if (t.get("groupInfo") or {}).get("title") == name]
    if not ids:
        titles = sorted({(t.get("groupInfo") or {}).get("title") or "(untitled)" for t in tabs if t.get("groupInfo")})
        return [text(f"Error: no tab group titled {name!r}. Groups: {titles}")]
    result = send_extension_command("closeTabs", {"tabIds": ids}, timeout=_close_timeout(len(ids)), profile=profile)
    if (err := ext_error(result)):
        return [text(err)]
    return [text(f"Closed {len(ids)} tabs in group {name!r}")]


@tool("browser_close_duplicates", "Find and close all duplicate tabs (same URL). Keeps one per URL.", schema())
async def close_duplicates(args):
    profile = args.get("profile")
    tabs = send_extension_command("getTabs", {}, profile=profile)
    if (err := ext_error(tabs)):
        return [text(err)]
    url_to_tabs = {}
    for tab in tabs:
        url_to_tabs.setdefault(tab.get('url', ''), []).append(tab)
    to_close = []
    new_tab_urls = ['edge://newtab/', 'chrome://newtab/', 'about:newtab', 'about:blank']
    for url, tab_list in url_to_tabs.items():
        if any(url.startswith(nt) for nt in new_tab_urls):
            to_close.extend([t['id'] for t in tab_list])
        elif len(tab_list) > 1:
            to_close.extend([t['id'] for t in tab_list[1:]])
    if not to_close:
        return [text("No duplicate tabs found")]
    result = send_extension_command("closeTabs", {"tabIds": to_close}, timeout=_close_timeout(len(to_close)), profile=profile)
    if (err := ext_error(result)):
        return [text(err)]
    return [text(f"Closed {len(to_close)} duplicate tabs")]


@tool("browser_get_memory", "Get memory usage per tab with memory hog detection. Returns tabs sorted by memory.", schema())
async def get_memory(args):
    result = send_extension_command("getTabsWithMemory", {}, profile=args.get("profile"))
    if (err := ext_error(result)) and not result.get("tabs"):
        return [text(err)]
    return as_json(result)


@tool("browser_get_tab_activity", "Get tab activity data: open duration, last visited, idle time for each tab.", schema())
async def get_tab_activity(args):
    return ext_result(send_extension_command("getTabActivity", {}, profile=args.get("profile")))


@tool("browser_get_stale_tabs", "Find tabs not visited in X hours. Default threshold is 2 hours.", schema({
    "threshold_hours": {"type": "number", "description": "Hours of inactivity to consider stale", "default": 2},
}))
async def get_stale_tabs(args):
    return ext_result(send_extension_command("getStaleTabs", {"thresholdHours": args.get("threshold_hours", 2)}, profile=args.get("profile")))


@tool("browser_close_by_ids", "Close specific tabs by their Chrome tab IDs.", schema({
    "tab_ids": {**TAB_IDS, "description": "List of tab IDs to close"},
}, ["tab_ids"]))
async def close_by_ids(args):
    tab_ids = args.get("tab_ids", [])
    if not tab_ids:
        return [text("No tab IDs provided")]
    result = send_extension_command("closeTabs", {"tabIds": tab_ids}, timeout=_close_timeout(len(tab_ids)), profile=args.get("profile"))
    if (err := ext_error(result)):
        return [text(err)]
    return [text(f"Closed {len(tab_ids)} tabs")]


@tool("browser_open_tabs", "Open URLs as new background tabs (any URL the browser accepts, incl. edge://, chrome:// and extension pages; the browser lets no extension read or click its own pages). Optionally add them to a named group (reuses an existing group with that name). Without `profile`, routing.toml decides the profile per URL (see browser_route_urls); each profile gets its own summary. Returns the new tabs as JSON [{tab_id, url, group_id, profile}] after the summary line.", schema({
    "urls": {"type": "array", "description": "URLs to open", "items": {"type": "string"}},
    "group": {"type": "string", "description": "Optional group name to put the new tabs in"},
    "color": {"type": "string", "description": "Group color if a new group is created", "default": "blue"},
    "active": {"type": "boolean", "description": "Focus the first opened tab (also needs allow_focus)", "default": False},
    "allow_focus": {"type": "boolean", "description": "Permit stealing the user's window focus; refused by the extension otherwise", "default": False},
}, ["urls"]))
async def open_tabs(args):
    if (err := urls_error(args)):
        return [text(err)]
    profile, urls = args.get("profile"), args["urls"]
    if not profile:
        routing, err = routing_or_error()
        if err:
            return [text(err)]
        if routing:
            return await open_routed(args, urls, routing)
    entry, why = lookup_profile(profile)
    if entry is None:
        return [text(f"Error: {why}")]
    msg, tabs = await open_in_profile(args, urls, entry)
    return [text(msg)] if tabs is None else [text(msg), text(json.dumps(tabs))]


async def open_in_profile(args: dict, urls: list, entry: dict) -> tuple:
    """Open `urls` in one resolved profile: (summary, tabs) on success, (error text, None) on failure."""
    profile_id = entry_id(entry)
    payload = {"urls": urls, "active": args.get("active", False), "allowFocus": args.get("allow_focus", False)}
    result = send_to_entry(entry, "openTabs", payload)
    if (err := ext_error(result, dict)):
        return err, None
    msg = f"Opened {result.get('opened', 0)} tabs"
    opened = result.get("tabs") or [{"tabId": i, "url": u} for i, u in zip(result.get("tabIds", []), urls)]
    group_ids = {}
    group = args.get("group")
    if group and result.get("tabIds"):
        grouped = await dispatch("browser_create_group", {"name": group, "color": args.get("color", "blue"), "tab_ids": result["tabIds"], "profile": profile_id})
        msg += f"; {grouped[0].text}"
        listed = send_to_entry(entry, "getTabs", {})
        if isinstance(listed, list):
            group_ids = {t["id"]: t.get("groupId", -1) for t in listed}
    # profile is the canonical registry id, so it can go straight back into another tool's `profile`
    tabs = [{"tab_id": t["tabId"], "url": t["url"], "group_id": group_ids.get(t["tabId"], -1), "profile": profile_id} for t in opened]
    return msg, tabs


async def open_routed(args: dict, urls: list, routing: dict) -> list:
    """open_in_profile once per routed profile, URLs in input order; every target must name one active profile before any tab opens."""
    targets = [route_url(u, routing)["target"] for u in urls]
    # Names and aliases only: a part of an id is fine when typed, but a routing file must be exact.
    # URLs no rule and no default cover (target None) get the no-profile error
    resolved = lookup_profiles(sorted(set(targets), key=lambda t: t or ""), partial=False)
    uncovered = [u for u, t in zip(urls, targets) if t is None]
    problems = []
    for target, (entry, why) in resolved.items():
        if entry is None:
            problems.append(why if target is not None else f"{why} (URLs no rule covers: {uncovered})")
    if problems:
        return [text("Error: routing targets: " + " | ".join(dict.fromkeys(problems)))]
    # Two targets may name one profile ('Work' and its alias): one batch per profile
    batches = {}
    for url, target in zip(urls, targets):
        entry, _ = resolved[target]
        _, _, batch_urls = batches.setdefault(entry_id(entry), (target or "no rule", entry, []))
        batch_urls.append(url)
    summaries, tabs = [], []
    for i, (label, entry, batch) in enumerate(batches.values()):
        # One request focuses at most one tab: only the first profile keeps `active`
        msg, opened = await open_in_profile({**args, "active": args.get("active", False) and i == 0}, batch, entry)
        if opened is None:
            # The tabs already opened in earlier profiles stay reported so the caller can still find or close them
            return [text(f"{msg} (profile {label}; {len(tabs)} tabs already opened in earlier profiles)"), text(json.dumps(tabs))]
        summaries.append(f"[{label}] {msg}")
        tabs.extend(opened)
    return [text("; ".join(summaries)), text(json.dumps(tabs))]
