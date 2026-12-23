"""transport/ (profiles, sock, client) on a FakeClock and a fake AF_UNIX world (TR1, TR2, TR4-TR7), BASE's after-timeout goldens. Run: cd mcp-server && uv run python3 tests/unit/test_transport.py"""

# No real socket and no wall clock: ExtensionClient gets the FakeClock and fake_net's socket factory (architecture.md §2.3), the
# registry is a real file in a private run dir (TAB_MANAGER_DIR, set before the transport imports), and the socket paths
# it names are real socket inodes there (the client owner-checks them before connecting, TR7).
import atexit
import contextlib
import copy
import enum
import errno
import inspect
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import traceback
import typing
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
TESTS = os.path.dirname(HERE)
SERVER = os.path.dirname(TESTS)
RUN = tempfile.mkdtemp(prefix="t")
os.chmod(RUN, 0o700)
atexit.register(shutil.rmtree, RUN, True)
os.environ["TAB_MANAGER_DIR"] = RUN
sys.path.insert(0, SERVER)
sys.path.insert(0, TESTS)
sys.path.insert(0, os.path.join(TESTS, "golden"))
sys.path.insert(0, HERE)

import fakes  # noqa: E402
import golden  # noqa: E402
from fake_net import CLOSE, HANG, RESET, FakeNet, chunks, endless, raw, reply  # noqa: E402

from browser_manage.core import profiles as core_profiles  # noqa: E402
from browser_manage.core.reply import ExtFailure, Ok, from_wire  # noqa: E402
from browser_manage.shared import contract as C  # noqa: E402
from browser_manage.transport import budget, client, profiles  # noqa: E402

# The run dir layout is part of the external contract (unchanged): the registry's name in it
REGISTRY = os.path.join(RUN, "tab-manager-registry.json")
NAMES = os.path.join(RUN, "tab-manager-names.json")
NOW = fakes.CLOCK_TIME
TABS = [{"id": 5, "windowId": 1, "title": "Docs", "url": "https://docs.example.com/a", "groupId": -1}]


def dead_pid() -> int:
    """A pid no process has now (a child that already exited and was reaped)."""
    p = subprocess.Popen([sys.executable, "-c", ""])
    p.wait()
    return p.pid


DEAD = dead_pid()


def sock_file(path: str) -> str:
    """A real socket inode at path (bound by its relative name, so a long run dir can't pass AF_UNIX's limit)."""
    if not os.path.exists(path):
        cwd = os.getcwd()
        os.chdir(os.path.dirname(path))
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.bind(os.path.basename(path))
        finally:
            os.chdir(cwd)
    return path


def entry(profile: str, name: str | None = None, browser: str = "edge", pid: int | None = None, last_seen: float = NOW,
          sock: Any = True, **extra: Any) -> dict[str, Any]:
    """A registry entry as the host writes it; sock=True: a real socket inode in the run dir."""
    path = sock_file(os.path.join(RUN, f"{browser}-{profile}.sock")) if sock is True else sock
    e = {"browser": browser, "profile": profile, "name": name, "sock": path, "pid": os.getpid() if pid is None else pid,
         "last_seen": last_seen}
    if sock is None:
        e.pop("sock")
    e.update(extra)
    return e


def key(e: dict[str, Any]) -> str:
    """Registry key of an entry."""
    return f"{e['browser']}-{e['profile']}"


def label(e: dict[str, Any]) -> str:
    """BASE's profile label: 'work (edge-a1)', else the key."""
    return f"{e['name']} ({key(e)})" if e.get("name") else key(e)


def write_registry(content: Any) -> None:
    """The registry file: entries (a list, keyed by browser-profile), any other JSON value as is, or raw bytes."""
    if isinstance(content, list) and all(isinstance(e, dict) for e in content):
        content = {key(e): e for e in content}
    data = content if isinstance(content, bytes) else json.dumps(content).encode()
    with open(REGISTRY, "wb") as f:
        f.write(data)
    os.chmod(REGISTRY, 0o600)


def make_client(clock: fakes.FakeClock, net: FakeNet, server_version: str | None = None) -> Any:
    """An ExtensionClient on this clock and fake socket factory (the parameter names the spec leaves open are matched here)."""
    params = inspect.signature(client.ExtensionClient).parameters
    kw: dict[str, Any] = {"server_version": server_version} if server_version else {}
    for name in params:
        if name in ("clock",):
            kw[name] = clock
        elif name in ("connect", "socket_factory", "sock_factory", "connector", "factory"):
            kw[name] = net.socket
        elif name in ("run_dir", "base_dir", "runtime_dir"):
            kw[name] = RUN
        elif name in ("registry", "registry_file", "registry_path"):
            kw[name] = REGISTRY
    assert "clock" in kw and any(v == net.socket for v in kw.values()), \
        f"ExtensionClient{inspect.signature(client.ExtensionClient)} must take the clock and the socket factory (architecture.md §2.3)"
    return client.ExtensionClient(**kw)


def world(entries: Any, clock: fakes.FakeClock | None = None, server_version: str | None = None) -> tuple[fakes.FakeClock, FakeNet, Any]:
    """A registry, a FakeClock at its start, a fake network without hosts yet, and a client on both."""
    write_registry(entries)
    clock = clock or fakes.FakeClock()
    net = FakeNet(clock)
    return clock, net, make_client(clock, net, server_version)


def call(c: Any, action: str, payload: dict[str, Any] | None = None, profile: str | None = "work", extra_s: float = 0) -> Any:
    """ExtensionClient.call; any exception fails the test (TR4: it never raises for OS/socket errors)."""
    try:
        return c.call(action, {} if payload is None else payload, profile=profile, extra_s=extra_s)
    except AssertionError:
        raise
    except Exception as e:
        raise AssertionError(f"ExtensionClient.call raised {type(e).__name__}: {e}") from e


def failure(message: str, **fields: Any) -> ExtFailure:
    """The ExtFailure BASE's dict {error, **fields} becomes."""
    return ExtFailure(message, fields)


def same(got: Any, want: Any) -> None:
    """Equal replies, a failure's fields in the same order."""
    assert got == want, f"\n got: {got!r}\nwant: {want!r}"
    if isinstance(want, ExtFailure):
        assert list(got.fields) == list(want.fields), (list(got.fields), list(want.fields))


def host_down(e: dict[str, Any]) -> ExtFailure:
    """BASE's text for a profile whose host isn't listening."""
    return failure(f"native host for profile {label(e)} isn't running (browser closed or extension reloading); retry in a few seconds",
                   retryable=True)


