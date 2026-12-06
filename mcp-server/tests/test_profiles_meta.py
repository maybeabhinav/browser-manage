"""Profile names, aliases and URL routing. Run: uv run python3 tests/test_profiles_meta.py (or .venv/bin/python)."""

import asyncio
import json
import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

TMP = tempfile.mkdtemp()
UDD = os.path.join(TMP, "Brave-Origin")
CFG = os.path.join(TMP, "config")
os.environ["BROWSER_MANAGE_USER_DATA_DIRS"] = UDD
os.environ["BROWSER_MANAGE_CONFIG_DIR"] = CFG
os.environ["TAB_MANAGER_DIR"] = os.path.join(TMP, "ipc")
os.makedirs(CFG)
os.makedirs(os.environ["TAB_MANAGER_DIR"])

import browser_dirs  # noqa: E402
import profiles_meta as pm  # noqa: E402


def match(entries, wanted, partial=True):
    """The resolved entry, or None (what every tool does through ipc.lookup_profile)."""
    return pm.lookup(entries, wanted, partial)[0]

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
assert described[0]["id"] == f"brave-{WORK_ID}" and described[0]["aliases"] == []

# --- aliases + match precedence ----------------------------------------------
with open(os.path.join(CFG, "aliases.json"), "w") as f:
    json.dump({"job": f"Brave-{WORK_ID.upper()}", "Me": f"brave-{PERSONAL_ID}"}, f)
assert pm.describe(ACTIVE)[0]["aliases"] == ["job"], "alias values match ids in any case, in listing as in lookup"
assert match(ACTIVE, f"brave-{WORK_ID}")["profile"] == WORK_ID, "full id"
assert match(ACTIVE, WORK_ID)["profile"] == WORK_ID, "id part (legacy substring match)"
assert match(ACTIVE, "job")["profile"] == WORK_ID, "alias"
assert match(ACTIVE, "me")["profile"] == PERSONAL_ID, "alias is case-insensitive"
with open(os.path.join(CFG, "aliases.json"), "w") as f:
    json.dump({"job": f"Brave-{WORK_ID.upper()}", "Me": f"brave-{PERSONAL_ID}", "short": WORK_ID[:4]}, f)
assert match(ACTIVE, "short") is None, "an alias value is an id; a part of one is not honoured (and not listed)"
entry, why = pm.lookup(ACTIVE, "short")
assert entry is None and why.startswith("Alias 'short' -> 3f9c is not active"), why
with open(os.path.join(CFG, "aliases.json"), "w") as f:
    f.write('{"job": "brave-x",}')
assert pm.lookup(ACTIVE, "job")[1].startswith("aliases config: ") and "aliases.json" in pm.lookup(ACTIVE, "job")[1], "a broken aliases.json is named, not ignored"
assert asyncio.run(dispatch("browser_list_profiles", {}))[0].text.startswith("Error: aliases config"), "listing says so too"
with open(os.path.join(CFG, "aliases.json"), "w") as f:
    json.dump({"job": 5}, f)
assert "alias -> profile id strings" in pm.lookup(ACTIVE, "job")[1]
with open(os.path.join(CFG, "aliases.json"), "w") as f:
    json.dump({"Work": f"brave-{WORK_ID}", "work": f"brave-{PERSONAL_ID}"}, f)
assert "clash" in pm.lookup(ACTIVE, "work")[1], "two aliases that differ only by case are refused"
with open(os.path.join(CFG, "aliases.json"), "w") as f:
    json.dump({"job": f"Brave-{WORK_ID.upper()}", "Me": f"brave-{PERSONAL_ID}", "b": "brave-11111111", "old": f"chrome-{WORK_ID}"}, f)
