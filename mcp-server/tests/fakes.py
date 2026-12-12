"""Server test fakes (spec §4.1): FakeExtension (an ExtensionPort with scripted replies), FakeClock, tmp_run_dir."""

# Component tests inject these through ToolContext instead of patching module globals. FakeExtension checks every payload
# against the contract (unknown keys and wrong types fail the test: CT4) and records (action, payload, wait_s), wait_s
# being the effective IPC wait the contract's budget formula gives, so a call log can be compared with BASE's (TR3).

import contextlib
import copy
import math
import os
import shutil
import tempfile
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from typing import Any

import jsonschema

from browser_manage.core.reply import ExtFailure, Ok, ProfileInfo, Reply, from_wire
from browser_manage.shared.contract import ACTIONS, LIMITS, PAYLOAD_SCHEMAS

# A fixed start, so texts that show a time come out the same on every run
CLOCK_TIME = 1_767_225_600.0  # 2026-01-01T00:00:00Z
CLOCK_MONOTONIC = 1000.0


class FakeClock:
    """A Clock (monotonic, time, sleep) that moves only when something sleeps or a test calls advance()."""

    def __init__(self, time: float = CLOCK_TIME, monotonic: float = CLOCK_MONOTONIC) -> None:
        """Start at the given wall and monotonic times."""
        self._time, self._monotonic = time, monotonic
        self.sleeps: list[float] = []

    def time(self) -> float:
        """Wall-clock seconds."""
        return self._time

    def monotonic(self) -> float:
        """Monotonic seconds."""
        return self._monotonic

    def sleep(self, seconds: float) -> None:
        """Record the sleep and move both clocks by it (at once: nothing really waits)."""
        self.sleeps.append(seconds)
        self.advance(max(0.0, seconds))

    def advance(self, seconds: float) -> None:
        """Move both clocks forward."""
        self._time += seconds
        self._monotonic += seconds


def _finite(v: Any) -> bool:
    """A finite number that is not a bool."""
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _clamp(v: Any, lo: float, hi: float, default: float) -> float:
    """The extension's clampNumber: v within lo..hi when it is a finite number, else default."""
    return min(max(v, lo), hi) if _finite(v) else default


def _limit(name: str) -> dict[str, float]:
    """A limit's value, min and max."""
    return LIMITS[name]


def _term_ms(term: Any, payload: dict[str, Any]) -> float:
    """One plusMs term of a budget in ms (contract/actions.json budget forms; scripts/gen/contract.mjs termMs)."""
    if isinstance(term, str):
        v = payload.get(term)
        return float(v) if _finite(v) else 0.0
    if any(payload.get(k) != want for k, want in (term.get("when") or {}).items()):
        return 0.0
    v = payload.get(term["key"])
    if "limit" in term:
        lim = _limit(term["limit"])
        if term.get("nonPositive") == "default" and not (_finite(v) and v > 0):
            return lim["value"]
        return _clamp(v, lim["min"], lim["max"], lim["value"])
    if "upTo" in term:
        return _clamp(v, 0, _limit(term["upTo"])["value"], _limit(term["default"])["value"] if "default" in term else 0)
    return float(v) if _finite(v) else 0.0


def contract_wait_s(action: str, payload: dict[str, Any], extra_s: float = 0) -> float:
    """The effective IPC wait (s) the contract gives a call: budget + extra_s + LOAD_WAIT_S unless inPage is false, capped."""
    spec = ACTIONS[action]
    b = spec["budget"]
    s = _limit(b["base"])["value"]
    for term in b.get("plusMs", []):
        s += _term_ms(term, payload) / 1000
    s += b.get("plusS", 0)
    transfer = b.get("transferIf")
    if transfer is True or (isinstance(transfer, str) and payload.get(transfer)):
        s += _limit("TRANSFER_S")["value"]
    per = b.get("perItem")
    if per and isinstance(payload.get(per["key"]), list):
        step = per["s"] if _finite(per["s"]) else _limit(per["s"])["value"]
        s += len(payload[per["key"]]) * step
    if "maxS" in b:
        s = min(s, _limit(b["maxS"])["value"])
    s += extra_s
    if spec["inPage"] is not False:
        s += _limit("LOAD_WAIT_S")["value"]
    return min(s, _limit("MAX_TIMEOUT_S")["value"])


class PayloadError(AssertionError):
    """A payload the contract doesn't allow (an unknown action, an undeclared key, a wrong type)."""


