"""routing.toml on disk: where it is, whether it can be trusted, its checked content (or None without the file)."""

import os
import stat
import sys
from collections.abc import Mapping
from dataclasses import dataclass

from browser_manage.core.routing import Routing, parse_routing

if sys.version_info >= (3, 11):
    import tomllib
else:
    import tomli as tomllib

FILE_NAME = "routing.toml"
# Far past any hand-written rule set
MAX_BYTES = 1 << 18


class RoutingError(Exception):
    """routing.toml exists but can't be used; the text says why."""


def config_dir(env: Mapping[str, str] = os.environ) -> str:
    """The folder of routing.toml: $BROWSER_MANAGE_CONFIG_DIR, else browser-manage in the XDG config dir."""
    xdg = env.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return env.get("BROWSER_MANAGE_CONFIG_DIR") or os.path.join(xdg, "browser-manage")


def _distrust(st: os.stat_result) -> str | None:
    """Why a file or folder may hold what another user wrote, or None."""
    if st.st_uid not in (os.getuid(), 0):
        return "it belongs to another user"
    if st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        return "other users can write to it (chmod go-w)"
    return None


@dataclass(frozen=True)
class RoutingFile:
    """routing.toml in a folder, read afresh by each load(), so an edit counts from the next call on."""

    # None: no routing at all (the default of a ToolContext, so a test never reads the user's own file)
    folder: str | None = None

    @property
    def path(self) -> str:
        """The file's path."""
        return os.path.join(self.folder or "", FILE_NAME)

    def load(self) -> Routing | None:
        """The rules, None when there is no file, RoutingError when it is there but can't be used."""
        if self.folder is None:
            return None
        try:
            data = self._read(self.folder)
        except (FileNotFoundError, NotADirectoryError):
            if os.path.islink(self.path):
                raise RoutingError(f"cannot read {self.path}: it is a link to a file that isn't there") from None
            return None
        except OSError as e:
            raise RoutingError(f"cannot read {self.path}: {e.strerror}") from e
        try:
            routing = parse_routing(tomllib.loads(data.decode()))
        except (ValueError, RecursionError) as e:
            raise RoutingError(f"{self.path}: {e}") from e
        # A file that says nothing yet (empty, all comments) is no routing: every URL would be one no rule covers
        return None if routing == Routing() else routing

    def _read(self, folder: str) -> bytes:
        """The file's bytes, refused when anyone but this user (or root) could have written them."""
        # The rules decide which logins a page gets and the guidance speaks to agents as the user: the same bar as for
        # the hosts' sockets (transport.client.folder_error). Links are followed (dotfile managers make them); the
        # checks are on the file opened. O_NONBLOCK: a FIFO there must not hang the call
        fd = os.open(self.path, os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(f.fileno())
            for what, why in ((self.path, _distrust(st)), (folder, _distrust(os.stat(folder)))):
                if why:
                    raise RoutingError(f"refusing {what}: {why}")
            if not stat.S_ISREG(st.st_mode):
                raise RoutingError(f"refusing {self.path}: it is not a regular file")
            data = f.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise RoutingError(f"refusing {self.path}: it is over {MAX_BYTES >> 10} KB")
        return data
