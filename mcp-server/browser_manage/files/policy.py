"""The path policy for caller-given paths: never hidden or code, never in ~/Library, XDG dirs or the run dir (F1-F4)."""

# Reads (browser_upload) follow the same denylist and nothing more, on purpose: any other file this user can read can go
# into a page, and from there anywhere, as if picked in the page's file dialog. Choosing what to upload is the caller's
# call. The policy is a denylist: anywhere else this user may write is allowed (store.write_out adds the file checks)
import contextlib
import os
import pwd
import tempfile
from collections.abc import Mapping

# BROWSER_MANAGE_CONFIG_DIR: routing.toml's folder when set (page bytes there could route the user's links)
XDG_VARS = ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "BROWSER_MANAGE_CONFIG_DIR")
# A folder opened to write or read in it (and to walk up from): search-only where the OS has it (macOS O_SEARCH, Linux
# O_PATH), so a folder this user may write but not list (a drop box) still works; read-only elsewhere
FOLDER_FLAGS = os.O_DIRECTORY | os.O_CLOEXEC | (getattr(os, "O_SEARCH", 0) or getattr(os, "O_PATH", 0) or os.O_RDONLY)
# Where an interpreter loads code by itself: a .pth file in a site dir runs in every Python that starts, and a module in
# site-packages or node_modules runs once imported, and a .pyc in __pycache__ (an unchecked-hash one, PEP 552) runs
# when its module is imported, its source never compared. Page bytes written there would become code (rescore 5 B3);
# one policy, so reads are refused there too. A .pth anywhere else runs nothing (and is often a PyTorch checkpoint):
# only the folders are refused. Compared case-folded (macOS volumes are case-insensitive)
CODE_DIRS = ("site-packages", "dist-packages", "node_modules", "__pycache__")
CODE_REFUSAL = ("it is inside a site-packages, dist-packages, node_modules or __pycache__ folder (code Python or node "
                "runs)")


def _under(path: str, folder: str) -> bool:
    """Whether path is folder or inside it."""
    return path == folder or path.startswith(folder.rstrip(os.sep) + os.sep)


def guarded_dirs(run_dir: str, env: Mapping[str, str] = os.environ) -> list[tuple[str, str]]:
    """(folder, label) pairs no caller-given path may be in: ~/Library, the XDG config/data/state/runtime, run_dir."""
    # $HOME's Library and the account's real one: overriding HOME must not move the guard. A uid with no passwd entry
    # (a container's) has no real one: $HOME's is guarded alone
    homes = {os.path.expanduser("~")}
    with contextlib.suppress(KeyError):
        homes.add(pwd.getpwuid(os.getuid()).pw_dir)
    dirs = [(os.path.join(h, "Library"), "~/Library") for h in homes]
    # Linux keeps app config, autostart entries and systemd user units there (runtime units in
    # $XDG_RUNTIME_DIR/systemd). The defaults (~/.config, ~/.local/...) are hidden folders, refused anyway, but these
    # variables can point anywhere (one set to the home, a temp dir (/tmp, $TMPDIR, some containers' XDG_RUNTIME_DIR)
    # or a folder holding one of them is ignored rather than refusing every path there). The server's run dir holds the
    # registry clients trust and the sockets: only the server's own files go there (on macOS it is inside ~/Library)
    broad = {*homes, tempfile.gettempdir(), "/tmp", "/var/tmp"}
    broad |= {os.path.realpath(b) for b in broad}
    xdg = [(f"${var}", env.get(var, "")) for var in XDG_VARS]
    for label, v in [*xdg, ("the server's run dir", run_dir)]:
        named = {os.path.normpath(v), os.path.realpath(v)}
        if os.path.isabs(v) and not any(_under(b, d) for d in named for b in broad):
            dirs.append((os.path.normpath(v), label))
    return dirs


def _named_error(path: str, dirs: list[tuple[str, str]]) -> str | None:
    """Why the path as given (.. resolved) or where its links lead is hidden or in a guarded dir, by name (F1-F3)."""
    for p in {os.path.abspath(path), os.path.realpath(path)}:
        if any(part.startswith(".") for part in p.split(os.sep)):
            return "it is hidden or inside a hidden folder (a path part starts with '.')"
        if any(part.casefold() in CODE_DIRS for part in p.split(os.sep)):
            return CODE_REFUSAL
        for d, label in dirs:
            # ~/Library is case-insensitive on macOS's default volume: compared case-folded
            if p.casefold() == d.casefold() or p.casefold().startswith(d.casefold() + os.sep):
                return f"it is inside {label}"
    return None


def _guarded_ids(dirs: list[tuple[str, str]]) -> dict[tuple[int, int], str]:
    """(device, inode) of each guarded dir that exists, and its label."""
    ids = {}
    for d, label in dirs:
        with contextlib.suppress(OSError):
            st = os.stat(d)
            ids[(st.st_dev, st.st_ino)] = label
    return ids


def _identity_error(path: str, dirs: list[tuple[str, str]]) -> str | None:
    """Whether an existing ancestor of the path is a guarded dir under another name (F4: firmlinks, bind mounts)."""
    # macOS firmlinks: /System/Volumes/Data/Users/<u>/Library is ~/Library; compare (device, inode) of every ancestor
    ids = _guarded_ids(dirs)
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


def path_policy_error(path: str, run_dir: str) -> str | None:
    """Why a caller-given path is off limits to read or write (hidden, or in a guarded_dirs() folder), else None."""
    dirs = guarded_dirs(run_dir)
    return _named_error(path, dirs) or _identity_error(path, dirs)


def named_error(path: str, run_dir: str) -> str | None:
    """Why a path is refused by its names alone (hidden, code folders, guarded dirs by name: F1-F3), else None."""
    return _named_error(path, guarded_dirs(run_dir))


def held_folder_error(fd: int, run_dir: str) -> str | None:
    """Why an open folder is, or is inside, a guarded dir: F4's inode walk on the folder held, up through '..'."""
    # The names checked above can change under a caller (a parent folder swapped for a link): the folder actually
    # opened can't, and its ancestors are read off it, not off a path
    ids = _guarded_ids(guarded_dirs(run_dir))
    cur = os.dup(fd)
    try:
        while True:
            st = os.fstat(cur)
            if (hit := ids.get((st.st_dev, st.st_ino))):
                return f"it is inside {hit}"
            up = os.open("..", FOLDER_FLAGS, dir_fd=cur)
            os.close(cur)
            cur = up
            # The root is its own parent
            if os.path.samestat(os.fstat(cur), st):
                return None
    finally:
        os.close(cur)


def out_path_error(path: str, run_dir: str, overwrite: bool = False) -> str | None:
    """'Error: ...' when an output path isn't allowed (policy, no such dir, exists without overwrite), else None."""
    if os.path.isabs(path) and (why := path_policy_error(path, run_dir)):
        return f"Error: refusing to write {path}: {why}"
    if not (os.path.isabs(path) and os.path.isdir(os.path.dirname(path))):
        return f"Error: out_path must be an absolute path in an existing directory: {path}"
    if os.path.lexists(path) and not overwrite:
        return f"Error: {path} already exists; pass overwrite=true to replace it"
    return None
