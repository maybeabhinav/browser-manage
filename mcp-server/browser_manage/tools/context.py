"""What every handler gets (ToolContext) and the one way tools reach the extension: ask() and ask_raw()."""

# Handlers are plain sync functions (args, ctx) -> Content (D4). Tests build a ToolContext around FakeExtension and
# FakeClock; app.py around the real ExtensionClient. No tool module holds a transport of its own (X1), and a raw reply
# is read through reply_fields() or .get(), never indexed (X2)
import threading
from collections.abc import Mapping
from dataclasses import dataclass, field
from types import UnionType
from typing import Any, Literal, TypeVar, Union, cast, get_args, get_origin, get_type_hints, is_typeddict, overload

from browser_manage.analysis.prs import PrStatus
from browser_manage.core.clock import Clock
from browser_manage.core.reply import ExtensionPort, ExtFailure, ProfileInfo, Reply
from browser_manage.core.results import Args, Failed, fail
from browser_manage.files.store import RunDirFiles
from browser_manage.shared.contract import (REPLY_TYPES, ActionName, DownloadReply, RunScriptReply,
                                            ScreenshotReply)

from .recordings import Recordings

T = TypeVar("T")


@dataclass
class ToolContext:
    """The extension port, the clock, the run dir's files, PR lookups, the live recordings, the call's cancel flag."""

    ext: ExtensionPort
    clock: Clock
    files: RunDirFiles
    prs: PrStatus = field(default_factory=PrStatus)
    recordings: Recordings = field(default_factory=Recordings)
    # Set when the call was cancelled or the session ended (app.py gives each call its own): a handler that makes
    # several extension calls checks it between them (browser_batch's steps, browser_wait_for's slices)
    cancelled: threading.Event = field(default_factory=threading.Event)


def profile_of(args: Mapping[str, Any]) -> str | None:
    """The profile argument of a call (None when absent: the extension port refuses that with BASE's text)."""
    p = args.get("profile")
    return p if isinstance(p, str) else None


def connected(ctx: ToolContext) -> list[ProfileInfo]:
    """The profiles whose extension is connected now."""
    return ctx.ext.profiles()


def ask_raw(ctx: ToolContext, action: ActionName, payload: dict[str, Any], args: Mapping[str, Any], *,
            extra_s: float = 0) -> Reply:
    """One extension call with the call's profile: Ok(value) or ExtFailure, as the port answered."""
    return ctx.ext.call(action, payload, profile=profile_of(args), extra_s=extra_s)


def checked(reply: Reply, expect: type[Any] | tuple[type[Any], ...] = dict) -> Any:
    """A reply's value when it is an `expect` instance, else Failed: 'Error: <its error>' or 'Error: unexpected ...'."""
    if isinstance(reply, ExtFailure):
        return fail(f"Error: {reply.message}", reply.fields)
    if not isinstance(reply.value, expect):
        # A dict of the wrong kind still shows its fields (BASE's fail(err, result))
        return fail(f"Error: unexpected result: {reply.value}", reply.value)
    return reply.value


@overload
def ask(ctx: ToolContext, action: ActionName, payload: dict[str, Any], args: Mapping[str, Any], *,
        extra_s: float = 0) -> dict[str, Any] | Failed:
    ...


@overload
def ask(ctx: ToolContext, action: ActionName, payload: dict[str, Any], args: Mapping[str, Any], *,
        expect: type[T], extra_s: float = 0) -> T | Failed:
    ...


def ask(ctx: ToolContext, action: ActionName, payload: dict[str, Any], args: Mapping[str, Any], *,
        expect: type[Any] = dict, extra_s: float = 0) -> Any:
    """One extension call: its value, or Failed when it is an error or not an `expect` instance (dict by default)."""
    return checked(ask_raw(ctx, action, payload, args, extra_s=extra_s), expect)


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


@overload
def reply_fields(action: Literal["screenshot"], value: Mapping[str, Any]) -> ScreenshotReply:
    ...


@overload
def reply_fields(action: Literal["download"], value: Mapping[str, Any]) -> DownloadReply:
    ...


@overload
def reply_fields(action: Literal["runScript"], value: Mapping[str, Any]) -> RunScriptReply:
    ...


@overload
def reply_fields(action: ActionName, value: Mapping[str, Any]) -> Mapping[str, object]:
    ...


def reply_fields(action: ActionName, value: Mapping[str, Any]) -> Any:
    """A reply object without the fields whose value isn't of the contract's type, so the TypedDict cast holds."""
    # Fields the contract doesn't list pass through as sent; the caller still writes the raw value where output is the
    # value itself (out_path files)
    hints = _HINTS.get(action, {})
    return cast(Any, {k: v for k, v in value.items() if k not in hints or _is(v, hints[k])})


def tab_id_error(args: Args) -> str | None:
    """'Error: ...' text when args has no integer tab_id, else None."""
    return None if isinstance(args.get("tab_id"), int) else "Error: tab_id (integer) is required"
