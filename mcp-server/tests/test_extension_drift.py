"""What the server mirrors from the extension (its JS read as text, never run) and from host.py still matches. Run: cd mcp-server && uv run python3 tests/test_extension_drift.py"""

import asyncio
import inspect
import os
import re
import sys
import tempfile

# Must be set before ipc/host import: they read it once
os.environ["TAB_MANAGER_DIR"] = tempfile.mkdtemp(prefix="tm-drift-")
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, os.path.join(ROOT, "native-host"))

import analysis  # noqa: E402
import host  # noqa: E402
import ipc  # noqa: E402
import tools  # noqa: E402
import tools.actions  # noqa: E402
import tools.debug  # noqa: E402
import tools.download  # noqa: E402
import tools.learning  # noqa: E402
import tools.page  # noqa: E402
import tools.script  # noqa: E402
import tools.tabs  # noqa: E402


def js(name: str) -> str:
    """Source of extension/src/<name>."""
    with open(os.path.join(ROOT, "extension", "src", name)) as f:
        return f.read()


def js_const(name: str, const: str) -> int:
    """The number a `const NAME = 1234;` line in extension/src/<name> sets."""
    m = re.search(rf"^(?:export )?const {const} = (\d+);", js(name), re.M)
    assert m, f"{const} not found in {name}"
    return int(m.group(1))


def js_num(name: str, pattern: str) -> int:
    """The number group of `pattern` (a regex with one (\\d+)) in extension/src/<name>."""
    m = re.search(pattern, js(name))
    assert m, f"{pattern!r} not found in {name}"
    return int(m.group(1))


def check_timeouts() -> None:
    assert js_const("tabs.js", "LOAD_WAIT_MS") == ipc.LOAD_WAIT_S * 1000
    assert js_const("util.js", "CDP_TIMEOUT_MS") == ipc.CDP_S * 1000
    assert js_const("capture.js", "OFFSCREEN_SHOT_TIMEOUT_MS") == ipc.OFFSCREEN_SHOT_S * 1000
    assert host.PENDING_TTL_S > ipc.MAX_TIMEOUT_S, (host.PENDING_TTL_S, ipc.MAX_TIMEOUT_S)
    # send_extension_command adds the load wait to in-page actions, and no call waits past MAX_TIMEOUT_S
    waits = []
    entry = {"browser": "edge", "profile": "p"}
    saved = ipc.match_profiles, ipc.send_to_entry
    ipc.match_profiles, ipc.send_to_entry = lambda p, active=None: [entry], lambda e, a, p, timeout=10: waits.append(timeout) or {"ok": True}
    for action, timeout in (("readPage", ipc.DEFAULT_TIMEOUT_S), ("getTabs", ipc.DEFAULT_TIMEOUT_S), ("runScript", 140)):
        ipc.send_extension_command(action, {}, timeout, profile="p")
    ipc.match_profiles, ipc.send_to_entry = saved
    assert waits == [ipc.DEFAULT_TIMEOUT_S + ipc.LOAD_WAIT_S, ipc.DEFAULT_TIMEOUT_S, ipc.MAX_TIMEOUT_S], waits
    # readPage's worst case in the extension: the load wait, then one in-page script
    assert waits[0] > ipc.LOAD_WAIT_S + ipc.CDP_S
    print("PASS timeout budget: load/CDP/offscreen waits match the extension; in-page calls get the load wait; host TTL > max wait")


