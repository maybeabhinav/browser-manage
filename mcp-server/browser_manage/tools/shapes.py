"""getTabs rows as the tools read and list them (tab_list, tab_row), and as_list for list-valued reply fields."""

from typing import Any, TypedDict, cast


class GroupInfo(TypedDict, total=False):
    """A tab group's title and colour (getTabs groupInfo)."""

    title: str
    color: str


class _TabFields(TypedDict):
    """The getTabs row fields tab_list guarantees."""

    id: int
    url: str
    title: str
    groupInfo: GroupInfo | None


class Tab(_TabFields, total=False):
    """A getTabs row, as tab_list returns it."""

    # As the extension sent them: tab_list checks only the four fields above, so a reader checks a value's type before
    # it relies on it (the contract's types: windowId/groupId int, active/pinned/discarded bool, status str, handle
    # str or null)
    windowId: object
    groupId: object
    active: object
    pinned: object
    discarded: object
    status: object
    handle: object


def as_list(value: Any) -> list[Any]:
    """value when it is a list, else [] (reply fields that should hold a list)."""
    return value if isinstance(value, list) else []


def _str(value: Any) -> str:
    """value when it is a string, else ''."""
    return value if isinstance(value, str) else ""


def _int(value: Any) -> bool:
    """Whether value is an int (a bool is not one)."""
    return isinstance(value, int) and not isinstance(value, bool)


def tab_list(result: Any) -> list[Tab]:
    """A getTabs answer as tab dicts with an int id, string url and title, groupInfo a dict or None (others dropped)."""
    # cast: the four fields Tab requires are set here; the rest pass through as the extension sent them
    return [cast(Tab, {**t, "url": _str(t.get("url")), "title": _str(t.get("title")),
                       "groupInfo": t.get("groupInfo") if isinstance(t.get("groupInfo"), dict) else None})
            for t in as_list(result) if isinstance(t, dict) and _int(t.get("id"))]


def tab_row(t: Tab) -> dict[str, Any]:
    """A tab as the tools list it: tab_id first (id stays as an alias until v5.0), handle (its name or None) last."""
    return {"tab_id": t["id"], **{k: v for k, v in t.items() if k != "handle"}, "handle": t.get("handle")}


def group_title(t: Tab) -> Any:
    """The title of the tab's group (None for no group, or an untitled one)."""
    return (t["groupInfo"] or {}).get("title")