assert pm.lookup(ACTIVE, "b")[1].startswith("Alias 'b' -> brave-11111111 is not active"), "an offline alias never falls through to another profile"
assert pm.lookup(ACTIVE, "old")[1].startswith("Alias 'old' -> chrome-"), "an alias with another browser's prefix is not guessed at"
with open(os.path.join(CFG, "aliases.json"), "w") as f:
    json.dump({"job": f"Brave-{WORK_ID.upper()}", "Me": f"brave-{PERSONAL_ID}", "b": "brave-11111111", "bare": WORK_ID}, f)
assert match(ACTIVE, "bare")["profile"] == WORK_ID, "a bare profile id survives a browser rename"
assert pm.describe(ACTIVE)[0]["aliases"] == ["bare", "job"], "and is listed on the profile it resolves to"
assert match(ACTIVE, WORK_ID)["profile"] == WORK_ID and match(ACTIVE, WORK_ID, partial=False)["profile"] == WORK_ID, "a bare id is exact, so routing may use it"
assert match(ACTIVE, f"chrome-{WORK_ID}") is None and match(ACTIVE, f"chrome-{WORK_ID}", partial=False) is None, "an id with the wrong browser part is not guessed at"
assert match(ACTIVE, "b") is None
assert match(ACTIVE, "Work")["profile"] == WORK_ID, "display name"
assert match(ACTIVE, "Work") is ACTIVE[0], "the name tier returns the registry entry itself, not a described copy"
assert match(ACTIVE, "Default")["profile"] == PERSONAL_ID, "the profile directory works when no display name matches (Brave keeps 'Person 2' until the user renames)"
assert match(ACTIVE, "default", partial=False)["profile"] == PERSONAL_ID, "so a routing target may name the directory"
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
assert match(TRAP, "badc", partial=False) is None, "routing targets may not use a part of an id"
assert match(TRAP, "cafe", partial=False)["profile"] == "11112222"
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
assert err["error"].endswith(f"Aliases live in {CFG}/aliases.json"), err

# --- routing ----------------------------------------------------------------
assert pm.load_routing() is None, "no file, no routing"
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('''
default = "Personal"

[[rules]]
host = "github.com"
target = "Work"

[[rules]]
host = "*.corp.example"
target = "job"

[[rules]]
prefix = "https://mail.example.com/u/1/"
target = "Work"

[[rules]]
pattern = "https://*.notion.site/*"
target = "Personal"
''')
routing = pm.load_routing()
assert routing["default"] == "Personal" and len(routing["rules"]) == 4
r = pm.route_url("https://github.com/org/repo", routing)
assert r["target"] == "Work" and r["rule"]["host"] == "github.com"
assert pm.route_url("https://gist.github.com/x", routing)["target"] == "Work", "subdomain of a bare host matches"
assert pm.route_url("https://notgithub.com/x", routing)["target"] == "Personal", "suffix without a dot is not a match"
assert pm.route_url("https://app.corp.example/", routing)["target"] == "job"
assert pm.route_url("https://corp.example/", routing)["target"] == "Personal", "*.host excludes the bare host"
assert pm.route_url("https://mail.example.com/u/1/inbox", routing)["target"] == "Work"
assert pm.route_url("https://mail.example.com/u/0/inbox", routing)["target"] == "Personal", "prefix must match whole"
assert pm.route_url("https://team.notion.site/page", routing)["target"] == "Personal"
assert pm.route_url("HTTPS://Mail.Example.com/u/1/x", routing)["target"] == "Work", "scheme and host compare in lower case for prefix rules"
upper = pm.parse_routing({"rules": [{"prefix": "HTTPS://Mail.Example.com/u/1/", "target": "Work"}, {"pattern": "https://*.Notion.site/*", "target": "Personal"}]})
assert pm.route_url("https://mail.example.com/u/1/x", upper)["target"] == "Work", "a rule copied with capitals still matches"
assert pm.route_url("https://team.notion.site/p", upper)["target"] == "Personal"
assert pm._normalize("HTTPS://User:PassWord@Host.Example/P")[0] == "https://User:PassWord@host.example/P", "only the host is folded"
assert pm._normalize("https://x.example/search?")[0] == "https://x.example/search?", "a trailing ? or # is kept, so a prefix rule stays as narrow as written"
assert pm._normalize("https://x.example/p#")[0] == "https://x.example/p#"
assert pm._normalize("mailto:Someone@Example.com")[0] == "mailto:Someone@Example.com", "no netloc: nothing folded"
narrow = pm.parse_routing({"rules": [{"prefix": "https://x.example/search?", "target": "Work"}], "default": "Personal"})
assert pm.route_url("https://x.example/searchlogs", narrow)["target"] == "Personal"
assert pm.route_url("https://x.example/search?q=1", narrow)["target"] == "Work"
assert pm.route_url("https://mail.example.com/U/1/x", routing)["target"] == "Personal", "the path keeps its case"
assert pm.route_url("chrome://settings", routing) == {"target": "Personal", "rule": None}, "no host: default"
assert pm.route_url("http://[::1", routing) == {"target": "Personal", "rule": None}, "an unparsable URL routes to the default, no exception"
assert pm.route_url("https://x.example/", {"default": "Personal", "rules": []})["target"] == "Personal"
assert pm.route_url("  https://mail.example.com/u/1/inbox ", routing)["target"] == "Work", "surrounding whitespace is ignored, the URL is not garbled"
assert pm.route_url(5, routing) == {"target": "Personal", "rule": None}, "a non-string routes to the default, no exception"
assert pm.route_url("https://github.com\\@x.example/", routing)["target"] == "Work", "a backslash is a slash to the browser: the host is github.com"
for odd in ("https://%67ithub.com/x", "https:github.com/x", "https:///github.com/x", "HTTPS:/github.com/x"):
    assert pm.route_url(odd, routing)["target"] == "Work", (odd, "a browser reads this host as github.com")
