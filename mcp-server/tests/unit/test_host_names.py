"""The browser's own profile name, found by the native host: leveldb, profile_dir, BrowserName, NamesFile and the Host that uses them, stdlib only: runs on Python 3.9. Run: /usr/bin/python3 mcp-server/tests/unit/test_host_names.py (or uv run python3)"""

# 3.9-syntax and standard library only, like the host itself. Every folder read here is one this file made in a temp dir
from __future__ import annotations

import contextlib
import io
import json
import os
import random
import select
import shutil
import sys
import tempfile
import threading
import time
import traceback
import tracemalloc
from typing import Any, Callable, Iterable, Iterator, Optional
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "native-host"))

from bm_host import leveldb, profile_dir  # noqa: E402
from bm_host.browser_name import BrowserName  # noqa: E402
from bm_host.host import REMEMBER_EVERY_S, Host  # noqa: E402
from bm_host.link import ExtensionLink  # noqa: E402
from bm_host.log import Log  # noqa: E402
from bm_host.registry import NAMES_TTL_S, NamesFile, RegistryFile  # noqa: E402
from bm_shared import runtime  # noqa: E402

WORK_ID, PERSONAL_ID, LOST_ID = "3f9c2a1b", "a1b2c3d4", "deadbeef"
EXT_ID, OTHER_EXT = "aohcaomoacdcdioheniakhjhjnohajfp", "cjpalhdlnbpafiamejdnhcphjbkeiagm"
NAMES = {"Default": "Personal", "Work": "Work", "Writing": "Person 3"}


# ---------------------------------------------------------------- LevelDB files, written by hand

def varint(n: int) -> bytes:
    """n as a LevelDB varint."""
    out = bytearray()
    while n >= 0x80:
        out.append(n & 0x7F | 0x80)
        n >>= 7
    return bytes(out + bytes([n]))


def block(entries: Iterable[tuple[bytes, bytes]]) -> bytes:
    """An uncompressed LevelDB block: no shared key prefix, one restart point."""
    body = b"".join(varint(0) + varint(len(k)) + varint(len(v)) + k + v for k, v in entries)
    return body + (0).to_bytes(4, "little") + (1).to_bytes(4, "little")


def internal_key(key: bytes, sequence: int, deleted: bool) -> bytes:
    """A table's key: the user key, then sequence and type."""
    return key + ((sequence << 8) | (0 if deleted else 1)).to_bytes(8, "little")


def snappy(data: bytes) -> bytes:
    """data as Snappy literals (each at most 60 bytes)."""
    return varint(len(data)) + b"".join(
        bytes([(len(data[i:i + 60]) - 1) << 2]) + data[i:i + 60] for i in range(0, len(data), 60))


def table(records: Iterable[tuple[int, Optional[str]]], key: bytes = b"profileId", compress: bool = False) -> bytes:
    """A LevelDB table of records [(sequence, id or None for a deletion)] of key, newest first, as LevelDB sorts them."""
    entries = [(internal_key(key, seq, sid is None), b"" if sid is None else json.dumps(sid).encode())
               for seq, sid in sorted(records, key=lambda r: r[0], reverse=True)]
    data = snappy(block(entries)) if compress else block(entries)
    index = block([(entries[-1][0], varint(0) + varint(len(data)))])
    body = data + bytes([compress]) + b"\x00" * 4 + index + b"\x00" * 5
    footer = varint(len(body)) + varint(0) + varint(len(data) + 5) + varint(len(index))
    return body + footer.ljust(40, b"\x00") + leveldb.TABLE_MAGIC.to_bytes(8, "little")


def log(sequence: int, records: Iterable[Optional[str]], key: bytes = b"profileId") -> bytes:
    """A LevelDB log with one write batch of records [id or None for a deletion] starting at sequence."""
    ops = [b"\x00" + varint(len(key)) + key if sid is None
           else b"\x01" + varint(len(key)) + key + varint(len(json.dumps(sid))) + json.dumps(sid).encode()
           for sid in records]
    batch = sequence.to_bytes(8, "little") + len(ops).to_bytes(4, "little") + b"".join(ops)
    return b"\x00" * 4 + len(batch).to_bytes(2, "little") + b"\x01" + batch


