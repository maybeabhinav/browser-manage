"""Act in a tab with real mouse/keyboard events (click, type, key, scroll) and tab-level actions (navigate, history,
reload, dialog, paint, visible, activate)."""

import json
from collections.abc import Iterable, Mapping
from typing import Any, TypeGuard

from browser_manage.core.results import Args, Content, Failed, fail, text
from browser_manage.gen.contract_types import PAYLOAD_SCHEMAS, ActionPayload
from browser_manage.shared.contract import PAINT_MS_MAX, PAINT_MS_MIN, SCROLL_DELTA_Y, SUB_ACTIONS, VISIBLE_MS_MAX

from .context import ToolContext, ask
from .registry import tool
from .schemas import OBSERVE_PROPS, REF_PROP, TAB_ID, Observe, add_observe, schema
from .shots import ShotRequest, screenshot

# Arguments that are the tool's, not the extension's action payload (observe options go in camelCase)
NOT_PAYLOAD = ("tab_id", "profile", "screenshot", "allow_focus", "wait_until", *OBSERVE_PROPS)
LABEL_CHARS = 80
# The schema's enum: the contract's sub-actions, in its order (contract/sub_actions.json keeps BASE's listing order: a
# schema error names them in this order)
SUB_ACTION_ENUM = list(SUB_ACTIONS)


def is_action_payload(p: Mapping[str, Any]) -> TypeGuard[ActionPayload]:
    """Whether p's keys make an action payload: the contract's required ones, none it lacks (values: the schema's)."""
    required: list[str] = PAYLOAD_SCHEMAS["action"]["required"]
    keys: dict[str, Any] = PAYLOAD_SCHEMAS["action"]["properties"]
    return set(required) <= p.keys() <= keys.keys()


def stray_props(props: Iterable[str]) -> list[str]:
    """The schema properties that would go into the action payload (not NOT_PAYLOAD) but aren't its contract keys."""
    return sorted(set(props) - set(NOT_PAYLOAD) - set(PAYLOAD_SCHEMAS["action"]["properties"]))


# The payload keys the handler sets itself from the tool's own arguments, whatever they are: the tab, the focus gate and
# the observe options (add_observe)
HANDLER_KEYS = ("tabId", "allowFocus", *Observe.__annotations__)


def sent_keys(props: Iterable[str]) -> set[str]:
    """The action payload keys browser_action sends: the properties passed through as is, and the HANDLER_KEYS."""
    return (set(props) - set(NOT_PAYLOAD)) | set(HANDLER_KEYS)


def unsent_keys(props: Iterable[str]) -> list[str]:
    """The contract's action payload keys browser_action never sends with these schema properties."""
    return sorted(set(PAYLOAD_SCHEMAS["action"]["properties"]) - sent_keys(props))


def check_schema(props: Iterable[str]) -> None:
    """RuntimeError when the schema's properties and the contract's action payload disagree, either way (at import)."""
    # Every property but the tool's own (NOT_PAYLOAD) goes into the action payload as is: each must be a payload key of
    # the contract's `action` (contract/actions.json), so the hand-written schema can't drift from it
    if (stray := stray_props(props)):
        raise RuntimeError(f"browser_action's schema has properties the action payload doesn't: {stray}")
    # And the other way: a payload key added to the contract with no schema property could never be sent by an agent
    if (unsent := unsent_keys(props)):
        raise RuntimeError(f"the action payload has keys browser_action's schema can't send: {unsent}")


