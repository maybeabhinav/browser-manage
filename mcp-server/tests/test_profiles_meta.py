"""Profile names. Run: uv run python3 tests/test_profiles_meta.py (or .venv/bin/python)."""

import asyncio
import json
import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

TMP = tempfile.mkdtemp()
UDD = os.path.join(TMP, "Brave-Origin")
os.environ["BROWSER_MANAGE_USER_DATA_DIRS"] = UDD
os.environ["TAB_MANAGER_DIR"] = os.path.join(TMP, "ipc")
os.makedirs(os.environ["TAB_MANAGER_DIR"])

import browser_dirs  # noqa: E402
import profiles_meta as pm  # noqa: E402


def match(entries, wanted):
    """The resolved entry, or None (what every tool does through ipc.lookup_profile)."""
    return pm.lookup(entries, wanted)[0]

import ipc  # noqa: E402
import tools.tabs as tabs  # noqa: E402
import tools.profiles  # noqa: E402,F401
import tools.record as record  # noqa: E402
from tools import dispatch  # noqa: E402

WORK_ID, PERSONAL_ID, LOST_ID = "3f9c2a1b", "a1b2c3d4", "deadbeef"
EXT_ID, OTHER_EXT = "aohcaomoacdcdioheniakhjhjnohajfp", "cjpalhdlnbpafiamejdnhcphjbkeiagm"


def varint(n):
    out = bytearray()
    while n >= 0x80:
        out.append(n & 0x7F | 0x80)
        n >>= 7
    return bytes(out + bytes([n]))


def block(entries):
    """An uncompressed LevelDB block: no shared key prefix, one restart point."""
    body = b"".join(varint(0) + varint(len(k)) + varint(len(v)) + k + v for k, v in entries)
    return body + (0).to_bytes(4, "little") + (1).to_bytes(4, "little")


def internal_key(key, sequence, deleted):
    return key + ((sequence << 8) | (0 if deleted else 1)).to_bytes(8, "little")


def write_table(path, records, key=b"profileId"):
    """A LevelDB table holding `records` [(sequence, id or None for a deletion)] of `key`, newest first, as LevelDB sorts them."""
    entries = [(internal_key(key, seq, sid is None), b"" if sid is None else json.dumps(sid).encode())
               for seq, sid in sorted(records, reverse=True)]
    data = block(entries)
    handle = varint(0) + varint(len(data))
    index = block([(entries[-1][0], handle)])
    table = data + b"\x00" * 5 + index + b"\x00" * 5
    footer = varint(len(table)) + varint(0) + varint(len(data) + 5) + varint(len(index))
    with open(path, "wb") as f:
        f.write(table + footer.ljust(40, b"\x00") + pm.leveldb.TABLE_MAGIC.to_bytes(8, "little"))


def write_log(path, sequence, records, key=b"profileId"):
    """A LevelDB log with one write batch of `records` [id or None for a deletion] starting at `sequence`."""
    batch = sequence.to_bytes(8, "little") + len(records).to_bytes(4, "little")
    for sid in records:
        batch += b"\x00" + varint(len(key)) + key if sid is None else b"\x01" + varint(len(key)) + key + varint(len(json.dumps(sid))) + json.dumps(sid).encode()
    with open(path, "wb") as f:
        f.write(b"\x00" * 4 + len(batch).to_bytes(2, "little") + b"\x01" + batch)


def make_profile(directory, storage_id, ext_id=EXT_ID, history=()):
    """A profile dir with extension storage holding `storage_id` like chrome.storage.local does, plus older `history` values."""
    ext = os.path.join(UDD, directory, pm.STORAGE_SUBDIR, ext_id)
    os.makedirs(ext)
    write_table(os.path.join(ext, "000005.ldb"), [(100, storage_id)] + [(100 - i, old) for i, old in enumerate(history, 1)])
    with open(os.path.join(ext, "LOG"), "w") as f:
        f.write(storage_id + " must not count: LOG files are not db files\n")


os.makedirs(UDD)
names = {"Default": "Personal", "Work": "Work", "Writing": "Person 3"}
with open(os.path.join(UDD, "Local State"), "w") as f:
    json.dump({"profile": {"info_cache": {d: {"name": n} for d, n in names.items()}}}, f)
make_profile("Default", PERSONAL_ID, history=[WORK_ID])  # a profile copied from Work, then given its own id
make_profile("Work", WORK_ID)
make_profile("Writing", LOST_ID, ext_id=OTHER_EXT)  # some other extension happens to store a profileId too

