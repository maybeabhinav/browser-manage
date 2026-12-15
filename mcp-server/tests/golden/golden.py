"""Tool goldens (architecture.md §4.2a): the case format, path placeholders, file snapshots and the comparison, stdlib only."""

# A case (tests/golden/tools/<tool>.json holds {"tool", "cases": [...]}):
#   name, source       where it came from (a BASE test's file:line, or "explicit:<what>")
#   tool, args         the call, as a client sends it (raw: the pipeline prepares it)
#   replies            [{action, reply}]: what the extension port answered each call, in order (FakeExtension serves these:
#                      the next one scripted for the action, the last one repeating)
#   wire               only for transport cases (timeouts, recovery): the socket-level exchange BASE had, pings and resends
#                      included, as [{action, payload, wait_s, transfer_s, reply}]; a reply {"error": TIMEOUT_ERROR} took
#                      its whole wait_s on the clock
#   profiles           the registry's connected profiles (ExtensionPort.profiles())
#   clock              {time, monotonic}: FakeClock's start
#   gh                 {"owner/repo/pull/N": state}: what `gh pr view` answers (others: unknown)
#   files              {path: snapshot} to create before the call (paths use the placeholders below)
#   expect             {content: [text | {"image": mime, "sha256", "len"}], is_error, calls: [[action, payload, wait_s]],
#                       files: {path: snapshot after the call, file bytes as their sha256},
#                       profiles_called: [profile per call] (only when a case calls several profiles: search_all_tabs),
#                       gh_calls: [argv of each `gh` run, sorted] (when PR status was asked)}
# A replay must run with TZ=UTC (console/network times and recording status print local times), and not as root: two
# upload cases chmod a file to 0 and expect it unreadable. A request over 1 MiB is refused by BASE's own size check
# before the scripted reply (its golden reply is that refusal).
# A string of 64 KiB or more that repeats a short unit (size-limit cases) is stored as {"$repeat", "times", "tail"};
# load_cases() expands it.
# Paths are written with placeholders, replaced by the replaying run's own dirs: <RUN> (the run dir), <TMP> (a scratch dir
# for the case's files), <~TMP> (that same dir written ~/..., which tools expand), <ROOT> (the repo checkout), <HOME>.
# Random parts of the server's own file names are normalized. A case using <~TMP> needs a <TMP> under HOME: a replay
# whose scratch dir is elsewhere skips it (needs_home_tmp()).

import base64
import hashlib
import json
import os
import re
import shutil
import stat
from typing import Any

GOLDEN_DIR = os.path.dirname(os.path.abspath(__file__))
TOOLS_DIR = os.path.join(GOLDEN_DIR, "tools")
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(GOLDEN_DIR)))
PLACEHOLDERS = ("<RUN>", "<TMP>", "<~TMP>", "<ROOT>", "<HOME>")
TIMEOUT_ERROR = "timeout waiting for extension"
# Files bigger than this aren't snapshotted with their bytes (only their size)
SNAPSHOT_MAX_BYTES = 1 << 20
# The server's own run-dir names: tab-manager-shot-<tab>-<ts>-<random>.<ext>, tab-manager-rec-<tab>-p<pid>-<random>,
# and the temp file of an atomic overwrite
_RANDOM_NAME = re.compile(r"(tab-manager-(?:shot|rec)-\d+-(?:p<pid>-|\d+-))[a-z0-9_]{8}")
_PID = re.compile(r"(tab-manager-rec-\d+-p)\d+-")
# Python's own binascii error text differs between versions (3.10: 'Non-base64 digit found', 3.13: 'Only base64 data
# is allowed'): the detail after BASE's fixed prefix is a placeholder
_BINASCII = re.compile(r"(isn't valid base64: )(?:Only base64 data is allowed|Non-base64 digit found|[^;]*padding[^;]*)(;)")


# Strings this long are stored as {"$repeat": unit, "times": n, "tail": rest} when they repeat a short unit (size tests)
COMPACT_MIN = 1 << 16


def compact(value: Any) -> Any:
    """value with every long repetitive string written as {"$repeat", "times", "tail"} (expand() undoes it)."""
    if isinstance(value, str) and len(value) >= COMPACT_MIN:
        found = _period(value)
        return {"$repeat": value[:found[0]], "times": found[1], "tail": value[found[0] * found[1]:]} if found else value
    if isinstance(value, list):
        return [compact(v) for v in value]
    if isinstance(value, dict):
        return {k: compact(v) for k, v in value.items()}
    return value


