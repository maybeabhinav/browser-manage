"""Pending: the requests sent to the extension and still owed an answer, under the host's own ids."""

from __future__ import annotations

import os
import time
from collections.abc import Callable
from typing import Generic, TypeVar

from bm_shared.contract import PENDING_TTL_S

# A client: whatever the hub keys its connections by (a socket)
C = TypeVar("C")


class Pending(Generic[C]):
    """Our request id -> (client, the client's own id, sent at); entries older than the TTL are forgotten."""

    def __init__(self, ttl_s: float = PENDING_TTL_S, now: Callable[[], float] = time.monotonic,
                 pid: int | None = None) -> None:
        """Ids are 's<pid>-<n>'; ttl_s is longer than any client waits (H9: PENDING_TTL_S > MAX_TIMEOUT_S)."""
        # now is monotonic, as the clients' deadlines are (transport/sock.py): a wall clock stepped by NTP or a Mac's
        # sleep can't expire a request its client still waits for
        self.ttl_s = ttl_s
        self._now = now
        self._prefix = f"s{os.getpid() if pid is None else pid}-"
        self._next = 0
        self._entries: dict[str, tuple[C, object, float]] = {}

    def add(self, client: C, client_id: object) -> str:
        """Note a request and give it our own id (clients' ids could collide across clients)."""
        self._next += 1
        rid = f"{self._prefix}{self._next}"
        self._entries[rid] = (client, client_id, self._now())
        return rid

    def pop(self, rid: object) -> tuple[C, object] | None:
        """The client and client id a reply with our id rid goes to, forgetting it; None when nobody waits for it."""
        entry = self._entries.pop(rid, None) if isinstance(rid, str) else None
        return None if entry is None else (entry[0], entry[1])

    def drop_client(self, client: C) -> int:
        """Forget every request of a client that left; how many there were."""
        gone = [rid for rid, (c, _, _) in self._entries.items() if c is client]
        for rid in gone:
            del self._entries[rid]
        return len(gone)

    def expire(self) -> int:
        """Forget requests the extension never answered within the TTL; how many there were."""
        now = self._now()
        old = [rid for rid, (_, _, t) in self._entries.items() if now - t > self.ttl_s]
        for rid in old:
            del self._entries[rid]
        return len(old)

    def __contains__(self, rid: object) -> bool:
        """Whether rid is a request still owed an answer."""
        return isinstance(rid, str) and rid in self._entries

    def __len__(self) -> int:
        """Requests still owed an answer."""
        return len(self._entries)
