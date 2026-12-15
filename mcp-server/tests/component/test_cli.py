"""cli.py (D8): every command once on FakeExtension, aliases from BROWSER_MANAGE_ALIASES (no profile id in the code), tool errors as exit messages. Run: cd mcp-server && uv run python3 tests/component/test_cli.py"""

# BASE's tests/test_bm.py assertions, ported: the same decision log and domain stats, the same expected lines.
import contextlib
import io
import os
from typing import Any

import kit

import fakes  # noqa: E402

from browser_manage import cli  # noqa: E402
from browser_manage.shared.contract import RULES  # noqa: E402

NOW_MS = kit.CLOCK_TIME * 1000
COLD = RULES["coldStart"]["decisions"]
FEATURES = ["ageMinutes", "idleMinutes", "activationCount", "avgGapMinutes", "maxGapMinutes", "totalFocusMs", "avgFocusPerVisit", "sessionCount",
            "domainTabCount", "redirectCount", "domainKeptRate", "domainAvgLifespan", "domainTotalDecisions", "hasOpener", "isDuplicate", "isGrouped"]
TABS = [{"id": 1, "url": "https://www.github.com/org/repo/pull/7", "title": "PR 7", "groupId": -1},
        {"id": 2, "url": "https://docs.example.com/guide", "title": "Guide", "groupId": 3},
        {"id": 3, "url": "chrome://settings/", "title": "Settings", "groupId": -1}]
DECISIONS = [{"outcome": "closed" if i % 2 else "kept", "source": "manual" if i % 4 == 1 else "extension" if i % 2 else "cleanup",
              "domain": "github.com" if i % 2 else "docs.example.com", "timestamp": NOW_MS - i * 60_000,
              "features": {k: float(i % 7 + 1) for k in FEATURES}} for i in range(COLD + 10)]
STATS = {"github.com": {"totalClosed": 5, "totalKept": 0, "totalOpened": 9, "avgLifespanMinutes": 30, "avgActivations": 1.2},
         "docs.example.com": {"totalClosed": 1, "totalKept": 8, "totalOpened": 60, "avgLifespanMinutes": 3000, "avgActivations": 6.0},
         "once.example": {"totalClosed": 1, "totalKept": 0, "totalOpened": 1, "avgLifespanMinutes": 2, "avgActivations": 1.0},
         "fresh.example": {"totalClosed": 0, "totalKept": 0, "totalOpened": 3}}
ALIASES = "work=edge-54f24d93,personal=edge-59a2f80d"


def extension(fail: str | None = None) -> fakes.FakeExtension:
    """The extension's answers by action (every one an error when fail is given)."""
    answers = {"getTabs": TABS, "getDecisionLog": {"data": DECISIONS}, "getDomainStats": {"data": STATS}, "getTabTracking": {"data": {}},
               "recordCleanupResult": lambda p: {"recorded": len(p.get("kept", []))}}
    return kit.fake(*((a, {"error": fail} if fail else r) for a, r in answers.items()))


@contextlib.contextmanager
def aliases(value: str | None) -> Any:
    """BROWSER_MANAGE_ALIASES set (None: unset) for the block."""
    before = os.environ.get("BROWSER_MANAGE_ALIASES")
    if value is None:
        os.environ.pop("BROWSER_MANAGE_ALIASES", None)
    else:
        os.environ["BROWSER_MANAGE_ALIASES"] = value
    try:
        yield
    finally:
        if before is None:
            os.environ.pop("BROWSER_MANAGE_ALIASES", None)
        else:
            os.environ["BROWSER_MANAGE_ALIASES"] = before


def bm(ext: fakes.FakeExtension, *argv: str) -> tuple[str, Any]:
    """The CLI's stdout for `bm <argv>` and its exit code (0, or what it exited with)."""
    out, code = io.StringIO(), 0
    with contextlib.redirect_stdout(out):
        try:
            cli.main(list(argv), kit.make_ctx(ext))
        except SystemExit as e:
            code = e.code
    return out.getvalue(), code


def profiles_used(ext: fakes.FakeExtension) -> set[Any]:
    """Every profile the CLI's calls named."""
    return {c.profile for c in ext.calls}


def check_help_and_unknown() -> None:
    """[D8] help lists the commands and the aliases from BROWSER_MANAGE_ALIASES; an unknown command exits 1."""
    with aliases(ALIASES):
        out, _ = bm(extension(), "help")
    assert out.startswith("Usage: bm <command> [profile]") and "work=edge-54f24d93" in out and "  seed-kept" in out, out
    out, code = bm(extension(), "nope")
    assert code == 1 and "Unknown command: nope" in out, (code, out)
    print("PASS [D8] help (commands, aliases from BROWSER_MANAGE_ALIASES) and an unknown command (exit 1)")


