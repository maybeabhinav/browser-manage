"""Tool input schemas: schema() and the properties tools share (profile, tab ids, refs, the observe options)."""

from collections.abc import Mapping
from typing import Any, Literal, TypedDict

from browser_manage.core.numbers import clamp
from browser_manage.shared.contract import ACTION_TIMEOUT_MS, ACTION_TIMEOUT_MS_MAX, ACTION_TIMEOUT_MS_MIN

# profile param of extension-backed tools: not in `required`, but the extension port refuses a call without it
PROFILE_PROP = {
    "profile": {
        "type": "string",
        "description": "Required: profile name or key",
    }
}
# List-of-tab-IDs schema shared by tab tools (ids or handle names)
TAB_IDS = {"type": "array", "items": {"type": ["integer", "string"]}}
# Schema entries shared by in-tab tools: spread with **TAB_ID / **REF_PROP. A name is resolved by the pipeline
# (handles.py), so handlers see an int
TAB_ID = {"tab_id": {"type": ["integer", "string"], "description": "Tab id or handle"}}
REF_PROP = {"ref": {"type": ["string", "integer"]}}
# After an action (browser_action, browser_upload): settle, wait for an expected change, report what changed
OBSERVE_PROPS = {
    "expect_text": {"type": "string"},
    "expect_selector": {"type": "string"},
    "expect_url": {"type": "string"},
    "expect_gone": {"type": "boolean"},
    "timeout_ms": {"type": "integer", "default": ACTION_TIMEOUT_MS, "description": "Load+expect budget"},
    "paint": {"type": "boolean", "default": True, "description": "Paint hidden tab"},
    "report": {"type": "boolean", "default": True},
}
EXPECT_KEYS: tuple[tuple[str, Literal["expectText", "expectSelector", "expectUrl"]], ...] = (
    ("expect_text", "expectText"), ("expect_selector", "expectSelector"), ("expect_url", "expectUrl"))


class Observe(TypedDict, total=False):
    """The observe keys add_observe writes: mypy holds UploadFilesPayload to these types (browser_action's: a dict)."""

    timeoutMs: int | None
    paint: bool | None
    report: bool | None
    expectGone: bool | None
    waitUntil: str | None
    expectText: str | None
    expectSelector: str | None
    expectUrl: str | None


def schema(properties: dict[str, Any] | None = None, required: list[str] | None = None,
           profile: bool = True) -> dict[str, Any]:
    """JSON schema for a tool's input; extension-backed tools also take `profile`. Other arguments are refused."""
    # Flags are off unless given: `"default": false` on every boolean only made tools/list longer
    merged = {**(properties or {}), **(PROFILE_PROP if profile else {})}
    props = {k: {a: b for a, b in v.items() if not (a == "default" and b is False)} for k, v in merged.items()}
    s: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
    if required:
        s["required"] = required
    return s


def add_observe(p: Observe, args: Mapping[str, Any], wait_until: bool = True) -> None:
    """Add to p the extension's camelCase keys for OBSERVE_PROPS (and wait_until), defaults filled in so both agree."""
    p["timeoutMs"] = clamp(args.get("timeout_ms"), ACTION_TIMEOUT_MS_MIN, ACTION_TIMEOUT_MS_MAX, ACTION_TIMEOUT_MS)
    p["paint"] = args.get("paint") is not False
    p["report"] = args.get("report") is not False
    p["expectGone"] = bool(args.get("expect_gone"))
    if wait_until:
        p["waitUntil"] = args.get("wait_until") or "load"
    for key, camel in EXPECT_KEYS:
        if args.get(key) is not None:
            p[camel] = args[key]
