"""Tab listing, closing, grouping, opening and memory/activity tools."""

import json

from analysis import find_duplicates
from ipc import DEFAULT_TIMEOUT_S
from tools.dispatch import dispatch
from tools.handles import HANDLE_RE
from tools.registry import tool
from tools.results import Args, Content, Failed, as_json, ext_call, ext_error, ext_result, ext_send, fail, text, text_of
from tools.schemas import TAB_IDS, clamp, schema
from tools.shapes import as_list, tab_list, tab_row


# Tabs not visited for this long are stale (the extension's getStaleTabs falls back to the same, main.js)
STALE_HOURS = 2
GROUP_COLOR = "blue"
# Keys browser_get_tabs_ext fields= can pick (group: the group's title)
TAB_FIELDS = ("tab_id", "id", "title", "url", "group", "groupId", "groupInfo", "windowId", "active", "pinned", "discarded", "status", "handle")
# open_tabs wait_until=load: all tabs load in parallel within this total (ms)
OPEN_TIMEOUT_MS = 20000
OPEN_TIMEOUT_MIN_MS = 1000
OPEN_TIMEOUT_MAX_MS = 60000
# browser_tab: load + settle wait for a tab it opens (ms)
HANDLE_TIMEOUT_MS = 15000
HANDLE_TIMEOUT_MIN_MS = 1000
HANDLE_TIMEOUT_MAX_MS = 60000
# Closing tabs: the IPC wait grows with their number up to this (s)
CLOSE_TIMEOUT_MAX_S = 120


def _close_timeout(n: int) -> float:
    """IPC wait for closing n tabs: Edge resolves one tabs.remove only after every tab is gone (50 took >10s)."""
    return min(DEFAULT_TIMEOUT_S + 0.5 * n, CLOSE_TIMEOUT_MAX_S)


@tool("browser_create_group", "Group tabs under a title (joins an existing group with that title).", schema({
    "name": {"type": "string"},
    "color": {"type": "string", "description": "e.g. blue, red, green", "default": GROUP_COLOR},
    "tab_ids": TAB_IDS,
}, ["name", "tab_ids"]))
async def create_group(args: Args) -> Content:
    group_name, tab_ids = args.get("name"), args.get("tab_ids", [])
    if not group_name or not tab_ids:
        return fail("Error: name and tab_ids are required")
    # Check for existing group with same name first; without that listing a new group could duplicate one
    existing = ext_call("getTabs", {}, args, expect=list)
    if isinstance(existing, Failed):
        return existing
    for t in tab_list(existing):
        gi = t['groupInfo']
        if gi and gi.get('title') == group_name:
            result = ext_call("addToGroup", {"groupId": t['groupId'], "tabIds": tab_ids}, args, expect=object)
            if isinstance(result, Failed):
                return result
            return [text(f"Added {len(tab_ids)} tabs to existing group '{group_name}'")]
    result = ext_call("createGroup", {"name": group_name, "color": args.get("color", GROUP_COLOR), "tabIds": tab_ids}, args, expect=object)
    if isinstance(result, Failed):
        return result
    return [text(f"Created group '{group_name}' with {len(tab_ids)} tabs")]


@tool("browser_get_tabs_ext", "List tabs (tab_id, title, url, group, handle...; id = tab_id until v4.0). "
      "Filters: group (exact title), url_contains, title_contains.", schema({
    "group": {"type": "string"},
    "url_contains": {"type": "string"},
    "title_contains": {"type": "string"},
    "fields": {"type": ["string", "array"], "items": {"type": "string"}, "description": "Keys to keep, e.g. tab_id,url,title"},
}))
async def get_tabs_ext(args: Args) -> Content:
    fields = args.get("fields")
    fields = [f.strip() for f in (fields.split(",") if isinstance(fields, str) else as_list(fields)) if isinstance(f, str) and f.strip()]
    if bad := [f for f in fields if f not in TAB_FIELDS]:
        return fail(f"Error: unknown fields {bad}; valid: {', '.join(TAB_FIELDS)}")
    result = ext_call("getTabs", {}, args, expect=list)
    if isinstance(result, Failed):
        return result
    tabs = tab_list(result)
    group, needle, title = args.get("group"), args.get("url_contains"), (args.get("title_contains") or "").lower()
    if group is not None:
        tabs = [t for t in tabs if (t["groupInfo"] or {}).get("title") == group]
    if needle:
        tabs = [t for t in tabs if needle in t["url"]]
    if title:
        tabs = [t for t in tabs if title in t["title"].lower()]
    rows = [tab_row(t) for t in tabs]
    if fields:
        rows = [{f: (r["groupInfo"] or {}).get("title") if f == "group" else r.get(f) for f in fields} for r in rows]
    return as_json(rows)