def alive(action: str, wait_s: float, safe: bool) -> ExtFailure:
    """BASE's text for a timeout while the extension still answers a ping."""
    advice = "retrying is safe" if safe else "check the page before retrying: the action may still have run"
    return failure(f"{action} got no answer within {wait_s:.0f}s, but the extension is alive (it answered a ping): the tab is busy "
                   f"or the command is stuck on it; {advice}", extension_alive=True, retryable=safe)


def unresponsive(age: float, pid: int, back_after: float | None, safe: bool) -> ExtFailure:
    """BASE's text for a timeout on an extension that didn't answer a ping (back_after: when it answered again, or None)."""
    state = f"it answered again after {back_after:.0f}s" if back_after is not None else f"still silent after {C.RECOVER_WAIT_S}s"
    back = back_after is not None
    advice = ("retry now" if back else "it usually recovers within a minute; retry in ~30s") if safe else \
        "the command may still run once it recovers (it stays queued), so check the page before retrying"
    return failure(f"extension unresponsive (last pong {age:.0f}s ago, host pid {pid}): {state}; {advice}", extension_alive=back,
                   retryable=safe)


class Foreign:
    """A stat result whose owner is another user (everything else as the real one)."""

    def __init__(self, st: os.stat_result) -> None:
        """Wrap st."""
        self._st = st

    def __getattr__(self, name: str) -> Any:
        """st_uid of another user; the rest as is."""
        return self._st.st_uid + 1 if name == "st_uid" else getattr(self._st, name)

    def __getitem__(self, i: int) -> Any:
        """Indexing like a stat_result (index 4 is st_uid)."""
        return self._st.st_uid + 1 if i == 4 else self._st[i]


@contextlib.contextmanager
def foreign(path: str) -> Any:
    """os.stat/lstat/fstat report path's inode as another user's while inside (an owner check needs no root to test)."""
    st0 = os.stat(path)
    ident = (st0.st_dev, st0.st_ino)
    saved = os.stat, os.lstat, os.fstat

    def wrap(fn: Any) -> Any:
        def patched(*args: Any, **kwargs: Any) -> Any:
            st = fn(*args, **kwargs)
            return Foreign(st) if (st.st_dev, st.st_ino) == ident else st
        return patched
    os.stat, os.lstat, os.fstat = (wrap(f) for f in saved)  # type: ignore[assignment]
    try:
        yield
    finally:
        os.stat, os.lstat, os.fstat = saved  # type: ignore[assignment]


# ---------------------------------------------------------------- TR1: profiles from the registry

def check_no_profile() -> None:
    """[TR1] no default profile: a call without one is refused at once, listing the live profiles by label."""
    a, b = entry("a1", "work"), entry("b2", browser="chrome")
    clock, net, c = world([a, b])
    for none in (None, ""):
        same(call(c, "getTabs", profile=none), failure(f"no profile given: pass profile (--profile=...), one of {[label(a), label(b)]}"))
    # Blank is not empty: BASE looks it up, and nothing matches it
    same(call(c, "getTabs", profile="  "), failure(f"Profile '  ' not found. Active: {[label(a), label(b)]}"))
    assert net.exchanges == [] and clock.sleeps == [], net.exchanges
    print("PASS [TR1] no profile given: refused at once with every live profile's label, nothing sent")


def check_ambiguous_and_not_found() -> None:
    """[TR1] a name matching several profiles is refused (never a guess); an unknown one lists the live ones (BASE texts)."""
    a, b, gone = entry("a1", "work"), entry("b2", "home"), entry("c3", "old", pid=DEAD, last_seen=NOW - C.STALE_ENTRY_S - 1)
    clock, net, c = world([a, b, gone])
    same(call(c, "getTabs", profile="edge"), failure(f"Profile 'edge' matches several: {[label(a), label(b)]}; pass a full key or popup name"))
    same(call(c, "getTabs", profile="nope"), failure(f"Profile 'nope' not found. Active: {[label(a), label(b)]}"))
    # A stale entry whose host is gone is not a profile: its name isn't found, and nothing pings it
    same(call(c, "getTabs", profile="old"), failure(f"Profile 'old' not found. Active: {[label(a), label(b)]}"))
    assert net.exchanges == [], [(x.path, x.action) for x in net.exchanges]
    print("PASS [TR1] several matches refused, unknown profile lists the live ones; a dead host's stale entry is neither, nothing sent")


def check_match_order() -> None:
    """[TR1] a profile is found by popup name first, then exact key, then a part of the key (case-insensitive)."""
    a = entry("a1", "work")
    b = entry("work9", None, browser="chrome")
    d = entry("d4", "dev")
    clock, net, c = world([a, b, d])
    for want, asked in ((a, "work"), (a, " WORK "), (b, "chrome-work9"), (b, "CHROME"), (d, "dev"), (d, "edge-d4"), (d, "d4")):
        net.hosts.clear()
        net.host(want["sock"], {"getTabs": [{"via": key(want)}]})
        same(call(c, "getTabs", profile=asked), Ok({"via": key(want)}))
    assert {x.path for x in net.exchanges} == {a["sock"], b["sock"], d["sock"]}
    assert profiles.label(a) == "work (edge-a1)" and profiles.label(b) == "chrome-work9", (profiles.label(a), profiles.label(b))
    print("PASS [TR1] popup name, then exact key, then key part; labels 'name (key)' or the key")


def check_exact_key_beats_containing() -> None:
    """[TR1] [R6-P4] an exact key beats a key that contains it: edge-a names edge-a, not edge-ab too (the server's and the tools' match)."""
    a, ab = entry("a", None), entry("ab", None)
    clock, net, c = world([a, ab])
    for want, asked in ((a, "edge-a"), (a, " EDGE-A "), (ab, "edge-ab")):
        net.hosts.clear()
        net.host(want["sock"], {"getTabs": [{"via": key(want)}]})
        same(call(c, "getTabs", profile=asked), Ok({"via": key(want)}))
    same(call(c, "getTabs", profile="edge"), failure(f"Profile 'edge' matches several: {[label(a), label(ab)]}; pass a full key or popup name"))
    # The tools resolve a profile argument with the same function (core/profiles.py: record keys, search_all_tabs)
    assert core_profiles.match("edge-a", [ab, a]) == [a] and core_profiles.match("dge-a", [ab, a]) == [ab, a]
    print("PASS [TR1] [R6-P4] an exact key wins over a longer key holding it (edge-a vs edge-ab); a part of both stays ambiguous")


