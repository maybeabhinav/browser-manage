"""The browser's own profile name, found by the native host: leveldb and profile_dir, stdlib only: runs on Python 3.9. Run: /usr/bin/python3 mcp-server/tests/unit/test_host_names.py (or uv run python3)"""

# 3.9-syntax and standard library only, like the host itself. Every folder read here is one this file made in a temp dir
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import traceback
from typing import Any, Iterable, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "native-host"))

from bm_host import leveldb, profile_dir  # noqa: E402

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
    assert leveldb.snappy_decompress(b"\x0b\x08abc\x11\x03") == b"abcabcabcab", "an overlapping copy repeats the output"
    print("PASS the newest record across tables and logs is the value; a deletion means none; Snappy blocks decompress")


def check_display_name() -> None:
    """The name the profile menu shows: the account's while the local name is still the default."""
    shown = profile_dir.display_name
    info = {"name": "Person 2", "gaia_name": "Ada Lovelace", "is_using_default_name": True}
    assert shown("Profile 2", info) == "Ada Lovelace"
    assert shown("Profile 2", {**info, "name": "Work", "is_using_default_name": False}) == "Work"
    print("PASS a profile is called by its own name, by its account's while that is the default")


def check_find_profile() -> None:
    """The profile is the folder whose storage of our extension holds the id."""
    b = three_profiles()
    find = profile_dir.find_profile
    assert find([b.udd], WORK_ID, EXT_ID) == (b.udd, "Work") and find([b.udd], PERSONAL_ID, EXT_ID) == (b.udd, "Default")
    assert find([b.udd], LOST_ID, EXT_ID) is None, "other extensions' storage is never read"
    assert find([b.udd], LOST_ID, None) is None, "without our extension id nothing is read"
    assert find([b.udd], "3f9c", EXT_ID) is None, "a part of an id is not a hit"
    assert profile_dir.stored_profile_id(os.path.join(b.udd, "Default"), "../../..") is None, "not an extension id: never joined into a path"
    b.state({d: {"name": n} for d, n in {**NAMES, "Work": "Emergent"}.items()})
    assert profile_dir.local_state_names(b.udd)["Work"] == "Emergent", "a rename is picked up"
    os.remove(os.path.join(b.udd, "Local State"))
    assert find([b.udd], WORK_ID, EXT_ID) is None, "no Local State: no profile found"
    print("PASS the profile is found by the id in our own extension's storage, and only there")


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