def check_payload(action: str, payload: Any) -> None:
    """PayloadError unless payload fits the action's contract schema (additionalProperties false)."""
    if action not in PAYLOAD_SCHEMAS:
        raise PayloadError(f"{action} is not an action in contract/actions.json")
    try:
        jsonschema.validate(payload, PAYLOAD_SCHEMAS[action])
    except jsonschema.ValidationError as e:
        where = "/".join(str(p) for p in e.absolute_path) or "payload"
        raise PayloadError(f"{action} {where}: {e.message}") from e


@dataclass
class Call:
    """One call FakeExtension served."""

    action: str
    payload: dict[str, Any]
    wait_s: float
    profile: str | None
    extra_s: float = 0

    def as_tuple(self) -> tuple[str, dict[str, Any], float]:
        """(action, payload, wait_s): a golden's call entry."""
        return self.action, self.payload, self.wait_s


# A scripted reply: the extension's raw answer (a dict with "error" is a failure), an Ok / ExtFailure as is, or a
# function of the payload that returns one of those
Scripted = Any


@dataclass
class _Script:
    reply: Scripted
    delay_s: float = 0
    served: bool = False


@dataclass
class FakeExtension:
    """An ExtensionPort whose replies are scripted per action, served in order (the last one repeats once the rest are used)."""

    replies: list[Any] = field(default_factory=list)
    profile_list: list[ProfileInfo] = field(default_factory=list)
    clock: FakeClock | None = None
    wait_s: Callable[[str, dict[str, Any], float], float] = contract_wait_s
    calls: list[Call] = field(default_factory=list)

    def __post_init__(self) -> None:
        """Queue the replies given: {"action", "reply", "delay_s"?} dicts or (action, reply) pairs."""
        self._queues: dict[str, list[_Script]] = {}
        # Every scripted reply in order, served or not (the queues drop served ones but keep each action's last)
        self._scripts: list[tuple[str, _Script]] = []
        given, self.replies = self.replies, []
        for r in given:
            if isinstance(r, dict):
                self.script(r["action"], r["reply"], delay_s=r.get("delay_s", 0))
            else:
                self.script(r[0], r[1])

    def script(self, action: str, *replies: Scripted, delay_s: float = 0) -> "FakeExtension":
        """Queue replies for an action; delay_s moves the clock as each is served (a slow or timed-out call)."""
        if action not in ACTIONS:
            raise PayloadError(f"{action} is not an action in contract/actions.json")
        for reply in replies:
            item = _Script(reply, delay_s)
            self._queues.setdefault(action, []).append(item)
            self._scripts.append((action, item))
            self.replies.append({"action": action, "reply": reply})
        return self

    def call(self, action: str, payload: dict[str, Any], *, profile: str | None, extra_s: float = 0) -> Reply:
        """Check the payload, record the call, and answer with the next reply scripted for the action."""
        check_payload(action, payload)
        self.calls.append(Call(action, copy.deepcopy(payload), self.wait_s(action, payload, extra_s), profile, extra_s))
        queue = self._queues.get(action)
        if not queue:
            raise LookupError(f"FakeExtension: no reply scripted for {action} (payload {payload!r:.200})")
        item = queue.pop(0) if len(queue) > 1 else queue[0]
        item.served = True
        if self.clock and item.delay_s:
            self.clock.advance(item.delay_s)
        reply = item.reply(payload) if callable(item.reply) else copy.deepcopy(item.reply)
        return reply if isinstance(reply, (Ok, ExtFailure)) else from_wire(reply)

    def profiles(self) -> list[ProfileInfo]:
        """The scripted connected profiles."""
        return list(self.profile_list)

    @property
    def call_log(self) -> list[tuple[str, dict[str, Any], float]]:
        """Every call as (action, payload, wait_s), in order."""
        return [c.as_tuple() for c in self.calls]

    def unused(self) -> dict[str, int]:
        """Replies scripted but never served, per action."""
        left: dict[str, int] = {}
        for action, item in self._scripts:
            if not item.served:
                left[action] = left.get(action, 0) + 1
        return left


@contextlib.contextmanager
def tmp_run_dir(set_env: bool = True) -> Iterator[str]:
    """A fresh private (0700) run dir, removed afterwards; set_env points TAB_MANAGER_DIR at it meanwhile."""
    path = tempfile.mkdtemp(prefix="bm-run-")
    os.chmod(path, 0o700)
    before = os.environ.get("TAB_MANAGER_DIR")
    if set_env:
        os.environ["TAB_MANAGER_DIR"] = path
    try:
        yield path
    finally:
        if set_env:
            if before is None:
                os.environ.pop("TAB_MANAGER_DIR", None)
            else:
                os.environ["TAB_MANAGER_DIR"] = before
        shutil.rmtree(path, ignore_errors=True)
