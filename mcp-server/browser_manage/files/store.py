"""Safe writes (write_out: F5-F8) and the server's own files in its run dir (RunDirFiles: made, kept, pruned: F9)."""

import contextlib
import errno
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
from collections.abc import Iterable
from typing import NamedTuple

from browser_manage.core.clock import SYSTEM, Clock
from browser_manage.shared.runtime import private_dir, runtime_dir

from .policy import FOLDER_FLAGS, held_folder_error, named_error, out_path_error, path_policy_error

# The server's default-path files in the run dir: screenshots (every action with screenshot=true saves a ~1MB one),
# recording GIFs and frame dirs. Each name starts with one of these prefixes; prune() deletes them once older than
# RUN_FILE_TTL_S, except dirs kept (live recordings' frames) and those of another server process still running (another
# MCP client's server shares the dir), named <prefix><tab>-p<pid of its server>-...
SHOT_PREFIX = "tab-manager-shot-"
REC_PREFIX = "tab-manager-rec-"
RUN_FILE_PREFIXES = (SHOT_PREFIX, REC_PREFIX)
RUN_FILE_TTL_S = 24 * 3600
_OWNER_RE = re.compile(r"\d+-p(\d+)-")
# The macOS attribute that makes Gatekeeper check a downloaded file before it first opens (see mark_quarantined)
QUARANTINE_ATTR = "com.apple.quarantine"
XATTR = "/usr/bin/xattr"
XATTR_TIMEOUT_S = 10
# A file a page sent is this user's only
FILE_MODE = 0o600
EXEC_BITS = 0o111
# The temp file of an atomic overwrite, beside its target (a random name of this many bytes, hex)
REPLACE_PREFIX = ".tab-manager-"
REPLACE_SUFFIX = ".tmp"
REPLACE_NAME_BYTES = 8
REPLACE_RE = re.compile(rf"{re.escape(REPLACE_PREFIX)}[0-9a-f]{{{2 * REPLACE_NAME_BYTES}}}{re.escape(REPLACE_SUFFIX)}")


class PathRefused(Exception):
    """The folder a path's file is opened in is, or is inside, a guarded dir (its text says which)."""


class Target(NamedTuple):
    """Where a write goes: its folder, opened once (no path is looked up again), the name in it, the path given."""

    folder: int
    name: str
    path: str


SWAPPED = "a folder on its path was swapped for a link after it was checked"


def _open_part(fd: int, part: str) -> int:
    """One folder in the folder fd, following no link: PathRefused when it is a link now (swapped since realpath)."""
    try:
        nxt = os.open(part, FOLDER_FLAGS | os.O_NOFOLLOW, dir_fd=fd)
    except OSError as e:
        # A link with O_NOFOLLOW | O_DIRECTORY: ELOOP on Linux, ENOTDIR on macOS (a plain file there is ENOTDIR too)
        if e.errno in (errno.ELOOP, errno.ENOTDIR) and stat.S_ISLNK(os.lstat(part, dir_fd=fd).st_mode):
            raise PathRefused(SWAPPED) from e
        raise
    try:
        is_dir = stat.S_ISDIR(os.fstat(nxt).st_mode)
    except BaseException:
        # The folder just opened never outlives a failed check (an I/O error, an interrupt)
        os.close(nxt)
        raise
    if not is_dir:
        # Linux's O_PATH opens the link itself
        os.close(nxt)
        raise PathRefused(SWAPPED)
    return nxt


def _open_real(folder: str) -> tuple[int, str]:
    """folder's real path, opened from / one part at a time following no link: (its fd, that path)."""
    fd = os.open(os.sep, FOLDER_FLAGS)
    try:
        real = os.path.realpath(folder)
        for part in filter(None, real.split(os.sep)):
            nxt = _open_part(fd, part)
            os.close(fd)
            fd = nxt
    except BaseException:
        os.close(fd)
        raise
    return fd, real