def _period(value: str) -> tuple[int, int] | None:
    """(unit length, times) when value is a unit of at most 64 chars repeated, then a tail under 256 chars; else None."""
    head = value[:4096]
    for p in range(1, 65):
        if head[p:] != head[:-p]:
            continue
        times = len(value) // p
        while times > 1 and len(value) - p * times < 256:
            # The first p * times chars repeat the unit when shifting them by p changes nothing
            if value[p:p * times] == value[:p * (times - 1)]:
                return p, times
            times -= 1
    return None


def expand(value: Any) -> Any:
    """value with every compact() string written out again."""
    if isinstance(value, dict):
        if set(value) == {"$repeat", "times", "tail"}:
            return value["$repeat"] * value["times"] + value["tail"]
        return {k: expand(v) for k, v in value.items()}
    if isinstance(value, list):
        return [expand(v) for v in value]
    return value


def load_cases(tool: str | None = None) -> list[dict[str, Any]]:
    """Every case of every tool (or of one tool), in file order, long strings expanded."""
    cases = []
    for name in sorted(os.listdir(TOOLS_DIR)) if os.path.isdir(TOOLS_DIR) else []:
        if not name.endswith(".json") or (tool and name != f"{tool}.json"):
            continue
        with open(os.path.join(TOOLS_DIR, name), encoding="utf-8") as f:
            cases.extend(expand(json.load(f)["cases"]))
    return cases


def home_form(path: str, home: str) -> str:
    """path written ~/... when it is inside home, else '' (it has no such form)."""
    rel = os.path.relpath(path, home)
    return "" if rel == os.curdir or rel.startswith(os.pardir) else f"~/{rel}"


def dirs_map(run: str, tmp: str, root: str = ROOT, home: str | None = None) -> dict[str, str]:
    """placeholder -> real dir for one replaying run ('' for <~TMP> when tmp is not under home)."""
    home = home or os.path.expanduser("~")
    return {"<RUN>": run, "<TMP>": tmp, "<~TMP>": home_form(tmp, home), "<ROOT>": root, "<HOME>": home}


def needs_home_tmp(case: dict[str, Any]) -> bool:
    """Whether the case writes its scratch dir as ~/... (a replay can run it only with a <TMP> under HOME)."""
    return "<~TMP>" in json.dumps(case)


def substitute(value: Any, dirs: dict[str, str]) -> Any:
    """value with every placeholder replaced by its real dir (strings anywhere inside lists and dicts, keys too)."""
    if isinstance(value, str):
        for ph, real in dirs.items():
            if ph in value and not real:
                raise ValueError(f"{ph} has no real form here (see needs_home_tmp)")
            value = value.replace(ph, real)
        return value
    if isinstance(value, list):
        return [substitute(v, dirs) for v in value]
    if isinstance(value, dict):
        return {substitute(k, dirs): substitute(v, dirs) for k, v in value.items()}
    return value


def normalize(value: Any, dirs: dict[str, str]) -> Any:
    """value with real dirs written as placeholders (longest dir first) and random run-dir name parts as <pid>/<rand>."""
    if isinstance(value, str):
        for ph, real in sorted(dirs.items(), key=lambda kv: -len(kv[1])):
            if real:
                value = value.replace(real, ph)
        value = _PID.sub(r"\1<pid>-", value)
        value = _BINASCII.sub(r"\1<binascii>\2", value)
        return _RANDOM_NAME.sub(r"\1<rand>", value)
    if isinstance(value, list):
        return [normalize(v, dirs) for v in value]
    if isinstance(value, dict):
        return {normalize(k, dirs): normalize(v, dirs) for k, v in value.items()}
    return value


def snapshot(path: str, dirs: dict[str, str] | None = None, hashed: bool = False) -> dict[str, Any]:
    """What is at path: {kind: missing|file|dir|symlink|fifo|other, ...} (a file's mode, links and bytes, or their sha256 when hashed; a dir's files)."""
    try:
        st = os.lstat(path)
    except OSError:
        parent = os.path.dirname(path)
        return {"kind": "missing", "parent": "dir" if os.path.isdir(parent) else "missing"}
    if stat.S_ISLNK(st.st_mode):
        target = os.readlink(path)
        return {"kind": "symlink", "target": normalize(target, dirs) if dirs else target}
    if stat.S_ISDIR(st.st_mode):
        entries = {}
        for name in sorted(os.listdir(path)):
            full = os.path.join(path, name)
            if os.path.isfile(full) and not os.path.islink(full):
                entries[name] = _file(full, os.lstat(full), hashed)
        return {"kind": "dir", "entries": entries}
    if stat.S_ISREG(st.st_mode):
        return _file(path, st, hashed)
    return {"kind": "fifo" if stat.S_ISFIFO(st.st_mode) else "other"}


