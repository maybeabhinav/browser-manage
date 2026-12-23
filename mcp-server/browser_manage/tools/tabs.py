"""Tab listing, closing, grouping and opening, and named tab handles (browser_tab)."""

import json
from dataclasses import dataclass
from typing import Any

from browser_manage.analysis.cleanup import find_duplicates
from browser_manage.core import profiles
from browser_manage.core.numbers import clamp
from browser_manage.core.results import Args, Content, Failed, as_json, fail, text, text_of
from browser_manage.core.routing import Routing, route_url
from browser_manage.gen.contract_types import CreateGroupPayload, OpenTabsPayload, TabHandlePayload
from browser_manage.shared.contract import (HANDLE_TIMEOUT_MS, HANDLE_TIMEOUT_MS_MAX, HANDLE_TIMEOUT_MS_MIN,
                                            OPEN_TIMEOUT_MS, OPEN_TIMEOUT_MS_MAX, OPEN_TIMEOUT_MS_MIN)

from . import routing
from .context import ToolContext, ask
from .handles import HANDLE_RE
from .pipeline import run_tool
from .registry import tool
from .schemas import TAB_IDS, schema
from .shapes import Tab, as_list, group_title, tab_list, tab_row

GROUP_COLOR = "blue"
# Keys browser_get_tabs_ext fields= can pick (group: the group's title)
TAB_FIELDS = ("tab_id", "id", "title", "url", "group", "groupId", "groupInfo", "windowId", "active", "pinned",
              "discarded", "status", "handle")
NO_GROUP = -1


def _tabs(ctx: ToolContext, args: Args) -> list[Tab] | Failed:
    """The profile's tabs (getTabs), or Failed."""
    result = ask(ctx, "getTabs", {}, args, expect=list)
    return result if isinstance(result, Failed) else tab_list(result)


def _close(ctx: ToolContext, args: Args, tab_ids: list[Any]) -> Any:
    """closeTabs for tab_ids: its answer, or Failed (the IPC wait grows with the number of tabs: contract perItem)."""
    return ask(ctx, "closeTabs", {"tabIds": tab_ids}, args, expect=object)


@tool("browser_create_group", "Group tabs under a title (joins an existing group with that title).", schema({
    "name": {"type": "string"},
    "color": {"type": "string", "description": "e.g. blue, red, green", "default": GROUP_COLOR},
    "tab_ids": TAB_IDS,
}, ["name", "tab_ids"]))
def create_group(args: Args, ctx: ToolContext) -> Content:
    group_name, tab_ids = args.get("name"), args.get("tab_ids", [])
    if not group_name or not tab_ids:
        return fail("Error: name and tab_ids are required")
    # Check for existing group with same name first; without that listing a new group could duplicate one
    tabs = _tabs(ctx, args)
    if isinstance(tabs, Failed):
        return tabs
    for t in tabs:
        gi, gid = t["groupInfo"], t.get("groupId")
        # groupId is optional in a getTabs row (contract `int?`): a row without an int one can't be joined
        if gi and gi.get("title") == group_name and isinstance(gid, int) and not isinstance(gid, bool):
            added = ask(ctx, "addToGroup", {"groupId": gid, "tabIds": tab_ids}, args, expect=object)
            if isinstance(added, Failed):
                return added
            return [text(f"Added {len(tab_ids)} tabs to existing group '{group_name}'")]
    payload: CreateGroupPayload = {"name": group_name, "color": args.get("color", GROUP_COLOR), "tabIds": tab_ids}
    created = ask(ctx, "createGroup", payload, args, expect=object)
    if isinstance(created, Failed):
        return created
    return [text(f"Created group '{group_name}' with {len(tab_ids)} tabs")]


def _fields(value: Any) -> list[str]:
    """fields= as a list of names: 'a,b' or a list, blanks dropped."""
    given = value.split(",") if isinstance(value, str) else as_list(value)
    return [f.strip() for f in given if isinstance(f, str) and f.strip()]


def _filtered(tabs: list[Tab], args: Args) -> list[Tab]:
    """The tabs in the group titled `group`, whose URL holds url_contains and whose title holds title_contains."""
    group, needle, title = args.get("group"), args.get("url_contains"), (args.get("title_contains") or "").lower()
    if group is not None:
        tabs = [t for t in tabs if group_title(t) == group]
    if needle:
        tabs = [t for t in tabs if needle in t["url"]]
    if title:
        tabs = [t for t in tabs if title in t["title"].lower()]
    return tabs