def remembered(*entries: dict[str, Any] | bytes) -> None:
    """The names file: these profiles, connected or not (bytes: the file as is)."""
    known = [{k: v for k, v in e.items() if k not in ("sock", "pid")} for e in entries if isinstance(e, dict)]
    data = next((e for e in entries if isinstance(e, bytes)), json.dumps({key(e): e for e in known}).encode())
    with open(NAMES, "wb") as f:
        f.write(data)


def reaches(c: Any, net: FakeNet, asked: str, want: dict[str, Any]) -> None:
    """A call naming `asked` goes to want's host, and named() says so too."""
    net.hosts.clear()
    net.host(want["sock"], {"getTabs": [{"via": key(want)}]})
    same(call(c, "getTabs", profile=asked), Ok({"via": key(want)}))
    assert [key(e) for e in c.named(asked)] == [key(want)], (asked, c.named(asked))


def refused(c: Any, asked: str, text: str) -> None:
    """A call naming `asked` is refused with this text."""
    same(call(c, "getTabs", profile=asked), failure(text))


def check_browser_names() -> None:
    """[NM1] a profile without a popup name goes by its browser's name: whole, any case, or browser/name; two of them are refused."""
    work, home = entry("a1", None, browser_name="Work"), entry("b2", "home", browser_name="Personal")
    cafe, bad = entry("c3", None, browser="chrome", browser_name="cafe"), entry("0badcafe", None, browser="brave", browser_name="A/B")
    clock, net, c = world([work, home, cafe, bad])
    for asked, want in (("work", work), (" Work ", work), ("edge/work", work), ("edge/home", home), ("cafe", cafe), ("badc", bad),
                        ("a/b", bad), ("brave/A/B", bad)):
        reaches(c, net, asked, want)
    active = "['Work (edge-a1)', 'home (edge-b2)', 'cafe (chrome-c3)', 'A/B (brave-0badcafe)']"
    refused(c, "Personal", f"Profile 'Personal' not found. Active: {active}")
    refused(c, "chrome/work", f"Profile 'chrome/work' not found. Active: {active}")
    refused(c, "edge/", f"Profile 'edge/' not found. Active: {active}")
    twin = entry("d4", None, browser="chrome", browser_name="Work")
    clock, net, c = world([work, twin])
    refused(c, "work", "Profile 'work' matches several: ['Work (edge-a1)', 'Work (chrome-d4)']; pass a full key or popup name")
    assert len(c.named("work")) == 2
    reaches(c, net, "chrome/work", twin)
    reaches(c, net, "edge-a1", work)
    popup = entry("e5", "work", browser="chrome")
    clock, net, c = world([work, popup])
    reaches(c, net, "Work", popup)
    print("PASS [NM1] the browser's name finds a profile without a popup name; browser/name tells twins apart; a popup name wins")


def check_folder_is_no_name() -> None:
    """[NM1] a folder name never names a profile: with 'Profile 1' the work profile's folder and another's name, it is only ever the other."""
    work = entry("a1", "work", browser_name="Emergent", folder="/udd/Profile 1", directory="Profile 1")
    other = entry("b2", None, browser_name="Profile 1", folder="/udd/Profile 2")
    for known in ((), (work, other)):
        remembered(*known)
        clock, net, c = world([work, other])
        reaches(c, net, "Profile 1", other)
        clock, net, c = world([other])
        reaches(c, net, "Profile 1", other)
        clock, net, c = world([work])
        refused(c, "Profile 1", "Profile 'Profile 1' not found. Active: ['work (edge-a1)']")
        assert c.named("Profile 1") == [] and net.exchanges == []
    os.unlink(NAMES)
    print("PASS [NM1] 'Profile 1' is the profile called that, never the one in that folder, whichever is online")


def check_offline_names() -> None:
    """[NM1] who is online never decides whom a name means: the offline winner is 'not found', never the runner-up."""
    edge, chrome = entry("a1", "work"), entry("b2", None, browser="chrome", browser_name="Work")
    remembered(edge, chrome)
    clock, net, c = world([edge, chrome])
    reaches(c, net, "work", edge)
    clock, net, c = world([chrome])
    refused(c, "work", "Profile 'work' not found. Active: ['Work (chrome-b2)']")
    reaches(c, net, "chrome/work", chrome)
    one, two = entry("a1", None, browser_name="Personal"), entry("b2", None, browser="chrome", browser_name="Personal")
    remembered(one, two)
    for online in ([one, two], [one], [two]):
        clock, net, c = world(online)
        got = call(c, "getTabs", profile="personal")
        assert isinstance(got, ExtFailure) and got.message.startswith("Profile 'personal' matches several: ") and \
            "Personal (edge-a1)" in got.message and "Personal (chrome-b2)" in got.message and net.exchanges == [], got
    # The winner's stale entry (its host died) is as offline as none
    remembered(edge, chrome)
    clock, net, c = world([dict(edge, pid=DEAD, last_seen=NOW - C.STALE_ENTRY_S - 1), chrome])
    refused(c, "work", "Profile 'work' not found. Active: ['Work (chrome-b2)']")
    # A rename frees the name: the registry's entry is newer than the names file's
    clock, net, c = world([dict(edge, name="job"), chrome])
    reaches(c, net, "work", chrome)
    remembered(dict(edge, name="job"), chrome)
    clock, net, c = world([chrome])
    reaches(c, net, "work", chrome)
    for damaged in (b"", b"{", b"[1]", b'{"edge-a1": 5, "x": {"name": "work"}}', b"[" * 200_000):
        remembered(damaged)
        clock, net, c = world([chrome])
        reaches(c, net, "work", chrome)
    os.unlink(NAMES)
    print("PASS [NM1] an offline profile keeps its name (popup's or browser's) until it is renamed; a damaged names file: only the online ones")


def check_wrong_typed_entries() -> None:
    """[TR1] entries of the wrong shape or types are skipped like stale ones, never used or crashed on (r5)."""
    good = entry("ok1", "work")
    bad = [
        "corrupt", 5, None, ["edge", "x"],
        entry("b1", "b1", last_seen="yesterday"), entry("b2", "b2", last_seen=None), entry("b3", "b3", pid="12"),
        entry("b4", "b4", sock=5), entry("b5", 7), entry("b6", "b6", browser=None),
    ]
    reg = {f"k{i}": e for i, e in enumerate(bad)}
    reg[key(good)] = good
    clock, net, c = world(reg)
    net.host(good["sock"], {"getTabs": [TABS]})
    same(call(c, "getTabs", profile="work"), Ok(TABS))
    listed = c.profiles()
    assert [key(p) for p in listed] == [key(good)], listed
    for name in ("b1", "b2", "b3", "b4", "b6"):
        got = call(c, "getTabs", profile=name)
        assert isinstance(got, ExtFailure) and got.message == f"Profile '{name}' not found. Active: {[label(good)]}", (name, got)
    assert net.actions() == ["getTabs"], net.actions()
    print("PASS [TR1] wrong-typed registry entries (last_seen, pid, sock, name, browser, non-dicts) skipped, the good one used")


