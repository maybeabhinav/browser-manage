"""The MCP server: tools/list and tools/call over stdio, each call's handler on a bounded pool of threads."""

import asyncio
import atexit
import threading
from concurrent.futures import ThreadPoolExecutor
from importlib import metadata
from typing import Any

from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import CallToolResult, ListToolsResult, Tool

from browser_manage.analysis.prs import PrStatus
from browser_manage.core.clock import SYSTEM
from browser_manage.core.results import Args, Content, Failed, fail
from browser_manage.files.store import RunDirFiles
from browser_manage.tools import catalog, pipeline
from browser_manage.tools.context import ToolContext
from browser_manage.tools.registry import REGISTRY
from browser_manage.transport.client import ExtensionClient

# On a hung extension a tool call holds its thread for its IPC wait plus AFTER_TIMEOUT_S (at most about 3 min). Calls
# get their own pool, so a burst of them can't take the threads of asyncio's default executor, and past TOOL_WORKERS
# running plus TOOL_QUEUE waiting a call is refused at once (retryable) instead of queueing behind calls that may each
# take minutes. One client drives one server, so 16 at once is far past normal use (browser_batch is one call)
TOOL_WORKERS = 16
TOOL_QUEUE = 16
SERVER_NAME = "browser-tabs"
# The installed distribution (pyproject's name): its version is the manifest's (hatch reads it from there)
DIST_NAME = "browser-tabs-mcp"
TOOL_MODULES = catalog.MODULES


def server_version() -> str | None:
    """The server's version (the extension manifest's, as installed), or None when it isn't installed (D11 off)."""
    try:
        return metadata.version(DIST_NAME)
    except metadata.PackageNotFoundError:
        return None


def make_context(version: str | None = None) -> ToolContext:
    """The real context: the run dir's files, the socket transport (D11's hint on with a version), gh, the clock."""
    files = RunDirFiles(clock=SYSTEM)
    ext = ExtensionClient(SYSTEM, run_dir=files.run_dir, server_version=version)
    return ToolContext(ext, SYSTEM, files, PrStatus(clock=SYSTEM))


class App:
    """Tool calls for one MCP client: checked on the event loop, run on a bounded thread pool (AP1, AP2)."""

    def __init__(self, ctx: ToolContext, workers: int = TOOL_WORKERS, queue: int = TOOL_QUEUE) -> None:
        """Serve the registry's tools with ctx; at most workers running and queue waiting."""
        self.ctx = ctx
        self.capacity = workers + queue
        self._pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="tool")
        self._slots = threading.BoundedSemaphore(self.capacity)
        self.server = Server(SERVER_NAME, on_list_tools=self.on_list_tools, on_call_tool=self.on_call_tool)

    @staticmethod
    def list_tools() -> list[Tool]:
        """Every listed tool, in registration order (hidden ones stay callable)."""
        return [entry.tool for entry in REGISTRY.values() if not entry.hidden]

    async def run(self, call: pipeline.Checked) -> Content:
        """Run a checked call's handler on a pool thread; refused (retryable) when the pool and its queue are full."""
        # Handlers block on extension IPC (minutes on a hung extension): each call gets a pool thread, so other calls
        # and tools/list are still served meanwhile. A cancelled call only stops waiting: its thread runs to the end
        if not self._slots.acquire(blocking=False):
            return fail(f"Error: {self.capacity} tool calls are already running or waiting (likely stuck on an "
                        "unresponsive browser); retry in a minute", {"retryable": True})
        future = self._pool.submit(pipeline.run_checked, call, self.ctx)
        # A done callback also runs for a call cancelled before its thread started, so the slot always comes back
        future.add_done_callback(lambda _: self._slots.release())
        return await asyncio.wrap_future(future)

    async def call_tool(self, name: str, arguments: Args) -> Content:
        """One tool call through the pipeline (failures, refusals and exceptions are Failed content, never raised)."""
        try:
            call = pipeline.check(name, arguments)
            return call if isinstance(call, Failed) else await self.run(call)
        except Exception as e:  # noqa: BLE001 - the boundary: any handler bug becomes an error result
            return pipeline.crashed(e)

    async def on_list_tools(self, ctx: Any, params: Any) -> ListToolsResult:
        """MCP tools/list handler."""
        return ListToolsResult(tools=self.list_tools())

    async def on_call_tool(self, ctx: Any, params: Any) -> CallToolResult:
        """MCP tools/call handler: a failed call is an error result, its flags in the content."""
        content = await self.call_tool(params.name, params.arguments or {})
        return CallToolResult(content=list(content), is_error=isinstance(content, Failed))

    def close(self) -> None:
        """Let the pool's threads end once their calls are done (tests build one App per case)."""
        self._pool.shutdown(wait=False)

    async def serve(self) -> None:
        """Serve MCP over stdio until the client closes stdin."""
        async with stdio_server() as (read_stream, write_stream):
            await self.server.run(read_stream, write_stream, self.server.create_initialization_options())


def main() -> None:
    """Entry point for `server.py` (the launch command) and the browser-tabs-mcp console script."""
    ctx = make_context(server_version())
    # Frames never outlive the server
    atexit.register(ctx.recordings.discard_all, ctx.files)
    asyncio.run(App(ctx).serve())


if __name__ == "__main__":
    main()