def open_folder(path: str, run_dir: str, own: bool = False) -> int:
    """path's folder, opened from / following no link; PathRefused when the policy refuses the folder held."""
    head, name = os.path.split(path)
    folder, real = _open_real(head)
    try:
        # The policy again, on the folder actually held: the names of its real path (hidden, code folders, guarded dirs)
        # and the inodes up from it, not the names the caller's path had when it was checked. A parent swapped since for
        # a link is refused here, and what follows goes through this fd, so a later swap can't move it either
        if not own and (why := named_error(os.path.join(real, name), run_dir)):
            raise PathRefused(why)
        if not own and (why := held_folder_error(folder, run_dir)):
            raise PathRefused(why)
    except BaseException:
        os.close(folder)
        raise
    return folder


def mark_quarantined(path: str, now: float) -> None:
    """On macOS, tag a file fetched from the web with com.apple.quarantine, as a browser tags its downloads (F8)."""
    if sys.platform != "darwin":
        return
    # Best effort: a volume without extended attributes (FAT, some SMB shares) keeps the file untagged. -s: never
    # through a link. stdin from /dev/null: the server's own is the MCP stream
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        subprocess.run([XATTR, "-s", "-w", QUARANTINE_ATTR, f"0081;{int(now):08x};browser-manage;", path],
                       stdin=subprocess.DEVNULL, capture_output=True, timeout=XATTR_TIMEOUT_S, check=False)


def _replace(at: Target, data: bytes, quarantine_at: float | None) -> None:
    """Write data to a new 0600 temp file beside the target, then rename it over: a failed write leaves the old file."""
    # 0600 also when the file it replaces was readable by others; the rename never follows a link planted meanwhile,
    # and both names are in the held folder
    tmp = f"{REPLACE_PREFIX}{secrets.token_hex(REPLACE_NAME_BYTES)}{REPLACE_SUFFIX}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, FILE_MODE, dir_fd=at.folder)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        if quarantine_at is not None:
            mark_quarantined(os.path.join(os.path.dirname(at.path), tmp), quarantine_at)
        os.replace(tmp, at.name, src_dir_fd=at.folder, dst_dir_fd=at.folder)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp, dir_fd=at.folder)
        raise


def _write_new_or_check(fd: int, existed: bool, data: bytes) -> str | None:
    """Write data to a file this call created, or check an existing one may be replaced; why not, else None (F6, F7)."""
    with os.fdopen(fd, "wb") as f:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
            return "not a regular file, or it has other hard links"
        # Page bytes must not replace a program or script (~/bin, /opt/homebrew/bin, an app bundle): no execute bit.
        # Only on a file that was there before: FAT/exFAT/SMB volumes report rwx for every file, also one just made
        if existed:
            return "it is executable" if st.st_mode & EXEC_BITS else None
        os.fchmod(fd, FILE_MODE)
        f.write(data)
    return None


def _unlink_new(at: Target, existed: bool) -> None:
    """Remove a file this call created (it doesn't stay behind empty or half-written); an old one stays."""
    if not existed:
        with contextlib.suppress(OSError):
            os.unlink(at.name, dir_fd=at.folder)


def _refusal(path: str, run_dir: str, own: bool) -> str | None:
    """Why path may not be written at all (relative, the path policy unless own, a symlink), else None."""
    # Caller-given paths: never hidden or in a guarded dir (~/Library, XDG, the run dir), never over an existing file
    # unless overwrite, never over an executable one. A relative path would land in the server's working directory,
    # wherever that is: callers check first, this is the backstop
    if not os.path.isabs(path):
        return "it is not an absolute path"
    if not own and (why := path_policy_error(path, run_dir)):
        return why
    # The bytes come from pages (run_script results, response bodies), so a planted link must not redirect them (F5)
    if os.path.islink(path):
        return "it is a symlink"
    return None