ACTION_SCHEMA = schema({
    **TAB_ID,
    "action": {"type": "string", "enum": SUB_ACTION_ENUM},
    "x": {"type": "number"}, "y": {"type": "number"},
    "selector": {"type": "string"},
    **REF_PROP,
    "text": {"type": "string",
             "description": "type: text (keep 1.10 as typed: --text='\"1.10\"'); click: visible text"},
    "clear": {"type": "boolean", "default": False},
    "key": {"type": "string"},
    "url": {"type": "string"},
    "deltaY": {"type": "number", "description": f"scroll px, default {SCROLL_DELTA_Y}"},
    "deltaX": {"type": "number"},
    "double": {"type": "boolean"}, "button": {"type": "string", "enum": ["left", "right", "middle"]},
    "real": {"type": "boolean", "default": False},
    "hard": {"type": "boolean", "default": False},
    "accept": {"type": "boolean", "default": True},
    "ms": {"type": "integer",
           "description": f"paint {PAINT_MS_MIN}-{PAINT_MS_MAX}; visible up to {VISIBLE_MS_MAX}, 0 = off"},
    "method": {"type": "string", "enum": ["screencast", "pump"], "description": "paint: frame source"},
    "wait": {"type": "integer", "description": "Settle ms after the action (400)"},
    "wait_until": {"type": "string", "enum": ["load", "none"], "default": "load"},
    **OBSERVE_PROPS,
    "screenshot": {"type": "boolean", "default": False},
    "allow_focus": {"type": "boolean", "default": False},
}, ["tab_id", "action"])
check_schema(ACTION_SCHEMA["properties"])


@tool("browser_action", "Act in a tab (background tabs too, no focus change). click by ref, selector, text (any case) "
      "or x,y (several: the visible topmost, `hit`); type text (\\n = Enter; clear=true replaces); key (Enter, "
      "Shift+Tab...); scroll; navigate url; back; forward; reload (hard=true: no cache); dialog (answer "
      "alert/confirm/prompt: accept, text); paint (keep a hidden tab rendering ms); visible (hidden tab acts visible "
      "and focused for ms, 0 = off: real input, infobar); activate (steals focus: needs allow_focus=true). On hidden "
      "tabs type/key are real input, click/scroll synthetic (real=true: real mouse). Navigations, also ones a "
      "click/key starts, wait for load and settle (wait_until=none: don't). expect_text (case-sensitive if it has a "
      "capital)/selector/url then wait for that result (expect_gone: to vanish); not met in timeout_ms is an error, "
      "but the action was sent: don't repeat it blindly. Result: url, title, ready, `changed` (url/title, dialogs, "
      "alerts, headings, new tabs; nothing=true). screenshot=true adds one.", ACTION_SCHEMA)
def browser_action(args: Args, ctx: ToolContext) -> Content:
    payload = {k: v for k, v in args.items() if k not in NOT_PAYLOAD}
    payload["allowFocus"] = args.get("allow_focus", False)
    observe: Observe = {}
    add_observe(observe, args)
    payload.update(observe)
    # The extension may settle (wait), then wait up to timeoutMs for the load and the expected change: the contract's
    # budget. tabId last: a stray tabId in args must not override the validated tab_id
    payload = {**payload, "tabId": args["tab_id"]}
    # Always one: the args passed on are the schema's properties, each a payload key (checked at import, ST-E3); the
    # check types the payload, the one built from the call's own keys
    if not is_action_payload(payload):
        return fail(f"Error: not an action payload: {sorted(payload)}")
    result = ask(ctx, "action", payload, args)
    # A failed expectation keeps its `changed`, `expect` (met: false, last), url and title in the second block
    if isinstance(result, Failed):
        return result
    out: Content = [text(json.dumps(result))]
    if args.get("screenshot", False) and args["action"] != "activate":
        shot = ShotRequest(args["tab_id"], args.get("profile"), label=_label(args), at=result.get("at"))
        out = screenshot(ctx, shot) + out
    return out


def _target(args: Args) -> str:
    """What the action aimed at, for its caption."""
    a = args.get("action", "")
    if args.get("ref") is not None:
        return f"ref {args['ref']}"
    if args.get("selector"):
        return str(args["selector"])
    by_action = {"type": lambda: repr(args.get("text", "")), "key": lambda: str(args.get("key", "")),
                 "navigate": lambda: str(args.get("url", "")),
                 "scroll": lambda: f"{args.get('deltaY', SCROLL_DELTA_Y)}px"}
    if a in by_action:
        return by_action[a]()
    return f"({args['x']}, {args.get('y')})" if args.get("x") is not None else ""


def _label(args: Args) -> str:
    """Short caption for a recorded frame, e.g. 'click ref 12', "type 'hello'", 'key Enter'."""
    return f"{args.get('action', '')} {_target(args)}".strip()[:LABEL_CHARS]
