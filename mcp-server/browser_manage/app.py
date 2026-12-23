"""The MCP server: tools/list and tools/call over stdio, each call's handler on a bounded pool of threads."""

import asyncio
import atexit
import dataclasses
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from importlib import metadata
from typing import Any

from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import CallToolResult, ListToolsResult, Tool

from browser_manage.analysis.prs import PrStatus
from browser_manage.core.clock import SYSTEM
from browser_manage.core.results import Args, Content, Failed, fail
from browser_manage.files.routing import RoutingError, RoutingFile, config_dir
from browser_manage.files.store import RunDirFiles
from browser_manage.tools import catalog, pipeline
from browser_manage.tools.context import ToolContext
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
# What the server tells a client on connecting, only when there is a routing.toml
ROUTING_INSTRUCTIONS = """The user's routing.toml says which browser profile opens which site.
- The user named a profile: pass it as `profile`.
- Otherwise call browser_open_tabs without `profile`: the rules pick the profile for each URL.
  browser_route_urls shows the choice without opening anything."""
# The user's guidance goes to every client on every connect: past this it is cut
GUIDANCE_MAX = 2000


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
    return ToolContext(ext, SYSTEM, files, PrStatus(clock=SYSTEM), routing=RoutingFile(config_dir()))


def instructions(routing_file: RoutingFile) -> str | None:
    """The server's instructions: None without a routing.toml, else how routing works and the user's guidance."""
    try:
        routing = routing_file.load()
    except RoutingError:
        # There is a file, but it can't be used now: browser_open_tabs says why until it is fixed
        return ROUTING_INSTRUCTIONS
    if routing is None:
        return None
    guidance = (routing.guidance or "").strip()
    if not guidance:
        return ROUTING_INSTRUCTIONS
    if len(guidance) > GUIDANCE_MAX:
        guidance = f"{guidance[:GUIDANCE_MAX]}... (cut at {GUIDANCE_MAX} characters)"
    return f"{ROUTING_INSTRUCTIONS}\n\nThe user's own guidance, from that file:\n{guidance}"


class App:
    """Tool calls for one MCP client: checked on the event loop, run on a bounded thread pool (AP1, AP2)."""

    def __init__(self, ctx: ToolContext, workers: int = TOOL_WORKERS, queue: int = TOOL_QUEUE) -> None:
        """Serve the registry's tools with ctx; at most workers running and queue waiting."""
        self.ctx = ctx
        self.capacity = workers + queue
        self._pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="tool")
        self._slots = threading.BoundedSemaphore(self.capacity)
        # The cancel flags of the calls taken and not yet ended (close() sets them all)
        self._running: set[threading.Event] = set()
        self._lock = threading.Lock()
        self.server = Server(SERVER_NAME, instructions=instructions(ctx.routing),
                             on_list_tools=self.on_list_tools, on_call_tool=self.on_call_tool)

    @staticmethod
    def list_tools() -> list[Tool]:
        """Every listed tool, in registration order (hidden ones stay callable)."""
        return [entry.tool for entry in catalog.REGISTRY.values() if not entry.hidden]

    async def run(self, call: pipeline.Checked) -> Content:
        """Run a checked call's handler on a pool thread; refused (retryable) when the pool and its queue are full."""
        # Handlers block on extension IPC (minutes on a hung extension): each call gets a pool thread, so other calls
        # and tools/list are still served meanwhile. A cancelled call stops waiting and sets its cancel flag: a handler
        # stops between its extension calls (a batch after its current step), one call already sent runs to its end
        if not self._slots.acquire(blocking=False):
            return fail(f"Error: {self.capacity} tool calls are already running or waiting (likely stuck on an "
                        "unresponsive browser); retry in a minute", {"retryable": True})
        ctx = dataclasses.replace(self.ctx, cancelled=threading.Event())
        with self._lock:
            self._running.add(ctx.cancelled)

        def ended(_: Future[Content] | None = None) -> None:
            """Give the slot back (a call cancelled before its thread started ends here too, so none leaks)."""
            self._slots.release()
            with self._lock:
                self._running.discard(ctx.cancelled)
        try:
            future = self._pool.submit(pipeline.run_checked, call, ctx)
        except BaseException:
            # Not taken (the pool shut down by close()): no future will end it, so its slot goes back here
            ended()
            raise
        future.add_done_callback(ended)
        try:
            return await asyncio.wrap_future(future)
        except asyncio.CancelledError:
            ctx.cancelled.set()
            raise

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
        """End the session: running calls told to stop (their cancel flags), queued ones dropped, the pool let go."""
        with self._lock:
            for cancelled in self._running:
                cancelled.set()
        # Interpreter exit still joins the running threads (concurrent.futures does): each ends after the extension
        # call it is in, never cut in the middle of a file write
        self._pool.shutdown(wait=False, cancel_futures=True)

    async def serve(self) -> None:
        """Serve MCP over stdio until the client closes stdin, then close()."""
        try:
            async with stdio_server() as (read_stream, write_stream):
                await self.server.run(read_stream, write_stream, self.server.create_initialization_options())
        finally:
            self.close()


def main() -> None:
    """Entry point for `server.py` (the launch command) and the browser-tabs-mcp console script."""
    ctx = make_context(server_version())
    # Frames never outlive the server
    atexit.register(ctx.recordings.discard_all, ctx.files)
    asyncio.run(App(ctx).serve())


if __name__ == "__main__":
    main()
