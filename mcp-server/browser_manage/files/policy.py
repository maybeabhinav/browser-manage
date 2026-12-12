"""The path policy for caller-given paths: never hidden, never in ~/Library, the XDG dirs or the run dir (F1-F4)."""

# Reads (browser_upload) follow the same denylist and nothing more, on purpose: any other file this user can read can go
# into a page, and from there anywhere, as if picked in the page's file dialog. Choosing what to upload is the caller's
# call. The policy is a denylist: anywhere else this user may write is allowed (store.write_out adds the file checks)
import contextlib
import os
import pwd
import tempfile
from collections.abc import Mapping

XDG_VARS = ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR")


def _under(path: str, folder: str) -> bool:
    """Whether path is folder or inside it."""
    return path == folder or path.startswith(folder.rstrip(os.sep) + os.sep)


def guarded_dirs(run_dir: str, env: Mapping[str, str] = os.environ) -> list[tuple[str, str]]:
    """(folder, label) pairs no caller-given path may be in: ~/Library, the XDG config/data/state/runtime, run_dir."""
    # $HOME's Library and the account's real one: overriding HOME must not move the guard
    homes = {os.path.expanduser("~"), pwd.getpwuid(os.getuid()).pw_dir}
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
        for d, label in dirs:
            # ~/Library is case-insensitive on macOS's default volume: compared case-folded
            if p.casefold() == d.casefold() or p.casefold().startswith(d.casefold() + os.sep):
                return f"it is inside {label}"
    return None


def _identity_error(path: str, dirs: list[tuple[str, str]]) -> str | None:
    """Whether an existing ancestor of the path is a guarded dir under another name (F4: firmlinks, bind mounts)."""
    # macOS firmlinks: /System/Volumes/Data/Users/<u>/Library is ~/Library; compare (device, inode) of every ancestor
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


def path_policy_error(path: str, run_dir: str) -> str | None:
    """Why a caller-given path is off limits to read or write (hidden, or in a guarded_dirs() folder), else None."""
    dirs = guarded_dirs(run_dir)
    return _named_error(path, dirs) or _identity_error(path, dirs)


def out_path_error(path: str, run_dir: str, overwrite: bool = False) -> str | None:
    """'Error: ...' when an output path isn't allowed (policy, no such dir, exists without overwrite), else None."""
    if os.path.isabs(path) and (why := path_policy_error(path, run_dir)):
        return f"Error: refusing to write {path}: {why}"
    if not (os.path.isabs(path) and os.path.isdir(os.path.dirname(path))):
        return f"Error: out_path must be an absolute path in an existing directory: {path}"
    if os.path.lexists(path) and not overwrite:
        return f"Error: {path} already exists; pass overwrite=true to replace it"
    return None
