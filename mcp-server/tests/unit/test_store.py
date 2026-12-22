"""files/store.py: safe writes (F5-F8) and the run dir's own files (F9). Run: cd mcp-server && uv run python3 tests/unit/test_store.py"""

# Real files in private temp dirs. Two failure modes need the OS's help: a write past RLIMIT_FSIZE (EFBIG, as on a full
# disk; Python ignores SIGXFSZ) and a FAT/exFAT/SMB volume, which reports rwx on every file: no such volume here, so that
# check wraps os.fstat for the length of its write_out calls (another makes it fail, as a failing disk would). A symlink
# planted between write_out's link check and its open can't be timed either: os.path.islink says no for that one path.
# Those stdlib wrappers are the only patches here; no server module is patched. Two more races (a hard link made just after the open, a file made just before it)
# are timed by an audit hook (sys.addaudithook, the interpreter's own 'open' events of os.open and os.fdopen) that a
# check arms for one path: it replaces nothing. A hook that raises fails the open: that is how the first open gets EMFILE.
import base64
import contextlib
import errno
import io
import os
import resource
import stat
import subprocess
import sys
import tempfile
import threading
from collections.abc import Iterator
from typing import Any

from PIL import Image

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

import fakes  # noqa: E402

from browser_manage.files import store  # noqa: E402
from browser_manage.files.policy import CODE_REFUSAL  # noqa: E402
from browser_manage.files.store import RunDirFiles  # noqa: E402

QUARANTINE = "com.apple.quarantine"
# What the audit hook does next: kind 'link', 'appear' or 'swap' for path (None: nothing), and whether it did
RACE: dict[str, Any] = {"kind": None, "path": "", "mode": 0, "at": (), "to": "", "fired": False}
ORIGINAL = b"#!/bin/sh\necho original long script\n"


def write_out(path: str, data: bytes, overwrite: bool = False, own: bool = False) -> str | None:
    """files.store.write_out with this run dir (the policy's guarded run dir)."""
    return store.write_out(path, data, kit.RUN, overwrite=overwrite, own=own)


def read(path: str) -> bytes:
    """A file's bytes."""
    with open(path, "rb") as f:
        return f.read()


def mode(path: str) -> int:
    """A file's permission bits."""
    return os.stat(path).st_mode & 0o777


@contextlib.contextmanager
def file_size_limit(n: int) -> Iterator[None]:
    """Writes past n bytes fail (EFBIG) inside the block, as on a full disk."""
    soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
    resource.setrlimit(resource.RLIMIT_FSIZE, (n, hard))
    try:
        yield
    finally:
        resource.setrlimit(resource.RLIMIT_FSIZE, (soft, hard))


@contextlib.contextmanager
def rwx_volume() -> Iterator[None]:
    """Every fstat reports the execute bits, as FAT/exFAT/SMB volumes do for every file (one just made too)."""
    real = os.fstat
    os.fstat = lambda fd: os.stat_result((real(fd).st_mode | 0o111, *real(fd)[1:10]))
    try:
        yield
    finally:
        os.fstat = real


@contextlib.contextmanager
def fstat_fails() -> Iterator[None]:
    """Every fstat fails with EIO, as on a failing disk."""
    real = os.fstat

    def broken(fd: int) -> os.stat_result:
        """No stat for anyone."""
        raise OSError(errno.EIO, os.strerror(errno.EIO))
    os.fstat = broken
    try:
        yield
    finally:
        os.fstat = real


def open_fds() -> int:
    """How many file descriptors this process has open."""
    return len(os.listdir("/dev/fd"))


@contextlib.contextmanager
def link_planted_after_check(path: str) -> Iterator[None]:
    """os.path.islink says no for path inside the block: a link planted between write_out's link check and its open."""
    real = os.path.islink
    os.path.islink = lambda p: False if p == path else real(p)
    try:
        yield
    finally:
        os.path.islink = real


