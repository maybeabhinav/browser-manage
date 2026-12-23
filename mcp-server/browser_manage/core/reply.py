"""The one boundary between tools and the extension: ExtensionPort, and what its calls answer (Ok or ExtFailure)."""

# transport.client.ExtensionClient (the real socket transport) and tests/fakes.FakeExtension both implement
# ExtensionPort; tools see only this module, never the transport (architecture.md §1.5, §2.3)
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol, TypedDict, Union

from browser_manage.shared.contract import ActionName


class ProfileInfo(TypedDict, total=False):
    """A connected profile as the registry lists it (the host writes it; folder: only in the names file)."""

    browser: str
    profile: str
    name: str | None
    sock: str | None
    pid: int
    last_seen: float
    ext_version: str
    protocol: int
    browser_name: str | None
    folder: str | None


@dataclass(frozen=True)
class Ok:
    """An answer that is not a failure: the extension's value as it sent it (any JSON value)."""

    value: Any


@dataclass(frozen=True)
class ExtFailure:
    """A failed call: the `error` text and the fields sent beside it (retryable, gone, ...), in the order they came."""

    message: str
    fields: dict[str, Any] = field(default_factory=dict)

    def wire(self) -> dict[str, Any]:
        """The failure as the extension sends it: {"error": message, **fields}."""
        return {"error": self.message, **self.fields}


Reply = Union[Ok, ExtFailure]


def from_wire(value: Any) -> Reply:
    """A raw answer as a Reply: a dict with an `error` key is a failure (its text as BASE formats it), else Ok."""
    if isinstance(value, dict) and "error" in value:
        # f-string text, as BASE's ext_error made it: a non-string error (null, a number) still reads as text
        return ExtFailure(f"{value['error']}", {k: v for k, v in value.items() if k != "error"})
    return Ok(value)


class ExtensionPort(Protocol):
    """What tools call the extension through (ToolContext.ext)."""

    def call(self, action: ActionName, payload: Mapping[str, Any], *, profile: str | None, extra_s: float = 0) -> Reply:
        """Send one action to the profile's extension; transport failures come back as ExtFailure, never raised."""
        ...

    def profiles(self) -> list[ProfileInfo]:
        """The profiles whose extension is connected now (stale registry entries left out)."""
        ...

    def named(self, profile: str) -> list[ProfileInfo]:
        """The profiles `profile` names (core.profiles.match): one connected one, none, or several."""
        ...
