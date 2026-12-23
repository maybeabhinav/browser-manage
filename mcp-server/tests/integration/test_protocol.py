"""server.py over stdio with raw JSON-RPC, as mcp-call speaks it; never touches live hosts. Run: cd mcp-server && uv run python3 tests/integration/test_protocol.py"""

import atexit
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER_DIR = os.path.dirname(os.path.dirname(HERE))


LISTED = {"browser_get_tabs_ext", "browser_open_tabs", "browser_close_by_ids", "browser_create_group", "browser_close_group", "browser_tab",
          "browser_search_all_tabs", "browser_list_profiles", "browser_route_urls", "browser_tab_report", "browser_reload_extension",
          "browser_action", "browser_run_script", "browser_get_page_text", "browser_read_page", "browser_find", "browser_wait_for",
          "browser_screenshot", "browser_upload", "browser_download", "browser_set_viewport", "browser_sheets_write",
          "browser_debug", "browser_read_console", "browser_read_network"}
HIDDEN = ["browser_smart_cleanup", "browser_get_stale_tabs", "browser_get_tab_activity", "browser_get_memory", "browser_get_predictions",
          "browser_get_decision_log", "browser_get_domain_stats", "browser_record_cleanup", "browser_close_duplicates", "browser_script_info",
          "browser_batch", "browser_record"]