def write(path: str, data: bytes) -> None:
    """Write one file."""
    with open(path, "wb") as f:
        f.write(data)


class Browser:
    """A user data dir as a browser leaves it: Local State, and a profile folder per make()."""

    def __init__(self, names: dict[str, str] = NAMES) -> None:
        """A new user data dir whose profile menu shows names (folder -> name)."""
        self.udd = tempfile.mkdtemp(prefix="names")
        self.state({d: {"name": n} for d, n in names.items()})

    def state(self, info_cache: Any) -> None:
        """Write Local State."""
        write(os.path.join(self.udd, "Local State"), json.dumps({"profile": {"info_cache": info_cache}}).encode())

    def storage(self, folder: str, ext_id: str = EXT_ID) -> str:
        """Where the profile in folder keeps ext_id's storage."""
        return os.path.join(self.udd, folder, profile_dir.STORAGE_SUBDIR, ext_id)

    def make(self, folder: str, storage_id: str, ext_id: str = EXT_ID, history: Iterable[str] = ()) -> str:
        """A profile whose storage of ext_id holds storage_id, plus older history values; the storage folder."""
        d = self.storage(folder, ext_id)
        os.makedirs(d)
        write(os.path.join(d, "000005.ldb"), table([(100, storage_id)] + [(100 - i, old) for i, old in enumerate(history, 1)]))
        write(os.path.join(d, "LOG"), (storage_id + " must not count: LOG files are not db files\n").encode())
        return d

    def stored(self, folder: str) -> Optional[str]:
        """The profileId our storage in folder holds."""
        return profile_dir.stored_profile_id(os.path.join(self.udd, folder), EXT_ID)


def three_profiles() -> Browser:
    """Personal (copied from Work, then given its own id), Work, and one where only another extension stores an id."""
    b = Browser()
    b.make("Default", PERSONAL_ID, history=[WORK_ID])
    b.make("Work", WORK_ID)
    b.make("Writing", LOST_ID, ext_id=OTHER_EXT)
    return b


def check_current_value() -> None:
    """The record with the highest sequence number is the current value, whatever file it is in."""
    b = Browser()
    d = b.make("Default", PERSONAL_ID, history=[WORK_ID])
    path = {n: os.path.join(d, n) for n in ("000009.ldb", "000016.ldb", "000018.ldb", "000019.log")}
    assert b.stored("Default") == PERSONAL_ID, "the copied history does not count"
    write(path["000016.ldb"], table([(50, WORK_ID)]))
    assert b.stored("Default") == PERSONAL_ID, "a higher file number with an older sequence does not win"
    write(path["000018.ldb"], table([(300, None), (40, WORK_ID)]))
    assert b.stored("Default") is None, "the newest record is a deletion: no current id, not the older value"
    os.remove(path["000018.ldb"])
    write(path["000019.log"], log(400, [WORK_ID, None]))
    assert b.stored("Default") is None, "a deletion as the last log record also means no current id"
    write(path["000019.log"], log(400, [PERSONAL_ID, "feed0011"]))
    assert b.stored("Default") == "feed0011", "a log record with a higher sequence is current"
    write(path["000019.log"], table([(500, WORK_ID)], compress=True))
    os.rename(path["000019.log"], path["000018.ldb"])
    assert b.stored("Default") == WORK_ID, "a Snappy block is read"
    os.remove(path["000018.ldb"])
    write(path["000009.ldb"], table([(600, LOST_ID)], key=b"sessionId"))
    assert b.stored("Default") == PERSONAL_ID, "another key is not ours"
    assert leveldb.snappy_decompress(b"\x0b\x08abc\x11\x03", leveldb.Budget()) == b"abcabcabcab", "an overlapping copy repeats the output"
    print("PASS the newest record across tables and logs is the value; a deletion means none; Snappy blocks decompress")