assert pm.route_url("mailto:github.com", routing)["target"] == "Personal", "a non-special scheme is left alone"
assert pm.route_url("https://ＧＩＴＨＵＢ.com/x", routing)["target"] == "Work", "a full-width host is github.com to a browser"
assert pm.route_url("https://mail.example.com/u/0/../1/inbox", routing)["target"] == "Work", "dot segments are removed before a prefix rule is tried"
assert pm._normalize("https://x.example/a/./b/../c?q=/../d#f")[0] == "https://x.example/a/c?q=/../d#f", "only the path is normalised"
assert pm._normalize("https://User:PassWord@Host.Example:8443/P")[0] == "https://User:PassWord@host.example:8443/P", "user info and port stay"
assert pm._normalize("https://bücher.example/x")[1] == "xn--bcher-kva.example", "the host is what the browser sends"
res = asyncio.run(dispatch("browser_route_urls", {"urls": [5]}))
assert res[0].text == "Error: urls must be a non-empty list of URL strings"
assert asyncio.run(dispatch("browser_route_urls", {}))[0].text.startswith("Error: urls")
assert pm.route_url("https://x/", {"default": None, "rules": []}) == {"target": None, "rule": None}

for bad in ({"rules": [{"host": "a"}]}, {"rules": [{"target": "x"}]}, {"rules": [{"host": ["a", "b"], "target": "x"}]},
            {"rules": [{"host": "a", "target": 1}]}, {"rules": [{"prefix": "", "target": "x"}]}, {"default": ["x"]},
            {"rules": [{"host": "a", "prefix": "https://a/x", "target": "x"}]},  # two matchers: AND or OR? refuse
            {"rules": [{"host": ".corp.example", "target": "x"}]}, {"rules": [{"host": "corp.example/x", "target": "x"}]},
            {"rules": [{"prefix": "mail.google.com/u/1/", "target": "x"}]},  # could never match: say so now
            {"rules": [{"host": "git*.com", "target": "x"}]}, {"rules": [{"host": "*", "target": "x"}]}, {"rules": [{"host": "a-", "target": "x"}]},
            {"rules": 1}, {"rules": False}):  # not an array of tables
    try:
        pm.parse_routing(bad)
        raise AssertionError(f"accepted invalid rule {bad}")
    except ValueError:
        pass

