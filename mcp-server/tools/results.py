"""What tools return: content blocks, failed calls, and extension answers turned into them."""

import json
from typing import Any, TypeVar, overload

from mcp.types import ImageContent, TextContent

import ipc

# A tool call's arguments: the client's JSON, coerced to the schema by prepare()
Args = dict[str, Any]
# What a tool returns: MCP content blocks (a Failed list when the call failed)
Content = list[TextContent | ImageContent]
T = TypeVar("T")


class Failed(Content):
    """Content of a failed tool call: server.py sends it with MCP isError set, browser_batch counts the step as failed."""


def text(s: str) -> TextContent:
    """Plain text content."""
    return TextContent(type="text", text=s)


def text_of(content: Content) -> str:
    """The first block's text: '' when there is none or it is an image."""
    first = content[0] if content else None
    return first.text if isinstance(first, TextContent) else ""


def as_json(obj: Any, indent: int | None = 2) -> Content:
    """Content list holding obj as JSON."""
    return [text(json.dumps(obj, indent=indent))]


def fail(message: str, result: Any = None) -> Failed:
    """A failed call's content: the 'Error: ...' text first, then the error's other fields (retryable, frozen...) as JSON."""
    out = Failed([text(message)])
    if isinstance(result, dict) and (extra := {k: v for k, v in result.items() if k != "error"}):
        out.append(text(json.dumps(extra)))
    return out


def ext_error(result: Any, expect: type | tuple[type, ...] = object) -> str | None:
    """'Error: ...' text when an extension call returned {error} or not an `expect` instance, else None."""
    if isinstance(result, dict) and "error" in result:
        return f"Error: {result['error']}"
    if not isinstance(result, expect):
        return f"Error: unexpected result: {result}"
    return None


def ext_send(action: str, payload: Any, profile: str | None, *, timeout: float | None = None) -> Any:
    """One extension call, its answer as is (an {error} too): ipc.send_extension_command (the action's default timeout unless given)."""
    # Every tool reaches the extension through here, ipc's function looked up at call time: a test patches the transport
    # once, in ipc, and a new tool module can't bind its own copy that the patch misses
    if timeout is None:
        return ipc.send_extension_command(action, payload, profile=profile)
    return ipc.send_extension_command(action, payload, timeout=timeout, profile=profile)


@overload
def ext_call(action: str, payload: Any, args: Args, *, timeout: float | None = None) -> dict[str, Any] | Failed:
    ...


@overload
def ext_call(action: str, payload: Any, args: Args, *, timeout: float | None = None, expect: type[T]) -> T | Failed:
    ...


def ext_call(action: str, payload: Any, args: Args, *, timeout: float | None = None, expect: type[Any] = dict) -> Any:
    """One extension call with the caller's profile: its answer, or Failed when it is {error} or not an `expect` instance."""
    result = ext_send(action, payload, args.get("profile"), timeout=timeout)
    if (err := ext_error(result, expect)):
        return fail(err, result)
    return result


def tab_id_error(args: Args) -> str | None:
    """'Error: ...' text when args has no integer tab_id, else None."""
    return None if isinstance(args.get("tab_id"), int) else "Error: tab_id (integer) is required"


def ext_result(result: Any) -> Content:
    """Return extension result as JSON, or its error text."""
    err = ext_error(result)
    return fail(err, result) if err else as_json(result)


def unwrap(value: Any, kind: type) -> Any:
    """Extension learning endpoints answer {data: ...}; return the inner value, or an empty `kind` (check ext_error first)."""
    if isinstance(value, dict) and 'data' in value:
        value = value['data']
    if not isinstance(value, kind) or (isinstance(value, dict) and 'error' in value):
        return kind()
    return value