def write_out(path: str, data: bytes, run_dir: str, *, overwrite: bool = False, own: bool = False,
              quarantine_at: float | None = None) -> str | None:
    """Write data to path (left 0600): 'Error: ...' or None. own: the server's run-dir file; quarantine_at: F8."""
    if (why := _refusal(path, run_dir, own)):
        return f"Error: refusing to write {path}: {why}"
    if path.endswith(os.sep):
        return _folder_path_error(path, overwrite or own)
    try:
        folder = open_folder(path, run_dir, own)
    except PathRefused as e:
        return f"Error: refusing to write {path}: {e}"
    except OSError as e:
        return f"Error: could not write {path}: {e.strerror or e}"
    try:
        return _write_at(Target(folder, os.path.basename(path), path), data, overwrite or own, quarantine_at)
    finally:
        os.close(folder)


def _folder_path_error(path: str, replace: bool) -> str:
    """write_out's answer for a path ending in '/' (a folder, never written): v4.0.0's texts, the same on every OS."""
    # Decided on the path as given: the open's errno for it differs by OS (an existing folder: EEXIST on macOS, EISDIR
    # on Linux). As v4.0.0 answered on macOS, and its tools (out_path_error checks first) on every OS
    if os.path.isdir(path):
        return f"Error: could not write {path}: {os.strerror(errno.EISDIR)}" if replace else \
            f"Error: {path} already exists; pass overwrite=true to replace it"
    gone = not os.path.lexists(path.rstrip(os.sep))
    return f"Error: could not write {path}: {os.strerror(errno.ENOENT if gone else errno.ENOTDIR)}"


def _write_at(at: Target, data: bytes, replace: bool, quarantine_at: float | None) -> str | None:
    """write_out's open, checks and write, in the held folder: 'Error: ...' or None (F5-F8)."""
    # O_NOFOLLOW closes the race with the link check; O_NONBLOCK keeps a FIFO from hanging the open; O_EXCL: no
    # overwrite. No O_TRUNC: an existing file is only checked through this descriptor (it needs write permission).
    # Whether the file existed comes from the open itself (O_EXCL first): one appearing after a separate check would
    # be written in place, its old tail left and its exec bit unchecked
    flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    # True until the first open made the file: when that open fails (no descriptors left), the file that was there stays
    existed = True
    try:
        try:
            fd = os.open(at.name, flags | os.O_CREAT | os.O_EXCL, FILE_MODE, dir_fd=at.folder)
            existed = False
        except FileExistsError:
            if not replace:
                raise
            fd = os.open(at.name, flags, dir_fd=at.folder)
        refused = _write_new_or_check(fd, existed, data)
        if not refused:
            _finish(at, data, existed, quarantine_at)
    except FileExistsError:
        return f"Error: {at.path} already exists; pass overwrite=true to replace it"
    except OSError as e:
        _unlink_new(at, existed)
        return f"Error: could not write {at.path}: {e.strerror or e}"
    if refused:
        # Nor does an empty one this call created before refusing it
        _unlink_new(at, existed)
        return f"Error: refusing to write {at.path}: {refused}"
    return None


def _finish(at: Target, data: bytes, existed: bool, quarantine_at: float | None) -> None:
    """After the checks: replace an old file atomically, or tag the new one; F7, F8."""
    if existed:
        _replace(at, data, quarantine_at)
    elif quarantine_at is not None:
        mark_quarantined(at.path, quarantine_at)


def read_in(path: str, run_dir: str, max_bytes: int) -> bytes:
    """A caller-given file's bytes, opened in its checked folder with no link at its end; OSError past max_bytes."""
    # The real path, checked again by the whole policy: a link the caller named is followed once, here (it may point
    # elsewhere than when the caller's path was checked), and nothing after
    real = os.path.realpath(path)
    if (why := path_policy_error(real, run_dir)):
        raise PathRefused(why)
    folder = open_folder(real, run_dir)
    try:
        fd = os.open(os.path.basename(real), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=folder)
    finally:
        os.close(folder)
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(errno.EINVAL, "not a regular file", path)
        data = f.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise OSError(errno.EFBIG, f"more than {max_bytes} bytes", path)
    return data