# --- open_tabs follows the routing when no profile is given ------------------
SENT = []


def fake_send(action, payload, timeout=10, profile=None):
    SENT.append((action, profile, list(payload.get("urls", []))))
    if action == "openTabs":
        return {"opened": len(payload["urls"]), "tabIds": list(range(len(payload["urls"]))),
                "tabs": [{"tabId": i, "url": u} for i, u in enumerate(payload["urls"])]}
    return []


def patch_send(fn):
    """Route the entry transport tabs.py uses into one fake keyed by the resolved id."""
    tabs.send_to_entry = lambda entry, action, payload, timeout=10: fn(action, payload, timeout, pm.entry_id(entry))


patch_send(fake_send)
out = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a", "https://x.example/", "https://github.com/b"]}))
assert [s[1] for s in SENT] == [f"brave-{WORK_ID}", f"brave-{PERSONAL_ID}"], ("routed opens go out under the canonical id", SENT)
assert SENT[0][2] == ["https://github.com/a", "https://github.com/b"], "routed URLs keep their order per profile"
assert len(out) == 2 and out[0].text == "[Work] Opened 2 tabs; [Personal] Opened 1 tabs", [t.text for t in out]
opened = json.loads(out[1].text)
assert [t["profile"] for t in opened] == [f"brave-{WORK_ID}"] * 2 + [f"brave-{PERSONAL_ID}"], "tabs carry the canonical id, not the routing target"
assert opened[2]["url"] == "https://x.example/"

# a target no active profile answers to: nothing opens anywhere, one error line
SENT.clear()
with open(os.path.join(CFG, "routing.toml"), "a") as f:
    f.write('\n[[rules]]\nhost = "intranet.example"\ntarget = "Wrok"\n')
out = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a", "https://intranet.example/"]}))
assert SENT == [] and len(out) == 1 and out[0].text.startswith("Error: routing targets: Profile 'Wrok' not found"), (SENT, [t.text for t in out])

# a target that is only a part of an id is a typo in a routing file, not a match
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('default = "Personal"\n[[rules]]\nhost = "github.com"\ntarget = "3f9c"\n')
out = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a"]}))
assert SENT == [] and out[0].text == "Error: routing targets: Profile '3f9c' must be an exact id, alias or display name here (a part of an id is not enough).", [t.text for t in out]

# no default and a URL no rule covers: the no-profile error
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('[[rules]]\nhost = "github.com"\ntarget = "Work"\n')
out = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a", "https://x.example/"]}))
assert SENT == [] and out[0].text.startswith("Error: routing targets: no profile given") and "['https://x.example/']" in out[0].text, [t.text for t in out]

# one request focuses one tab: only the first routed profile keeps `active`
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('default = "Personal"\n[[rules]]\nhost = "github.com"\ntarget = "Work"\n')
SENT_PAYLOADS = []
def recording_send(action, payload, timeout=10, profile=None):
    SENT_PAYLOADS.append((profile, payload.get("active")))
    return fake_send(action, payload, timeout, profile)
patch_send(recording_send)
asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a", "https://x.example/"], "active": True, "allow_focus": True}))
assert SENT_PAYLOADS == [(f"brave-{WORK_ID}", True), (f"brave-{PERSONAL_ID}", False)], SENT_PAYLOADS
patch_send(fake_send)
SENT.clear()

# "" is unset, like a missing key
SENT.clear()
asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a"], "profile": ""}))
assert [s[1] for s in SENT] == [f"brave-{WORK_ID}"], "an empty profile string follows the routing like an absent one"