def check_display_name() -> None:
    """The name the profile menu shows: the account's while the local name is still the default."""
    shown = profile_dir.display_name
    info: dict[str, Any] = {"name": "Person 2", "gaia_name": "Ada Lovelace", "is_using_default_name": True}
    assert shown(info) == "Ada Lovelace"
    assert shown({**info, "name": "Work", "is_using_default_name": False}) == "Work"
    assert shown({}) is None and shown({"name": 5}) is None, "no name of its own: none, never the folder's"
    assert shown({"name": " a\nb\x1b" + "c" * 200}) == "ab" + "c" * 62, "one printable line, bounded"
    print("PASS a profile is called by its own name, by its account's while that is the default, never by its folder's")


def check_find_profile() -> None:
    """The profile is the folder whose storage of our extension holds the id."""
    b = three_profiles()
    state = profile_dir.LocalState()

    def find(udds: list[str], profile_id: str, ext_id: Optional[str]) -> Optional[tuple[str, str]]:
        return profile_dir.find_profile(udds, profile_id, ext_id, state)
    assert find([b.udd], WORK_ID, EXT_ID) == (b.udd, "Work") and find([b.udd], PERSONAL_ID, EXT_ID) == (b.udd, "Default")
    assert find([b.udd], LOST_ID, EXT_ID) is None, "other extensions' storage is never read"
    assert find([b.udd], LOST_ID, None) is None, "without our extension id nothing is read"
    assert find([b.udd], "3f9c", EXT_ID) is None, "a part of an id is not a hit"
    assert profile_dir.stored_profile_id(os.path.join(b.udd, "Default"), "../../..") is None, "not an extension id: never joined into a path"
    b.state({d: {"name": n} for d, n in {**NAMES, "Work": "Emergent"}.items()})
    assert state.names(b.udd)["Work"] == "Emergent", "a rename is picked up"
    os.remove(os.path.join(b.udd, "Local State"))
    assert find([b.udd], WORK_ID, EXT_ID) is None, "no Local State: no profile found"
    b = three_profiles()
    b.make("Copy", WORK_ID)
    b.state({d: {"name": d} for d in ("Default", "Work", "Copy")})
    assert find([b.udd], WORK_ID, EXT_ID) is None, "two folders hold the id (a copied profile): no guess"
    print("PASS the profile is found by the id in our own extension's storage, and only there")


def check_damaged_folder() -> None:
    """[H14] a corrupt, huge, linked or missing file: no value, never one an unread file may have replaced; a torn log tail is no damage."""
    b = Browser()
    d = b.make("Default", PERSONAL_ID)
    other, tail = os.path.join(d, "000009.ldb"), os.path.join(d, "000010.log")
    write(other, os.urandom(3000))
    assert b.stored("Default") is None, "a corrupt file may hold the newer value"
    with open(other, "wb") as f:
        f.truncate(leveldb.MAX_FILE_SIZE + 1)
    assert b.stored("Default") is None, "an oversized file is not read"
    os.remove(other)
    os.symlink(os.path.join(d, "000005.ldb"), other)
    assert b.stored("Default") is None, "a link is not followed"
    os.remove(other)
    os.mkfifo(other)
    assert b.stored("Default") is None, "a FIFO is neither read nor waited on"
    os.remove(other)
    whole = log(400, [WORK_ID])
    for cut in range(1, len(whole)):
        write(tail, whole + log(500, [LOST_ID])[:cut])
        assert b.stored("Default") == WORK_ID, f"a record torn after {cut} bytes is the end of the log"
    filler = log(400, ["x" * 32000])
    write(tail, filler + b"\x00" * 4 + (30000).to_bytes(2, "little") + b"\x01" + b"z" * 40000)
    assert b.stored("Default") is None, "a bad record with more log behind it is damage"
    assert profile_dir.stored_profile_id(os.path.join(b.udd, "Nowhere"), EXT_ID) is None, "no folder"
    print("PASS [H14] a damaged folder gives no value; a torn last log record is the end of the log")