def _other_server_owns(rest: str, pid: int) -> bool:
    """Whether a run-dir name (its prefix cut off) carries the pid of another process that is still running."""
    m = _OWNER_RE.match(rest)
    if not m or int(m[1]) == pid:
        return False
    try:
        os.kill(int(m[1]), 0)
    except (OSError, OverflowError):
        # Gone, or another user's process (not one of this user's servers). A reused pid only keeps a crash's leftover
        # longer
        return False
    return True


class RunDirFiles:
    """The server's own files in the run dir: new default-path files and frame dirs, kept dirs, pruning; safe writes."""

    def __init__(self, run_dir: str | None = None, prefixes: Iterable[str] = RUN_FILE_PREFIXES, clock: Clock = SYSTEM,
                 pid: int | None = None) -> None:
        """Files under run_dir (default: runtime_dir()) whose names start with a prefix; pid names this server's own."""
        self.run_dir = runtime_dir() if run_dir is None else run_dir
        self.prefixes = tuple(prefixes)
        self.clock = clock
        self.pid = os.getpid() if pid is None else pid
        self._kept: set[str] = set()
        self._lock = threading.Lock()

    def new_tmp_file(self, prefix: str, suffix: str) -> str:
        """A new empty 0600 file named prefix<random>suffix in the private run dir (created if missing)."""
        fd, path = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=private_dir(self.run_dir))
        os.close(fd)
        return path

    def new_tmp_dir(self, prefix: str) -> str:
        """A new 0700 dir named prefix<random> in the private run dir, kept from pruning until release()."""
        path = tempfile.mkdtemp(prefix=prefix, dir=private_dir(self.run_dir))
        with self._lock:
            self._kept.add(path)
        return path

    def remove(self, path: str) -> None:
        """Delete a file new_tmp_file() made (gone already: nothing to do)."""
        with contextlib.suppress(OSError):
            os.remove(path)

    def release(self, path: str) -> None:
        """Delete a dir new_tmp_dir() made, and stop keeping it."""
        shutil.rmtree(path, ignore_errors=True)
        with self._lock:
            self._kept.discard(path)

    def prune(self) -> None:
        """Delete the server's own run-dir files and dirs older than RUN_FILE_TTL_S, except kept and others' (F9)."""
        cutoff = self.clock.time() - RUN_FILE_TTL_S
        try:
            names = os.listdir(self.run_dir)
        except OSError:
            return
        with self._lock:
            kept = set(self._kept)
        for name in names:
            full = os.path.join(self.run_dir, name)
            if REPLACE_RE.fullmatch(name):
                # An overwrite's temp file that a crash left behind (its rename never came): old ones go too
                self._remove_if_older(full, cutoff)
                continue
            prefix = next((p for p in self.prefixes if name.startswith(p)), None)
            if prefix is None or full in kept or _other_server_owns(name[len(prefix):], self.pid):
                continue
            self._remove_if_older(full, cutoff)

    @staticmethod
    def _remove_if_older(full: str, cutoff: float) -> None:
        """Delete a file or dir last changed before cutoff."""
        try:
            st = os.lstat(full)
            if st.st_mtime < cutoff:
                if stat.S_ISDIR(st.st_mode):
                    shutil.rmtree(full, ignore_errors=True)
                else:
                    os.remove(full)
        except OSError:
            pass

    def policy_error(self, path: str) -> str | None:
        """policy.path_policy_error against this run dir."""
        return path_policy_error(path, self.run_dir)

    def out_path_error(self, path: str, overwrite: bool = False) -> str | None:
        """policy.out_path_error against this run dir."""
        return out_path_error(path, self.run_dir, overwrite)

    def read(self, path: str, max_bytes: int) -> bytes:
        """read_in against this run dir."""
        return read_in(path, self.run_dir, max_bytes)

    def write(self, path: str, data: bytes, *, overwrite: bool = False, own: bool = False,
              quarantine: bool = False) -> str | None:
        """write_out against this run dir; a quarantined file is dated by this clock."""
        return write_out(path, data, self.run_dir, overwrite=overwrite, own=own,
                         quarantine_at=self.clock.time() if quarantine else None)