def check_huge_entry_numbers() -> None:
    """[TR1] [R8-P5] an entry whose last_seen or pid is too big for the OS or a float is skipped or not running; the others still work."""
    good = entry("a1", "work")
    clock, net, c = world({"bad1": entry("b1", "b1", last_seen=10**400), "bad2": entry("b2", "b2", pid=10**30, last_seen=1), key(good): good})
    net.host(good["sock"], {"getTabs": [TABS]})
    same(call(c, "getTabs", profile="work"), Ok(TABS))
    for name in ("b1", "b2"):
        same(call(c, "getTabs", profile=name), failure(f"Profile '{name}' not found. Active: {[label(good)]}"))
    print("PASS [TR1] [R8-P5] a last_seen of 10**400 or a pid of 10**30 costs only its own entry, no OverflowError")


def check_corrupt_registry() -> None:
    """[TR1] a registry that is missing, not JSON or not an object means no profiles, not an exception."""
    for content in (b"{not json", b"[1, 2]", b"null", b"\"x\"", None):
        if content is None:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(REGISTRY)
            clock = fakes.FakeClock()
            net = FakeNet(clock)
            c = make_client(clock, net)
        else:
            clock, net, c = world(content)
        assert c.profiles() == [], (content, c.profiles())
        same(call(c, "getTabs", profile="work"), failure("Profile 'work' not found. Active: []"))
        assert net.exchanges == []
    print("PASS [TR1] missing, non-JSON or non-object registry: no profiles, 'not found' with none active")


def check_deep_registry() -> None:
    """[TR1] [R6-PY-E4] a registry nested past json's recursion limit means no profiles, not a RecursionError on every call."""
    deep = b'{"edge-a1": ' + b"[" * 100_000 + b"]" * 100_000 + b"}"
    try:
        json.loads(deep)
    except RecursionError:
        pass
    else:
        print(f"PASS [TR1] [R6-PY-E4] Python {sys.version.split()[0]} decodes a 100000-deep registry: nothing to recover from")
        return
    clock, net, c = world(deep)
    assert c.profiles() == [], c.profiles()
    same(call(c, "getTabs", profile="work"), failure("Profile 'work' not found. Active: []"))
    assert net.exchanges == []
    print("PASS [TR1] [R6-PY-E4] a 100000-deep registry: no profiles, 'not found' with none active, no RecursionError")


def check_stale_entries() -> None:
    """[TR1] a stale entry counts only while its host still runs and answers a ping now (after a sleep); else it is skipped."""
    old = NOW - C.STALE_ENTRY_S - 1
    woke = entry("w1", "woke", last_seen=old)                 # host running (this process), answers the ping
    silent = entry("s1", "silent", last_seen=old)             # host running, ping times out
    gone = entry("g1", "gone", last_seen=old, pid=DEAD)        # host process gone: no ping
    other = entry("o1", "other", last_seen=old, pid=1)         # another user's process (pid 1): not ours, no ping
    fresh = entry("f1", "fresh", last_seen=NOW - C.STALE_ENTRY_S + 1)
    clock, net, c = world([woke, silent, gone, other, fresh])
    net.host(woke["sock"], {"ping": ["pong"], "getTabs": [TABS]})
    net.host(silent["sock"], {"ping": [HANG]})
    net.host(gone["sock"], {"ping": ["pong"]})
    net.host(other["sock"], {"ping": ["pong"]})
    net.host(fresh["sock"], {"getTabs": [TABS]})
    listed = [key(p) for p in c.profiles()]
    assert listed == [key(woke), key(fresh)], listed
    assert not net.to(gone["sock"]) and not net.to(other["sock"]) and not net.to(fresh["sock"]), [(x.path, x.action) for x in net.exchanges]
    assert net.actions(woke["sock"]) == ["ping"] and net.actions(silent["sock"]) == ["ping"]
    ping = net.to(silent["sock"])[0]
    assert ping.outcome != "open" and abs(ping.elapsed - C.PING_TIMEOUT_S) < 1e-6, (ping.outcome, ping.elapsed)
    print("PASS [TR1] stale entries: kept only when the host runs and answers a ping (PING_TIMEOUT_S); dead or foreign pids never pinged")


def check_stale_ping_only_requested() -> None:
    """[TR1] after a sleep, a call pings only the requested profile's stale entry, once, then sends to it."""
    old = NOW - C.STALE_ENTRY_S - 1
    work, home, fresh = entry("a1", "work", last_seen=old), entry("b2", "home", last_seen=old), entry("c3", "other")
    clock, net, c = world([work, home, fresh])
    net.host(work["sock"], [("ping", "pong"), ("getTabs", TABS)])
    net.host(home["sock"], {"ping": ["pong"]})
    net.host(fresh["sock"], {"ping": ["pong"]})
    same(call(c, "getTabs", profile="work"), Ok(TABS))
    assert [(x.path, x.action) for x in net.exchanges] == [(work["sock"], "ping"), (work["sock"], "getTabs")], \
        [(x.path, x.action) for x in net.exchanges]
    print("PASS [TR1] after a sleep: only the named profile's stale entry is pinged (once), the others untouched")


def check_registry_read_once() -> None:
    """[TR1] the registry is read once per call: an entry rewritten during the stale ping doesn't change where the call goes."""
    old = NOW - C.STALE_ENTRY_S - 1
    work, home = entry("a1", "work", last_seen=old), entry("b2", "home")
    clock, net, c = world([work, home])
    h = net.host(work["sock"], {"ping": ["pong"], "getTabs": [TABS]})
    # A host restart racing the call: the entry the call already chose disappears from the file meanwhile
    h.on_request = lambda req: write_registry([home]) if req.get("action") == "ping" else None
    same(call(c, "getTabs", profile="work"), Ok(TABS))
    assert net.actions(work["sock"]) == ["ping", "getTabs"], net.actions()
    print("PASS [TR1] the registry is read once per call (a rewrite during its stale ping changes nothing)")


