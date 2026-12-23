"""routing.toml on disk: where it is, its checked content (or None without the file)."""

import os
import sys
from collections.abc import Mapping
from dataclasses import dataclass

from browser_manage.core.routing import Routing, parse_routing

if sys.version_info >= (3, 11):
    import tomllib
else:
    import tomli as tomllib

FILE_NAME = "routing.toml"

class RoutingError(Exception):
    """routing.toml exists but can't be used; the text says why."""


def config_dir(env: Mapping[str, str] = os.environ) -> str:
    """The folder of routing.toml: $BROWSER_MANAGE_CONFIG_DIR, else browser-manage in the XDG config dir."""
    xdg = env.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return env.get("BROWSER_MANAGE_CONFIG_DIR") or os.path.join(xdg, "browser-manage")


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
            with open(self.path, "rb") as f:
                data = f.read()
        except (FileNotFoundError, NotADirectoryError):
            if os.path.islink(self.path):
                raise RoutingError(f"cannot read {self.path}: it is a link to a file that isn't there") from None
            return None
        except OSError as e:
            raise RoutingError(f"cannot read {self.path}: {e.strerror}") from e
        try:
            return parse_routing(tomllib.loads(data.decode()))
        except (ValueError, RecursionError) as e:
            raise RoutingError(f"{self.path}: {e}") from e