def check_aliases_from_env() -> None:
    """[D8] a profile alias comes from BROWSER_MANAGE_ALIASES only: resolved when set, passed through as given when not."""
    with aliases(ALIASES):
        ext = extension()
        out, _ = bm(ext, "status", "personal")
        assert profiles_used(ext) == {"edge-59a2f80d"}, profiles_used(ext)
    with aliases(None):
        ext = extension()
        bm(ext, "status", "personal")
        assert profiles_used(ext) == {"personal"}, profiles_used(ext)
        out, _ = bm(extension(), "help")
        assert "edge-54f24d93" not in out and "edge-59a2f80d" not in out, out
    print("PASS [D8] aliases only from BROWSER_MANAGE_ALIASES (resolved), else the name passes through; no profile id built in")


def check_every_command() -> None:
    """[D8] status, domains, log, insights, tabs, predictions and seed-kept each run once with BASE's output."""
    with aliases(ALIASES):
        out, _ = bm(extension(), "status", "personal")
        assert f"Decisions: {len(DECISIONS)}/500" in out and "Domains:   4 tracked" in out and "Predictions: LOW CONFIDENCE" in out, out
        out, _ = bm(extension(), "domains", "work")
        assert "github.com" in out and "once.example" in out and "fresh.example" not in out, out
        out, _ = bm(extension(), "log", "work")
        assert out.count("closed") + out.count("kept") >= 20 and "github.com" in out, out
        out, _ = bm(extension(), "insights", "work")
        assert "=== CLOSED TAB PROFILE ===" in out and "=== KEPT TAB PROFILE ===" in out and "ONE-SHOT DOMAINS" in out, out
        assert "github.com" in out.split("=== DISPOSABLE DOMAINS (close-only, 3+ closes) ===\n")[1].split("\n\n")[0] and "survived=  60" in out, out
        out, _ = bm(extension(), "tabs", "work")
        assert "github.com" in out and "grp-3" in out and "ungrouped" in out, out
        out, _ = bm(extension(), "predictions", "work")
        assert "Prob" in out and ("github.com" in out or "docs.example.com" in out), out
        ext = extension()
        out, _ = bm(ext, "seed-kept", "edge-x")
        kept = [c.payload for c in ext.calls if c.action == "recordCleanupResult"][0]["kept"]
        assert kept == [{"tabId": 1, "domain": "github.com"}, {"tabId": 2, "domain": "docs.example.com"}] and "Recorded 2 tabs" in out, (kept, out)
    print("PASS [D8] every command once: status, domains, log, insights, tabs, predictions, seed-kept (browser pages not seeded)")


def check_seed_kept_skips_browser_pages() -> None:
    """[R7-S-4] seed-kept skips the pages rules.browserPage names (its except list kept, as the extension's isBrowserPage) and extension pages."""
    skipped = ["chrome://settings/", "edge://newtab/", "devtools://devtools/bundled/inspector.html", "view-source:https://a.example/",
               "about:newtab", "https://chromewebstore.google.com/detail/x", "https://microsoftedge.microsoft.com/addons/detail/y",
               "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup/index.html"]
    seeded = ["about:blank", "https://docs.example.com/chrome://", "https://chrome.google.com/search"]
    tabs = [{"id": i, "url": u, "title": "t", "groupId": -1} for i, u in enumerate(skipped + seeded)]
    ext = kit.fake(("getTabs", tabs), ("recordCleanupResult", lambda p: {"recorded": len(p.get("kept", []))}))
    out, _ = bm(ext, "seed-kept", "edge-x")
    kept = [c.payload for c in ext.calls if c.action == "recordCleanupResult"][0]["kept"]
    assert [k["tabId"] for k in kept] == list(range(len(skipped), len(skipped) + len(seeded))), (kept, out)
    print(f"PASS [R7-S-4] seed-kept skips {len(skipped)} browser and extension pages by the contract's rule, seeds about:blank and web pages")


def check_tool_error_exits() -> None:
    """[D8] a failed tool call ends the command with the tool's message, not a traceback."""
    with aliases(ALIASES):
        out, code = bm(extension(fail="extension unreachable"), "status", "work")
    assert isinstance(code, str) and code.startswith("browser_get_decision_log: ") and "extension unreachable" in code, (code, out)
    print("PASS [D8] a failed tool call exits with '<tool>: <its error>'")


def main() -> None:
    """Run every check."""
    kit.checks(check_help_and_unknown, check_aliases_from_env, check_every_command, check_seed_kept_skips_browser_pages, check_tool_error_exits)


if __name__ == "__main__":
    main()