def check_compaction() -> None:
    """[H14] a file gone between the listing and the read: the folder is listed again, a bounded number of times."""
    b = Browser()
    d = b.make("Default", PERSONAL_ID)
    real, listings = os.listdir, []

    def listdir(path: str) -> list[str]:
        listings.append(path)
        return real(path) + (["000001.ldb"] if len(listings) <= gone else [])
    for gone, want, times in ((1, PERSONAL_ID, 2), (99, None, leveldb.LISTINGS)):
        listings.clear()
        with mock.patch.object(os, "listdir", listdir):
            assert b.stored("Default") == want and len(listings) == times, (gone, listings)
    assert d in listings[0]
    print("PASS [H14] a compaction during the read: listed again, at most LISTINGS times")


def check_fuzz() -> None:
    """[H14] whatever the bytes, the reader answers a value or None, in bounded time and memory."""
    rng = random.Random(71)
    many = [(100 - i, f"{i:08x}") for i in range(60)]
    seeds = {"000005.ldb": [table(many), table(many, compress=True)],
             "000006.log": [log(1, [PERSONAL_ID, None, WORK_ID]) * 3, log(1, ["y" * 5000]) * 8]}
    d = tempfile.mkdtemp(prefix="fuzz")
    for name, datas in seeds.items():
        path = os.path.join(d, name)
        for data in datas:
            for i in range(700):
                bad = bytearray(data[:rng.randrange(len(data))] if i % 3 == 0 else data)
                for _ in range(rng.choice((0, 1, 1, 4, 20)) if bad else 0):
                    # Mostly near the end, where a table's footer and index are
                    at = rng.randrange(len(bad)) if i % 2 else len(bad) - 1 - rng.randrange(min(len(bad), 120))
                    bad[at] = rng.choice((0, 0x7F, 0x80, 0xFF, bad[at] ^ (1 << rng.randrange(8))))
                write(path, bytes(bad))
                value = leveldb.current_value(d, b"profileId")
                assert value is None or isinstance(value, bytes), value
        os.remove(path)
    print("PASS [H14] truncated and flipped tables and logs: a value or None, never an exception")


def raw_table(data: bytes, compression: int, index_entries: int = 1) -> bytes:
    """A table whose index points index_entries times at one data block of raw bytes."""
    index = block([(internal_key(b"profileId", 1, False), varint(0) + varint(len(data)))] * index_entries)
    body = data + bytes([compression]) + b"\x00" * 4 + index + b"\x00" * 5
    footer = varint(len(body)) + varint(0) + varint(len(data) + 5) + varint(len(index))
    return body + footer.ljust(40, b"\x00") + leveldb.TABLE_MAGIC.to_bytes(8, "little")


def check_bombs() -> None:
    """[H14] a file built to cost far more than its size (lying Snappy lengths, shared keys, repeated blocks) is given up on."""
    long_key = varint(0) + varint(500_000) + varint(0) + b"a" * 500_000
    shared = long_key + (varint(500_000) + varint(0) + varint(0)) * 200_000
    bombs = {
        "a Snappy length of 4 GiB": raw_table(varint(1 << 32) + b"\x00a", 1),
        "a Snappy literal of 4 GiB": raw_table(varint(100) + b"\xfc\xff\xff\xff\xffa", 1),
        "a Snappy block growing past its length": raw_table(varint(10) + b"\x00a" + b"\xfe\x01\x00" * 2_000_000, 1),
        "keys sharing a long prefix": raw_table(shared + (0).to_bytes(4, "little") + (1).to_bytes(4, "little"), 0),
        "one block listed many times": raw_table(block([(internal_key(b"a", 1, False), b"v" * 50)] * 3000), 0, 100_000),
        "an endless varint": raw_table(b"\xff" * 5_000_000, 0),
    }
    d = tempfile.mkdtemp(prefix="bomb")
    for what, data in bombs.items():
        assert len(data) <= leveldb.MAX_FILE_SIZE, what
        write(os.path.join(d, "000005.ldb"), data)
        start = time.process_time()
        assert leveldb.current_value(d, b"profileId") is None, what
        # Far above what WORK_MAX allows (1-2 s), far below what each would cost unbounded
        assert time.process_time() - start < 20, what
        tracemalloc.start()
        try:
            leveldb.current_value(d, b"profileId")
            assert tracemalloc.get_traced_memory()[1] < 3 * leveldb.MAX_FILE_SIZE, (what, tracemalloc.get_traced_memory())
        finally:
            tracemalloc.stop()
    print("PASS [H14] built-to-explode files are given up on, in bounded time and memory")