def check_registry_owner() -> None:
    """[TR1] a registry file another user owns is ignored: it could point the client at their socket."""
    work = entry("a1", "work")
    clock, net, c = world([work])
    net.host(work["sock"], {"getTabs": [TABS]})
    with foreign(REGISTRY):
        assert c.profiles() == [], c.profiles()
        same(call(c, "getTabs", profile="work"), failure("Profile 'work' not found. Active: []"))
    assert net.exchanges == []
    same(call(c, "getTabs", profile="work"), Ok(TABS))
    print("PASS [TR1] another user's registry is ignored (no profiles); ours is read")


# ---------------------------------------------------------------- TR6, TR7: refused before connecting

def check_socket_owner() -> None:
    """[TR7] a registry entry naming another user's socket is refused before connecting (requests carry page scripts)."""
    work = entry("a1", "work")
    clock, net, c = world([work])
    net.host(work["sock"], {"getTabs": [TABS]})
    with foreign(work["sock"]):
        same(call(c, "getTabs"), failure(f"refusing to connect to {work['sock']}: it belongs to another user", retryable=False))
    assert net.exchanges == [] and net.sockets == 0, (net.exchanges, net.sockets)
    print("PASS [TR7] another user's socket: refused with BASE's text, no connection made")


def check_socket_folder() -> None:
    """[TR7] [R6-PY-S2] a socket whose folder others may change, or that isn't this user's own real directory, is refused before connecting."""
    def folder(mode: int) -> str:
        """A new folder in the run dir with this mode."""
        d = tempfile.mkdtemp(prefix="f", dir=RUN)
        os.chmod(d, mode)
        return d
    real = folder(0o700)
    link = os.path.join(RUN, "lnk")
    os.symlink(real, link)
    cases = [(folder(0o770), "its folder can be changed by other users"), (folder(0o702), "its folder can be changed by other users"),
             (link, "its folder is not a directory owned by this user"), (real, "its folder is not a directory owned by this user")]
    for i, (d, why) in enumerate(cases):
        sock = sock_file(os.path.join(d, f"edge-f{i}.sock")) if d != link else os.path.join(link, f"edge-f{i}.sock")
        if d == link:
            sock_file(os.path.join(real, f"edge-f{i}.sock"))
        work = entry(f"f{i}", "work", sock=sock)
        clock, net, c = world([work])
        net.host(sock, {"getTabs": [TABS]})
        with foreign(real) if i == 3 else contextlib.nullcontext():
            same(call(c, "getTabs"), failure(f"refusing to connect to {sock}: {why}", retryable=False))
        assert net.exchanges == [] and net.sockets == 0, (d, net.exchanges, net.sockets)
    # The same socket in its own 0700 folder of this user is used
    work = entry("f3", "work", sock=os.path.join(real, "edge-f3.sock"))
    clock, net, c = world([work])
    net.host(work["sock"], {"getTabs": [TABS]})
    same(call(c, "getTabs"), Ok(TABS))
    print("PASS [TR7] [R6-PY-S2] a socket in a group/other-writable, symlinked or foreign folder is refused (no connection); in a 0700 one of ours it's used")


def check_timed_out_sentinel() -> None:
    """[R6-PY-T3] send_to's no-answer value is a one-member Enum named in its return type, not an untyped object()."""
    hints = typing.get_type_hints(client.ExtensionClient.send_to)
    assert isinstance(client.TIMED_OUT, enum.Enum) and list(type(client.TIMED_OUT)) == [client.TIMED_OUT], client.TIMED_OUT
    assert typing.Literal[client.TIMED_OUT] in typing.get_args(hints["return"]), hints["return"]
    print("PASS [R6-PY-T3] TIMED_OUT is a one-member Enum, and send_to's return type names Literal[TIMED_OUT]")


def check_request_too_large() -> None:
    """[TR6] a request whose line passes 1 MiB is refused before connecting (the browser would drop the port); one under it goes."""
    work = entry("a1", "work")
    clock, net, c = world([work])
    net.host(work["sock"], {"runScript": [{"ok": True}]})
    big = call(c, "runScript", {"tabId": 1, "code": "x" * C.MAX_TO_EXTENSION_BYTES})
    same(big, failure("request too large (1024 KB): native messaging carries at most 1MB per message to the extension (send less "
                      "code or smaller files)", retryable=False))
    assert net.exchanges == [] and net.sockets == 0 and clock.monotonic() == fakes.CLOCK_MONOTONIC, (net.exchanges, clock.monotonic())
    huge = call(c, "runScript", {"tabId": 1, "code": "y" * (3 * C.MAX_TO_EXTENSION_BYTES)})
    assert isinstance(huge, ExtFailure) and huge.message.startswith("request too large (3072 KB): "), huge
    near = call(c, "runScript", {"tabId": 1, "code": "z" * (C.MAX_TO_EXTENSION_BYTES - 1024)})
    same(near, Ok({"ok": True}))
    assert len(net.exchanges) == 1 and len(net.exchanges[0].line) + 1 <= C.MAX_TO_EXTENSION_BYTES, len(net.exchanges[0].line)
    print("PASS [TR6] a request line over 1 MiB is refused before any socket (BASE text, retryable false); 1 KiB under goes through")


# ---------------------------------------------------------------- TR2: one deadline per call, reply still arriving

def one_call(answer: Any, action: str = "getTabs", payload: dict[str, Any] | None = None, slow: Any = None) -> tuple[Any, Any, Any]:
    """One call whose first answer is `answer` and whose pings answer pong: (result, first exchange, clock)."""
    work = entry("a1", "work")
    clock, net, c = world([work])
    net.host(work["sock"], {action: [answer], "ping": ["pong"]}, slow=slow)
    got = call(c, action, payload)
    return got, net.exchanges[0], clock


def check_one_deadline() -> None:
    """[TR2] one deadline per call: connect and send time count against the budget (not a fresh timeout per step)."""
    wait = budget.budget_s("getTabs", {})
    got, first, clock = one_call(reply(TABS, at=wait - 4), slow=[(4.0, 3.0)])
    same(got, alive("getTabs", wait, True))
    assert first.outcome != "open" and abs(first.elapsed - wait) < 1e-6, (first.outcome, first.elapsed, wait)
    got, first, clock = one_call(reply(TABS, at=wait - 8), slow=[(4.0, 3.0)])
    same(got, Ok(TABS))
    print(f"PASS [TR2] connect + send + wait share one {wait:.0f}s deadline (a reply past it times out at exactly the budget)")