def race_hook(event: str, args: tuple[Any, ...]) -> None:
    """Audit hook: once armed, link the path when its new file is fdopen'ed, make it just before an O_EXCL os.open (by path or,
    in its held folder, by name) or fail that open with errno RACE['mode'], swap the folder path for a link to RACE['to'] at the first open of a name in RACE['at'], or
    re-point the link at path to RACE['to'] at its first open."""
    if event != "open" or RACE["kind"] is None or RACE["fired"]:
        return
    path, target = RACE["path"], args[0]
    if RACE["kind"] == "link" and isinstance(target, int) and os.path.lexists(path) and os.path.samestat(os.fstat(target), os.lstat(path)):
        RACE["fired"] = True
        os.link(path, path + ".2")
    elif RACE["kind"] == "appear" and target in (path, os.path.basename(path)) and isinstance(args[2], int) and args[2] & os.O_EXCL:
        RACE["fired"] = True
        with open(path, "wb") as f:
            f.write(ORIGINAL)
        os.chmod(path, RACE["mode"])
    elif RACE["kind"] == "fail" and target == os.path.basename(path) and isinstance(args[2], int) and args[2] & os.O_EXCL:
        RACE["fired"] = True
        raise OSError(RACE["mode"], os.strerror(RACE["mode"]))
    elif RACE["kind"] == "swap" and target in RACE["at"]:
        RACE["fired"] = True
        os.rename(path, path + ".moved")
        os.symlink(RACE["to"], path)
    elif RACE["kind"] == "repoint" and target == path:
        RACE["fired"] = True
        os.unlink(path)
        os.symlink(RACE["to"], path)


sys.addaudithook(race_hook)


@contextlib.contextmanager
def raced(kind: str, path: str, mode: int = 0, at: tuple[str, ...] = (), to: str = "") -> Iterator[None]:
    """The audit hook armed for path inside the block; afterwards, the race must have happened."""
    RACE.update(kind=kind, path=path, mode=mode, at=at, to=to, fired=False)
    try:
        yield
    finally:
        fired, RACE["kind"] = RACE["fired"], None
    assert fired, f"the {kind} race on {path} never happened"


def check_symlink_never_followed() -> None:
    """[F5] a symlink at the path is refused, with or without overwrite, and its target keeps its bytes."""
    d = tempfile.mkdtemp()
    victim, link = os.path.join(d, "victim"), os.path.join(d, "link")
    with open(victim, "wb") as f:
        f.write(b"keep")
    os.symlink(victim, link)
    dangling = os.path.join(d, "dangling")
    os.symlink(os.path.join(d, "nowhere"), dangling)
    for path, overwrite in ((link, True), (link, False), (dangling, True), (dangling, False)):
        err = write_out(path, b"evil", overwrite=overwrite) or ""
        assert err.startswith("Error:"), (path, overwrite, err)
    assert read(victim) == b"keep" and not os.path.exists(os.path.join(d, "nowhere"))
    print("PASS [F5] symlinks (live or dangling) are never written through, overwrite or not")


def check_link_planted_after_check() -> None:
    """[F5] a symlink planted after the link check is still not followed by the open (O_NOFOLLOW): refused, target and link kept."""
    d = tempfile.mkdtemp()
    victim, link = os.path.join(d, "victim"), os.path.join(d, "link")
    with open(victim, "wb") as f:
        f.write(b"keep")
    os.symlink(victim, link)
    with link_planted_after_check(link):
        err = write_out(link, b"evil", overwrite=True) or ""
    assert err.startswith("Error:") and read(victim) == b"keep" and os.path.islink(link), (err, read(victim))
    print("PASS [F5] a link that appears between the check and the open is refused by the open itself (O_NOFOLLOW)")


def check_no_overwrite_without_flag() -> None:
    """[F5] O_EXCL unless overwrite: an existing file is refused with BASE's text and left as it was."""
    d = tempfile.mkdtemp()
    p = os.path.join(d, "out.json")
    assert write_out(p, b"abc") is None and read(p) == b"abc"
    assert write_out(p, b"x") == f"Error: {p} already exists; pass overwrite=true to replace it" and read(p) == b"abc"
    rel = "relative-out.json"
    assert write_out(rel, b"x") == f"Error: refusing to write {rel}: it is not an absolute path" and not os.path.exists(rel)
    print("PASS [F5] an existing file needs overwrite=true (BASE text); a relative path is refused")