# a null reply from the host is an error line, not a crash
patch_send(lambda action, payload, timeout=10, profile=None: None)
out = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a"], "profile": "Work"}))
assert len(out) == 1 and out[0].text.startswith("Error: unexpected result"), [t.text for t in out]
patch_send(fake_send)

# a timed-out profile is named, whichever transport was used
ipc._transport = lambda entry, action, payload, timeout: {"error": ipc.TIMEOUT_ERROR}
r = ipc.send_to_entry(ACTIVE[0], "getTabs", {})
assert r["error"].startswith("extension unresponsive (last pong") and "host pid" in r["error"], r
assert ipc.send_extension_command("getTabs", {}, profile="Work")["error"] == r["error"]

# a later profile failing still reports the tabs already opened
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('default = "Personal"\n[[rules]]\nhost = "github.com"\ntarget = "Work"\n')
def failing_send(action, payload, timeout=10, profile=None):
    if profile == f"brave-{PERSONAL_ID}":
        return {"error": "extension unresponsive (last pong 400s ago, host pid 1)"}
    return fake_send(action, payload, timeout, profile)
patch_send(failing_send)
out = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a", "https://x.example/"]}))
assert out[0].text.startswith("Error: extension unresponsive") and "(profile Personal; 1 tabs already opened" in out[0].text, out[0].text
assert [t["url"] for t in json.loads(out[1].text)] == ["https://github.com/a"], "the Work tab's id is still returned"
patch_send(fake_send)

SENT.clear()
asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a"], "profile": "Personal"}))
assert SENT == [("openTabs", f"brave-{PERSONAL_ID}", ["https://github.com/a"])], "an explicit profile beats the rules and goes out resolved"

SENT.clear()
os.remove(os.path.join(CFG, "routing.toml"))
out = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a"]}))
assert SENT == [] and out[0].text.startswith("Error: no profile given"), "no routing file: say so at once"

# two targets that mean one profile open as one batch
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('default = "Personal"\n[[rules]]\nhost = "github.com"\ntarget = "Work"\n[[rules]]\nhost = "gitlab.com"\ntarget = "job"\n')
SENT.clear()
out = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/a", "https://x.example/", "https://gitlab.com/b"]}))
assert [s[1:] for s in SENT] == [(f"brave-{WORK_ID}", ["https://github.com/a", "https://gitlab.com/b"]), (f"brave-{PERSONAL_ID}", ["https://x.example/"])], SENT
assert out[0].text == "[Work] Opened 2 tabs; [Personal] Opened 1 tabs", out[0].text
SENT.clear()
out = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://github.com/1", "https://gitlab.com/2", "https://github.com/3"]}))
assert SENT[0][2] == ["https://github.com/1", "https://gitlab.com/2", "https://github.com/3"], ("tabs open in input order, not grouped by rule", SENT)
os.remove(os.path.join(CFG, "routing.toml"))

# browser_route_urls is the dry run
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('default = "Personal"\n[[rules]]\nhost = "github.com"\ntarget = "Work"\n')
res = json.loads(asyncio.run(dispatch("browser_route_urls", {"urls": ["https://github.com/a", "https://x/"]}))[0].text)
assert [r["target"] for r in res] == ["Work", "Personal"] and res[1]["rule"] is None
assert [r["profile"] for r in res] == [f"brave-{WORK_ID}", f"brave-{PERSONAL_ID}"] and "error" not in res[0], "the dry run resolves each target like open_tabs would"
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('default = "Personal"\n[[rules]]\nhost = "github.com"\ntarget = "Wrok"\n')
res = json.loads(asyncio.run(dispatch("browser_route_urls", {"urls": ["https://github.com/a"]}))[0].text)
assert res[0]["profile"] is None and res[0]["error"].startswith("Profile 'Wrok' not found"), "a typo shows up in the preview, not only when opening"
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('[[rules]]\nhost = "github.com"\n')
assert asyncio.run(dispatch("browser_route_urls", {"urls": ["https://x/"]}))[0].text.startswith("Error: routing config")
with open(os.path.join(CFG, "routing.toml"), "w") as f:
    f.write('default = "Personal"\n[[rules]\n')