@tool("browser_close_group", "Close every tab in the group(s) titled name (e.g. tabs opened with open_tabs group=...); "
      "refuses a name no group has.", schema({
    "name": {"type": "string"},
}, ["name"]))
async def close_group(args: Args) -> Content:
    name = args.get("name")
    if not isinstance(name, str) or not name:
        return fail("Error: name (group title) is required")
    tabs = ext_call("getTabs", {}, args, expect=list)
    if isinstance(tabs, Failed):
        return tabs
    tabs = tab_list(tabs)
    ids = [t["id"] for t in tabs if (t["groupInfo"] or {}).get("title") == name]
    if not ids:
        titles = sorted({t["groupInfo"].get("title") or "(untitled)" for t in tabs if t["groupInfo"]})
        return fail(f"Error: no tab group titled {name!r}. Groups: {titles}")
    result = ext_call("closeTabs", {"tabIds": ids}, args, timeout=_close_timeout(len(ids)), expect=object)
    if isinstance(result, Failed):
        return result
    return [text(f"Closed {len(ids)} tabs in group {name!r}")]


@tool("browser_close_duplicates", "Find and close all duplicate tabs (same URL). Keeps one per URL.", schema(), hidden=True)
async def close_duplicates(args: Args) -> Content:
    tabs = ext_call("getTabs", {}, args, expect=list)
    if isinstance(tabs, Failed):
        return tabs
    to_close = find_duplicates(tab_list(tabs))
    if not to_close:
        return [text("No duplicate tabs found")]
    result = ext_call("closeTabs", {"tabIds": to_close}, args, timeout=_close_timeout(len(to_close)), expect=object)
    if isinstance(result, Failed):
        return result
    return [text(f"Closed {len(to_close)} duplicate tabs")]


def memory_report(args: Args) -> Content:
    """Report kind=memory: per-tab JS heap with hogs, sorted by memory."""
    result = ext_send("getTabsWithMemory", {}, args.get("profile"))
    # A partial answer (some tabs measured, then an error) is still worth returning
    if (err := ext_error(result)) and not (isinstance(result, dict) and result.get("tabs")):
        return fail(err, result)
    return as_json(result)


@tool("browser_get_memory", "Get memory usage per tab with memory hog detection. Returns tabs sorted by memory.", schema(), hidden=True)
async def get_memory(args: Args) -> Content:
    return memory_report(args)


def activity_report(args: Args) -> Content:
    """Report kind=activity: open time, last visit and idle time per tab."""
    return ext_result(ext_send("getTabActivity", {}, args.get("profile")))


@tool("browser_get_tab_activity", "Get tab activity data: open duration, last visited, idle time for each tab.", schema(), hidden=True)
async def get_tab_activity(args: Args) -> Content:
    return activity_report(args)


def stale_report(args: Args) -> Content:
    """Report kind=stale: tabs not visited for threshold_hours."""
    return ext_result(ext_send("getStaleTabs", {"thresholdHours": args.get("threshold_hours", STALE_HOURS)}, args.get("profile")))


@tool("browser_get_stale_tabs", "Find tabs not visited in X hours. Default threshold is 2 hours.", schema({
    "threshold_hours": {"type": "number", "description": "Hours of inactivity to consider stale", "default": STALE_HOURS},
}), hidden=True)
async def get_stale_tabs(args: Args) -> Content:
    return stale_report(args)