def check_reads_only_ours() -> None:
    """[H14] a search opens Local State and files in our own extension's storage folder, nothing else."""
    b = three_profiles()
    b.make("Work", LOST_ID, ext_id=OTHER_EXT)
    outside = os.path.join(os.path.dirname(b.udd), "outside")
    os.makedirs(os.path.join(outside, profile_dir.STORAGE_SUBDIR, EXT_ID))
    b.state({d: {"name": "x"} for d in (*NAMES, "../outside", "..", ".", "", "a/b", "nul\0", outside)})
    seen: list[str] = []
    armed = [True]

    def hook(event: str, args: tuple[Any, ...]) -> None:
        if armed[0] and event in ("open", "os.listdir", "os.scandir") and isinstance(args[0], str):
            seen.append(args[0])
    sys.addaudithook(hook)
    assert profile_dir.find_profile([b.udd], LOST_ID, EXT_ID, profile_dir.LocalState()) is None
    for bad in (None, "", "../" + OTHER_EXT, OTHER_EXT.upper(), EXT_ID + "/", EXT_ID + "\n"):
        profile_dir.find_profile([b.udd], LOST_ID, bad, profile_dir.LocalState())
    armed[0] = False
    ours = tuple(b.storage(folder) for folder in NAMES)
    strays = [p for p in seen if p != os.path.join(b.udd, "Local State") and not p.startswith(ours)]
    assert not strays and any(p.startswith(ours) for p in seen), strays
    argv = profile_dir.extension_id
    assert argv([f"chrome-extension://{EXT_ID}/"]) == EXT_ID and argv(["/x/host.json", "tab@example.org"]) is None
    assert argv([f"chrome-extension://{EXT_ID}/x"]) is None and argv([f"https://{EXT_ID}/"]) is None and argv([]) is None
    print("PASS [H14] only Local State and our own extension's storage folders are opened")


def check_local_state() -> None:
    """[H14] Local State is parsed again only when its mtime changes; a damaged one lists no profiles."""
    b = three_profiles()
    state = profile_dir.LocalState()
    with mock.patch.object(profile_dir.json, "load", wraps=json.load) as load:
        state.names(b.udd)
        state.names(b.udd)
        assert load.call_count == 1
        os.utime(os.path.join(b.udd, "Local State"), ns=(1, 1))
        state.names(b.udd)
        assert load.call_count == 2
    deep = b"[" * 200_000
    for i, bad in enumerate((b"", b"{", b"\xff\xfe", b"[]", b'{"profile": 3}', b'{"profile": {"info_cache": []}}', deep)):
        write(os.path.join(b.udd, "Local State"), bad)
        os.utime(os.path.join(b.udd, "Local State"), ns=(i + 5, i + 5))
        assert state.names(b.udd) == {}, bad[:40]
    print("PASS [H14] Local State: parsed once per change; a damaged one lists nothing")


# ---------------------------------------------------------------- the lookup beside the loop

def finish(n: BrowserName) -> bool:
    """Wait for the running lookup and take its result."""
    assert select.select([n.fileno()], [], [], 20)[0], "no result"
    return n.take()