@tool("browser_get_tabs_ext", "List tabs (tab_id, title, url, group, handle...; id = tab_id until v5.0). "
      "Filters: group (exact title), url_contains, title_contains.", schema({
    "group": {"type": "string"},
    "url_contains": {"type": "string"},
    "title_contains": {"type": "string"},
    "fields": {"type": ["string", "array"], "items": {"type": "string"},
               "description": "Keys to keep, e.g. tab_id,url,title"},
}))
def get_tabs_ext(args: Args, ctx: ToolContext) -> Content:
    fields = _fields(args.get("fields"))
    if bad := [f for f in fields if f not in TAB_FIELDS]:
        return fail(f"Error: unknown fields {bad}; valid: {', '.join(TAB_FIELDS)}")
    tabs = _tabs(ctx, args)
    if isinstance(tabs, Failed):
        return tabs
    rows = [tab_row(t) for t in _filtered(tabs, args)]
    if fields:
        rows = [{f: (r["groupInfo"] or {}).get("title") if f == "group" else r.get(f) for f in fields} for r in rows]
    return as_json(rows)


@tool("browser_close_group", "Close every tab in the group(s) titled name (e.g. tabs opened with open_tabs group=...); "
      "refuses a name no group has.", schema({
    "name": {"type": "string"},
}, ["name"]))
def close_group(args: Args, ctx: ToolContext) -> Content:
    name = args.get("name")
    if not isinstance(name, str) or not name:
        return fail("Error: name (group title) is required")
    tabs = _tabs(ctx, args)
    if isinstance(tabs, Failed):
        return tabs
    ids = [t["id"] for t in tabs if group_title(t) == name]
    if not ids:
        titles = sorted({group_title(t) or "(untitled)" for t in tabs if t["groupInfo"]})
        return fail(f"Error: no tab group titled {name!r}. Groups: {titles}")
    result = _close(ctx, args, ids)
    if isinstance(result, Failed):
        return result
    return [text(f"Closed {len(ids)} tabs in group {name!r}")]


@tool("browser_close_duplicates", "Find and close all duplicate tabs (same URL). Keeps one per URL.", schema(),
      hidden=True)
def close_duplicates(args: Args, ctx: ToolContext) -> Content:
    tabs = _tabs(ctx, args)
    if isinstance(tabs, Failed):
        return tabs
    to_close = find_duplicates(tabs)
    if not to_close:
        return [text("No duplicate tabs found")]
    result = _close(ctx, args, to_close)
    if isinstance(result, Failed):
        return result
    return [text(f"Closed {len(to_close)} duplicate tabs")]


@tool("browser_close_by_ids", "Close tabs by id or handle name. Ids already gone are reported, not an error.", schema({
    "tab_ids": TAB_IDS,
}, ["tab_ids"]))
def close_by_ids(args: Args, ctx: ToolContext) -> Content:
    tab_ids = args.get("tab_ids", [])
    if not tab_ids:
        return fail("Error: tab_ids is required (a non-empty list)")
    result = _close(ctx, args, tab_ids)
    if isinstance(result, Failed):
        return result
    # The extension skips ids that no longer exist (closed meanwhile, or renumbered by a browser restart)
    info = result if isinstance(result, dict) else {}
    gone = [i for i in as_list(info.get("alreadyClosed")) if isinstance(i, int)]
    closed = info.get("closed")
    if not isinstance(closed, int):
        closed = len(closed) if isinstance(closed, list) else len(tab_ids) - len(gone)
    was = "was" if len(gone) == 1 else "were"
    return [text(f"Closed {closed} tabs" + (f"; {len(gone)} {was} already closed: {gone}" if gone else ""))]


def _opened(result: dict[str, Any], urls: list[Any]) -> tuple[list[int], list[dict[str, Any]], list[dict[str, Any]]]:
    """(tab ids, opened tabs [{tabId, url, ...}], refused URLs [{url, error}]) of an openTabs answer."""
    tab_ids = [i for i in as_list(result.get("tabIds")) if isinstance(i, int)]
    # URLs the browser refused; the tabs that did open are still listed
    failed = [{"url": f.get("url"), "error": f.get("error")} for f in as_list(result.get("failed"))
              if isinstance(f, dict)]
    # Older extensions return only tabIds; strict=False because a URL the browser refused has no id
    opened = [t for t in as_list(result.get("tabs")) if isinstance(t, dict) and isinstance(t.get("tabId"), int)] \
        or [{"tabId": i, "url": u} for i, u in zip(tab_ids, urls, strict=False)]
    return tab_ids, opened, failed