@tool("browser_close_by_ids", "Close tabs by id or handle name. Ids already gone are reported, not an error.", schema({
    "tab_ids": TAB_IDS,
}, ["tab_ids"]))
async def close_by_ids(args: Args) -> Content:
    tab_ids = args.get("tab_ids", [])
    if not tab_ids:
        return fail("Error: tab_ids is required (a non-empty list)")
    result = ext_call("closeTabs", {"tabIds": tab_ids}, args, timeout=_close_timeout(len(tab_ids)), expect=object)
    if isinstance(result, Failed):
        return result
    # The extension skips ids that no longer exist (closed meanwhile, or renumbered by a browser restart)
    info = result if isinstance(result, dict) else {}
    gone = [i for i in as_list(info.get("alreadyClosed")) if isinstance(i, int)]
    closed = info.get("closed")
    closed = len(closed) if isinstance(closed, list) else closed if isinstance(closed, int) else len(tab_ids) - len(gone)
    return [text(f"Closed {closed} tabs" + (f"; {len(gone)} {'was' if len(gone) == 1 else 'were'} already closed: {gone}" if gone else ""))]


@tool("browser_open_tabs", "Open URLs as background tabs (optionally in a group, reused by title) and wait for them to "
      "load (wait_until=none: don't). Returns a summary, JSON [{tab_id, url, group_id, ready, title}], then {failed} for refused URLs.", schema({
    "urls": {"type": "array", "items": {"type": "string"}},
    "group": {"type": "string"},
    "color": {"type": "string", "description": "For a new group", "default": GROUP_COLOR},
    "wait_until": {"type": "string", "enum": ["load", "none"], "default": "load"},
    "timeout_ms": {"type": "integer", "default": OPEN_TIMEOUT_MS, "description": "Total load wait"},
    "active": {"type": "boolean", "description": "Focus the first tab (needs allow_focus)", "default": False},
    "allow_focus": {"type": "boolean", "default": False},
}, ["urls"]))
async def open_tabs(args: Args) -> Content:
    profile, urls = args.get("profile"), args.get("urls", [])
    # Any scheme: an agent with a shell can open edge:// anyway (stealing focus, wrong profile); the browser rejects what it can't open
    if not urls or not all(isinstance(u, str) and u for u in urls):
        return fail("Error: urls must be a non-empty list of URL strings")
    wait_until = args.get("wait_until") or "load"
    # 0 counts as not given (the default), as before, not as the minimum
    timeout_ms = clamp(args.get("timeout_ms") or None, OPEN_TIMEOUT_MS, OPEN_TIMEOUT_MIN_MS, OPEN_TIMEOUT_MAX_MS)
    payload = {"urls": urls, "active": args.get("active", False), "allowFocus": args.get("allow_focus", False),
               "waitUntil": wait_until, "timeoutMs": timeout_ms}
    result = ext_call("openTabs", payload, args, timeout=DEFAULT_TIMEOUT_S + (timeout_ms / 1000 if wait_until == "load" else 0))
    if isinstance(result, Failed):
        return result
    tab_ids = [i for i in as_list(result.get("tabIds")) if isinstance(i, int)]
    # URLs the browser refused; the tabs that did open are still listed
    failed = [{"url": f.get("url"), "error": f.get("error")} for f in as_list(result.get("failed")) if isinstance(f, dict)]
    msg = f"Opened {result.get('opened', 0)} tabs" + (f" ({len(failed)} refused)" if failed else "")
    # Older extensions return only tabIds; strict=False because a URL the browser refused has no id
    opened = [t for t in as_list(result.get("tabs")) if isinstance(t, dict) and isinstance(t.get("tabId"), int)] \
        or [{"tabId": i, "url": u} for i, u in zip(tab_ids, urls, strict=False)]
    # group_id: -1 for a tab in no group, null when it couldn't be read
    group_ids: dict[int, int | None] = {}
    known = True
    grouped: Content = []
    group = args.get("group")
    if group and tab_ids:
        grouped = await dispatch("browser_create_group", {"name": group, "color": args.get("color", GROUP_COLOR), "tab_ids": tab_ids, "profile": profile})
        known = False
        if not isinstance(grouped, Failed):
            msg += f"; {text_of(grouped)}"
            listing = ext_send("getTabs", {}, profile)
            if (err := ext_error(listing, list)):
                msg += f"; group ids unknown ({err})"
            else:
                group_ids, known = {t["id"]: t.get("groupId", -1) for t in tab_list(listing)}, True
    tabs = [{"tab_id": t["tabId"], "url": t.get("url"), "group_id": group_ids.get(t["tabId"], -1) if known else None, "ready": t.get("ready"),
             "title": t.get("title")} for t in opened]
    rest = [text(json.dumps(tabs))] + ([text(json.dumps({"failed": failed}))] if failed else [])
    if isinstance(grouped, Failed):
        # The tabs are open but not grouped as asked: a failed call, the opened tabs still listed. Not the grouping's flags
        # (its retryable is about a getTabs read): running open_tabs again would open every tab twice
        why = text_of(grouped).removeprefix('Error: ').rstrip('.')
        return Failed([text(f"Error: {msg}, but grouping them failed: {why}. The tabs are open and only the grouping failed: group them "
                            f"with browser_create_group tab_ids={tab_ids}, don't open them again"), *rest,
                       text(json.dumps({"retryable": False, "opened_tab_ids": tab_ids}))])
    return [text(msg), *rest]