def check_fifo_never_hangs() -> None:
    """[F5] [F6] a FIFO at the path is refused at once (O_NONBLOCK: no reader needed), never waited on."""
    d = tempfile.mkdtemp()
    fifo = os.path.join(d, "fifo")
    os.mkfifo(fifo)
    out: list[str | None] = []
    t = threading.Thread(target=lambda: out.append(write_out(fifo, b"x", overwrite=True)), daemon=True)
    t.start()
    # A ceiling far past the failure mode (a blocking open never returns), not a timing assertion
    t.join(30)
    assert out and (out[0] or "").startswith("Error:"), f"write_out on a FIFO without a reader {'blocked' if not out else out}"
    print("PASS [F5] [F6] a FIFO is refused without waiting for a reader")


def check_irregular_and_hard_links() -> None:
    """[F6] a hard-linked file is refused (its other name would change too); the file keeps its bytes."""
    d = tempfile.mkdtemp()
    victim, hard = os.path.join(d, "victim"), os.path.join(d, "hard")
    with open(victim, "wb") as f:
        f.write(b"keep")
    os.link(victim, hard)
    assert write_out(hard, b"evil", overwrite=True) == f"Error: refusing to write {hard}: not a regular file, or it has other hard links"
    assert read(victim) == b"keep"
    print("PASS [F6] a hard-linked file is refused with BASE's text, untouched")


def check_executable_refused() -> None:
    """[F6] page bytes never replace a file with any execute bit; the file keeps its bytes and mode."""
    d = tempfile.mkdtemp()
    p = os.path.join(d, "tool.sh")
    with open(p, "wb") as f:
        f.write(b"#!/bin/sh\n")
    for m in (0o755, 0o744, 0o601, 0o610):
        os.chmod(p, m)
        assert write_out(p, b"evil", overwrite=True) == f"Error: refusing to write {p}: it is executable", m
        assert read(p) == b"#!/bin/sh\n" and mode(p) == m, m
    print("PASS [F6] a file with any execute bit is refused (BASE text), its bytes and mode kept")


def check_new_file_on_rwx_volume() -> None:
    """[F6] a new file is written even when its volume reports rwx (FAT); an existing one there is still refused."""
    d = tempfile.mkdtemp()
    fat = os.path.join(d, "fat.json")
    with rwx_volume():
        assert write_out(fat, b"{}") is None, "a new file on an rwx volume was refused"
        assert write_out(fat, b"evil", overwrite=True) == f"Error: refusing to write {fat}: it is executable"
    assert read(fat) == b"{}"
    print("PASS [F6] the execute check applies to existing files only (FAT reports rwx on a new one too)")


def check_modes_and_atomic_overwrite() -> None:
    """[F7] new and replaced files end 0600; an overwrite goes through a new file renamed over the old (new inode), no temp left."""
    d = tempfile.mkdtemp()
    p = os.path.join(d, "out.bin")
    assert write_out(p, b"abc") is None and mode(p) == 0o600
    os.chmod(p, 0o644)
    before = os.stat(p).st_ino
    assert write_out(p, b"replaced", overwrite=True) is None and read(p) == b"replaced" and mode(p) == 0o600
    assert os.stat(p).st_ino != before, "an overwrite rewrote the old file in place (a failure mid-write would leave it half-written)"
    assert os.listdir(d) == ["out.bin"], os.listdir(d)
    print("PASS [F7] new and replaced files are 0600; an overwrite is a rename of a new file (new inode), no temp file left")


