"""app.py: tools/list as its golden pins it, isError from Failed, and the bounded pool (AP1, AP2). Run: cd mcp-server && uv run python3 tests/component/test_app.py"""

# The pool is driven with calls that block inside FakeExtension until a threading.Event is set: no sleep, no wall clock
# (waits on events have ceilings far past the failure mode). tools_list.golden.json is every registered tool as
# tools/list shows it (names in order, hidden flags, input schemas, descriptions), written by scripts/gen/docs.py from
# the registry and checked like README's tables (CT5): a change to a tool's surface is a reviewed diff of it. It started
# as BASE's (v3.5.0) listing; the changes since: the owner-approved removal promise, v4.0 now v5.0, and browser_route_urls.
import asyncio
import json
import os
import threading
import types
from typing import Any

import kit

from browser_manage import app  # noqa: E402
from browser_manage.core.clock import SYSTEM  # noqa: E402
from browser_manage.transport.client import ExtensionClient  # noqa: E402

GOLDEN_LIST = os.path.join(kit.HERE, "tools_list.golden.json")
TAB = {"id": 5, "windowId": 1, "title": "Docs", "url": "https://docs.example.com/a", "groupId": -1}
SLOTS = app.TOOL_WORKERS + app.TOOL_QUEUE
REFUSAL = [f"Error: {SLOTS} tool calls are already running or waiting (likely stuck on an unresponsive browser); retry in a minute",
           json.dumps({"retryable": True})]


def served(ext: Any) -> Any:
    """An app serving tools over this FakeExtension (and a FakeClock), as app.main wires the real client."""
    return app.App(kit.make_ctx(ext))


async def call(server: Any, name: str, args: dict[str, Any]) -> tuple[list[Any], bool]:
    """One MCP tools/call through the app: (content as golden content, isError)."""
    result = await server.on_call_tool(None, types.SimpleNamespace(name=name, arguments=args))
    return kit.golden.content_json(result.content), bool(result.is_error)


def listed(server: Any) -> list[Any]:
    """What MCP tools/list answers."""
    return list(asyncio.run(server.on_list_tools(None, None)).tools)


class Blocker:
    """FakeExtension answer that blocks each call until released; counts the calls that got in and out."""

    def __init__(self) -> None:
        """Closed gate, nobody in."""
        self.gate = threading.Event()
        self.lock = threading.Lock()
        self.inside = self.left = 0
        self.all_in = threading.Event()
        self.drained = threading.Event()

    def __call__(self, _: dict[str, Any]) -> Any:
        """Wait at the gate (a ceiling, never reached when the test works), then answer."""
        with self.lock:
            self.inside += 1
            if self.inside >= app.TOOL_WORKERS:
                self.all_in.set()
        try:
            assert self.gate.wait(120), "the gate was never opened"
            return [TAB]
        finally:
            with self.lock:
                self.left += 1
                if self.left == self.inside:
                    self.drained.set()


def check_tools_list() -> None:
    """[CT5] tools/list is tools_list.golden.json's 25 listed tools, in its order with its schemas and texts; its 12 hidden ones are left out but callable."""
    with open(GOLDEN_LIST, encoding="utf-8") as f:
        golden = json.load(f)
    tools = listed(served(kit.fake()))
    want = [b for b in golden if not b["hidden"]]
    assert [t.name for t in tools] == [b["name"] for b in want], [t.name for t in tools]
    for t, b in zip(tools, want, strict=True):
        assert t.input_schema == b["input_schema"], (t.name, t.input_schema, b["input_schema"])
        assert t.description == b["description"], (t.name, t.description)
    hidden = [b["name"] for b in golden if b["hidden"]]
    assert len(tools) == 25 and len(hidden) == 12 and set(kit.REGISTRY) == {b["name"] for b in golden}
    for name in hidden:
        content, failed = asyncio.run(call(served(kit.fake(("getTabs", [TAB]))), name, {"profile": "work"}))
        assert not content[0].startswith("Error: unknown tool"), (name, content)
    content, failed = asyncio.run(call(served(kit.fake(("getTabs", [TAB]))), "browser_close_duplicates", {"profile": "work"}))
    assert not failed, content
    print("PASS [CT5] tools/list: the golden's 25 tools, order, schemas and texts; its 12 hidden ones are not listed and stay callable")


def check_is_error_from_failed() -> None:
    """[AP] isError is set exactly when the tool's content is Failed (an extension error keeps its flags in the content)."""
    server = served(kit.fake(("getTabs", [TAB], {"error": "boom", "retryable": True})))
    ok, failed = asyncio.run(call(server, "browser_get_tabs_ext", {"profile": "work"}))
    assert not failed and json.loads(ok[0])[0]["tab_id"] == 5, ok
    bad, failed = asyncio.run(call(server, "browser_get_tabs_ext", {"profile": "work"}))
    assert failed and bad == ["Error: boom", '{"retryable": true}'], bad
    unknown, failed = asyncio.run(call(server, "browser_nope", {}))
    assert failed and unknown[0].startswith("Error: unknown tool browser_nope."), unknown
    print("PASS [AP] isError exactly for Failed content: extension errors (flags kept) and unknown tools")


async def refused_now(server: Any) -> tuple[list[Any], bool] | None:
    """One more call's result when it came back at once (a refusal does), None when it was taken (it would block)."""
    task = asyncio.create_task(call(server, "browser_get_tabs_ext", {"profile": "work"}))
    for _ in range(3):
        await asyncio.sleep(0)
    if task.done():
        return task.result()
    task.cancel()
    return None


