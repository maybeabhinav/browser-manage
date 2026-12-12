"""GitHub PR state of a tab's URL through `gh pr view` (an argv list, an injectable runner), cached per PR."""

import re
import subprocess
import threading
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor

from browser_manage.core.clock import SYSTEM, Clock

# merged/closed are final; open (or anything else gh says) is asked again after this long
PR_STATE_TTL_S = 600
GH_TIMEOUT_S = 10
# Sequential gh calls take ~0.7 s each: a cleanup report asks for its PR tabs this many at a time
PREFETCH_WORKERS = 8
FINAL_STATES = ("merged", "closed")
UNKNOWN = "unknown"
_PR_RE = re.compile(r"github\.com/([^/]+/[^/]+)/pull/(\d+)")
# runner(argv) -> gh's stdout; raises OSError (gh missing) or subprocess.SubprocessError (it timed out)
Runner = Callable[[list[str]], str]


def gh_runner(argv: list[str]) -> str:
    """Run gh with argv (never through a shell) and return its stdout."""
    return subprocess.run(argv, capture_output=True, text=True, timeout=GH_TIMEOUT_S, check=False).stdout


def pr_slug(url: str) -> str | None:
    """'owner/repo/pull/N' for a GitHub PR URL, else None."""
    match = _PR_RE.search(url)
    return f"{match.group(1)}/pull/{match.group(2)}" if match else None


def pr_argv(slug: str) -> list[str]:
    """The gh command that prints a PR's state."""
    return ["gh", "pr", "view", f"https://github.com/{slug}", "--json", "state", "-q", ".state"]


class PrStatus:
    """PR states by slug: asked through gh (runner), kept per PR (final ones for good, others for PR_STATE_TTL_S)."""

    def __init__(self, runner: Runner = gh_runner, clock: Clock = SYSTEM, ttl_s: float = PR_STATE_TTL_S) -> None:
        """A cache in front of runner; clock dates the entries."""
        self.runner = runner
        self.clock = clock
        self.ttl_s = ttl_s
        self._cache: dict[str, tuple[str, float]] = {}
        self._lock = threading.Lock()

    def check(self, url: str) -> str:
        """'merged', 'closed', 'open' (as gh says it, lower-case) or 'unknown' for a PR URL."""
        slug = pr_slug(url)
        if not slug:
            return UNKNOWN
        with self._lock:
            cached = self._cache.get(slug)
        if cached and (cached[0] in FINAL_STATES or self.clock.time() - cached[1] < self.ttl_s):
            return cached[0]
        try:
            state = self.runner(pr_argv(slug)).strip().lower() or UNKNOWN
        except (OSError, subprocess.SubprocessError):
            return UNKNOWN  # gh missing, or it timed out
        if state != UNKNOWN:
            with self._lock:
                self._cache[slug] = (state, self.clock.time())
        return state

    def prefetch(self, urls: Iterable[str]) -> None:
        """Warm the cache: one gh call per distinct PR, PREFETCH_WORKERS at a time."""
        slugs = {s: u for u in urls if (s := pr_slug(u))}
        with ThreadPoolExecutor(max_workers=PREFETCH_WORKERS) as pool:
            list(pool.map(self.check, slugs.values()))
