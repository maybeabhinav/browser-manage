"""Tool input schemas: schema() and the properties tools share (profile, tab ids, refs, the observe options), and clamp()."""

import math
from typing import Any

# profile param of extension-backed tools: not in `required`, but ipc refuses a call without it
PROFILE_PROP = {
    "profile": {
        "type": "string",
        "description": "Required: popup name or key",
    }
}
# List-of-tab-IDs schema shared by tab tools (ids or handle names)
TAB_IDS = {"type": "array", "items": {"type": ["integer", "string"]}}
# Schema entries shared by in-tab tools: spread with **TAB_ID / **REF_PROP. A name is resolved in dispatch(), so handlers see an int
TAB_ID = {"tab_id": {"type": ["integer", "string"], "description": "Tab id or handle"}}
REF_PROP = {"ref": {"type": ["string", "integer"]}}

# After an action (browser_action, browser_upload): settle, wait for an expected change, report what changed
OBSERVE_TIMEOUT_MS = 15000
OBSERVE_TIMEOUT_RANGE_MS = (1000, 60000)
OBSERVE_PROPS = {
    "expect_text": {"type": "string"},
    "expect_selector": {"type": "string"},
    "expect_url": {"type": "string"},
    "expect_gone": {"type": "boolean"},
    "timeout_ms": {"type": "integer", "default": OBSERVE_TIMEOUT_MS, "description": "Load+expect budget"},
    "paint": {"type": "boolean", "default": True, "description": "Paint hidden tab"},
    "report": {"type": "boolean", "default": True},
}


def schema(properties: dict[str, Any] | None = None, required: list[str] | None = None, profile: bool = True) -> dict[str, Any]:
    """JSON schema for a tool's input; extension-backed tools also take `profile`. Other arguments are refused."""
    # Flags are off unless given: `"default": false` on every boolean only made tools/list longer
    props = {k: {a: b for a, b in v.items() if not (a == "default" and b is False)} for k, v in {**(properties or {}), **(PROFILE_PROP if profile else {})}.items()}
    s = {"type": "object", "properties": props, "additionalProperties": False}
    if required:
        s["required"] = required
    return s


def clamp(value: object, default: int, lo: int, hi: int) -> int:
    """An int argument within [lo, hi]; default when it isn't a finite number (a bool isn't one), as the extension's clampNumber."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return default
    return min(max(int(value), lo), hi)


def observe_payload(args: dict[str, Any], wait_until: bool = True) -> dict[str, Any]:
    """The extension's camelCase payload for OBSERVE_PROPS (and wait_until), defaults filled in so both sides agree."""
    p: dict[str, Any] = {"timeoutMs": clamp(args.get("timeout_ms"), OBSERVE_TIMEOUT_MS, *OBSERVE_TIMEOUT_RANGE_MS),
         "paint": args.get("paint") is not False, "report": args.get("report") is not False, "expectGone": bool(args.get("expect_gone"))}
    if wait_until:
        p["waitUntil"] = args.get("wait_until") or "load"
    for key, camel in (("expect_text", "expectText"), ("expect_selector", "expectSelector"), ("expect_url", "expectUrl")):
        if args.get(key) is not None:
            p[camel] = args[key]
    return p