def check_reply_still_arriving() -> None:
    """[TR2] once bytes flow, each gap may last REPLY_IDLE_S past the deadline; a longer gap, or the total cap, ends the call."""
    wait = budget.budget_s("getTabs", {})
    gap = C.REPLY_IDLE_S - 1
    big = [dict(TABS[0], id=i) for i in range(40)]
    got, first, clock = one_call(reply(big, at=wait - 1, pieces=6, gap=gap))
    same(got, Ok(big))
    assert abs(first.elapsed - (wait - 1 + 5 * gap)) < 1e-6, first.elapsed
    # A gap longer than REPLY_IDLE_S after the deadline: given up REPLY_IDLE_S after the last byte
    got, first, clock = one_call(reply(big, at=wait - 1, pieces=2, gap=C.REPLY_IDLE_S + 1))
    same(got, alive("getTabs", wait, True))
    assert first.outcome != "open" and abs(first.elapsed - (wait - 1 + C.REPLY_IDLE_S)) < 1e-6, (first.outcome, first.elapsed)
    # Bytes that never stop: the call ends at the deadline plus REPLY_TRANSFER_S, however steadily they come
    got, first, clock = one_call(endless(at=wait - 1, gap=1.0))
    same(got, alive("getTabs", wait, True))
    assert first.outcome != "open" and abs(first.elapsed - (wait + C.REPLY_TRANSFER_S)) < 1e-6, (first.outcome, first.elapsed)
    print(f"PASS [TR2] a reply still arriving: gaps under REPLY_IDLE_S keep it going past the deadline, a longer gap ends it "
          f"{C.REPLY_IDLE_S}s after the last byte, and the whole transfer stops at deadline + REPLY_TRANSFER_S")


def check_newline_in_chunks() -> None:
    """[TR2] the reply ends at its first newline, wherever the chunk boundaries fall; bytes after it are ignored."""
    line = json.dumps({"id": "x", "result": TABS}).encode()
    for data in (line + b"\n", line + b"\n{junk after", b"  " + line + b"  \n"):
        got, first, clock = one_call(raw(data))
        same(got, Ok(TABS))
    # The newline alone in the last chunk, after the deadline (bytes flowing)
    wait = budget.budget_s("getTabs", {})
    got, first, clock = one_call(chunks((wait - 1, line), (wait + 2, b"\n")))
    same(got, Ok(TABS))
    assert abs(first.elapsed - (wait + 2)) < 1e-6, first.elapsed
    print("PASS [TR2] the reply ends at the first newline: split anywhere, trailing bytes ignored, a lone late newline chunk found")


# ---------------------------------------------------------------- TR4: OS and socket errors come back as failures

def check_os_errors() -> None:
    """[TR4] OS/socket errors never raise: each becomes BASE's failure with its retryable flag (reads retryable, actions not)."""
    work = entry("a1", "work")
    safe, unsafe = ("getTabs", {}), ("closeTabs", {"tabIds": [1]})
    reset = ConnectionResetError(errno.ECONNRESET, "Connection reset by peer")
    pipe = BrokenPipeError(errno.EPIPE, "Broken pipe")
    long_name = OSError(errno.ENAMETOOLONG, "File name too long")
    denied = PermissionError(errno.EACCES, "Permission denied")

    def gone(what: str, is_safe: bool) -> ExtFailure:
        advice = "retry in a few seconds" if is_safe else "check the page before retrying: the action may have run"
        return failure(f"{what} (it restarts on an extension reload); {advice}", retryable=is_safe)
    cases: list[tuple[str, Any, Any, ExtFailure]] = [
        ("no socket file", None, safe, host_down(work)),
        ("connection refused", {"refuse": True}, safe, host_down(work)),
        ("reset, read", {"script": RESET}, safe, gone(f"native host socket error: {reset}", True)),
        ("reset, action", {"script": RESET}, unsafe, gone(f"native host socket error: {reset}", False)),
        ("closed before answering, read", {"script": CLOSE}, safe, gone("native host closed the connection before answering", True)),
        ("closed before answering, action", {"script": CLOSE}, unsafe, gone("native host closed the connection before answering", False)),
        ("broken pipe on send, action", {"send_error": pipe}, unsafe, gone(f"native host socket error: {pipe}", False)),
        ("path too long", {"connect_error": long_name}, safe, failure(f"native host socket error: {long_name}", retryable=False)),
        ("permission denied", {"connect_error": denied}, unsafe, failure(f"native host socket error: {denied}", retryable=False)),
    ]
    for what, host, (action, payload), want in cases:
        clock, net, c = world([work])
        if host is not None:
            script = host.pop("script", "ok")
            net.host(work["sock"], {action: [script]}, **host)
        else:
            net.hosts.clear()
        if what == "no socket file":
            os.unlink(work["sock"])
        got = call(c, action, payload)
        same(got, want)
        # A transport failure is reported at once: no ping, no recovery wait
        assert net.actions().count("ping") == 0 and clock.sleeps == [], (what, net.actions(), clock.sleeps)
        if what == "no socket file":
            sock_file(work["sock"])
    # The socket can't even be made (out of file descriptors)
    clock, net, c = world([work])
    net.factory_error = OSError(errno.EMFILE, "Too many open files")
    same(call(c, "getTabs"), failure(f"native host socket error: {net.factory_error}", retryable=False))
    # An entry from before sockets (no sock): the host isn't running
    old = entry("o1", "old", sock=None, cmd_file="/x-cmd.json", result_file="/x-result.json")
    clock, net, c = world([old])
    same(call(c, "getTabs", profile="old"), host_down(old))
    print("PASS [TR4] missing/refused socket, reset, early close, broken pipe, other OSErrors, no fds, no sock: BASE failures, never raised")


def check_bad_replies() -> None:
    """[TR4] a reply line that isn't JSON or isn't an object is a failure naming it; a dict with `error` keeps its fields in order."""
    for data, want in ((b"{oops\n", None), (b"[1, 2]\n", "native host sent a bad reply: [1, 2]"), (b"7\n", "native host sent a bad reply: 7")):
        got, first, clock = one_call(raw(data))
        assert isinstance(got, ExtFailure) and got.message.startswith("native host sent a bad reply: ") and not got.fields, got
        if want:
            same(got, failure(want))
    for value in ("pong", None, 0, [], {"ok": True}, {"result": {"error": "nested"}}):
        got, first, clock = one_call(value)
        same(got, Ok(value))
    ext = {"error": "No tab with id: 5", "gone": True, "url": "https://x/", "retryable": False}
    got, first, clock = one_call(ext, action="readPage", payload={"tabId": 5})
    same(got, from_wire(ext))
    print("PASS [TR4] bad reply lines are failures naming them; values pass as Ok; an extension error keeps its fields in order")


