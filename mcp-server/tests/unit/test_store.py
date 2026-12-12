"""files/store.py: safe writes (F5-F8) and the run dir's own files (F9). Run: cd mcp-server && uv run python3 tests/unit/test_store.py"""

# Real files in private temp dirs. Two failure modes need the OS's help: a write past RLIMIT_FSIZE (EFBIG, as on a full
# disk; Python ignores SIGXFSZ) and a FAT/exFAT/SMB volume, which reports rwx on every file: no such volume here, so that
# check wraps os.fstat for the length of its write_out calls. A symlink planted between write_out's link check and its
# open can't be timed either: os.path.islink says no for that one path. Those two stdlib wrappers are the only patches
# here; no server module is patched. Two more races (a hard link made just after the open, a file made just before it)
# are timed by an audit hook (sys.addaudithook, the interpreter's own 'open' events of os.open and os.fdopen) that a
# check arms for one path: it replaces nothing.
import base64
import contextlib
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
from browser_manage.files.store import RunDirFiles  # noqa: E402

QUARANTINE = "com.apple.quarantine"
# What the audit hook does next: kind 'link' or 'appear' for path (None: nothing), and whether it did
RACE: dict[str, Any] = {"kind": None, "path": "", "mode": 0, "fired": False}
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
def link_planted_after_check(path: str) -> Iterator[None]:
    """os.path.islink says no for path inside the block: a link planted between write_out's link check and its open."""
    real = os.path.islink
    os.path.islink = lambda p: False if p == path else real(p)
    try:
        yield
    finally:
        os.path.islink = real


def race_hook(event: str, args: tuple[Any, ...]) -> None:
    """Audit hook: once armed, link the path when its new file is fdopen'ed, or make it just before an O_EXCL os.open."""
    if event != "open" or RACE["kind"] is None or RACE["fired"]:
        return
    path, target = RACE["path"], args[0]
    if RACE["kind"] == "link" and isinstance(target, int) and os.path.lexists(path) and os.path.samestat(os.fstat(target), os.lstat(path)):
        RACE["fired"] = True
        os.link(path, path + ".2")
    elif RACE["kind"] == "appear" and target == path and isinstance(args[2], int) and args[2] & os.O_EXCL:
        RACE["fired"] = True
        with open(path, "wb") as f:
            f.write(ORIGINAL)
        os.chmod(path, RACE["mode"])


sys.addaudithook(race_hook)


@contextlib.contextmanager
def raced(kind: str, path: str, mode: int = 0) -> Iterator[None]:
    """The audit hook armed for path inside the block; afterwards, the race must have happened."""
    RACE.update(kind=kind, path=path, mode=mode, fired=False)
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
               check_executable_refused, check_new_file_on_rwx_volume, check_modes_and_atomic_overwrite, check_failures_leave_nothing,
               check_hard_link_raced_in, check_file_appearing_before_open, check_quarantine, check_prune, check_new_tmp_file)


if __name__ == "__main__":
    main()