# --- where browsers live --------------------------------------------------------
saved = os.environ.pop("BROWSER_MANAGE_USER_DATA_DIRS")
os.environ["XDG_CONFIG_HOME"] = "/cfg"
if browser_dirs.platform() == "linux":
    assert ("brave", "/cfg/BraveSoftware/Brave-Origin") in browser_dirs.known_user_data_dirs(), "Linux table follows XDG_CONFIG_HOME"
    assert browser_dirs.user_data_dirs("brave") == [], "only existing dirs are returned"
del os.environ["XDG_CONFIG_HOME"]
os.environ["BROWSER_MANAGE_USER_DATA_DIRS"] = saved
assert browser_dirs.user_data_dirs("chrome") == [UDD] and browser_dirs.user_data_dirs("brave") == [UDD], "the override applies to every browser"
assert browser_dirs.known_user_data_dirs() == [("*", UDD)], "a bare path counts for every browser"
os.environ["BROWSER_MANAGE_USER_DATA_DIRS"] = f"brave={UDD}{os.pathsep}/nowhere"
assert browser_dirs.known_user_data_dirs() == [("brave", UDD), ("*", "/nowhere")], "browser=path names the browser for install.sh"
assert browser_dirs.user_data_dirs("brave") == [UDD] and browser_dirs.user_data_dirs("chrome") == []
os.environ["BROWSER_MANAGE_USER_DATA_DIRS"] = f"brave-origin={UDD}"
try:
    browser_dirs.known_user_data_dirs()
    raise AssertionError("a malformed browser=path entry must be refused, not reinterpreted")
except ValueError as e:
    assert "brave-origin" in str(e)
os.environ["BROWSER_MANAGE_USER_DATA_DIRS"] = saved

# the name the profile menu shows: GAIA name while the local name is still the default
assert pm._display_name("Profile 2", {"name": "Person 2", "gaia_name": "Abhinav Gupta", "is_using_default_name": True}) == "Abhinav Gupta"
assert pm._display_name("Profile 2", {"name": "Work", "gaia_name": "Abhinav Gupta", "is_using_default_name": False}) == "Work"
assert pm._display_name("Profile 2", {}) == "Profile 2"

# --- discovery --------------------------------------------------------------
found = pm.discover_profile("brave", WORK_ID, EXT_ID)
assert found == {"name": "Work", "directory": "Work", "user_data_dir": UDD}, found
assert pm.discover_profile("brave", PERSONAL_ID, EXT_ID)["name"] == "Personal"
assert pm.discover_profile("brave", LOST_ID, EXT_ID) is None, "with the extension id known, other extensions' storage does not count"
assert pm.discover_profile("brave", LOST_ID)["name"] == "Person 3", "without it (older extension) every storage dir is searched"
assert pm.discover_profile("brave", "3f9c", EXT_ID) is None, "a partial id is not a hit (the stored value is quoted)"
assert pm._storage_dirs(os.path.join(UDD, "Default"), "../../..") == [], "a registry extension id that is not one is never joined into a path"
DEFAULT = os.path.join(UDD, "Default")
assert pm._stored_ids(DEFAULT, EXT_ID) == {PERSONAL_ID}, "the highest sequence number is current; the copied history does not count"
storage = os.path.join(DEFAULT, pm.STORAGE_SUBDIR, EXT_ID)
write_table(os.path.join(storage, "000016.ldb"), [(50, WORK_ID)])
assert pm._stored_ids(DEFAULT, EXT_ID) == {PERSONAL_ID}, "a higher file number with an older sequence does not win"
write_table(os.path.join(storage, "000018.ldb"), [(300, None), (40, WORK_ID)])
assert pm._stored_ids(DEFAULT, EXT_ID) == set(), "the newest record is a deletion: no current id, not the older value"
os.remove(os.path.join(storage, "000018.ldb"))
write_log(os.path.join(storage, "000019.log"), 400, [WORK_ID, None])
assert pm._stored_ids(DEFAULT, EXT_ID) == set(), "a deletion as the last log record also means no current id"
write_log(os.path.join(storage, "000019.log"), 400, [PERSONAL_ID, "feed0011"])
assert pm._stored_ids(DEFAULT, EXT_ID) == {"feed0011"}, "a log record with a higher sequence is current"
os.remove(os.path.join(storage, "000019.log"))
os.remove(os.path.join(storage, "000016.ldb"))
other_key = os.path.join(storage, "000009.ldb")
write_table(other_key, [(600, "deadbeef")], key=b"sessionId")
assert pm._stored_ids(DEFAULT, EXT_ID) == {PERSONAL_ID}, "another key is not ours"
with open(other_key, "wb") as f:
    f.write(os.urandom(3000))