def check_deep_reply() -> None:
    """[TR4] [R8-P6] a reply nested past json's recursion limit is a bad-reply failure, not a RecursionError."""
    deep = b'{"id": 1, "result": ' + b"[" * 100_000 + b"]" * 100_000 + b"}"
    try:
        json.loads(deep)
    except RecursionError:
        pass
    else:
        print(f"PASS [TR4] [R8-P6] Python {sys.version.split()[0]} decodes a 100000-deep reply: nothing to recover from")
        return
    got = one_call(raw(deep + b"\n"))[0]
    assert isinstance(got, ExtFailure) and got.message.startswith("native host sent a bad reply: ") and not got.fields, got
    print("PASS [TR4] [R8-P6] a 100000-deep reply line is a 'bad reply' failure, no RecursionError")


# ---------------------------------------------------------------- TR5: after a timeout

def wire_answer(w: dict[str, Any]) -> Any:
    """A golden wire entry's reply as a fake host answer."""
    r = w["reply"]
    if r == {"error": golden.TIMEOUT_ERROR}:
        return HANG
    if isinstance(r, dict) and str(r.get("error", "")).startswith("native host closed the connection before answering"):
        return CLOSE
    return r


def check_wire_goldens() -> None:
    """[TR5] BASE's recorded transport cases (timeouts, recovery, resend, host down/gone) give the same reply, exchanges and waits."""
    cases = [c for c in golden.load_cases() if c.get("wire")]
    assert len(cases) >= 9, len(cases)
    dirs = golden.dirs_map(RUN, RUN)
    for case in cases:
        case = golden.substitute(copy.deepcopy(case), dirs)
        wire = case["wire"]
        clock = fakes.FakeClock(case["clock"]["time"], case["clock"]["monotonic"])
        for p in case["profiles"]:
            if os.path.exists(p["sock"]):
                os.unlink(p["sock"])
        clock, net, c = world(case["profiles"], clock)
        host_is_down = str(wire[0]["reply"].get("error", "") if isinstance(wire[0]["reply"], dict) else "").startswith("native host for profile")
        sock = case["profiles"][0]["sock"]
        if not host_is_down:
            sock_file(sock)
            net.host(sock, [(w["action"], wire_answer(w)) for w in wire])
        got = call(c, wire[0]["action"], wire[0]["payload"], profile=case["args"]["profile"])
        try:
            same(got, from_wire(case["replies"][0]["reply"]))
            if not host_is_down:
                h = net.hosts[sock]
                assert not h.order_left, f"BASE also sent {[a for a, _ in h.order_left]}"
                assert [x.payload for x in net.exchanges] == [w["payload"] for w in wire], [x.payload for x in net.exchanges]
                for x, w in zip(net.exchanges, wire, strict=True):
                    if w["reply"] == {"error": golden.TIMEOUT_ERROR}:
                        assert abs(x.elapsed - w["wait_s"]) < 1e-6, (x.action, x.elapsed, w["wait_s"])
        except AssertionError as e:
            raise AssertionError(f"{case['name']}: {e}") from e
    print(f"PASS [TR5] BASE's {len(cases)} transport goldens: same reply, same pings/resends with BASE's payloads and waits")


def check_unsafe_never_resent() -> None:
    """[TR5] an action that isn't `resend: safe` is never sent again after a lost answer, even once the extension is back."""
    work = entry("a1", "work")
    payload = {"tabIds": [1, 2]}
    wait = budget.budget_s("closeTabs", payload)
    assert wait <= C.RESEND_MAX_S, wait
    clock, net, c = world([work])
    net.host(work["sock"], {"closeTabs": [HANG, {"closed": 2}], "ping": [HANG, HANG, "pong"]})
    got = call(c, "closeTabs", payload)
    age = wait + C.PING_TIMEOUT_S
    same(got, unresponsive(age, work["pid"], C.PING_TIMEOUT_S + 1, False))
    assert net.actions() == ["closeTabs", "ping", "ping", "ping"], net.actions()
    print("PASS [TR5] an unsafe action (closeTabs) is not resent after recovery; BASE's 'may still run' advice, retryable false")


def check_safe_unless_clear() -> None:
    """[TR5] readConsole is a safe resend unless clear=true (a lost one may have emptied the buffer): the flags say which."""
    work = entry("a1", "work")
    for clear in (False, True):
        payload = {"tabId": 5, "pattern": None, "onlyErrors": False, "limit": 100, "clear": clear, "pageOnly": True}
        wait = budget.budget_s("readConsole", payload)
        clock, net, c = world([work])
        net.host(work["sock"], {"readConsole": [HANG], "ping": [HANG, "pong"]})
        got = call(c, "readConsole", payload)
        same(got, unresponsive(wait + C.PING_TIMEOUT_S, work["pid"], 0, not clear))
        clock, net, c = world([work])
        net.host(work["sock"], {"readConsole": [HANG], "ping": ["pong"]})
        same(call(c, "readConsole", payload), alive("readConsole", wait, not clear))
    print("PASS [TR5] readConsole clear=false is safe to retry, clear=true is not (flags and advice as BASE)")


def check_resend_within_after_timeout() -> None:
    """[TR5] a resend gets only what is left of AFTER_TIMEOUT_S, a reply still arriving included: the call ends on time."""
    work = entry("a1", "work")
    wait = budget.budget_s("getTabs", {})
    clock, net, c = world([work])
    net.host(work["sock"], {"getTabs": [HANG, endless(at=wait - 1, gap=1.0)], "ping": [HANG, "pong"]})
    start = clock.monotonic()
    got = call(c, "getTabs")
    end = start + wait + C.AFTER_TIMEOUT_S
    back = wait + C.PING_TIMEOUT_S
    same(got, unresponsive(back, work["pid"], end - (start + back), True))
    assert net.actions() == ["getTabs", "ping", "ping", "getTabs"], net.actions()
    resend = net.exchanges[-1]
    assert resend.outcome != "open" and abs(resend.end - end) < 1e-6, (resend.outcome, resend.end - start)
    assert abs(clock.monotonic() - end) < 1e-6, clock.monotonic() - start
    print(f"PASS [TR5] a resend whose reply keeps dribbling stops at timeout + AFTER_TIMEOUT_S ({wait + C.AFTER_TIMEOUT_S:.0f}s in all)")