def check_failures_leave_nothing() -> None:
    """[F7] a failed overwrite leaves the old file whole; a failed new write leaves no file; neither leaves a temp file."""
    d = tempfile.mkdtemp()
    keep = os.path.join(d, "keep.txt")
    assert write_out(keep, b"old content") is None
    with file_size_limit(64):
        err = write_out(keep, b"x" * 4096, overwrite=True) or ""
        new = os.path.join(d, "new.txt")
        err2 = write_out(new, b"y" * 4096) or ""
    assert err.startswith(f"Error: could not write {keep}: ") and read(keep) == b"old content", (err, read(keep)[:20])
    assert err2.startswith(f"Error: could not write {new}: "), err2
    assert sorted(os.listdir(d)) == ["keep.txt"], os.listdir(d)
    missing = os.path.join(d, "no-dir", "f")
    assert (write_out(missing, b"x") or "").startswith("Error: could not write"), write_out(missing, b"x")
    print("PASS [F7] a failed write (EFBIG) keeps the old file whole and leaves no new or temp file; a missing folder is an error text")


def check_failed_first_open() -> None:
    """[F7] when the first open fails (no descriptors left, interrupted, I/O error), the file that was there stays, overwrite or not."""
    d = tempfile.mkdtemp()
    keep = os.path.join(d, "keep.txt")
    assert write_out(keep, b"old content") is None
    for code in (errno.EMFILE, errno.ENFILE, errno.EIO):
        for overwrite in (True, False):
            with raced("fail", keep, code):
                err = write_out(keep, b"new", overwrite=overwrite)
            assert err == f"Error: could not write {keep}: {os.strerror(code)}", err
            assert os.listdir(d) == ["keep.txt"] and read(keep) == b"old content", (code, overwrite, os.listdir(d))
    print("PASS [F7] a first open failing with EMFILE, ENFILE or EIO is an error text; the old file stays whole")


def check_trailing_slash() -> None:
    """[F7] [R6-SLASH] a path ending in '/' gets v4.0.0's (macOS) texts on every OS: an existing folder 'already exists' / 'Is a directory', a
    missing one 'No such file', a file 'Not a directory'."""
    d = tempfile.mkdtemp()
    os.mkdir(os.path.join(d, "sub"))
    with open(os.path.join(d, "f.txt"), "wb") as f:
        f.write(b"keep")
    have, missing, file = os.path.join(d, "sub") + "/", os.path.join(d, "new") + "/", os.path.join(d, "f.txt") + "/"
    assert write_out(have, b"x") == f"Error: {have} already exists; pass overwrite=true to replace it", write_out(have, b"x")
    assert write_out(have, b"x", overwrite=True) == f"Error: could not write {have}: Is a directory", write_out(have, b"x", overwrite=True)
    assert write_out(missing, b"x") == f"Error: could not write {missing}: No such file or directory", write_out(missing, b"x")
    assert write_out(file, b"x", overwrite=True) == f"Error: could not write {file}: Not a directory", write_out(file, b"x", overwrite=True)
    assert sorted(os.listdir(d)) == ["f.txt", "sub"] and os.listdir(os.path.join(d, "sub")) == [] and read(os.path.join(d, "f.txt")) == b"keep", os.listdir(d)
    print("PASS [F7] [R6-SLASH] a path ending in '/': v4.0.0's 'already exists' / 'Is a directory' / 'No such file' texts, nothing written")


def check_hard_link_raced_in() -> None:
    """[F6] [F7] a hard link made just after the open (before its check) is refused, and the file this call created doesn't stay."""
    d = tempfile.mkdtemp()
    raced_path = os.path.join(d, "raced")
    with raced("link", raced_path):
        err = write_out(raced_path, b"x")
    assert err == f"Error: refusing to write {raced_path}: not a regular file, or it has other hard links", err
    assert not os.path.exists(raced_path) and read(raced_path + ".2") == b"", os.listdir(d)
    print("PASS [F6] [F7] a hard link raced in after the open is refused (BASE text); the file write_out created is removed")