msg = asyncio.run(dispatch("browser_route_urls", {"urls": ["https://x/"]}))[0].text
assert msg.startswith("Error: routing config: ") and "routing.toml" in msg, msg
os.chmod(os.path.join(CFG, "routing.toml"), 0)
if os.geteuid() != 0:
    msg = asyncio.run(dispatch("browser_open_tabs", {"urls": ["https://x/"]}))[0].text
    assert msg.startswith("Error: routing config: cannot read") and "routing.toml" in msg, msg
os.chmod(os.path.join(CFG, "routing.toml"), 0o600)

# recordings match frames by what the profile means, not by the spelling
key = lambda p: (lambda e: pm.entry_id(e) if e else p)(ipc.lookup_profile(p)[0])  # noqa: E731  (what capture files a frame under)
assert key("Work") == key("job") == key(f"brave-{WORK_ID}") == f"brave-{WORK_ID}", "every spelling of one profile gives one key"
assert key("gone-1") == "gone-1", "what does not resolve stays as given"
rec = lambda p: {"profile": key(p)}  # noqa: E731
assert record._same_profile(rec("Work"), key("job")) and record._same_profile(rec(""), key("Work")) and record._same_profile(rec("Work"), None)
assert not record._same_profile(rec("Work"), key("Personal"))
assert not record._same_profile(rec("gone-1"), key("gone-12")), "unresolvable: only the same spelling"
assert not record._same_profile(rec("brave"), key(f"brave-{WORK_ID}")), "an ambiguous side never matches a resolved one"

assert pm.lookup(ACTIVE, "") == (None, "Profile is required")

# a tool resolves its profile argument once: an alias edited between two commands cannot redirect the second
with open(os.path.join(CFG, "aliases.json"), "w") as f:
    json.dump({"job": f"brave-{WORK_ID}"}, f)
SEEN = []
tabs.send_to_entry = lambda entry, action, payload, timeout=10: (SEEN.append((action, pm.entry_id(entry))), {"opened": 1, "tabIds": [1], "tabs": [{"tabId": 1, "url": "u"}]} if action == "openTabs" else [])[1]
original_lookup = tabs.lookup_profile
def swapping_lookup(profile=None, partial=True):
    with open(os.path.join(CFG, "aliases.json"), "w") as f:  # the alias moves while the tool runs
        json.dump({"job": f"brave-{PERSONAL_ID}"}, f)
    return original_lookup(profile, partial)
tabs.lookup_profile = swapping_lookup
asyncio.run(dispatch("browser_open_tabs", {"urls": ["u"], "profile": "job", "group": "G"}))
assert {e for _, e in SEEN} == {f"brave-{WORK_ID}"}, ("every command went to the profile 'job' meant when the call started", SEEN)
tabs.lookup_profile = original_lookup
with open(os.path.join(CFG, "aliases.json"), "w") as f:
    json.dump({"job": f"Brave-{WORK_ID.upper()}", "Me": f"brave-{PERSONAL_ID}", "b": "brave-11111111", "bare": WORK_ID}, f)

# an unreadable Local State is not remembered as a miss
pm._discovered.clear()
os.rename(os.path.join(UDD, "Local State"), os.path.join(UDD, "Local State.off"))
assert pm.discover_profile("brave", WORK_ID, EXT_ID) is None and ("brave", WORK_ID, EXT_ID) not in pm._discovered
os.rename(os.path.join(UDD, "Local State.off"), os.path.join(UDD, "Local State"))
assert pm.discover_profile("brave", WORK_ID, EXT_ID)["name"] == "Work"

shutil.rmtree(TMP)
print("PASS profile names from Local State + extension storage, aliases, name/alias/id resolution, routing rules, open_tabs routing")
