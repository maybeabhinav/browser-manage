"""GitHub PR state of a tab's URL through `gh pr view` (an argv list, an injectable runner), cached per PR."""

import re
import subprocess
import threading
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit

from browser_manage.core.clock import SYSTEM, Clock

# merged/closed are final; open (or anything else gh says) is asked again after this long
PR_STATE_TTL_S = 600
# unknown (gh missing, logged out or timed out) is asked again after this long: long enough that a cleanup report's
# tab loop reuses its prefetch's answer instead of waiting on gh again for every tab, short enough that a fixed gh
# counts soon
UNKNOWN_TTL_S = 60
GH_TIMEOUT_S = 10
# Sequential gh calls take ~0.7 s each: a cleanup report asks for its PR tabs this many at a time
PREFETCH_WORKERS = 8
FINAL_STATES = ("merged", "closed")
UNKNOWN = "unknown"
# A PR page's path on GitHub's own host (/<owner>/<repo>/pull/<n>, then its tabs: /files, #discussion...); a PR URL
# anywhere else in a URL (a CI page's ?pr=https://github.com/...) is no PR page
GITHUB_HOSTS = ("github.com", "www.github.com")
_PR_PATH_RE = re.compile(r"/([^/]+/[^/]+)/pull/(\d+)(?:/|$)")
# runner(argv) -> gh's stdout; raises OSError (gh missing) or subprocess.SubprocessError (it timed out)
Runner = Callable[[list[str]], str]


def gh_runner(argv: list[str]) -> str:
    """Run gh with argv (never through a shell, stdin from /dev/null) and return its stdout."""
    # The server's stdin is the MCP stream: a child must never read from it
    return subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=GH_TIMEOUT_S,
                          check=False).stdout


def github_path(url: str) -> str | None:
    """The path of a URL on GitHub's own host, else None (another host, or not a URL)."""
    try:
        parts = urlsplit(url)
    except ValueError:
        # Not a URL (an unclosed [ in its host)
        return None
    return parts.path if parts.hostname in GITHUB_HOSTS else None


def pr_slug(url: str) -> str | None:
    """'owner/repo/pull/N' for a GitHub PR page's URL (github.com/<owner>/<repo>/pull/<n>), else None."""
    match = _PR_PATH_RE.match(path) if (path := github_path(url)) is not None else None
    return f"{match.group(1)}/pull/{match.group(2)}" if match else None


def pr_argv(slug: str) -> list[str]:
    """The gh command that prints a PR's state."""
    return ["gh", "pr", "view", f"https://github.com/{slug}", "--json", "state", "-q", ".state"]


class PrStatus:
    """PR states by slug: asked through gh (runner), kept per PR (final for good, unknown a minute, others ttl_s)."""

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
        if cached and (cached[0] in FINAL_STATES or self.clock.time() - cached[1] < self._ttl(cached[0])):
            return cached[0]
        try:
            state = self.runner(pr_argv(slug)).strip().lower() or UNKNOWN
        except (OSError, subprocess.SubprocessError):
            state = UNKNOWN  # gh missing, or it timed out
        with self._lock:
            self._cache[slug] = (state, self.clock.time())
        return state

    def _ttl(self, state: str) -> float:
        """How long a non-final state is kept."""
        return UNKNOWN_TTL_S if state == UNKNOWN else self.ttl_s

    def prefetch(self, urls: Iterable[str]) -> None:
        """Warm the cache: one gh call per distinct PR, PREFETCH_WORKERS at a time."""
        slugs = {s: u for u in urls if (s := pr_slug(u))}
        with ThreadPoolExecutor(max_workers=PREFETCH_WORKERS) as pool:
            list(pool.map(self.check, slugs.values()))
        # Its unknown answers count from its end: a long prefetch (many PRs, a hung gh) must not let its first ones
        # expire before the report's tab loop reads them (that loop would then ask gh again, one PR at a time)
        now = self.clock.time()
        with self._lock:
            for slug in slugs:
                if self._cache.get(slug, ("", 0.0))[0] == UNKNOWN:
                    self._cache[slug] = (UNKNOWN, now)
