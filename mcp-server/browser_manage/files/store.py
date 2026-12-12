"""Safe writes (write_out: F5-F8) and the server's own files in its run dir (RunDirFiles: made, kept, pruned: F9)."""

import contextlib
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
from collections.abc import Iterable

from browser_manage.core.clock import SYSTEM, Clock
from browser_manage.shared.runtime import private_dir, runtime_dir

from .policy import out_path_error, path_policy_error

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
# The temp file of an atomic overwrite, beside its target
REPLACE_PREFIX = ".tab-manager-"
REPLACE_SUFFIX = ".tmp"


def mark_quarantined(path: str, now: float) -> None:
    """On macOS, tag a file fetched from the web with com.apple.quarantine, as a browser tags its downloads (F8)."""
    if sys.platform != "darwin":
        return
    # Best effort: a volume without extended attributes (FAT, some SMB shares) keeps the file untagged. -s: never
    # through a link
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        subprocess.run([XATTR, "-s", "-w", QUARANTINE_ATTR, f"0081;{int(now):08x};browser-manage;", path],
                       capture_output=True, timeout=XATTR_TIMEOUT_S, check=False)


def _replace(path: str, data: bytes, quarantine_at: float | None) -> None:
    """Write data to a new 0600 temp file beside path, then rename it over path: a failed write leaves the old file."""
    # 0600 also when the file it replaces was readable by others; the rename never follows a link planted meanwhile
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=REPLACE_PREFIX, suffix=REPLACE_SUFFIX)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        if quarantine_at is not None:
            mark_quarantined(tmp, quarantine_at)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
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


def _unlink_new(path: str, existed: bool) -> None:
    """Remove a file this call created (it doesn't stay behind empty or half-written); an old one stays."""
    if not existed:
        with contextlib.suppress(OSError):
            os.unlink(path)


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
    # O_NOFOLLOW closes the race with the link check; O_NONBLOCK keeps a FIFO from hanging the open; O_EXCL: no
    # overwrite. No O_TRUNC: an existing file is only checked through this descriptor (it needs write permission).
    # Whether the file existed comes from the open itself (O_EXCL first): one appearing after a separate check would
    # be written in place, its old tail left and its exec bit unchecked
    flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    existed = False
    try:
        try:
            fd = os.open(path, flags | os.O_CREAT | os.O_EXCL, FILE_MODE)
        except FileExistsError:
            if not (overwrite or own):
                raise
            # Set before the second open: if that fails, the file that was there stays
            existed = True
            fd = os.open(path, flags)
        refused = _write_new_or_check(fd, existed, data)
        if not refused:
            _finish(path, data, existed, quarantine_at)
    except FileExistsError:
        return f"Error: {path} already exists; pass overwrite=true to replace it"
    except OSError as e:
        _unlink_new(path, existed)
        return f"Error: could not write {path}: {e.strerror or e}"
    if refused:
        # Nor does an empty one this call created before refusing it
        _unlink_new(path, existed)
        return f"Error: refusing to write {path}: {refused}"
    return None


def _finish(path: str, data: bytes, existed: bool, quarantine_at: float | None) -> None:
    """After the checks: replace an old file atomically, or tag the new one; F7, F8."""
    if existed:
        _replace(path, data, quarantine_at)
    elif quarantine_at is not None:
        mark_quarantined(path, quarantine_at)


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

    def write(self, path: str, data: bytes, *, overwrite: bool = False, own: bool = False,
              quarantine: bool = False) -> str | None:
        """write_out against this run dir; a quarantined file is dated by this clock."""
        return write_out(path, data, self.run_dir, overwrite=overwrite, own=own,
                         quarantine_at=self.clock.time() if quarantine else None)