def check_browser_name() -> None:
    """[H13] look() returns at once; the name comes when the thread is done; a failed search is tried again, less and less often."""
    b = three_profiles()
    gate, searches = threading.Event(), []

    def dirs(browser: str) -> list[str]:
        searches.append(browser)
        assert gate.wait(20)
        return [b.udd]
    n = BrowserName(EXT_ID, dirs)
    n.look(("brave", WORK_ID))
    n.look(("brave", WORK_ID))
    # Still held at the gate: look() waited for nothing, and no second search started
    assert n.name is None and not select.select([n.fileno()], [], [], 0)[0]
    gate.set()
    assert finish(n) and n.name == "Work" and n.folder == os.path.join(b.udd, "Work") and len(searches) == 1
    b.state({"Work": {"name": "Emergent"}})
    os.utime(os.path.join(b.udd, "Local State"), ns=(7, 7))
    n.look(("brave", WORK_ID))
    assert finish(n) and n.name == "Emergent" and len(searches) == 1, "a rename, without another search"
    os.remove(os.path.join(b.udd, "Local State"))
    n.look(("brave", WORK_ID))
    assert not finish(n) and n.name == "Emergent", "Local State gone for a moment: the name stays"
    lost = BrowserName(EXT_ID, dirs)
    looks = []
    for i in range(12):
        lost.look(("brave", LOST_ID))
        if lost._thread is not None:
            assert not finish(lost) and lost.name is None
            looks.append(i)
    assert looks == [0, 1, 3, 7], looks
    gecko = BrowserName(None, dirs)
    gecko.look(("mullvad", "x"))
    assert gecko.name == "Mullvad" and gecko._thread is None, "a Firefox-family browser: its own name, nothing read"

    def broken(browser: str) -> list[str]:
        raise ValueError("a malformed override")
    bad = BrowserName(EXT_ID, broken)
    bad.look(("brave", WORK_ID))
    assert not finish(bad) and bad.name is None
    print("PASS [H13] the lookup runs beside its caller; found once, renamed by Local State, retried less and less")


# ---------------------------------------------------------------- the names file and the host

def names_of(run: str) -> dict[str, Any]:
    """The names file as {key: (popup name, browser's name)}."""
    try:
        with open(runtime.names_path(run)) as f:
            return {k: (e["name"], e["browser_name"]) for k, e in json.load(f).items()}
    except FileNotFoundError:
        return {}


def check_names_file() -> None:
    """[H15] names outlive their host for 30 days; a folder's new id replaces its old one; a corrupt file starts over."""
    run = tempfile.mkdtemp(prefix="run")
    f = NamesFile(RegistryFile(runtime.registry_path(run)), runtime.names_path(run))
    assert f.lock_path == runtime.registry_path(run) + ".lock", "one lock for both files"

    def remember(profile: str, seen: float, name: Optional[str] = None, browser_name: Optional[str] = None,
                 folder: Optional[str] = None) -> None:
        f.remember(f"e-{profile}", {"browser": "e", "profile": profile, "name": name, "browser_name": browser_name,
                                    "folder": folder, "last_seen": seen})
    remember("old", 0, "a", folder="/A")
    remember("b", NAMES_TTL_S, None, "B")
    assert names_of(run) == {"e-old": ("a", None), "e-b": (None, "B")}
    remember("new", NAMES_TTL_S, "a", folder="/A")
    assert names_of(run) == {"e-b": (None, "B"), "e-new": ("a", None)}, "the re-added extension's old id is gone"
    remember("f1", NAMES_TTL_S, "a")
    assert set(names_of(run)) == {"e-b", "e-new", "e-f1"}, "one with a folder is another profile"
    remember("f2", NAMES_TTL_S, "a")
    assert set(names_of(run)) == {"e-b", "e-new", "e-f2"}, "no folder on either: the popup name says it was added again"
    remember("f3", NAMES_TTL_S, "z")
    f.remember("x-f4", {"browser": "x", "profile": "f4", "name": "z", "browser_name": None, "folder": None, "last_seen": NAMES_TTL_S})
    assert {"e-f2", "e-f3", "x-f4"} <= set(names_of(run)), "another name or another browser: another profile"
    for gone in ("f2", "f3"):
        remember(gone, NAMES_TTL_S)
    f.remember("x-f4", {"browser": "x", "profile": "f4", "name": None, "browser_name": None, "folder": None, "last_seen": NAMES_TTL_S})
    remember("b", NAMES_TTL_S)
    assert names_of(run) == {"e-new": ("a", None)}, "a profile left without a name is forgotten"
    remember("c", 2 * NAMES_TTL_S + 1, "c")
    assert names_of(run) == {"e-c": ("c", None)}, "not seen for 30 days: dropped"
    for bad in ("{", "[]", '{"e-x": 5, "e-y": {"last_seen": "z"}}'):
        write(runtime.names_path(run), bad.encode())
        remember("c", 1, "c")
        assert names_of(run) == {"e-c": ("c", None)}, bad
    print("PASS [H15] NamesFile: kept 30 days, one entry per folder, damaged entries dropped")