async def fill(server: Any, n: int) -> list[asyncio.Task[Any]]:
    """n calls started, each holding a slot once it has run to its first await."""
    tasks = [asyncio.create_task(call(server, "browser_get_tabs_ext", {"profile": "work"})) for _ in range(n)]
    for _ in range(3):
        await asyncio.sleep(0)
    return tasks


async def over_capacity(blocker: Blocker) -> None:
    """Fill every slot, then one more is refused at once; all finish once released."""
    server = served(kit.fake(("getTabs", blocker)))
    tasks = await fill(server, SLOTS)
    try:
        assert await asyncio.to_thread(blocker.all_in.wait, 120), "the workers never started"
        extra = await refused_now(server)
        assert extra == (REFUSAL, True), extra
    finally:
        # A failed check must not leave the pool's threads waiting at the gate
        blocker.gate.set()
    done = await asyncio.gather(*tasks)
    assert all(not failed for _, failed in done), done[:2]
    assert (await call(server, "browser_get_tabs_ext", {"profile": "work"}))[1] is False


def check_over_capacity() -> None:
    """[AP1] past TOOL_WORKERS running + TOOL_QUEUE waiting, a call is refused at once with BASE's retryable text; the rest complete."""
    asyncio.run(over_capacity(Blocker()))
    print(f"PASS [AP1] {app.TOOL_WORKERS} running + {app.TOOL_QUEUE} waiting: the next call is refused at once (retryable), the others complete")


async def cancelled_slot(blocker: Blocker) -> None:
    """A cancelled waiting call gives its slot back at once; once a cancelled running one ends, the whole capacity is back."""
    server = served(kit.fake(("getTabs", blocker)))
    tasks = await fill(server, SLOTS)
    assert await asyncio.to_thread(blocker.all_in.wait, 120), "the workers never started"
    # The last one waits in the queue (TOOL_WORKERS are inside the blocker): cancelling it frees its slot now
    tasks[-1].cancel()
    # And one already running: its slot comes back when its thread ends
    tasks[0].cancel()
    for _ in range(3):
        await asyncio.sleep(0)
    again = asyncio.create_task(call(server, "browser_get_tabs_ext", {"profile": "work"}))
    for _ in range(3):
        await asyncio.sleep(0)
    assert not again.done(), f"refused although a cancelled waiting call had freed its slot: {again.result()}"
    # The cancelled running call still holds its thread, so its slot too: the pool is full again
    assert await refused_now(server) == (REFUSAL, True), "a cancelled call still running gave its slot back early"
    blocker.gate.set()
    rest = await asyncio.gather(*tasks[1:-1], again)
    assert all(not failed for _, failed in rest) and tasks[0].cancelled() and tasks[-1].cancelled(), rest[:2]
    # Every call that got in has ended (the cancelled running one too): all SLOTS slots are free again, none leaked
    assert await asyncio.to_thread(blocker.drained.wait, 120), "a released call never ended"
    # Same server, same pool: the blocker closed again for a second fill
    blocker.gate.clear()
    blocker.all_in.clear()
    with blocker.lock:
        blocker.inside = blocker.left = 0
    tasks = await fill(server, SLOTS)
    assert all(not t.done() for t in tasks), [t.result() for t in tasks if t.done()][:1]
    assert await refused_now(server) == (REFUSAL, True), "more calls taken than the pool's capacity"
    blocker.gate.set()
    await asyncio.gather(*tasks)


def check_cancel_returns_slot() -> None:
    """[AP2] a cancelled call returns its slot (at once when it was waiting, when its thread ends when it ran): no slot leaks."""
    blocker = Blocker()
    try:
        asyncio.run(cancelled_slot(blocker))
    finally:
        # A failed check must not leave the pool's threads waiting at the gate
        blocker.gate.set()
    print("PASS [AP2] cancelled calls give their slots back (a waiting one at once, a running one when its thread ends); capacity restored")


def check_closed_pool_keeps_slots() -> None:
    """[R7-PY-E2] a call the closed pool can't take fails with its error and gives its slot back: the calls after it get the same error, never the capacity refusal."""
    server = app.App(kit.make_ctx(kit.fake(("getTabs", [TAB]))), workers=1, queue=0)
    server.close()
    for _ in range(3):
        content, failed = asyncio.run(call(server, "browser_get_tabs_ext", {"profile": "work"}))
        assert failed and content == ["Error: RuntimeError: cannot schedule new futures after shutdown"], content
    print("PASS [R7-PY-E2] after close(), each call fails with the pool's own error and returns its slot (no capacity refusal later)")


def check_real_wiring() -> None:
    """[AP] [D11] app's own context: the real ExtensionClient on this run dir with the server's version (the skew hint on), the system clock."""
    ctx = app.make_context("9.9.9")
    assert isinstance(ctx.ext, ExtensionClient) and ctx.ext.server_version == "9.9.9", vars(ctx.ext)
    assert ctx.ext.run_dir == kit.RUN and ctx.files.run_dir == kit.RUN and ctx.clock is SYSTEM, (ctx.ext.run_dir, ctx.files.run_dir)
    print("PASS [AP] [D11] make_context wires ExtensionClient (server version set: D11's hint), the run dir and the system clock")


def main() -> None:
    """Run every check."""
    kit.checks(check_tools_list, check_is_error_from_failed, check_over_capacity, check_cancel_returns_slot, check_closed_pool_keeps_slots, check_real_wiring)


if __name__ == "__main__":
    main()