def check_recovery_bounded() -> None:
    """[TR5] a silent extension is pinged for at most RECOVER_WAIT_S after the first ping; the whole call stays within AFTER_TIMEOUT_S."""
    work = entry("a1", "work")
    wait = budget.budget_s("getTabs", {})
    clock, net, c = world([work])
    net.host(work["sock"], {"getTabs": [HANG], "ping": [HANG]})
    start = clock.monotonic()
    same(call(c, "getTabs"), unresponsive(wait + C.PING_TIMEOUT_S, work["pid"], None, True))
    pings = [x for x in net.exchanges if x.action == "ping"]
    first_after = pings[1].start
    assert all(x.start - first_after < C.RECOVER_WAIT_S for x in pings[1:]), [x.start - first_after for x in pings]
    assert clock.monotonic() - start <= wait + C.AFTER_TIMEOUT_S, clock.monotonic() - start
    assert net.actions().count("getTabs") == 1, net.actions()
    print(f"PASS [TR5] still silent: {len(pings)} pings within RECOVER_WAIT_S, no resend, done within the after-timeout budget")


def check_budget_used() -> None:
    """[TR3] the client waits exactly budget_s(action, payload, extra_s) for a reply (load wait, extra_s and the cap included)."""
    act = {"action": "click", "x": 1, "y": 1, "timeoutMs": 15000, "tabId": 5}
    for action, payload, extra in (("readPage", {"tabId": 5}, 0), ("action", act, 14.8), ("getTabs", {}, 0),
                                   ("closeTabs", {"tabIds": list(range(1000))}, 100)):
        wait = budget.budget_s(action, payload, extra)
        work = entry("a1", "work")
        clock, net, c = world([work])
        net.host(work["sock"], {action: [HANG], "ping": ["pong"]})
        got = call(c, action, payload, extra_s=extra)
        same(got, alive(action, wait, C.ACTIONS[action]["resend"] == "safe"))
        assert abs(net.exchanges[0].elapsed - wait) < 1e-6, (action, net.exchanges[0].elapsed, wait)
    assert budget.budget_s("closeTabs", {"tabIds": list(range(1000))}, 100) == C.MAX_TIMEOUT_S
    print("PASS [TR3] [BU6] the client waits budget_s (load wait, extra_s, MAX_TIMEOUT_S cap) and its timeout text names it")


def check_ping_transfer_bound() -> None:
    """[TR5] [TR1] a ping lasts at most PING_TIMEOUT_S even when its pong trickles in: no reply-transfer allowance for pings."""
    old = NOW - C.STALE_ENTRY_S - 1
    stale = entry("a1", "work", last_seen=old)
    clock, net, c = world([stale])
    net.host(stale["sock"], {"ping": [endless(at=1.0, gap=1.0)]})
    assert c.profiles() == [], c.profiles()
    assert len(net.exchanges) == 1 and abs(net.exchanges[0].elapsed - C.PING_TIMEOUT_S) < 1e-6, [x.elapsed for x in net.exchanges]
    # After a timeout: every liveness ping is bounded the same way, so the whole call stays within AFTER_TIMEOUT_S
    work = entry("a1", "work")
    wait = budget.budget_s("getTabs", {})
    clock, net, c = world([work])
    net.host(work["sock"], {"getTabs": [HANG], "ping": [endless(at=1.0, gap=1.0)]})
    start = clock.monotonic()
    same(call(c, "getTabs"), unresponsive(wait + C.PING_TIMEOUT_S, work["pid"], None, True))
    pings = [x for x in net.exchanges if x.action == "ping"]
    assert pings and all(x.elapsed <= C.PING_TIMEOUT_S + 1e-6 for x in pings), [x.elapsed for x in pings]
    assert clock.monotonic() - start <= wait + C.AFTER_TIMEOUT_S, clock.monotonic() - start
    print("PASS [TR5] [TR1] a trickling pong can't stretch a ping past PING_TIMEOUT_S (stale check and after-timeout alike)")


def check_huge_numbers() -> None:
    """[TR4] a payload number too big for a float (10**400) never raises: it is waited for as the extension reads it (Infinity)."""
    work = entry("a1", "work")
    clock, net, c = world([work])
    net.host(work["sock"], {"getPageText": [HANG], "ping": ["pong"]})
    payload = {"tabId": 5, "timeoutMs": 10 ** 400}
    wait = budget.budget_s("getPageText", {"tabId": 5, "timeoutMs": float("inf")})
    same(call(c, "getPageText", payload), alive("getPageText", wait, True))
    assert abs(net.exchanges[0].elapsed - wait) < 1e-6, (net.exchanges[0].elapsed, wait)
    print("PASS [TR4] timeoutMs=10**400: no OverflowError; the call waits the Infinity (default) budget")


def check_skew_hint() -> None:
    """[TR4] D11: an `Unknown action` failure from an extension whose registered ext_version isn't the server's says to reload it; nothing else changes."""
    hint = "the extension runs 3.5.0: reload it (browser_reload_extension)"
    unknown = {"error": "Unknown action: tabHandle"}
    for server, ext, reply_value, hinted in (("4.0.0", "3.5.0", unknown, True), ("4.0.0", "4.0.0", unknown, False),
                                             ("4.0.0", None, unknown, False), (None, "3.5.0", unknown, False),
                                             ("4.0.0", "3.5.0", {"error": "No tab with id: 5", "gone": True}, False),
                                             ("4.0.0", "3.5.0", ["Unknown action: x"], False)):
        work = entry("a1", "work", **({"ext_version": ext, "protocol": 1} if ext else {}))
        clock, net, c = world([work], server_version=server)
        net.host(work["sock"], {"tabHandle": [reply_value]})
        got = call(c, "tabHandle", {"name": "x"})
        if hinted:
            assert isinstance(got, ExtFailure) and got.message.startswith(unknown["error"]) and got.message.endswith(hint), got
            assert got.fields == {}, got
        else:
            same(got, from_wire(reply_value))
    print("PASS [TR4] D11: only an Unknown action from an extension of another version gets the reload hint")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    checks = [check_no_profile, check_ambiguous_and_not_found, check_match_order, check_exact_key_beats_containing, check_browser_names, check_folder_is_no_name, check_offline_names, check_wrong_typed_entries, check_huge_entry_numbers, check_corrupt_registry, check_deep_registry,
              check_stale_entries, check_stale_ping_only_requested, check_registry_read_once, check_registry_owner, check_socket_owner, check_socket_folder, check_timed_out_sentinel,
              check_request_too_large, check_one_deadline, check_reply_still_arriving, check_newline_in_chunks, check_os_errors,
              check_bad_replies, check_deep_reply, check_wire_goldens, check_unsafe_never_resent, check_safe_unless_clear,
              check_resend_within_after_timeout, check_recovery_bounded, check_budget_used, check_skew_hint,
              check_ping_transfer_bound, check_huge_numbers]
    for check in checks:
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
