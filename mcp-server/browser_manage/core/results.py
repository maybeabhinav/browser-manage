"""What tools return: MCP content blocks, failed calls (Failed), and the helpers that build them."""

import base64
import json
from typing import Any

from mcp.types import ImageContent, TextContent

# A tool call's arguments: the client's JSON, coerced to the schema by tools.args.prepare()
Args = dict[str, Any]
# What a tool returns: MCP content blocks (a Failed list when the call failed)
Content = list[TextContent | ImageContent]


class Failed(Content):
    """Content of a failed tool call: the server sends it with MCP isError set, browser_batch counts the step failed."""


def text(s: str) -> TextContent:
    """Plain text content, each lone UTF-16 surrogate in it made U+FFFD (R2)."""
    # Half an emoji (a string the extension cut at a fixed UTF-16 length) can't be UTF-8: the MCP library's stdout
    # writer would raise outside every handler of ours, which ends the server
    return TextContent(type="text", text=s.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace"))


def image(data: str, mime: str) -> ImageContent:
    """Image content: base64 data and its MIME type."""
    return ImageContent(type="image", data=data, mime_type=mime)


def text_of(content: Content) -> str:
    """The first block's text: '' when there is none or it is an image."""
    first = content[0] if content else None
    return first.text if isinstance(first, TextContent) else ""


def as_json(obj: Any, indent: int | None = 2) -> Content:
    """Content holding obj as JSON."""
    return [text(json.dumps(obj, indent=indent))]


def fail(message: str, fields: Any = None) -> Failed:
    """A failed call's content: the message ('Error: ...') first, then the other fields (retryable...) as JSON."""
    out = Failed([text(message)])
    if isinstance(fields, dict) and (extra := {k: v for k, v in fields.items() if k != "error"}):
        out.append(text(json.dumps(extra)))
    return out


def data_url_bytes(value: str) -> bytes:
    """Base64 text, or the part of a data: URL after its comma, as bytes; ValueError (binascii.Error) for neither."""
    if value.startswith("data:"):
        # partition, not split: a data: URL without a comma is refused, never an IndexError
        _, comma, value = value.partition(",")
        if not comma:
            raise ValueError("a data: URL without a comma")
    return base64.b64decode(value, validate=True)
