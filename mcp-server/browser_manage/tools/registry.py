"""The tool registry: tool modules register their tools with @tool; app.py lists them, pipeline.run_tool runs them."""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from mcp.types import Tool

from browser_manage.core.results import Args, Content

from .context import ToolContext

# A tool handler: (args, ctx) -> content list (a Failed list when the call failed); plain sync code (D4)
Handler = Callable[[Args, ToolContext], Content]


@dataclass(frozen=True)
class Entry:
    """A registered tool: its MCP definition, its handler, whether it is hidden and whether it needs a tab."""

    tool: Tool
    handler: Handler
    # Left out of tools/list (and the README's table) but still callable, so old scripts keep working
    hidden: bool = False
    # tab_id is in the schema's `required`: the pipeline refuses a call without an integer one before the handler runs
    needs_tab: bool = False


# Insertion order = the order tools are listed to clients (tools/catalog.py imports the modules in that order)
REGISTRY: dict[str, Entry] = {}


def tool(name: str, description: str, input_schema: dict[str, Any], *,
         hidden: bool = False) -> Callable[[Handler], Handler]:
    """Register handler(args, ctx) -> Content under `name` (hidden: callable, not listed)."""
    def register(fn: Handler) -> Handler:
        """Add fn to REGISTRY."""
        REGISTRY[name] = Entry(Tool(name=name, description=description, input_schema=input_schema), fn, hidden,
                               needs_tab="tab_id" in input_schema.get("required", []))
        return fn
    return register


def listed() -> list[str]:
    """Names of the tools tools/list shows (not the hidden ones), in registration order."""
    return [n for n, e in REGISTRY.items() if not e.hidden]