@contextlib.contextmanager
def host(run: str, browser: Browser, now: Callable[[], float] = lambda: 1000.0) -> Iterator[Host]:
    """A Host in run whose browser keeps its profiles in browser's dir."""
    r, w = os.pipe()
    log_file = Log(os.path.join(run, "log"))
    h = Host(run, ExtensionLink(r, io.BytesIO(), log_file), log_file, now=now)
    h.fallback_root = os.path.join(run, "fb")
    h.browser_name = BrowserName(EXT_ID, lambda _: [browser.udd])
    try:
        yield h
    finally:
        h.cleanup()
        os.close(r)
        os.close(w)


def found(h: Host) -> None:
    """What the event loop does when the lookup's fd is readable."""
    if finish(h.browser_name):
        h.register()


def check_host() -> None:
    """[H13] [H15] identify registers at once; the browser's name follows; a new host starts from the remembered one."""
    run, b, clock = runtime.private_dir(tempfile.mkdtemp(prefix="r", dir="/tmp")), three_profiles(), [1000.0]
    key, me = f"brave-{WORK_ID}", {"browser": "brave", "profile": WORK_ID}

    def entry() -> Any:
        return RegistryFile(runtime.registry_path(run)).entries()[key]
    try:
        with host(run, b, lambda: clock[0]) as h:
            h.identify({**me, "name": None})
            assert "browser_name" not in entry() and names_of(run) == {}, "registered before the lookup is done"
            found(h)
            assert entry()["browser_name"] == "Work" and "folder" not in entry(), entry()
            assert names_of(run) == {key: (None, "Work")}
            h.handle({"action": "rename", "payload": {"name": "Day Job"}})
            assert names_of(run) == {key: ("dayjob", "Work")}
            with mock.patch.object(h.known, "remember", wraps=h.known.remember) as wrote:
                h.handle({"id": "ping", "result": {}})
                finish(h.browser_name)
                assert not wrote.called, "nothing changed: the names file isn't written on every pong"
                clock[0] += REMEMBER_EVERY_S
                h.register()
                assert wrote.call_count == 1, "once a day it is, so a connected profile never expires"
        assert names_of(run) == {key: ("dayjob", "Work")}, "the host is gone, its names stay"
        with host(run, b, lambda: clock[0]) as h:
            h.identify({**me, "name": None})
            assert entry()["browser_name"] == "Work", "known from the start: no moment when 'Work' names nobody"
            finish(h.browser_name)
        before = names_of(run)
        with host(run, b) as h:
            h.browser_name = BrowserName()
            h.identify({"browser": "firefox", "profile": "f1", "name": None})
            assert RegistryFile(runtime.registry_path(run)).entries()["firefox-f1"]["browser_name"] == "Firefox"
            assert names_of(run) == before, "the browser's name, not the profile's: not remembered"
    finally:
        shutil.rmtree(run, ignore_errors=True)
    print("PASS [H13] [H15] Host: registered at once, the browser's name follows, remembered past its exit")


def main() -> None:
    """Run every check in a temp dir of its own; list the failures at the end."""
    failed = []
    tempfile.tempdir = root = tempfile.mkdtemp(prefix="names")
    try:
        for name, check in list(globals().items()):
            if name.startswith("check_"):
                try:
                    check()
                except Exception:
                    failed.append(name)
                    print(f"FAIL {name}\n{traceback.format_exc()}")
    finally:
        shutil.rmtree(root, ignore_errors=True)
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