def check_defaults() -> None:
    assert js_num("read.js", r"maxChars: p\.maxChars \|\| (\d+)") == tools.page.READ_PAGE_MAX_CHARS
    assert js_const("read.js", "PAGE_TEXT_MAX_CHARS") == tools.page.PAGE_TEXT_MAX_CHARS
    assert js_num("read.js", r"clampNumber\(p\.timeoutMs, 0, WAIT_MAX_MS, (\d+)\)") == tools.page.WAIT_TIMEOUT_MS
    assert js_const("read.js", "WAIT_MAX_MS") == tools.page.WAIT_MAX_MS
    assert js_const("script.js", "SCRIPT_TIMEOUT_MS") == tools.script.SCRIPT_TIMEOUT_MS
    assert js_const("script.js", "SCRIPT_TIMEOUT_MAX_MS") == tools.script.SCRIPT_TIMEOUT_MAX_MS
    assert js_const("script.js", "SCRIPT_TIMEOUT_MIN_MS") == tools.script.SCRIPT_TIMEOUT_MIN_MS
    assert js_const("debug.js", "DURATION_MAX_MS") == tools.debug.DURATION_MAX_MS
    assert js_num("main.js", r"getStaleTabs\(await getTabs\(\), p\.thresholdHours \|\| (\d+)\)") == tools.tabs.STALE_HOURS
    assert js_num("tracking.js", r"getStaleTabs\(tabs, thresholdHours = (\d+)\)") == tools.tabs.STALE_HOURS
    # A download crosses as base64 (4/3 of it) in one extension-to-host message, which the browser and host.py cap at 64 MiB:
    # both sides cap the file so that, with 64 KiB for the other fields, it still fits
    assert js_const("download.js", "DOWNLOAD_MAX_BYTES") == tools.download.DOWNLOAD_MAX_BYTES
    assert -(-tools.download.DOWNLOAD_MAX_BYTES // 3) * 4 + (64 << 10) <= host.MAX_FROM_EXTENSION_BYTES, tools.download.DOWNLOAD_MAX_BYTES
    # The popup's dispose classifier (preview.js, through shared.js) and the server's: same cold start, per-outcome minimum and threshold
    assert js_const("shared.js", "COLD_START_DECISIONS") == analysis.COLD_START_DECISIONS
    assert js_const("shared.js", "MIN_PER_OUTCOME") == analysis.MIN_PER_OUTCOME
    m = re.search(r"^export const DISPOSE_THRESHOLD = ([\d.]+);", js("shared.js"), re.M)
    assert m and float(m.group(1)) == analysis.DISPOSE_THRESHOLD, (m and m.group(1), analysis.DISPOSE_THRESHOLD)
    # Limits the Python side names (in tool texts, the settle-wait cap, the scroll default in captions)
    for js_file, const, value in (("debug.js", "DEBUG_BUFFER_CAP", tools.debug.DEBUG_BUFFER_CAP), ("debug.js", "BODY_CAP", tools.debug.BODY_CAP),
                                  ("script.js", "SCRIPT_RESULT_CAP", tools.script.SCRIPT_RESULT_CAP),
                                  ("tracking.js", "DECISION_LOG_CAP", tools.learning.DECISION_LOG_CAP),
                                  ("limits.js", "MAX_WAIT_MS", tools.actions.MAX_WAIT_MS), ("limits.js", "SCROLL_DELTA_Y", tools.actions.SCROLL_DELTA_Y),
                                  ("limits.js", "PAINT_MIN_MS", tools.actions.PAINT_RANGE_MS[0]), ("limits.js", "PAINT_MAX_MS", tools.actions.PAINT_RANGE_MS[1]),
                                  ("visible.js", "MAX_MS", tools.actions.VISIBLE_MAX_MS)):
        assert js_const(js_file, const) == value, (js_file, const, value)
    print("PASS defaults: read_page/page_text chars, wait_for and script timeouts, capture duration, stale hours, download size cap, "
          "buffer/body/result/decision-log caps, settle cap, scroll default, paint/visible ranges and the dispose classifier's "
          "cold start, per-outcome minimum and threshold match the extension")


# Pairs of URLs and whether the duplicate rule calls them the same page: the exact full URL, query and hash included
SAME_PAGE = [
    ("https://example.com/a", "https://example.com/a", True),
    ("https://example.com/a#x", "https://example.com/a#y", False),
    ("https://example.com/a?p=1", "https://example.com/a?p=2", False),
    ("https://console.cloud.google.com/logs?project=alpha", "https://console.cloud.google.com/logs?project=beta", False),
    ("https://example.com/a", "https://example.com/a/", False),
    ("https://example.com/a", "https://EXAMPLE.com/a", False),
    ("http://example.com/a", "https://example.com/a", False),
]


def sent(module, tool: str, args: dict) -> tuple[dict, float]:
    """(payload, IPC timeout s) of the extension call a tool (defined in `module`) makes for args; the stub extension answers {"ok": true}."""
    got = []
    # Every tool module calls through ipc's transport, looked up at call time (tools.results.ext_send)
    saved = ipc.send_extension_command
    ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: got.append((payload, timeout)) or {"ok": True}
    try:
        asyncio.run(tools.dispatch(tool, {"profile": "p", **args}))
    finally:
        ipc.send_extension_command = saved
    assert got, f"{tool} {args} sent nothing"
    return got[0]


def clamped(module, tool: str, args: dict, key: str = "timeoutMs") -> list:
    """payload[key] for no value, a tiny one and a huge one: the tool's default, min and max as it sends them."""
    name = {"timeoutMs": "timeout_ms", "maxChars": "max_chars"}[key]
    return [sent(module, tool, {**args, **extra})[0][key] for extra in ({}, {name: 1}, {name: 10**9})]


def description(tool: str, prop: str) -> str:
    """The schema description of one of a tool's arguments."""
    return tools.REGISTRY[tool].tool.input_schema["properties"][prop]["description"]


def check_clamps() -> None:
    """Defaults and ranges the server clamps to before sending, against the extension's own clamps of the same value."""
    # browser_action / browser_upload timeout_ms (limits.js actionTimeout; actions.test.mjs checks it clamps to these)
    act = [js_const("limits.js", name) for name in ("ACTION_TIMEOUT_MS", "ACTION_TIMEOUT_MIN_MS", "ACTION_TIMEOUT_MAX_MS")]
    assert [tools.OBSERVE_TIMEOUT_MS, *tools.OBSERVE_TIMEOUT_RANGE_MS] == act, (tools.OBSERVE_TIMEOUT_MS, tools.OBSERVE_TIMEOUT_RANGE_MS, act)
    assert clamped(tools.actions, "browser_action", {"tab_id": 1, "action": "scroll"}) == act
    # The settle wait: the IPC budget grows by at most the extension's MAX_WAIT_MS
    base = sent(tools.actions, "browser_action", {"tab_id": 1, "action": "scroll", "wait": 0})[1]
    capped = sent(tools.actions, "browser_action", {"tab_id": 1, "action": "scroll", "wait": 10**9})[1]
    assert round((capped - base) * 1000) == js_const("limits.js", "MAX_WAIT_MS"), (base, capped)
    # open_tabs (tabs.js) and browser_tab (handles.js) load waits
    lo = js_num("tabs.js", r"clampNumber\(timeoutMs, (\d+), OPEN_TIMEOUT_MAX_MS, OPEN_TIMEOUT_MS\)")
    assert clamped(tools.tabs, "browser_open_tabs", {"urls": ["https://example.com/"]}) == [
        js_const("tabs.js", "OPEN_TIMEOUT_MS"), lo, js_const("tabs.js", "OPEN_TIMEOUT_MAX_MS")]
    lo = js_num("handles.js", r"clampNumber\(p\.timeoutMs, (\d+), OPEN_TIMEOUT_MAX_MS, OPEN_TIMEOUT_MS\)")
    assert clamped(tools.tabs, "browser_tab", {"name": "drift"}) == [js_const("handles.js", "OPEN_TIMEOUT_MS"), lo, js_const("handles.js", "OPEN_TIMEOUT_MAX_MS")]
    # browser_download's fetch limit (download.js)
    out = os.path.join(tempfile.mkdtemp(prefix="tm-drift-"), "f.bin")
    lo = js_num("download.js", r"clampNumber\(p\.timeoutMs, (\d+), DOWNLOAD_TIMEOUT_MAX_MS, DOWNLOAD_TIMEOUT_MS\)")
    assert clamped(tools.download, "browser_download", {"tab_id": 1, "url": "https://example.com/f", "out_path": out}) == [
        js_const("download.js", "DOWNLOAD_TIMEOUT_MS"), lo, js_const("download.js", "DOWNLOAD_TIMEOUT_MAX_MS")]
    # get_page_text: chars per call and the in-page script's time limit (read.js)
    m = re.search(r"clampNumber\(p\.maxChars, (\d+), (\d+), PAGE_TEXT_MAX_CHARS\)", js("read.js"))
    assert m, "read.js maxChars clamp not found"
    assert clamped(tools.page, "browser_get_page_text", {"tab_id": 1}, "maxChars") == [js_const("read.js", "PAGE_TEXT_MAX_CHARS"), int(m[1]), int(m[2])]
    m = re.search(r"clampNumber\(p\.timeoutMs, (\d+), (\d+), PAGE_TEXT_TIMEOUT_MS\)", js("read.js"))
    assert m, "read.js page text timeout clamp not found"
    assert clamped(tools.page, "browser_get_page_text", {"tab_id": 1}) == [js_const("read.js", "PAGE_TEXT_TIMEOUT_MS"), int(m[1]), int(m[2])]
    # Defaults and ranges only the extension applies (limits.js; actions.test.mjs checks the code uses them), as the tool's
    # argument descriptions state them
    paint = [js_const("limits.js", f"PAINT_{k}_MS") for k in ("MIN", "MAX")]
    want = f"paint {paint[0]}-{paint[1]}; visible up to {js_const('visible.js', 'MAX_MS')}, 0 = off"
    assert description("browser_action", "ms") == want, (description("browser_action", "ms"), want)
    settle = js_const("limits.js", "SETTLE_MS")
    want = f"Settle ms after the action ({settle})"
    assert description("browser_action", "wait") == want, (description("browser_action", "wait"), want)
    scroll = js_const("limits.js", "SCROLL_DELTA_Y")
    want = f"scroll px, default {scroll}"
    assert description("browser_action", "deltaY") == want, (description("browser_action", "deltaY"), want)
    print("PASS clamps: action/open/handle/download/page-text timeouts, page-text chars and the settle-wait cap match the extension's; "
          "paint/visible ms, settle and scroll defaults as documented")


def check_duplicate_rule() -> None:
    # The extension's rule, as text: shared.js keys a tab by its URL unchanged. If that line changes, the table above
    # (and analysis.duplicate_key) must change with it
    m = re.search(r"^export const duplicateKey = (\w+) => (.+);$", js("shared.js"), re.M)
    assert m and m.group(1) == m.group(2), f"shared.js duplicateKey is no longer the identity: {m and m.group(0)}"
    for a, b, same in SAME_PAGE:
        assert (analysis.duplicate_key(a) == analysis.duplicate_key(b)) is same, (a, b, same)
        tabs = [{"id": 1, "url": a, "groupId": -1}, {"id": 2, "url": b, "groupId": -1}]
        assert analysis.find_duplicates(tabs) == ([2] if same else []), (a, b)
        assert [t["id"] for t in analysis.categorize_tabs(tabs, check_prs=False)["duplicates"]] == ([2] if same else []), (a, b)
    # New-tab pages: every one of them goes (the popup's findDuplicates does the same)
    assert analysis.find_duplicates([{"id": 3, "url": "edge://newtab/"}, {"id": 4, "url": "about:blank"}]) == [3, 4]
    print(f"PASS duplicate rule: shared.js duplicateKey is the identity, and the server's rule agrees on {len(SAME_PAGE)} URL pairs")


def check_action_contract() -> None:
    """ipc's action sets come from extension/contract.json, the file the extension's generated contract.js renders."""
    actions = ipc.ACTION_CONTRACT
    assert len(actions) > 25 and "ping" in actions, sorted(actions)
    for name, t in actions.items():
        # registry.test checks main.js handles exactly these, with these traits; gen-contract.mjs checks the same shape
        assert sorted(t) == ["inPage", "keys", "readOnly"], (name, t)
        assert t["inPage"] in (True, False, "payload") and isinstance(t["readOnly"], bool), (name, t)
        assert isinstance(t["keys"], list) and all(isinstance(k, str) for k in t["keys"]) and len(set(t["keys"])) == len(t["keys"]), (name, t)
    assert ipc.READ_ONLY_ACTIONS == {a for a, t in actions.items() if t["readOnly"]}
    assert ipc.IN_PAGE_ACTIONS == {a for a, t in actions.items() if t["inPage"] is not False}
    # Anchors: what a wrong load of the file (or a flipped trait) would break first
    assert {"getTabs", "readPage", "screenshot"} <= ipc.READ_ONLY_ACTIONS and not {"action", "runScript", "closeTabs"} & ipc.READ_ONLY_ACTIONS
    assert {"action", "runScript", "screenshot", "waitFor"} <= ipc.IN_PAGE_ACTIONS and not {"getTabs", "openTabs"} & ipc.IN_PAGE_ACTIONS
    # Found beside ipc.py first (an installed wheel ships it there, pyproject.toml force-includes it), else in the checkout
    assert ipc.CONTRACT_FILE == os.path.join(ROOT, "extension", "contract.json"), ipc.CONTRACT_FILE
    with tempfile.TemporaryDirectory() as d:
        here = os.path.join(d, "site-packages")
        os.mkdir(here)
        assert ipc.contract_path(here) == os.path.join(d, "extension", "contract.json")
        open(os.path.join(here, "contract.json"), "w").close()
        assert ipc.contract_path(here) == os.path.join(here, "contract.json")
    with open(os.path.join(ROOT, "mcp-server", "pyproject.toml")) as f:
        assert '\n[tool.hatch.build.targets.wheel.force-include]\n"../extension/contract.json" = "contract.json"\n' in f.read()
    print(f"PASS action contract: {len(actions)} actions in extension/contract.json with inPage/readOnly/keys; "
          f"{len(ipc.READ_ONLY_ACTIONS)} read-only, {len(ipc.IN_PAGE_ACTIONS)} in-page; looked up beside ipc.py, then in the checkout")


def check_runtime_dir() -> None:
    """The host and the server compute the same private dir, from one duplicated helper."""
    for fn in ("runtime_dir", "private_dir"):
        assert inspect.getsource(getattr(host, fn)) == inspect.getsource(getattr(ipc, fn)), f"{fn} differs between host.py and ipc.py"
    env, platform = dict(os.environ), sys.platform
    home = os.path.expanduser("~")
    try:
        os.environ.pop("XDG_RUNTIME_DIR", None)
        assert host.runtime_dir() == ipc.runtime_dir() == os.environ["TAB_MANAGER_DIR"]
        del os.environ["TAB_MANAGER_DIR"]
        cases = [("darwin", None, os.path.join(home, "Library", "Application Support", "tab-manager")),
                 ("linux", "/run/user/1000", "/run/user/1000/tab-manager"),
                 ("linux", None, os.path.join(home, ".local", "state", "tab-manager"))]
        for plat, xdg, want in cases:
            sys.platform = plat
            if xdg:
                os.environ["XDG_RUNTIME_DIR"] = xdg
            else:
                os.environ.pop("XDG_RUNTIME_DIR", None)
            assert host.runtime_dir() == ipc.runtime_dir() == want, (plat, xdg, host.runtime_dir(), ipc.runtime_dir())
    finally:
        sys.platform = platform
        os.environ.clear()
        os.environ.update(env)
    print("PASS runtime dir: host.py and ipc.py share one helper (TAB_MANAGER_DIR, macOS Application Support, XDG, ~/.local/state)")


if __name__ == "__main__":
    check_runtime_dir()
    check_action_contract()
    check_timeouts()
    check_defaults()
    check_clamps()
    check_duplicate_rule()
