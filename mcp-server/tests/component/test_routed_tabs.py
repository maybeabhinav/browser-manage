"""browser_open_tabs and browser_route_urls under a routing.toml, and what a client is told about it (RT4-RT6). Run: cd mcp-server && uv run python3 tests/component/test_routed_tabs.py"""

import dataclasses
import json
import os
import tempfile
from typing import Any

import kit

from browser_manage import app  # noqa: E402
from browser_manage.core.results import Failed  # noqa: E402
from browser_manage.files.routing import RoutingFile  # noqa: E402
from browser_manage.tools.pipeline import run_tool  # noqa: E402

WORK, PERSONAL = "edge-3f9c2a1b", "chrome-a1b2c3d4"
PROFILES = [{"browser": "edge", "profile": "3f9c2a1b", "name": "work", "sock": "/x/w.sock", "pid": 1, "last_seen": kit.CLOCK_TIME},
            {"browser": "chrome", "profile": "a1b2c3d4", "name": "personal", "sock": "/x/p.sock", "pid": 2, "last_seen": kit.CLOCK_TIME}]
DEFAULT = 'default = "Personal"\n'
GITHUB = '[[rules]]\nhost = "github.com"\ntarget = "Work"\n'
A, B, X = "https://github.com/a", "https://github.com/b", "https://x.example/"
NO_PROFILE = f"no profile given: pass profile (--profile=...), one of ['work ({WORK})', 'personal ({PERSONAL})']"


def opened(payload: dict[str, Any]) -> dict[str, Any]:
    """openTabs' answer: a tab per URL."""
    urls = payload["urls"]
    return {"opened": len(urls), "tabIds": list(range(len(urls))), "tabs": [{"tabId": i, "url": u} for i, u in enumerate(urls)]}


def config(toml: str | None) -> RoutingFile:
    """A routing.toml in a private folder (none for None)."""
    d = tempfile.mkdtemp(prefix="cfg")
    if toml is not None:
        with open(os.path.join(d, "routing.toml"), "w", encoding="utf-8") as f:
            f.write(toml)
        os.chmod(f.name, 0o600)
    return RoutingFile(d)


def run(name: str, args: dict[str, Any], toml: str | None, *replies: Any, profiles: list[Any] | None = None) -> tuple[list[str], bool, list[Any]]:
    """One tool call under a routing.toml: (its texts, whether it failed, the openTabs calls as (profile, urls))."""
    ext = kit.fake(*(replies or [("openTabs", opened)]), profiles=PROFILES if profiles is None else profiles)
    out = run_tool(name, args, dataclasses.replace(kit.make_ctx(ext), routing=config(toml)))
    calls = [(c.profile, c.payload["urls"]) for c in ext.calls if c.action == "openTabs"]
    return kit.golden.content_json(out), isinstance(out, Failed), calls


def check_routed() -> None:
    """[RT4] each URL opens in its rule's profile, one batch per profile in the order given, its rows naming the profile's key."""
    out, failed, calls = run("browser_open_tabs", {"urls": [A, X, B]}, DEFAULT + GITHUB)
    assert not failed and calls == [(WORK, [A, B]), (PERSONAL, [X])], calls
    assert len(out) == 2 and out[0] == "[Work] Opened 2 tabs; [Personal] Opened 1 tabs", out
    rows = json.loads(out[1])
    assert [(t["url"], t["profile"]) for t in rows] == [(A, WORK), (B, WORK), (X, PERSONAL)], rows
    # Two targets that mean one profile: one batch, the tabs in input order
    twice = DEFAULT + GITHUB + f'[[rules]]\nhost = "gitlab.com"\ntarget = "{WORK}"\n[[rules]]\nhost = "bare.example"\ntarget = "3f9c2a1b"\n'
    urls = [A, "https://gitlab.com/2", "https://bare.example/", B]
    out, failed, calls = run("browser_open_tabs", {"urls": urls}, twice)
    assert not failed and calls == [(WORK, urls)] and out[0] == "[Work] Opened 4 tabs", (calls, out)
    out, failed, calls = run("browser_open_tabs", {"urls": [A], "profile": ""}, DEFAULT + GITHUB)
    assert not failed and calls == [(WORK, [A])], "an empty profile counts as none, as without rules"
    refused = {"opened": 0, "tabIds": [], "tabs": [], "failed": [{"url": A, "error": "no"}]}
    out, failed, _ = run("browser_open_tabs", {"urls": [A]}, GITHUB, ("openTabs", refused))
    assert json.loads(out[2]) == {"failed": [{"url": A, "error": "no", "profile": WORK}]}, out
    print("PASS [RT4] routed URLs: one batch per profile, input order kept, rows and refused URLs name the profile")


