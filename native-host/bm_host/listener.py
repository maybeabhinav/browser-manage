"""Listener: the profile's Unix socket that MCP servers connect to, 0600 in a private dir."""

from __future__ import annotations

import contextlib
import os
import socket

from bm_shared import runtime

# Connections the kernel queues before the host accepts them
BACKLOG = 32


class Listener:
    """One listening socket at a time; its file goes away with it unless a newer host has bound the same path since."""

    def __init__(self) -> None:
        """Not listening yet (the host listens once the extension identified its profile)."""
        self.sock: socket.socket | None = None
        self.path: str | None = None
        # The socket file's (device, inode), so closing removes only our own socket (H11): an inode number alone may be
        # reused at once for a newer host's socket (Linux)
        self.ident: tuple[int, int] | None = None

    def open(self, path: str) -> socket.socket:
        """Listen at path (non-blocking, 0600), replacing a stale socket there; OSError when its dir isn't ours."""
        self.close()
        # The run dir, or the short fallback dir: either must be a real dir of this user (H11); someone else's /tmp dir
        # raises here and nobody can reach this host, so it isn't registered
        runtime.private_dir(os.path.dirname(path))
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        # 0600 from the start: no moment when another user could connect
        old = os.umask(0o177)
        try:
            s.bind(path)
            s.listen(BACKLOG)
            s.setblocking(False)
            st = os.stat(path)
        except OSError:
            s.close()
            raise
        finally:
            os.umask(old)
        self.sock, self.path, self.ident = s, path, (st.st_dev, st.st_ino)
        return s

    def close(self) -> None:
        """Stop listening and remove our socket file, unless a newer host has replaced it at the same path."""
        if self.sock is not None:
            self.sock.close()
            self.sock = None
        if self.path is not None:
            # The browser starts the new host before the old one exits; the new one has bound this path again, so its
            # socket stays
            with contextlib.suppress(OSError):
                st = os.stat(self.path)
                if (st.st_dev, st.st_ino) == self.ident:
                    os.unlink(self.path)
            self.path, self.ident = None, None
