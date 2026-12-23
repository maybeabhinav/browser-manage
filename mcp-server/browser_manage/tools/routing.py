"""routing.toml for the tools: the rules or a failed call, and the one connected profile a target names."""

from collections.abc import Iterable

from browser_manage.core import profiles
from browser_manage.core.reply import ProfileInfo
from browser_manage.core.results import Args, Failed, fail
from browser_manage.core.routing import Routing
from browser_manage.files.routing import RoutingError

from .context import ToolContext, connected


def urls_error(args: Args) -> Failed | None:
    """The refusal of a call whose urls isn't a non-empty list of non-empty strings, else None."""
    urls = args.get("urls")
    if isinstance(urls, list) and urls and all(isinstance(u, str) and u for u in urls):
        return None
    return fail("Error: urls must be a non-empty list of URL strings")


def load(ctx: ToolContext) -> Routing | Failed | None:
    """The user's rules, None without a routing.toml, Failed when there is one that can't be used."""
    try:
        return ctx.routing.load()
    except RoutingError as e:
        return fail(f"Error: routing config: {e}")


def _resolve(target: str, active: list[ProfileInfo], ctx: ToolContext) -> ProfileInfo | str:
    """The one connected profile a target names, whole, or why there is none."""
    named = ctx.ext.named(target)
    # A part of an id is fine typed by hand; in a file read for months it is a typo waiting to match
    found = [p for p in named if profiles.is_whole(target, p)]
    if len(found) == 1:
        return found[0]
    if found:
        return (f"Profile '{target}' matches several: {[profiles.label(p) for p in found]}; pass a full key or popup "
                "name")
    if named:
        return f"Profile '{target}' must be a whole name or id here (a part of an id is not enough)"
    return f"Profile '{target}' not found. Active: {[profiles.label(p) for p in active]}"


def resolve(targets: Iterable[str | None], ctx: ToolContext) -> dict[str | None, ProfileInfo | str]:
    """Each target's connected profile, or why it names none (None, a URL nothing covers: the no-profile text)."""
    active = connected(ctx)
    return {t: profiles.no_profile(active) if t is None else _resolve(t, active, ctx) for t in targets}
