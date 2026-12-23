"""One pipeline for every tool call (PL1): the server, browser_batch's steps and tools that compose others."""

# Stages, in BASE's order and texts (PL2): unknown tool (did-you-mean) -> unknown arguments -> coercion -> the schema
# check -> the profile, once per call (NM2) -> tab handle names -> a required integer tab_id -> the handler -> the
# exception boundary ('Error: T: msg', traceback to stderr). app.py runs check() on the event loop and run_checked() on
# a pool thread, so a call refused by its arguments is answered before it takes a pool slot, as BASE did
import sys
import traceback
from dataclasses import dataclass

import jsonschema

from browser_manage.core.profiles import key
from browser_manage.core.results import Args, Content, Failed, fail

from .args import prepare, unknown_tool_error
from .context import ToolContext, tab_id_error
from .handles import resolve_handles
from .registry import REGISTRY, Entry

# The schema check's text: a direct call's (BASE server.py), and a browser_batch step's
SERVER_INVALID = "Input validation error: {}"
STEP_INVALID = "Error: input validation error: {}"


@dataclass(frozen=True)
class Checked:
    """A call whose tool exists and whose arguments passed: its registry entry and its coerced arguments."""

    entry: Entry
    args: Args


def check(name: str, raw_args: Args, invalid: str = SERVER_INVALID) -> Checked | Failed:
    """The call's tool and coerced arguments, or Failed: unknown tool, unknown or empty argument, schema error."""
    entry = REGISTRY.get(name)
    if entry is None:
        return fail(unknown_tool_error(name))
    # Unknown arguments are refused and shell-typed values coerced (5551234 for a string, "12" for an integer) before
    # the schema check
    args, err = prepare(name, raw_args)
    if err:
        return fail(err)
    try:
        jsonschema.validate(instance=args, schema=entry.tool.input_schema)
    except jsonschema.ValidationError as e:
        return fail(invalid.format(e.message))
    return Checked(entry, args)


def pin_profile(args: Args, ctx: ToolContext) -> Args:
    """args with the profile as its key when it names one connected profile; else as given (the call then says why)."""
    # Once per tool call: a rename between a tool's extension calls can't send the later ones to another profile
    profile = args.get("profile")
    named = ctx.ext.named(profile) if isinstance(profile, str) and profile.strip() else []
    return {**args, "profile": key(named[0])} if len(named) == 1 else args


def run_checked(call: Checked, ctx: ToolContext) -> Content:
    """Pin the profile, resolve tab handle names, check a required tab_id, run the handler (exceptions propagate)."""
    args = resolve_handles(pin_profile(call.args, ctx), ctx)
    if isinstance(args, Failed):
        return args
    # Checked once here for every tool that requires tab_id, so its handler can index args["tab_id"]
    if call.entry.needs_tab and (err := tab_id_error(args)):
        return fail(err)
    return call.entry.handler(args, ctx)


def crashed(e: Exception) -> Failed:
    """The exception boundary's result: 'Error: <type>: <message>', the traceback on stderr."""
    # stderr is free on a stdio server (stdout carries the protocol)
    traceback.print_exc(file=sys.stderr)
    return fail(f"Error: {type(e).__name__}: {e}")


def run_tool(name: str, raw_args: Args, ctx: ToolContext, *, invalid: str = SERVER_INVALID) -> Content:
    """Run a tool call through every stage; a refusal or an exception becomes a Failed result, never a raise."""
    try:
        call = check(name, raw_args, invalid)
        return call if isinstance(call, Failed) else run_checked(call, ctx)
    except Exception as e:  # noqa: BLE001 - the boundary: any handler bug becomes an error result, not a lost call
        return crashed(e)