def check_all_or_nothing() -> None:
    """[RT4] unless every target names exactly one connected profile, whole, no tab opens anywhere."""
    twin = [*PROFILES, {**PROFILES[1], "browser": "brave", "name": "work"}]
    for toml, profiles, said in (
            (DEFAULT + '[[rules]]\nhost = "github.com"\ntarget = "Wrok"\n', None, f"Profile 'Wrok' not found. Active: ['work ({WORK})', 'personal ({PERSONAL})']"),
            (DEFAULT + '[[rules]]\nhost = "github.com"\ntarget = "3f9c"\n', None, "Profile '3f9c' must be a whole name or id here (a part of an id is not enough)"),
            (DEFAULT + GITHUB, twin, f"Profile 'Work' matches several: ['work ({WORK})', 'work (brave-a1b2c3d4)']; pass a full key or popup name"),
            (DEFAULT + GITHUB, PROFILES[1:], f"Profile 'Work' not found. Active: ['personal ({PERSONAL})']"),
            (GITHUB, None, f"{NO_PROFILE} (URLs no rule covers: ['{X}'])")):
        out, failed, calls = run("browser_open_tabs", {"urls": [X, A]}, toml, profiles=profiles)
        assert failed and calls == [] and out == [f"Error: routing targets: {said}"], (toml, out, calls)
    out, failed, calls = run("browser_open_tabs", {"urls": [A]}, "[[rules]\n")
    assert failed and calls == [] and out[0].startswith("Error: routing config: ") and "routing.toml" in out[0], out
    # The browser's own names count too; one whose profile is offline is an error, never the next profile it could mean
    own = [{**PROFILES[0], "name": None, "browser_name": "Day Job"}, PROFILES[1]]
    for target in ("Day Job", "edge/day job", "3F9C2A1B"):
        out, failed, calls = run("browser_open_tabs", {"urls": [A]}, f'default = "{target}"\n', profiles=own)
        assert not failed and calls == [(WORK, [A])], (target, out)
    ext = kit.fake(("openTabs", opened), profiles=own)
    ext.named = lambda profile: []  # type: ignore[method-assign]
    out = run_tool("browser_open_tabs", {"urls": [A]}, dataclasses.replace(kit.make_ctx(ext), routing=config('default = "Day Job"\n')))
    assert isinstance(out, Failed) and "Profile 'Day Job' not found" in kit.golden.content_json(out)[0] and ext.calls == [], out
    print("PASS [RT4] a mistyped, partial, ambiguous or offline target, an uncovered URL or a broken file: an error naming it, nothing opened")


def check_partial_failure() -> None:
    """[RT4] a later profile's failure still lists the tabs already open, never retryable; the first one's is reported as it came."""
    gone = {"error": "native host for profile personal isn't running", "retryable": True}
    three = DEFAULT + GITHUB + '[[rules]]\nhost = "z.example"\ntarget = "third"\n'
    profiles = [*PROFILES, {**PROFILES[0], "profile": "ffff0000", "name": "third"}]
    out, failed, calls = run("browser_open_tabs", {"urls": [A, X, "https://z.example/"]}, three, ("openTabs", opened, gone), profiles=profiles)
    assert failed and len(calls) == 2, calls
    assert out[0] == (f"Error: {gone['error']} (profile Personal; 1 tabs already opened, listed below; not tried: ['https://z.example/'])"), out
    assert [t["url"] for t in json.loads(out[1])] == [A] and json.loads(out[-1]) == {"retryable": False}, out
    out, failed, calls = run("browser_open_tabs", {"urls": [A, X]}, DEFAULT + GITHUB, ("openTabs", gone))
    assert failed and len(calls) == 1 and out == [f"Error: {gone['error']}", '{"retryable": true}'], out
    out, failed, calls = run("browser_open_tabs", {"urls": [A, X], "group": "g"}, DEFAULT + GITHUB, ("openTabs", opened), ("getTabs", gone))
    assert failed and len(calls) == 1 and "grouping them failed" in out[0] and f"not tried: ['{X}']" in out[0], out
    assert [t["profile"] for t in json.loads(out[1])] == [WORK] and json.loads(out[-1]) == {"retryable": False}, out
    print("PASS [RT4] after a partial open the tabs stay listed, the untried URLs are named and retryable is false")


def check_one_focus() -> None:
    """[RT4] one call focuses at most one tab: only the first profile keeps active; each profile's group is its own."""
    ext = kit.fake(("openTabs", opened), profiles=PROFILES)
    ctx = dataclasses.replace(kit.make_ctx(ext), routing=config(DEFAULT + GITHUB))
    run_tool("browser_open_tabs", {"urls": [A, X], "active": True, "allow_focus": True}, ctx)
    assert [(c.profile, c.payload["active"]) for c in ext.calls] == [(WORK, True), (PERSONAL, False)], ext.calls
    ext = kit.fake(("openTabs", opened), ("getTabs", []), ("createGroup", {"ok": True}), profiles=PROFILES)
    out = run_tool("browser_open_tabs", {"urls": [A, X], "group": "g"}, dataclasses.replace(ctx, ext=ext))
    assert not isinstance(out, Failed) and [c.profile for c in ext.calls if c.action == "createGroup"] == [WORK, PERSONAL], out
    print("PASS [RT4] only the first profile's tab is focused; grouping runs in each URL's own profile")