@tool("browser_tab", "Named tab handle (find or open): the tab bound to name, else an open tab matching url/match "
      "(also after a restart renumbered tabs), else url opened in the background. Then use the name as tab_id anywhere. "
      "list=true lists handles, forget=true deletes one. Never takes focus.", schema({
    "name": {"type": "string", "description": "Letter, then a-z 0-9 _ . - (max 40)"},
    "url": {"type": "string", "description": "Opened if nothing matches"},
    "match": {"type": "string", "description": "URL part (* glob); default: url's host+path"},
    "group": {"type": "string", "description": "A new tab joins it; preferred when matching"},
    "color": {"type": "string", "default": GROUP_COLOR},
    "tab_id": {"type": "integer", "description": "Name this tab"},
    "open": {"type": "boolean", "default": True},
    "wait_until": {"type": "string", "enum": ["load", "none"], "default": "load"},
    "timeout_ms": {"type": "integer", "default": HANDLE_TIMEOUT_MS},
    "forget": {"type": "boolean", "default": False},
    "list": {"type": "boolean", "default": False},
}))
async def browser_tab(args: Args) -> Content:
    given = args.get("name")
    name = given.strip().casefold() if isinstance(given, str) else ""
    op = "list" if args.get("list") else "forget" if args.get("forget") else "get"
    if op != "list" and not name:
        return fail("Error: name is required (or list=true)")
    if op != "list" and not HANDLE_RE.fullmatch(name):
        return fail(f"Error: bad handle name {given!r}: a letter, then letters, digits, _ . - (at most 40 chars)")
    timeout_ms = clamp(args.get("timeout_ms") or None, HANDLE_TIMEOUT_MS, HANDLE_TIMEOUT_MIN_MS, HANDLE_TIMEOUT_MAX_MS)
    result = ext_call("tabHandle", {
        "op": op, "name": name or None, "url": args.get("url"), "match": args.get("match"), "group": args.get("group"),
        "color": args.get("color") or GROUP_COLOR, "tabId": args.get("tab_id"), "open": args.get("open") is not False,
        "waitUntil": args.get("wait_until") or "load", "timeoutMs": timeout_ms,
    }, args, timeout=DEFAULT_TIMEOUT_S + timeout_ms / 1000)
    if isinstance(result, Failed):
        return result
    return [text(json.dumps(result))]