assert pm._stored_ids(DEFAULT, EXT_ID) == {PERSONAL_ID}, "a corrupt file is skipped"
os.remove(other_key)
assert pm.leveldb.snappy_decompress(b"\x0b\x08abc\x11\x03") == b"abcabcabcab", "an overlapping snappy copy repeats the output"
assert pm.discover_profile("brave", WORK_ID, EXT_ID)["name"] == "Work", "so Work's id is never placed in Personal"
assert pm.discover_profile("chrome", WORK_ID, EXT_ID)["name"] == "Work", "the override env applies to every browser"
assert len(pm._local_state) == 1, "Local State is parsed once per user data dir until it changes"
# the user renames a profile: the next lookup shows the new name without a restart
with open(os.path.join(UDD, "Local State"), "w") as f:
    json.dump({"profile": {"info_cache": {d: {"name": n} for d, n in {**names, "Work": "Emergent"}.items()}}}, f)
assert pm.discover_profile("brave", WORK_ID, EXT_ID)["name"] == "Emergent", "display name is read fresh, only the directory is cached"
with open(os.path.join(UDD, "Local State"), "w") as f:
    json.dump({"profile": {"info_cache": {d: {"name": n} for d, n in names.items()}}}, f)
pm._discovered.clear()

# hits are cached for the process; a miss only for MISS_TTL_S (the profile may register a moment later)
pm.discover_profile("brave", WORK_ID, EXT_ID)
shutil.rmtree(os.path.join(UDD, "Work", pm.STORAGE_SUBDIR))
assert pm.discover_profile("brave", WORK_ID, EXT_ID)["name"] == "Work", "cached hit survives the storage going away"
assert pm.discover_profile("brave", LOST_ID, EXT_ID) is None
make_profile("Work", LOST_ID)  # new profile data appears
assert pm.discover_profile("brave", LOST_ID, EXT_ID) is None, "a fresh miss is served from cache"
pm._discovered[("brave", LOST_ID, EXT_ID)] = (None, 0.0)  # MISS_TTL_S elapsed
assert pm.discover_profile("brave", LOST_ID, EXT_ID)["name"] == "Work", "an expired miss is rescanned"
pm._discovered.clear()
shutil.rmtree(os.path.join(UDD, "Work", pm.STORAGE_SUBDIR))
make_profile("Work", WORK_ID)

ACTIVE = [
    {"browser": "brave", "profile": WORK_ID, "last_seen": 1, "sock": "/x/work.sock", "extension_id": EXT_ID},
    {"browser": "brave", "profile": PERSONAL_ID, "last_seen": 1, "sock": "/x/personal.sock", "extension_id": EXT_ID},
    {"browser": "brave", "profile": LOST_ID, "last_seen": 1, "sock": "/x/lost.sock", "extension_id": EXT_ID},
]
described = pm.describe(ACTIVE)
assert [e["name"] for e in described] == ["Work", "Personal", None]
assert described[0]["id"] == f"brave-{WORK_ID}"

# --- match precedence ---------------------------------------------------------
assert match(ACTIVE, f"brave-{WORK_ID}")["profile"] == WORK_ID, "full id"
assert match(ACTIVE, WORK_ID)["profile"] == WORK_ID, "a bare id"
assert match(ACTIVE, f"chrome-{WORK_ID}") is None, "an id with the wrong browser part is not guessed at"
assert match(ACTIVE, "Work")["profile"] == WORK_ID, "display name"
assert match(ACTIVE, "Work") is ACTIVE[0], "the name tier returns the registry entry itself, not a described copy"
assert match(ACTIVE, "Default")["profile"] == PERSONAL_ID, "the profile directory works when no display name matches (Brave keeps 'Person 2' until the user renames)"
COPIED = ACTIVE + [{"browser": "chrome", "profile": WORK_ID, "last_seen": 1, "sock": "/x/copy.sock", "extension_id": EXT_ID}]
assert match(COPIED, WORK_ID) is None and pm.lookup(COPIED, WORK_ID)[1].startswith(f"Profile '{WORK_ID}' is ambiguous"), "a bare id two browsers share is ambiguous, not first-wins"
assert match(COPIED, f"brave-{WORK_ID}") is ACTIVE[0], "the full id still picks one"
assert match(ACTIVE, "personal")["profile"] == PERSONAL_ID, "display name, any case"
assert match(ACTIVE, "Writing") is None, "a profile the extension never ran in is not active"
assert match(ACTIVE, "") is None and match(ACTIVE, None) is None
assert match(ACTIVE, f"BRAVE-{WORK_ID.upper()}")["profile"] == WORK_ID, "ids match in any case"
# precedence: an exact display name beats an id that merely contains the text
TRAP = ACTIVE + [{"browser": "brave", "profile": "0badcafe", "last_seen": 1, "sock": "/x/t.sock", "extension_id": EXT_ID},
                 {"browser": "brave", "profile": "11112222", "last_seen": 1, "sock": "/x/n.sock", "extension_id": EXT_ID}]