def check_without_file() -> None:
    """[RT5] with no routing.toml, or with a profile given, browser_open_tabs is as before: same calls, same texts, no profile in the rows."""
    missing = {"error": NO_PROFILE}
    plain = kit.run("browser_open_tabs", {"urls": [A]}, kit.fake(("openTabs", missing), profiles=PROFILES))
    ext = kit.fake(("openTabs", missing), profiles=PROFILES)
    out = run_tool("browser_open_tabs", {"urls": [A]}, dataclasses.replace(kit.make_ctx(ext), routing=config(None)))
    assert (kit.golden.content_json(out), isinstance(out, Failed)) == plain == ([f"Error: {NO_PROFILE}"], True), out
    assert [c.profile for c in ext.calls] == [None], "the port refuses it, as before"
    for toml in (None, DEFAULT + GITHUB, "[[rules]\n"):
        out, failed, calls = run("browser_open_tabs", {"urls": [A], "profile": "Personal"}, toml)
        assert not failed and calls == [(PERSONAL, [A])] and out[0] == "Opened 1 tabs" and "profile" not in json.loads(out[1])[0], (toml, out)
    print("PASS [RT5] no routing.toml: the no-profile error byte for byte; an explicit profile beats the rules and answers as before")


def check_route_urls() -> None:
    """[RT4] browser_route_urls resolves as browser_open_tabs would and opens nothing."""
    out, failed, calls = run("browser_route_urls", {"urls": [A, "https://x/"]}, DEFAULT + GITHUB)
    assert not failed and calls == [] and json.loads(out[0]) == [
        {"url": A, "target": "Work", "rule": {"host": "github.com", "target": "Work"}, "profile": WORK},
        {"url": "https://x/", "target": "Personal", "rule": None, "profile": PERSONAL}], out
    out, failed, _ = run("browser_route_urls", {"urls": [A, X]}, '[[rules]]\nhost = "github.com"\ntarget = "Wrok"\n')
    rows = json.loads(out[0])
    assert not failed and rows[0]["profile"] is None and rows[0]["error"].startswith("Profile 'Wrok' not found"), out
    assert rows[1]["target"] is None and rows[1]["error"] == NO_PROFILE, rows
    odd = "https://github.com%2f.example/"
    out, failed, _ = run("browser_route_urls", {"urls": [odd]}, DEFAULT + GITHUB)
    assert not failed and json.loads(out[0]) == [{"url": odd, "target": "Personal", "rule": None, "profile": PERSONAL,
                                                  "warning": "its host can't be read for certain, so no rule applies"}], out
    out, failed, _ = run("browser_route_urls", {"urls": [A]}, GITHUB.replace('target = "Work"\n', ""))
    assert failed and out[0].startswith("Error: routing config: "), out
    out, failed, _ = run("browser_route_urls", {"urls": [A]}, None)
    assert failed and out[0].startswith("Error: no routing config: create ") and "routing.toml" in out[0], out
    assert run("browser_route_urls", {"urls": []}, GITHUB)[0] == ["Error: urls must be a non-empty list of URL strings"]
    print("PASS [RT4] the dry run shows target, rule and profile, or why a target names none; nothing is opened")


def told(toml: str | None) -> str | None:
    """The instructions a client gets on connecting under a routing.toml."""
    ctx = dataclasses.replace(kit.make_ctx(kit.fake()), routing=config(toml))
    text: str | None = app.App(ctx).server.create_initialization_options().instructions
    return text


def check_instructions() -> None:
    """[RT6] a client hears of routing only when there is a routing.toml; the user's guidance follows as theirs, cut at GUIDANCE_MAX."""
    assert told(None) is None and told("# nothing yet\n") is None
    assert told(GITHUB) == app.ROUTING_INSTRUCTIONS == told("[[rules]\n"), "a broken file is still there: its error comes with the call"
    text = told('guidance = """\n- Work: sites that need the work login.\n"""\n')
    assert text == f"{app.ROUTING_INSTRUCTIONS}\n\nThe user's own guidance, from that file:\n- Work: sites that need the work login.", text
    long = told(f'guidance = "{"g" * app.GUIDANCE_MAX}TAIL"\n') or ""
    assert "g" * app.GUIDANCE_MAX in long and "TAIL" not in long and long.endswith(f"... (cut at {app.GUIDANCE_MAX} characters)"), long[-80:]
    print("PASS [RT6] instructions: none without a file, else how routing works plus the user's guidance, capped")


if __name__ == "__main__":
    kit.checks(check_routed, check_all_or_nothing, check_partial_failure, check_one_focus, check_without_file, check_route_urls, check_instructions)
