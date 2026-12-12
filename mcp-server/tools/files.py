"""File path policy for caller-given paths, safe writes, and the server's own files in its run dir (made, then pruned)."""

import contextlib
import os
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

from ipc import BASE_DIR, private_dir

# The macOS attribute that makes Gatekeeper check a downloaded file before it first opens (see mark_quarantined)
QUARANTINE_ATTR = "com.apple.quarantine"
# The server's default-path files in the run dir (screenshots, GIFs, recording frame dirs; every action saves a ~1MB shot)
# are pruned once older than RUN_FILE_TTL_S. A module making them registers its name prefix in RUN_FILE_PREFIXES
# (capture, record). Kept however old: dirs in KEEP_DIRS (live recordings' frames) and those of another server process
# still running (another MCP client's server shares this dir), named <prefix><tab>-p<pid of its server>-...
RUN_FILE_TTL_S = 24 * 3600
RUN_FILE_PREFIXES: set[str] = set()
KEEP_DIRS: set[str] = set()
_OWNER_RE = re.compile(r"\d+-p(\d+)-")


def guarded_dirs() -> list[tuple[str, str]]:
    """(folder, label) pairs no caller-given path may be in: ~/Library, the XDG config/data/state/runtime dirs, the run dir."""
    # $HOME's Library and the account's real one: overriding HOME must not move the guard
    homes = {os.path.expanduser("~"), pwd.getpwuid(os.getuid()).pw_dir}
    dirs = [(os.path.join(h, "Library"), "~/Library") for h in homes]
    # Linux keeps app config, autostart entries and systemd user units there (runtime units in $XDG_RUNTIME_DIR/systemd).
    # The defaults (~/.config, ~/.local/...) are hidden folders, refused anyway, but these variables can point anywhere
    # (one set to the home, a temp dir (/tmp, $TMPDIR, some containers' XDG_RUNTIME_DIR) or a folder holding one of them is
    # ignored rather than refusing every path there). The server's run dir holds the registry clients trust and the
    # sockets: only the server's own files go there (on macOS it is inside ~/Library already)
    broad = {*homes, tempfile.gettempdir(), "/tmp", "/var/tmp"}
    broad |= {os.path.realpath(b) for b in broad}
    xdg = [(f"${var}", os.environ.get(var, "")) for var in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR")]
    for label, v in [*xdg, ("the server's run dir", BASE_DIR)]:
        if os.path.isabs(v) and not any(b == d or b.startswith(d.rstrip(os.sep) + os.sep)
                                        for d in {os.path.normpath(v), os.path.realpath(v)} for b in broad):
            dirs.append((os.path.normpath(v), label))
    return dirs


# Reads (browser_upload) follow the same denylist and nothing more, on purpose: any other file this user can read can go
# into a page, and from there anywhere, as if picked in the page's file dialog. Choosing what to upload is the caller's call
def path_policy_error(path: str) -> str | None:
    """Why a caller-given path is off limits to read or write (hidden, or in a guarded_dirs() folder), else None."""
    dirs = guarded_dirs()
    # The path as given (.. resolved) and where its symlinks lead: neither may be a dotfile/dotdir or in a guarded dir
    for p in {os.path.abspath(path), os.path.realpath(path)}:
        if any(part.startswith(".") for part in p.split(os.sep)):
            return "it is hidden or inside a hidden folder (a path part starts with '.')"
        for d, label in dirs:
            if p.casefold() == d.casefold() or p.casefold().startswith(d.casefold() + os.sep):
                return f"it is inside {label}"
    # The same folder under another name (macOS firmlinks: /System/Volumes/Data/Users/<u>/Library; bind mounts): compare
    # the identity of every existing ancestor with the guarded folders'
    ids = {}
    for d, label in dirs:
        with contextlib.suppress(OSError):
            st = os.stat(d)
            ids[(st.st_dev, st.st_ino)] = label
    a = os.path.realpath(path)
    while ids:
        with contextlib.suppress(OSError):
            st = os.stat(a)
            if (hit := ids.get((st.st_dev, st.st_ino))):
                return f"it is inside {hit}"
        if (parent := os.path.dirname(a)) == a:
            break
        a = parent
    return None


def out_path_error(path: str, overwrite: bool = False) -> str | None:
    """'Error: ...' text when an output path isn't allowed (see write_out), else None."""
    if os.path.isabs(path) and (why := path_policy_error(path)):
        return f"Error: refusing to write {path}: {why}"
    if not (os.path.isabs(path) and os.path.isdir(os.path.dirname(path))):
        return f"Error: out_path must be an absolute path in an existing directory: {path}"
    if os.path.lexists(path) and not overwrite:
        return f"Error: {path} already exists; pass overwrite=true to replace it"
    return None


def write_out(path: str, data: bytes, overwrite: bool = False, own: bool = False, quarantine: bool = False) -> str | None:
    """Write data to path (left 0600); 'Error: ...' text or None. own: a file the server made in its run dir; quarantine: see mark_quarantined."""
    # Caller-given paths: never hidden or in a guarded dir (~/Library, XDG, the run dir), never over an existing file unless
    # overwrite, never over an executable one (below). The policy is a denylist: anywhere else this user may write is allowed
    # A relative path would land in the server's working directory, wherever that is: callers check first, this is the backstop
    if not os.path.isabs(path):
        return f"Error: refusing to write {path}: it is not an absolute path"
    if not own and (why := path_policy_error(path)):
        return f"Error: refusing to write {path}: {why}"
    # The bytes come from pages (run_script results, response bodies), so a planted link must not redirect them
    if os.path.islink(path):
        return f"Error: refusing to write {path}: it is a symlink"
    existed = False
    refused: str | None = None
    try:
        # O_NOFOLLOW closes the race with the check above; O_NONBLOCK keeps a FIFO from hanging the open; O_EXCL: no overwrite.
        # No O_TRUNC: an existing file is only checked through this descriptor (it needs write permission, as before).
        # Whether the file existed comes from the open itself (O_EXCL first): one appearing after a separate check would be
        # written in place, its old tail left and its exec bit unchecked
        flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        try:
            fd = os.open(path, flags | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            if not (overwrite or own):
                raise
            existed = True
            fd = os.open(path, flags)
        with os.fdopen(fd, "wb") as f:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
                refused = "not a regular file, or it has other hard links"
            # Page bytes must not replace a program or script (~/bin, /opt/homebrew/bin, an app bundle): no execute bit.
            # Only on a file that was there before: FAT/exFAT/SMB volumes report rwx for every file, also one just made
            elif existed and st.st_mode & 0o111:
                refused = "it is executable"
            elif not existed:
                # What a page sent is this user's only
                os.fchmod(fd, 0o600)
                f.write(data)
                if quarantine:
                    mark_quarantined(path)
        if existed and not refused:
            _replace(path, data, quarantine)
    except FileExistsError:
        return f"Error: {path} already exists; pass overwrite=true to replace it"
    except OSError as e:
        # A file this call created doesn't stay behind empty or half-written
        if not existed:
            with contextlib.suppress(OSError):
                os.unlink(path)
        return f"Error: could not write {path}: {e.strerror or e}"
    if refused:
        # Nor does an empty one this call created before refusing it
        if not existed:
            with contextlib.suppress(OSError):
                os.unlink(path)
        return f"Error: refusing to write {path}: {refused}"
    return None


def _replace(path: str, data: bytes, quarantine: bool) -> None:
    """Write data to a new 0600 temp file beside path, then rename it over path: a failed write leaves the old file whole."""
    # 0600 also when the file it replaces was readable by others; the rename never follows a link planted meanwhile
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tab-manager-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        if quarantine:
            mark_quarantined(tmp)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def mark_quarantined(path: str) -> None:
    """On macOS, tag a file fetched from the web with com.apple.quarantine as a browser tags its downloads (Gatekeeper then checks it when opened)."""
    if sys.platform != "darwin":
        return
    # Best effort: a volume without extended attributes (FAT, some SMB shares) keeps the file untagged. -s: never through a link
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        subprocess.run(["/usr/bin/xattr", "-s", "-w", QUARANTINE_ATTR, f"0081;{int(time.time()):08x};browser-manage;", path],
                       capture_output=True, timeout=10, check=False)


def _other_server_owns(rest: str) -> bool:
    """Whether a run-dir name (its prefix cut off) carries the pid of another process that is still running."""
    m = _OWNER_RE.match(rest)
    if not m or int(m[1]) == os.getpid():
        return False
    try:
        os.kill(int(m[1]), 0)
    except (OSError, OverflowError):
        # Gone, or another user's process (not one of this user's servers). A reused pid only keeps a crash's leftover longer
        return False
    return True


def prune_run_dir() -> None:
    """Delete the server's own run-dir files and dirs (RUN_FILE_PREFIXES) older than RUN_FILE_TTL_S, except kept ones."""
    cutoff = time.time() - RUN_FILE_TTL_S
    try:
        names = os.listdir(BASE_DIR)
    except OSError:
        return
    for name in names:
        full = os.path.join(BASE_DIR, name)
        prefix = next((p for p in RUN_FILE_PREFIXES if name.startswith(p)), None)
        if prefix is None or full in KEEP_DIRS or _other_server_owns(name[len(prefix):]):
            continue
        try:
            st = os.lstat(full)
            if st.st_mtime < cutoff:
                if stat.S_ISDIR(st.st_mode):
                    shutil.rmtree(full, ignore_errors=True)
                else:
                    os.remove(full)
        except OSError:
            pass


def new_tmp_file(prefix: str, suffix: str) -> str:
    """A new empty 0600 file named prefix<random>suffix in the private runtime dir (created if missing)."""
    fd, path = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=private_dir(BASE_DIR))
    os.close(fd)
    return path