def check_file_appearing_before_open() -> None:
    """[F6] [F7] a file made just before the open (overwrite=true) is replaced whole, or refused if executable: existence comes from the open."""
    # Whether it existed comes from the open itself (O_EXCL first), so no old tail survives and its exec bit is checked
    d = tempfile.mkdtemp()
    appears = os.path.join(d, "appears.sh")
    for m, want, kept in ((0o644, None, b"PAGE"), (0o755, f"Error: refusing to write {appears}: it is executable", ORIGINAL)):
        with raced("appear", appears, m):
            err = write_out(appears, b"PAGE", overwrite=True)
        assert err == want and read(appears) == kept and mode(appears) == (0o600 if want is None else m), (m, err, read(appears))
        os.remove(appears)
    print("PASS [F6] [F7] a file appearing just before the open is replaced whole (no old tail, 0600), or refused when executable")


def swap_targets(d: str) -> list[tuple[str, str]]:
    """(folder, why write_out refuses it) for each kind of place a swapped parent may point at; made under d."""
    hidden, site, cfg = os.path.join(d, ".ssh"), os.path.join(d, "lib", "site-packages"), os.path.join(d, "cfg")
    for folder in (hidden, site, cfg):
        os.makedirs(folder)
    os.symlink(cfg, os.path.join(d, "cfglink"))
    # The run dir is guarded by name; .ssh is hidden; site-packages is a code folder; cfg is $XDG_CONFIG_HOME only by inode
    # (the variable names the link to it), so only the inode walk on the folder held refuses it (M20d)
    return [(kit.RUN, "it is inside the server's run dir"), (hidden, "it is hidden or inside a hidden folder (a path part starts with '.')"),
            (site, CODE_REFUSAL), (cfg, "it is inside $XDG_CONFIG_HOME")]


def check_parent_swapped_after_check() -> None:
    """[F1] [F4] [F5] [F7] a folder swapped after the policy's check for a link to a guarded, hidden or code folder is refused (new file or
    overwrite): the folder is opened from / following no link, and the policy runs again on its real path and inodes; nothing lands there."""
    for overwrite in (False, True):
        d = tempfile.mkdtemp()
        targets = swap_targets(d)
        saved = os.environ.get("XDG_CONFIG_HOME")
        os.environ["XDG_CONFIG_HOME"] = os.path.join(d, "cfglink")
        try:
            for i, (to, why) in enumerate(targets):
                parent = os.path.join(d, f"out{i}")
                os.mkdir(parent)
                target, victim = os.path.join(parent, "f.txt"), os.path.join(to, "f.txt")
                if overwrite:
                    for f, data in ((target, b"old"), (victim, b"keep")):
                        with open(f, "wb") as out:
                            out.write(data)
                # At the first open after the check (the walk from /; before the fix, the parent's or the file's), the parent
                # becomes a link
                with raced("swap", parent, at=("/", parent, target), to=to):
                    err = write_out(target, b"PAGE", overwrite=overwrite)
                assert err == f"Error: refusing to write {target}: {why}", (overwrite, to, err)
                assert (read(victim) == b"keep") if overwrite else not os.path.exists(victim), (overwrite, to, os.listdir(to))
                assert not [n for n in os.listdir(to) if n.startswith(store.REPLACE_PREFIX)], os.listdir(to)
                if overwrite:
                    os.remove(victim)
        finally:
            if saved is None:
                os.environ.pop("XDG_CONFIG_HOME", None)
            else:
                os.environ["XDG_CONFIG_HOME"] = saved
    print("PASS [F1] [F4] [F5] [F7] a parent swapped after the check for a link to the run dir, .ssh, site-packages or an XDG dir (by inode): "
          "refused, nothing written there (new or overwrite)")


def check_parent_swapped_during_walk() -> None:
    """[F5] a folder on the path swapped for a link while it is being opened from / (after its real path was read) is refused."""
    d = tempfile.mkdtemp()
    parent, to = os.path.join(d, "out"), os.path.join(d, ".ssh")
    os.mkdir(parent)
    os.mkdir(to)
    target = os.path.join(parent, "authorized_keys")
    with raced("swap", parent, at=("out", parent, target), to=to):
        err = write_out(target, b"ssh-ed25519 EVIL")
    assert err == f"Error: refusing to write {target}: a folder on its path was swapped for a link after it was checked", err
    assert os.listdir(to) == [], os.listdir(to)
    print("PASS [F5] a folder swapped for a link while the path is opened part by part (no link followed): refused, nothing written")