def _group_opened(ctx: ToolContext, args: Args, tab_ids: list[int]) -> tuple[Content, str, dict[int, Any] | None]:
    """Group the opened tabs as asked: (browser_create_group's result, the summary's addition, group ids or None)."""
    # Without a profile the step gets none either (BASE passed None on, and the extension port refuses it)
    profile = {"profile": args["profile"]} if args.get("profile") is not None else {}
    grouped = run_tool("browser_create_group", {"name": args.get("group"), "color": args.get("color", GROUP_COLOR),
                                                "tab_ids": tab_ids, **profile}, ctx)
    if isinstance(grouped, Failed):
        return grouped, "", None
    listing = ask(ctx, "getTabs", {}, args, expect=list)
    if isinstance(listing, Failed):
        return grouped, f"; {text_of(grouped)}; group ids unknown ({text_of(listing)})", None
    return grouped, f"; {text_of(grouped)}", {t["id"]: t.get("groupId", NO_GROUP) for t in tab_list(listing)}


@dataclass(frozen=True)
class Opening:
    """What opening URLs in one profile gave: the summary, the tab rows, the refused URLs, the grouping's result."""

    msg: str
    tab_ids: list[int]
    tabs: list[dict[str, Any]]
    failed: list[dict[str, Any]]
    grouped: Content


def _rows(tabs: list[dict[str, Any]], failed: list[dict[str, Any]]) -> Content:
    """The opened tabs as JSON, then {failed} when the browser refused URLs."""
    return [text(json.dumps(tabs)), *([text(json.dumps({"failed": failed}))] if failed else [])]


def _grouping_error(done: Opening) -> str:
    """'Error: ...' for tabs that are open but not grouped as asked."""
    why = text_of(done.grouped).removeprefix('Error: ').rstrip('.')
    return (f"Error: {done.msg}, but grouping them failed: {why}. The tabs are open and only the grouping failed: "
            f"group them with browser_create_group tab_ids={done.tab_ids}, don't open them again")


def _open(args: Args, ctx: ToolContext, urls: list[Any]) -> Opening | Failed:
    """Open urls in the profile args names, and group them as asked; Failed when openTabs failed."""
    # timeout_ms 0 counts as not given (the default), as before, not as the minimum
    payload: OpenTabsPayload = {
        "urls": urls, "active": args.get("active", False), "allowFocus": args.get("allow_focus", False),
        "waitUntil": args.get("wait_until") or "load",
        "timeoutMs": clamp(args.get("timeout_ms") or None, OPEN_TIMEOUT_MS_MIN, OPEN_TIMEOUT_MS_MAX, OPEN_TIMEOUT_MS)}
    result = ask(ctx, "openTabs", payload, args)
    if isinstance(result, Failed):
        return result
    tab_ids, opened, failed = _opened(result, urls)
    msg = f"Opened {result.get('opened', 0)} tabs" + (f" ({len(failed)} refused)" if failed else "")
    # group_id: -1 for a tab in no group, null when it couldn't be read
    grouped: Content = []
    group_ids: dict[int, Any] | None = {}
    if args.get("group") and tab_ids:
        grouped, more, group_ids = _group_opened(ctx, args, tab_ids)
        msg += more
    tabs = [{"tab_id": t["tabId"], "url": t.get("url"),
             "group_id": group_ids.get(t["tabId"], NO_GROUP) if group_ids is not None else None,
             "ready": t.get("ready"), "title": t.get("title")} for t in opened]
    return Opening(msg, tab_ids, tabs, failed, grouped)


def _batches(urls: list[str], rules: Routing, ctx: ToolContext) -> list[tuple[str, str, list[str]]] | Failed:
    """(target, profile key, its URLs in the order given) per profile, or Failed unless every target names one."""
    targets = [route_url(u, rules).target for u in urls]
    resolved = routing.resolve(dict.fromkeys(targets), ctx)
    problems = []
    batches: dict[str, tuple[str, str, list[str]]] = {}
    for target, found in resolved.items():
        if isinstance(found, str):
            uncovered = [u for u, t in zip(urls, targets, strict=True) if t is None]
            problems.append(found if target is not None else f"{found} (URLs no rule covers: {uncovered})")
    if problems:
        return fail("Error: routing targets: " + " | ".join(problems))
    for url, target in zip(urls, targets, strict=True):
        entry = resolved[target]
        if target is not None and not isinstance(entry, str):
            # Two targets may name one profile (its name and its key): one batch
            key = profiles.key(entry)
            batches.setdefault(key, (target, key, []))[2].append(url)
    return list(batches.values())


def _stopped(why: str, target: str, tabs: list[dict[str, Any]], failed: list[dict[str, Any]],
             left: list[str]) -> Failed:
    """A routed call that failed in one profile once tabs were open: those listed, the URLs never tried named."""
    # retryable false whatever the step said: running the call again would open the listed tabs twice
    head = f"{why} (profile {target}; {len(tabs)} tabs already opened, listed below"
    head += f"; not tried: {left})" if left else ")"
    return Failed([text(head), *_rows(tabs, failed), text(json.dumps({"retryable": False}))])