def _file(path: str, st: os.stat_result, hashed: bool) -> dict[str, Any]:
    """A regular file's snapshot: its bytes (base64), or their sha256 when hashed."""
    out: dict[str, Any] = {"kind": "file", "mode": oct(st.st_mode & 0o777), "size": st.st_size}
    if st.st_nlink > 1:
        out["links"] = st.st_nlink
    if hashed or st.st_size <= SNAPSHOT_MAX_BYTES:
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError as e:
            out["unreadable"] = e.strerror or str(e)
            return out
        if hashed:
            out["sha256"] = hashlib.sha256(data).hexdigest()
        else:
            out["b64"] = base64.b64encode(data).decode("ascii")
    return out


def materialize(files: dict[str, dict[str, Any]], dirs: dict[str, str]) -> None:
    """Create the case's files (placeholders substituted); only under <TMP> and <RUN>, never in the checkout or home."""
    allowed = [dirs["<TMP>"], dirs["<RUN>"]]
    for raw, snap in sorted(files.items()):
        path = substitute(raw, dirs)
        if not any(path == a or path.startswith(a.rstrip(os.sep) + os.sep) for a in allowed):
            continue
        kind = snap["kind"]
        if kind == "missing":
            if snap.get("parent") == "dir":
                os.makedirs(os.path.dirname(path), exist_ok=True)
            continue
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if kind == "dir":
            os.makedirs(path, exist_ok=True)
            for name, entry in snap.get("entries", {}).items():
                _write(os.path.join(path, name), entry)
        elif kind == "file":
            _write(path, snap)
        elif kind == "symlink":
            if os.path.lexists(path):
                os.unlink(path)
            os.symlink(substitute(snap["target"], dirs), path)
        elif kind == "fifo" and not os.path.lexists(path):
            os.mkfifo(path, 0o600)


def _write(path: str, snap: dict[str, Any]) -> None:
    """A snapshotted file back on disk, its bytes and mode (an unsnapshotted big file: zeros of its size)."""
    data = base64.b64decode(snap["b64"]) if "b64" in snap else b"\0" * int(snap.get("size", 0))
    with open(path, "wb") as f:
        f.write(data)
    os.chmod(path, int(snap.get("mode", "0o600"), 8))


def clear_dir(path: str) -> None:
    """Empty a dir, keeping the dir itself."""
    for name in os.listdir(path):
        full = os.path.join(path, name)
        if os.path.isdir(full) and not os.path.islink(full):
            shutil.rmtree(full, ignore_errors=True)
        else:
            os.unlink(full)


def image_marker(mime: str | None, data: str) -> dict[str, Any]:
    """An image block as golden content compares it: its type, and the sha256 and length of its base64 text."""
    return {"image": mime, "sha256": hashlib.sha256(data.encode("ascii", "replace")).hexdigest(), "len": len(data)}


def content_json(content: Any) -> list[Any]:
    """MCP content blocks as golden content: text as a string, an image as image_marker()."""
    out: list[Any] = []
    for block in content:
        if getattr(block, "type", None) == "image":
            out.append(image_marker(getattr(block, "mime_type", None) or getattr(block, "mimeType", None), block.data))
        else:
            out.append(block.text)
    return out


def _round(value: Any) -> Any:
    """Every number (not a bool) as a float rounded to 6 places: waits compare by value (80 == 80.0), in any summing order."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return round(float(value), 6)
    if isinstance(value, list):
        return [_round(v) for v in value]
    if isinstance(value, dict):
        return {k: _round(v) for k, v in value.items()}
    return value


def compare(expect: dict[str, Any], got: dict[str, Any], keys: tuple[str, ...] = ("content", "is_error", "calls", "files")) -> list[str]:
    """The differences between a case's expect and a replay's result (both normalized), one line each; [] when equal."""
    diffs = []
    for key in keys:
        if key not in expect:
            continue
        a, b = _round(expect[key]), _round(got.get(key))
        # Payload key order is no one's contract (the extension reads keys); content text is compared byte for byte
        loose = key in ("calls", "files")
        if json.dumps(a, sort_keys=loose) != json.dumps(b, sort_keys=loose):
            diffs.append(f"{key}: expected {json.dumps(a)[:600]}\n         got      {json.dumps(b)[:600]}")
    return diffs
