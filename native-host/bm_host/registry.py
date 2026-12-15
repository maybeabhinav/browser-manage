"""RegistryFile: the registry every profile's host shares, changed under a lock and replaced atomically."""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import tempfile
from collections.abc import Callable
from typing import Any

from bm_shared import runtime


class RegistryFile:
    """The registry file: {key: entry}, one per connected profile (runtime.decode_entry says which are well-formed)."""

    def __init__(self, path: str) -> None:
        """The registry at path; its lock is path + '.lock' beside it."""
        self.path = path

    def edit(self, fn: Callable[[dict[str, Any]], None]) -> None:
        """Read-modify-write under an exclusive lock (one host per profile runs concurrently); OSError when it fails."""
        with open(self.path + runtime.LOCK_SUFFIX, "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            registry = self.read()
            fn(registry)
            # A temp file renamed over the registry, so readers (clients read without the lock) never see half a file
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(self.path) or ".", prefix=runtime.REGISTRY_NAME + ".",
                                       suffix=".tmp")
            try:
                with os.fdopen(fd, "w") as f:
                    json.dump(registry, f)
                os.replace(tmp, self.path)
            finally:
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(tmp)

    def read(self) -> dict[str, Any]:
        """The registry as it is on disk: {} when it is missing, corrupt or not an object (entries as they are)."""
        try:
            with open(self.path) as f:
                registry = json.load(f)
        except (FileNotFoundError, ValueError, RecursionError):
            # Missing or corrupt (nested past json's limit too): start over; every live host registers again on its next
            # pong
            return {}
        return registry if isinstance(registry, dict) else {}

    def entries(self) -> dict[str, dict[str, Any]]:
        """The well-formed entries, by key."""
        return {k: e for k, v in self.read().items() if (e := runtime.decode_entry(v)) is not None}

    def put(self, key: str, entry: dict[str, Any]) -> None:
        """Write one profile's entry, replacing what was under its key."""
        def put(registry: dict[str, Any]) -> None:
            registry[key] = entry
        self.edit(put)

    def remove_own(self, key: str, pid: int) -> None:
        """Remove the entry under key only when it is a dict naming process pid (H10): a newer host may own it now."""
        def drop(registry: dict[str, Any]) -> None:
            # A hand-edited entry may be anything: only a dict naming this process is ours
            entry = registry.get(key)
            if isinstance(entry, dict) and entry.get("pid") == pid:
                registry.pop(key, None)
        self.edit(drop)