make_profile("Media", "0badcafe")       # its id contains 'cafe'
make_profile("Named", "11112222")        # its name is 'cafe'
with open(os.path.join(UDD, "Local State"), "w") as f:
    json.dump({"profile": {"info_cache": {d: {"name": n} for d, n in {**names, "Media": "Media", "Named": "cafe"}.items()}}}, f)
assert match(TRAP, "cafe")["profile"] == "11112222", "the profile named cafe wins over the one whose id contains cafe"
assert match(TRAP, "badc")["profile"] == "0badcafe", "a part of an id still works when nothing else matches"
# two profiles with the same display name: ambiguous, never a silent first-wins
TWIN = TRAP + [{"browser": "chrome", "profile": "feedf00d", "last_seen": 1, "sock": "/x/c.sock", "extension_id": EXT_ID}]
make_profile("Twin", "feedf00d")
with open(os.path.join(UDD, "Local State"), "w") as f:
    json.dump({"profile": {"info_cache": {d: {"name": n} for d, n in {**names, "Media": "Media", "Named": "cafe", "Twin": "cafe"}.items()}}}, f)
assert match(TWIN, "cafe") is None, "ambiguous name resolves to nothing"
assert pm.lookup(TWIN, "cafe")[1] == "Profile 'cafe' is ambiguous: ['brave-11112222', 'chrome-feedf00d']. Use browser/name or the id."
assert match(TWIN, "brave-11112222")["profile"] == "11112222", "the id still disambiguates"
ipc.get_active_profiles = lambda: TWIN
err = ipc.send_extension_command("getTabs", {}, profile="cafe")["error"]
assert err.startswith("Profile 'cafe' is ambiguous: ['brave-11112222', 'chrome-feedf00d']"), err

# ipc.lookup_profile goes through the same matcher, and the not-found error lists names
ipc.get_active_profiles = lambda: ACTIVE
assert ipc.lookup_profile("work")[0]["profile"] == WORK_ID
assert ipc.lookup_profile(None)[1].startswith("no profile given"), ipc.lookup_profile(None)
assert ipc.send_extension_command("getTabs", {})["error"].startswith("no profile given"), "no profile: an immediate error, never a wait"
ipc.get_active_profiles = lambda: []
assert ipc.lookup_profile(None)[1].startswith("No browser profile is connected")
assert ipc.lookup_profile("Work")[1].startswith("No browser profile is connected"), "an empty registry is the cause to report, not a missing name"
ipc.get_active_profiles = lambda: [dict(ACTIVE[0], name="dayjob")]
assert ipc.lookup_profile("dayjob")[0]["profile"] == WORK_ID and pm.describe(ipc.get_active_profiles())[0]["name"] == "dayjob", "the popup name overrides the browser's own"
ipc.get_active_profiles = lambda: ACTIVE
err = ipc.send_extension_command("getTabs", {}, profile="nope")
assert "not found" in err["error"] and f"Work (brave-{WORK_ID})" in err["error"] and f"brave-{LOST_ID}" in err["error"], err
assert err["error"].endswith("]"), err

# recordings match frames by what the profile means, not by the spelling
key = lambda p: (lambda e: pm.entry_id(e) if e else p)(ipc.lookup_profile(p)[0])  # noqa: E731  (what capture files a frame under)
assert key("Work") == key("brave/Work") == key(f"brave-{WORK_ID}") == f"brave-{WORK_ID}", "every spelling of one profile gives one key"
assert key("gone-1") == "gone-1", "what does not resolve stays as given"
rec = lambda p: {"profile": key(p)}  # noqa: E731
assert record._same_profile(rec("Work"), key("brave/Work")) and record._same_profile(rec(""), key("Work")) and record._same_profile(rec("Work"), None)
assert not record._same_profile(rec("Work"), key("Personal"))
assert not record._same_profile(rec("gone-1"), key("gone-12")), "unresolvable: only the same spelling"
assert not record._same_profile(rec("brave"), key(f"brave-{WORK_ID}")), "an ambiguous side never matches a resolved one"

assert pm.lookup(ACTIVE, "") == (None, "Profile is required")

# an unreadable Local State is not remembered as a miss
pm._discovered.clear()
os.rename(os.path.join(UDD, "Local State"), os.path.join(UDD, "Local State.off"))
assert pm.discover_profile("brave", WORK_ID, EXT_ID) is None and ("brave", WORK_ID, EXT_ID) not in pm._discovered
os.rename(os.path.join(UDD, "Local State.off"), os.path.join(UDD, "Local State"))
assert pm.discover_profile("brave", WORK_ID, EXT_ID)["name"] == "Work"

shutil.rmtree(TMP)
print("PASS profile names from Local State + extension storage, popup names, name/id resolution")