def check_write_only_folder() -> None:
    """[F5] a folder this user may write but not list (a drop box, 0333) is still written into: it is opened search-only."""
    d = tempfile.mkdtemp()
    box = os.path.join(d, "box")
    os.mkdir(box)
    os.chmod(box, 0o333)
    try:
        err = write_out(os.path.join(box, "f.txt"), b"x")
        again = write_out(os.path.join(box, "f.txt"), b"y", overwrite=True)
    finally:
        os.chmod(box, 0o700)
    assert err is None and again is None and read(os.path.join(box, "f.txt")) == b"y", (err, again)
    print("PASS [F5] a write-only folder (0333) is written into and overwritten (its folder opened search-only)")


def check_upload_parent_swapped() -> None:
    """[F4] browser_upload: a folder swapped for a link to a guarded dir after the policy's check is refused before any byte is sent."""
    d = tempfile.mkdtemp()
    parent = os.path.join(d, "up")
    os.mkdir(parent)
    path = os.path.join(parent, "secret.txt")
    for where in (path, os.path.join(kit.RUN, "secret.txt")):
        with open(where, "wb") as f:
            f.write(b"SECRET-RUN-DIR-7" if where != path else b"fine")
    ext = kit.fake(("uploadFiles", {"ok": True}))
    with raced("swap", parent, at=(path,), to=kit.RUN):
        content, failed = kit.run("browser_upload", {"tab_id": 5, "paths": [path], "ref": 1, "profile": "work"}, ext)
    assert failed and content == [f"Error: refusing to read {path}: it is inside the server's run dir"], content
    assert ext.calls == [], ext.call_log
    os.unlink(parent)
    os.remove(os.path.join(kit.RUN, "secret.txt"))
    print("PASS [F4] an upload whose folder is swapped for a link to a guarded dir after the check: refused, nothing sent")


def check_upload_link_repointed() -> None:
    """[F1] [R6-BUG4] browser_upload: a link checked while it named a plain file, re-pointed at a hidden one before the read, is refused (the
    read runs the whole policy again on the real path it opens), nothing sent."""
    d = tempfile.mkdtemp()
    os.makedirs(os.path.join(d, ".ssh"))
    benign, key, link = os.path.join(d, "benign.txt"), os.path.join(d, ".ssh", "id_rsa"), os.path.join(d, "pick.txt")
    for f, data in ((benign, b"fine"), (key, b"PRIVATE-KEY")):
        with open(f, "wb") as out:
            out.write(data)
    os.symlink(benign, link)
    ext = kit.fake(("uploadFiles", {"ok": True}))
    with raced("repoint", link, to=key):
        content, failed = kit.run("browser_upload", {"tab_id": 5, "paths": [link], "ref": 1, "profile": "work"}, ext)
    assert failed and content == [f"Error: refusing to read {link}: it is hidden or inside a hidden folder (a path part starts with '.')"], content
    assert ext.calls == [], ext.call_log
    print("PASS [F1] [R6-BUG4] a link re-pointed at a hidden file after the upload's check: refused when read, nothing sent")


def xattr(path: str) -> bool:
    """Whether the file carries com.apple.quarantine."""
    return subprocess.run(["/usr/bin/xattr", "-p", QUARANTINE, path], capture_output=True, check=False).returncode == 0


