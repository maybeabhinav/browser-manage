"""What every handler gets (ToolContext) and the one way tools reach the extension: ask() and ask_raw()."""

# Handlers are plain sync functions (args, ctx) -> Content (D4). Tests build a ToolContext around FakeExtension and
# FakeClock; app.py around the real ExtensionClient. No tool module holds a transport of its own (X1), and a raw reply
# is read through reply_fields() or .get(), never indexed (X2)
import threading
from collections.abc import Mapping
from dataclasses import dataclass, field
from types import UnionType
from typing import Any, Union, get_args, get_origin, get_type_hints, is_typeddict

from browser_manage.analysis.prs import PrStatus
from browser_manage.core.clock import Clock
from browser_manage.core.reply import ExtensionPort, ExtFailure, ProfileInfo, Reply
from browser_manage.core.results import Args, Failed, fail
from browser_manage.files.routing import RoutingFile
from browser_manage.files.store import RunDirFiles
from browser_manage.gen.contract_types import REPLY_TYPES, Ask, AskRaw, ReplyFields
from browser_manage.shared.contract import ActionName

from .recordings import Recordings

# What an extension call answers once its tool call was cancelled (nothing sent): retryable, nothing was done
CANCELLED = "cancelled: the call was cancelled or the session ended"


@dataclass
class ToolContext:
    """The extension port, the clock, the run dir's files, PR lookups, recordings, the cancel flag, routing.toml."""

    ext: ExtensionPort
    clock: Clock
    files: RunDirFiles
    prs: PrStatus = field(default_factory=PrStatus)
    recordings: Recordings = field(default_factory=Recordings)
    # Set when the call was cancelled or the session ended (app.py gives each call its own): ask/ask_raw then send
    # nothing more, and a handler that makes several extension calls checks it between them (browser_batch's steps,
    # browser_wait_for's slices)
    cancelled: threading.Event = field(default_factory=threading.Event)
    # The user's routing.toml (app.make_context gives the real one; the default has none)
    routing: RoutingFile = field(default_factory=RoutingFile)


def profile_of(args: Mapping[str, Any]) -> str | None:
    """The profile argument of a call (None when absent: the extension port refuses that with BASE's text)."""
    p = args.get("profile")
    return p if isinstance(p, str) else None


def connected(ctx: ToolContext) -> list[ProfileInfo]:
    """The profiles whose extension is connected now."""
    return ctx.ext.profiles()


def _send(ctx: ToolContext, action: ActionName, payload: Mapping[str, Any], args: Mapping[str, Any], *,
          extra_s: float = 0) -> Reply:
    """One extension call with the call's profile, whatever its cancel flag: Ok(value) or ExtFailure as answered."""
    return ctx.ext.call(action, payload, profile=profile_of(args), extra_s=extra_s)


def _ask_raw(ctx: ToolContext, action: ActionName, payload: Mapping[str, Any], args: Mapping[str, Any], *,
             extra_s: float = 0) -> Reply:
    """One extension call with the call's profile: Ok(value) or ExtFailure as the port answered (cancelled: none)."""
    # The one funnel: a cancelled call (its client went away, or the session ended) makes no further extension call,
    # so every handler that makes several (Sheets cells, tiles, learning reads, grouping) stops at its next one
    if ctx.cancelled.is_set():
        return ExtFailure(CANCELLED, {"retryable": True})
    return _send(ctx, action, payload, args, extra_s=extra_s)


# Typed per action by the generated overloads (CT7): each action's payload must be its <Action>Payload TypedDict
ask_raw: AskRaw[ToolContext, Reply] = _ask_raw
# The one exception to the funnel: a step that undoes what the call itself started (Sheets' Escape out of the name box
# or the cell editor it typed into) is sent even once the call was cancelled, so the page isn't left mid-edit
cleanup_raw: AskRaw[ToolContext, Reply] = _send


def checked(reply: Reply, expect: type[Any] | tuple[type[Any], ...] = dict) -> Any:
    """A reply's value when it is an `expect` instance, else Failed: 'Error: <its error>' or 'Error: unexpected ...'."""
    if isinstance(reply, ExtFailure):
        return fail(f"Error: {reply.message}", reply.fields)
    if not isinstance(reply.value, expect):
        # A dict of the wrong kind still shows its fields (BASE's fail(err, result))
        return fail(f"Error: unexpected result: {reply.value}", reply.value)
    return reply.value


def _ask(ctx: ToolContext, action: ActionName, payload: Mapping[str, Any], args: Mapping[str, Any], *,
         expect: type[Any] = dict, extra_s: float = 0) -> Any:
    """One extension call: its value, or Failed when it is an error or not an `expect` instance (dict by default)."""
    return checked(_ask_raw(ctx, action, payload, args, extra_s=extra_s), expect)


# Typed per action as ask_raw is: the value (dict, or an `expect` instance) or Failed
ask: Ask[ToolContext, Failed] = _ask


def _is(value: Any, hint: Any) -> bool:
    """Whether value has a reply field's declared type, shallowly (a float field takes an int; a bool is no number)."""
    if hint is Any:
        return True
    if get_origin(hint) in (Union, UnionType):
        return any(_is(value, h) for h in get_args(hint))
    kind = get_origin(hint) or hint
    kind = dict if is_typeddict(kind) else kind
    if isinstance(value, bool) and kind is not bool:
        return False
    return isinstance(value, (int, float) if kind is float else kind)


_HINTS: dict[str, dict[str, Any]] = {a: get_type_hints(t) for a, t in REPLY_TYPES.items()}


def _reply_fields(action: ActionName, value: Mapping[str, Any]) -> Any:
    """A reply object without the fields whose value isn't of the contract's type, so its TypedDict holds."""
    # Fields the contract doesn't list pass through as sent; the caller still writes the raw value where output is the
    # value itself (out_path files)
    hints = _HINTS.get(action, {})
    return {k: v for k, v in value.items() if k not in hints or _is(v, hints[k])}


# Typed per action by the generated overloads (CT7): each action's <Action>Reply TypedDict
reply_fields: ReplyFields = _reply_fields


def tab_id_error(args: Args) -> str | None:
    """'Error: ...' text when args has no integer tab_id, else None."""
    return None if isinstance(args.get("tab_id"), int) else "Error: tab_id (integer) is required"
