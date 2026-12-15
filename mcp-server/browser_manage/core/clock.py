"""Time for the server: the Clock protocol (monotonic, time, sleep), SYSTEM (the real clock) and local time texts."""

# The only module that reads time.monotonic/time/sleep (architecture.md §1.5; bug class 8 in docs/rewrite-notes.md,
# Design history): everything else gets a Clock injected, so a test drives waits, deadlines and timestamps on a
# FakeClock
import time
from typing import Protocol


class Clock(Protocol):
    """Monotonic and wall-clock seconds and a sleep (SYSTEM, or a test's FakeClock)."""

    def monotonic(self) -> float:
        """Monotonic seconds."""
        ...

    def time(self) -> float:
        """Wall-clock seconds since the epoch."""
        ...

    def sleep(self, seconds: float) -> None:
        """Wait this long (a fake clock only moves)."""
        ...


class SystemClock:
    """The real clock."""

    def monotonic(self) -> float:
        """time.monotonic()."""
        return time.monotonic()

    def time(self) -> float:
        """time.time()."""
        return time.time()

    def sleep(self, seconds: float) -> None:
        """time.sleep(seconds)."""
        time.sleep(seconds)


SYSTEM = SystemClock()


def local_time(fmt: str, seconds: float) -> str:
    """Epoch seconds as local time in strftime's `fmt` (texts that show a time: record status, console lines)."""
    return time.strftime(fmt, time.localtime(seconds))