def tiny_jpeg() -> str:
    """A small real JPEG, base64."""
    buf = io.BytesIO()
    Image.new("RGB", (8, 6), (200, 40, 40)).save(buf, format="JPEG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def check_quarantine() -> None:
    """[F8] on macOS a downloaded file (new and replaced) carries com.apple.quarantine; the server's own run-dir files don't."""
    if sys.platform != "darwin":
        print("SKIP [F8] quarantine: macOS only")
        return
    d = tempfile.mkdtemp()
    out = os.path.join(d, "f.txt")
    answer = {"status": 200, "mime": "text/plain", "url": "https://a.example.com/f.txt", "disposition": None, "bytes": 5, "b64": "aGVsbG8=",
              "mode": "page"}
    for overwrite in (False, True):
        ext = kit.fake(("download", answer))
        content, failed = kit.run("browser_download", {"tab_id": 5, "url": "https://a.example.com/f.txt", "out_path": out, "overwrite": overwrite,
                                                       "profile": "work"}, ext)
        assert not failed and read(out) == b"hello" and xattr(out), (overwrite, content)
    kit.golden.clear_dir(kit.RUN)
    ext = kit.fake(("screenshot", {"data": tiny_jpeg(), "format": "jpeg", "fullPage": False, "dpr": 1}))
    content, failed = kit.run("browser_screenshot", {"tab_id": 5, "profile": "work"}, ext)
    shots = [os.path.join(kit.RUN, n) for n in os.listdir(kit.RUN) if n.startswith("tab-manager-shot-")]
    assert not failed and len(shots) == 1 and not xattr(shots[0]), (content, shots)
    print("PASS [F8] downloads (new and replaced) are quarantined on macOS; the server's own screenshot file isn't")


def check_xattr_stdin() -> None:
    """[R6-PY-S3] xattr runs with stdin from /dev/null: the server's own stdin (the MCP stream) never reaches it."""
    if sys.platform != "darwin":
        print("SKIP [R6-PY-S3] xattr: macOS only")
        return
    path = os.path.join(tempfile.mkdtemp(), "f.txt")
    with open(path, "wb") as f:
        f.write(b"x")
    stdins, real = [], subprocess.run

    def run(*args: Any, **kwargs: Any) -> Any:
        """subprocess.run, noting the stdin it was given."""
        stdins.append(kwargs.get("stdin"))
        return real(*args, **kwargs)
    subprocess.run = run
    try:
        store.mark_quarantined(path, 0)
    finally:
        subprocess.run = real
    assert stdins == [subprocess.DEVNULL] and xattr(path), stdins
    print("PASS [R6-PY-S3] xattr gets stdin from /dev/null")


def dead_pid() -> int:
    """A pid no process has now (a child that already exited and was reaped)."""
    p = subprocess.Popen([sys.executable, "-c", ""])
    p.wait()
    return p.pid


def check_prune() -> None:
    """[F9] prune deletes this server's old run-dir files and dirs, never fresh ones, other files, or a live server's recording."""
    kit.golden.clear_dir(kit.RUN)
    clock = fakes.FakeClock()
    files = RunDirFiles(kit.RUN, clock=clock)
    live_other, dead, ours = os.getppid(), dead_pid(), os.getpid()
    names = {"old shot": "tab-manager-shot-5-1700000000-abcdefgh.jpg", "fresh shot": "tab-manager-shot-5-1700000001-abcdefgh.jpg",
             "old gif": "tab-manager-rec-5-1700000000-abcdefgh.gif", "live server's frames": f"tab-manager-rec-5-p{live_other}-abcdefgh",
             "dead server's frames": f"tab-manager-rec-6-p{dead}-abcdefgh", "our old frames": f"tab-manager-rec-7-p{ours}-abcdefgh",
             "registry": "tab-manager-registry.json", "other": "notes.txt"}
    # Old under the fake clock and the real one alike; fresh under both (a minute past the later of the two)
    fresh_at = max(clock.time(), os.stat(kit.RUN).st_mtime) + 60
    for what, name in names.items():
        path = os.path.join(kit.RUN, name)
        if "frames" in what:
            os.mkdir(path)
            with open(os.path.join(path, "0000.jpg"), "wb") as f:
                f.write(b"x")
        else:
            with open(path, "wb") as f:
                f.write(b"x")
        at = fresh_at if what == "fresh shot" else 0
        os.utime(path, (at, at))
    files.prune()
    left = set(os.listdir(kit.RUN))
    want = {names[k] for k in ("fresh shot", "live server's frames", "registry", "other")}
    gone = {names[k] for k in ("old shot", "old gif", "dead server's frames", "our old frames")}
    assert want <= left and not gone & left, (sorted(left), want, gone)
    print("PASS [F9] prune: old shots/GIFs and dead or own old frame dirs go; fresh files, other files and a live server's frames stay")


def check_prune_replace_leftovers() -> None:
    """[R7-PY-E4] prune deletes an overwrite's temp file a crash left in the run dir once old; a fresh one (a write in progress) and near names stay."""
    kit.golden.clear_dir(kit.RUN)
    clock = fakes.FakeClock()
    fresh_at = max(clock.time(), os.stat(kit.RUN).st_mtime) + 60
    names = {".tab-manager-0123456789abcdef.tmp": 0, ".tab-manager-fedcba9876543210.tmp": fresh_at, ".tab-manager-notes.tmp": 0,
             ".tab-manager-0123456789abcdef.tmp.bak": 0}
    for name, at in names.items():
        path = os.path.join(kit.RUN, name)
        with open(path, "wb") as f:
            f.write(b"x")
        os.utime(path, (at, at))
    RunDirFiles(kit.RUN, clock=clock).prune()
    left = set(os.listdir(kit.RUN))
    assert left == set(names) - {".tab-manager-0123456789abcdef.tmp"}, sorted(left)
    # The shape of the temp name an overwrite makes (prefix, REPLACE_NAME_BYTES as hex, suffix) is the one prune matches
    assert store.REPLACE_RE.fullmatch(f"{store.REPLACE_PREFIX}{'ab' * store.REPLACE_NAME_BYTES}{store.REPLACE_SUFFIX}")
    print("PASS [R7-PY-E4] prune removes an old overwrite temp file (.tab-manager-<hex>.tmp), keeps a fresh one and other names")


def check_failed_walk_closes_folders() -> None:
    """[R7-PY-E3] a folder walk whose check of a folder it just opened fails (fstat: EIO) answers an error and leaves no descriptor open."""
    d = tempfile.mkdtemp()
    before = open_fds()
    with fstat_fails():
        err = write_out(os.path.join(d, "x.txt"), b"x")
    assert err == f"Error: could not write {os.path.join(d, 'x.txt')}: {os.strerror(errno.EIO)}", err
    assert open_fds() == before, f"{open_fds() - before} descriptor(s) left open"
    assert not os.path.exists(os.path.join(d, "x.txt"))
    print("PASS [R7-PY-E3] a failed check in the folder walk closes the folder it opened (no descriptor leaks), the write fails, nothing written")


def check_new_tmp_file() -> None:
    """[F7] [F9] new_tmp_file makes an empty 0600 file named prefix<random>suffix in the private run dir."""
    files = RunDirFiles(kit.RUN, clock=fakes.FakeClock())
    a, b = files.new_tmp_file("tab-manager-shot-5-1-", ".jpg"), files.new_tmp_file("tab-manager-shot-5-1-", ".jpg")
    for p in (a, b):
        assert os.path.dirname(p) == kit.RUN and os.path.basename(p).startswith("tab-manager-shot-5-1-") and p.endswith(".jpg"), p
        assert os.path.getsize(p) == 0 and mode(p) == 0o600 and stat.S_ISREG(os.lstat(p).st_mode), p
    assert a != b
    print("PASS [F7] [F9] new_tmp_file: distinct empty 0600 files in the run dir, named prefix<random>suffix")


def main() -> None:
    """Run every check."""
    kit.checks(check_symlink_never_followed, check_link_planted_after_check, check_no_overwrite_without_flag, check_fifo_never_hangs, check_irregular_and_hard_links,
               check_executable_refused, check_new_file_on_rwx_volume, check_modes_and_atomic_overwrite, check_failures_leave_nothing, check_failed_first_open, check_trailing_slash,
               check_hard_link_raced_in, check_file_appearing_before_open, check_parent_swapped_after_check, check_parent_swapped_during_walk, check_write_only_folder, check_upload_parent_swapped, check_upload_link_repointed, check_quarantine, check_xattr_stdin, check_prune, check_prune_replace_leftovers, check_failed_walk_closes_folders, check_new_tmp_file)


if __name__ == "__main__":
    main()