class Rpc:
    """Line-delimited JSON-RPC to a server.py subprocess."""

    def __init__(self, argv=None, base=None):
        # Empty registry dir: tools that need an extension fail fast instead of finding a live profile
        # and an empty config dir: the developer's own routing.toml never counts here
        base = base or tempfile.mkdtemp(prefix="tm-proto-")
        env = {**os.environ, "TAB_MANAGER_DIR": base, "BROWSER_MANAGE_CONFIG_DIR": os.path.join(base, "config")}
        self.proc = subprocess.Popen(argv or [sys.executable, os.path.join(SERVER_DIR, "server.py")], cwd=SERVER_DIR, env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.n = 0

    def send(self, method, params=None, notify=False):
        msg = {"jsonrpc": "2.0", "method": method, **({"params": params} if params is not None else {})}
        if not notify:
            self.n += 1
            msg["id"] = self.n
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        if notify:
            return None
        while True:
            reply = json.loads(self.proc.stdout.readline())
            if reply.get("id") == self.n:
                return reply

    def call(self, name, arguments):
        return self.send("tools/call", {"name": name, "arguments": arguments})["result"]


def fake_host(path, requests):
    """A native host socket that records each request and answers it like the extension would."""
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(path)
    srv.listen(8)

    def serve():
        while True:
            conn = srv.accept()[0]
            with conn:
                buf = b""
                while b"\n" not in buf:
                    buf += conn.recv(1 << 16)
                req = json.loads(buf.split(b"\n")[0])
                requests.append(req)
                result = {"action": {"ok": True, "url": "https://x.test/"}, "resolveTab": {"tabId": 42, "how": "bound"},
                          # Half an emoji, as the extension's cut at a fixed UTF-16 length leaves it: in a value and in an error
                          "runScript": {"result": "cut \ud83d", "type": "string"}, "getPageText": {"error": 'a dialog ("cut \ud83d")'}}.get(
                    req["action"], {"error": f"unexpected {req['action']}"})
                conn.sendall(json.dumps({"id": req["id"], "result": result}).encode() + b"\n")
    threading.Thread(target=serve, daemon=True).start()


def check_lone_surrogate(rpc):
    """[R2] an answer holding a lone UTF-16 surrogate reaches the client with U+FFFD, and the next call is still answered."""
    # An unanswered call would block the read forever: the server is killed instead, and the read ends
    watchdog = threading.Timer(30, rpc.proc.kill)
    watchdog.start()
    try:
        r = rpc.call("browser_run_script", {"tab_id": 7, "code": "1", "raw": True, "profile": "fake"})
        assert not r.get("isError") and r["content"][0]["text"] == "cut \ufffd", r
        r = rpc.call("browser_get_page_text", {"tab_id": 7, "profile": "fake"})
        assert r.get("isError") and 'a dialog ("cut \ufffd")' in r["content"][0]["text"], r
        r = rpc.call("browser_action", {"tab_id": 7, "action": "scroll", "profile": "fake"})
        assert not r.get("isError"), r
    finally:
        watchdog.cancel()
    print("PASS [R2] a lone surrogate in a value or an error is U+FFFD on the wire; the next call is answered")


def main():
    # The fake host's socket lives here: a short dir under /tmp, since a long TMPDIR passes AF_UNIX's 104-byte limit
    base = tempfile.mkdtemp(prefix="p", dir="/tmp")
    atexit.register(shutil.rmtree, base, True)
    requests = []
    fake_host(os.path.join(base, "f.sock"), requests)
    # One profile whose host is gone: calls to it fail with a structured, retryable error; one fake host that records requests
    with open(os.path.join(base, "tab-manager-registry.json"), "w") as f:
        json.dump({"edge-gone": {"browser": "edge", "profile": "gone", "sock": os.path.join(base, "gone.sock"), "last_seen": time.time()},
                   "edge-fake": {"browser": "edge", "profile": "fake", "sock": os.path.join(base, "f.sock"), "last_seen": time.time()}}, f)
    rpc = Rpc(base=base)
    init = rpc.send("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}})
    assert init["result"]["protocolVersion"] == "2025-11-25", init
    assert init["result"]["serverInfo"]["name"] == "browser-tabs", init
    assert "instructions" not in init["result"], "no routing.toml: a client is told nothing new"
    rpc.send("notifications/initialized", notify=True)
    print("PASS initialize negotiates 2025-11-25 (mcp-call's version)")

    tools = rpc.send("tools/list")["result"]["tools"]
    assert {t["name"] for t in tools} == LISTED and len(tools) == 25, sorted({t["name"] for t in tools} ^ LISTED)
    assert all("inputSchema" in t for t in tools), "wire format must stay camelCase"
    size = len(json.dumps(tools, separators=(",", ":")))
    action = next(t for t in tools if t["name"] == "browser_action")
    assert size <= 18400 and len(action["description"]) <= 1500, (size, len(action["description"]))
    print(f"PASS tools/list: the 25 listed tools, camelCase inputSchema on the wire, {size} chars in all (<= 18.4k), browser_action's description {len(action['description'])} (<= 1.5k)")
    # Hidden tools: not listed, still callable (a call reaches the handler; it isn't an unknown tool)
    for name in HIDDEN:
        r = rpc.call(name, {"profile": "gone", **({"tab_id": 1, "action": "status"} if name == "browser_record" else {})})
        assert "unknown tool" not in r["content"][0]["text"] and "unknown argument" not in r["content"][0]["text"], (name, r)
    print(f"PASS the {len(HIDDEN)} hidden tools are still callable")

    r = rpc.call("browser_list_profiles", {})
    assert not r.get("isError") and r["content"][0]["type"] == "text", r
    r = rpc.call("browser_read_page", {"tab_id": 1, "filter": "everything"})
    assert r.get("isError") and r["content"][0]["text"].startswith("Input validation error"), r
    r = rpc.call("browser_nope", {})
    assert r.get("isError") and r["content"][0]["text"].startswith("Error: unknown tool browser_nope. (mcp-call browser-manage --tools lists all"), r
    r = rpc.call("browser_get_tabs_ext", {"profile": "gone"})
    assert r.get("isError") and r["content"][0]["text"].startswith("Error: native host for profile edge-gone isn't running"), r
    assert json.loads(r["content"][1]["text"]) == {"retryable": True}, r
    r = rpc.call("browser_screenshot", {"tab_id": 1, "profile": "nope"})
    assert r.get("isError") and r["content"][0]["text"].startswith("Screenshot error: Profile 'nope' not found"), r
    print("PASS tools/call: result content; isError for a failed call (flags kept), schema validation and an unknown tool")

    # Argument hygiene over the wire: mcp-call turned --text=5551234 into a number and --tab_id=7 may come as "7"
    r = rpc.call("browser_action", {"tab_id": "7", "action": "type", "text": 5551234, "profile": "fake", "screenshot": "false"})
    assert not r.get("isError"), r
    assert requests[-1]["action"] == "action" and requests[-1]["payload"]["text"] == "5551234" and requests[-1]["payload"]["tabId"] == 7, requests[-1]
    r = rpc.call("browser_action", {"tab_id": "stmt", "action": "scroll", "profile": "fake"})
    assert not r.get("isError") and [q["action"] for q in requests[-2:]] == ["resolveTab", "action"], requests[-2:]
    assert requests[-2]["payload"] == {"name": "stmt"} and requests[-1]["payload"]["tabId"] == 42, requests[-2:]
    r = rpc.call("browser_run_script", {"tab_id": 7, "script": "1", "profile": "fake"})
    assert r.get("isError") and r["content"][0]["text"].startswith("Error: unknown argument 'script' for browser_run_script. Did you mean 'code'?"), r
    r = rpc.call("browser_list_tabs", {"profile": "fake"})
    assert r.get("isError") and "Did you mean browser_get_tabs_ext?" in r["content"][0]["text"], r
    r = rpc.call("browser_read_page", {"tab_id": "", "profile": "fake"})
    assert r.get("isError") and r["content"][0]["text"] == "Error: tab_id is empty (did a shell variable expand to nothing?)", r
    print("PASS coercion reaches the extension (5551234 -> '5551234', '7' -> 7), a handle name resolves to its tab id; unknown argument, guessed tool name, empty tab_id are errors")

    check_lone_surrogate(rpc)

    rpc.proc.stdin.close()
    assert rpc.proc.wait(timeout=10) == 0, rpc.proc.returncode
    print("PASS clean exit on stdin EOF")

    # pyproject's browser-tabs-mcp console script must start the same server (it used to return an unawaited coroutine)
    script = os.path.join(os.path.dirname(sys.executable), "browser-tabs-mcp")
    if not os.path.exists(script):
        print("SKIP browser-tabs-mcp console script: not installed in this environment")
        return
    rpc = Rpc([script])
    init = rpc.send("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}})
    assert init["result"]["serverInfo"]["name"] == "browser-tabs", init
    rpc.proc.stdin.close()
    assert rpc.proc.wait(timeout=10) == 0, rpc.proc.returncode
    print("PASS browser-tabs-mcp console script serves MCP and exits cleanly")


if __name__ == "__main__":
    main()