def _open_routed(args: Args, ctx: ToolContext, urls: list[str], rules: Routing) -> Content:
    """Open each URL in the profile the rules pick, one profile after the other; the first failure stops it."""
    batches = _batches(urls, rules, ctx)
    if isinstance(batches, Failed):
        return batches
    summaries: list[str] = []
    tabs: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []
    for i, (target, key, batch) in enumerate(batches):
        # One call focuses at most one tab: only the first profile keeps `active`
        done = _open({**args, "profile": key, "active": bool(args.get("active")) and i == 0}, ctx, batch)
        left = [u for _, _, later in batches[i + 1:] for u in later]
        if isinstance(done, Failed):
            # Nothing open yet: the failure as it came, its flags with it
            return _stopped(text_of(done), target, tabs, failed, left) if tabs else done
        # The registry key, so a row's profile goes straight back into another tool
        tabs += [{**t, "profile": key} for t in done.tabs]
        failed += [{**f, "profile": key} for f in done.failed]
        if isinstance(done.grouped, Failed):
            return _stopped(_grouping_error(done), target, tabs, failed, left)
        summaries.append(f"[{target}] {done.msg}")
    return [text("; ".join(summaries)), *_rows(tabs, failed)]


@tool("browser_open_tabs", "Open URLs as background tabs (optionally in a group, reused by title) and wait for them to "
      "load (wait_until=none: don't). Returns a summary, JSON [{tab_id, url, group_id, ready, title}], then {failed} "
      "for refused URLs.", schema({
          "urls": {"type": "array", "items": {"type": "string"}},
          "group": {"type": "string"},
          "color": {"type": "string", "description": "For a new group", "default": GROUP_COLOR},
          "wait_until": {"type": "string", "enum": ["load", "none"], "default": "load"},
          "timeout_ms": {"type": "integer", "default": OPEN_TIMEOUT_MS, "description": "Total load wait"},
          "active": {"type": "boolean", "description": "Focus the first tab (needs allow_focus)", "default": False},
          "allow_focus": {"type": "boolean", "default": False},
      }, ["urls"]))
def open_tabs(args: Args, ctx: ToolContext) -> Content:
    # Any scheme: an agent with a shell can open edge:// anyway (stealing focus, wrong profile); the browser rejects
    # what it can't open
    if bad := routing.urls_error(args):
        return bad
    urls = args["urls"]
    if not args.get("profile"):
        rules = routing.load(ctx)
        if isinstance(rules, Failed):
            return rules
        if rules is not None:
            return _open_routed(args, ctx, urls, rules)
    done = _open(args, ctx, urls)
    if isinstance(done, Failed):
        return done
    rest = _rows(done.tabs, done.failed)
    if isinstance(done.grouped, Failed):
        # Not the grouping's flags (its retryable is about a getTabs read): running open_tabs again would open every
        # tab twice
        return Failed([text(_grouping_error(done)), *rest,
                       text(json.dumps({"retryable": False, "opened_tab_ids": done.tab_ids}))])
    return [text(done.msg), *rest]


def _handle_payload(args: Args, op: str, name: str) -> TabHandlePayload:
    """The tabHandle payload of a browser_tab call."""
    return {
        "op": op, "name": name or None, "url": args.get("url"), "match": args.get("match"), "group": args.get("group"),
        "color": args.get("color") or GROUP_COLOR, "tabId": args.get("tab_id"), "open": args.get("open") is not False,
        "waitUntil": args.get("wait_until") or "load",
        # 0 counts as not given (the default), as before, not as the minimum
        "timeoutMs": clamp(args.get("timeout_ms") or None, HANDLE_TIMEOUT_MS_MIN, HANDLE_TIMEOUT_MS_MAX,
                           HANDLE_TIMEOUT_MS),
    }


@tool("browser_tab", "Named tab handle (find or open): the tab bound to name, else an open tab matching url/match "
      "(also after a restart renumbered tabs), else url opened in the background. Then use the name as tab_id "
      "anywhere. list=true lists handles, forget=true deletes one. Never takes focus.", schema({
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
def browser_tab(args: Args, ctx: ToolContext) -> Content:
    given = args.get("name")
    name = given.strip().casefold() if isinstance(given, str) else ""
    op = "list" if args.get("list") else "forget" if args.get("forget") else "get"
    if op != "list" and not name:
        return fail("Error: name is required (or list=true)")
    if op != "list" and not HANDLE_RE.fullmatch(name):
        return fail(f"Error: bad handle name {given!r}: a letter, then letters, digits, _ . - (at most 40 chars)")
    result = ask(ctx, "tabHandle", _handle_payload(args, op, name), args)
    if isinstance(result, Failed):
        return result
    return [text(json.dumps(result))]
