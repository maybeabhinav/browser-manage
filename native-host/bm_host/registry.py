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

# A profile no host has registered for this long is forgotten
NAMES_TTL_S = 30 * 24 * 3600


class RegistryFile:
    """The registry file: {key: entry}, one per connected profile (runtime.decode_entry says which are well-formed)."""

    def __init__(self, path: str) -> None:
        """The registry at path; its lock is path + '.lock' beside it."""
        self.path = path
        self.lock_path = path + runtime.LOCK_SUFFIX

    def edit(self, fn: Callable[[dict[str, Any]], None]) -> None:
        """Read-modify-write under an exclusive lock (one host per profile runs concurrently); OSError when it fails."""
        with open(self.lock_path, "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            registry = self.read()
            fn(registry)
            # A temp file renamed over the registry, so readers (clients read without the lock) never see half a file
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(self.path) or ".", prefix=os.path.basename(self.path) + ".",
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


class NamesFile(RegistryFile):
    """The names file: {key: entry} of every profile registered lately, so a name means one, online or not (H15)."""

    def __init__(self, registry: RegistryFile, path: str) -> None:
        """The names at path, changed under the registry's lock."""
        super().__init__(path)
        self.lock_path = registry.lock_path

    @staticmethod
    def _same_profile(old: dict[str, Any], entry: dict[str, Any]) -> bool:
        """Whether old is entry's profile under an earlier id: the extension was removed and added again."""
        if entry["folder"] or old.get("folder"):
            return bool(entry["folder"] == old.get("folder"))
        # No folder tells them apart (Firefox, whose temporary add-on is new after each restart): the popup name does.
        # Two profiles that share it are still told as ambiguous while both are connected
        return bool(entry["name"]) and (entry["browser"], entry["name"]) == (old.get("browser"), old.get("name"))

    def remember(self, key: str, entry: dict[str, Any]) -> None:
        """Write one profile's names (none left: forget it), dropping expired entries and the profile's earlier ids."""
        def put(names: dict[str, Any]) -> None:
            for k, v in list(names.items()):
                old = runtime.decode_entry(v)
                if old is None or entry["last_seen"] - old["last_seen"] > NAMES_TTL_S or \
                        self._same_profile(old, entry):
                    del names[k]
            names.pop(key, None)
            if entry["name"] or entry["browser_name"]:
                names[key] = entry
        self.edit(put)
