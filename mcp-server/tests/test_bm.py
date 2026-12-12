"""bm.py, the ad-hoc CLI, end to end over the real tools with the extension faked: every command once. Run: cd mcp-server && uv run python3 tests/test_bm.py"""

import contextlib
import io
import os
import sys
import tempfile
import time

# Must be set before ipc/tools import: they read it once
os.environ["TAB_MANAGER_DIR"] = tempfile.mkdtemp(prefix="tm-bm-")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bm  # noqa: E402
import ipc  # noqa: E402
from analysis import COLD_START_DECISIONS, NUMERIC_FEATURES  # noqa: E402

NOW_MS = time.time() * 1000
TABS = [{"id": 1, "url": "https://www.github.com/org/repo/pull/7", "title": "PR 7", "groupId": -1},
        {"id": 2, "url": "https://docs.example.com/guide", "title": "Guide", "groupId": 3},
        {"id": 3, "url": "chrome://settings/", "title": "Settings", "groupId": -1}]
# Enough closed + kept decisions to leave the cold start, with every numeric feature
DECISIONS = [{"outcome": "closed" if i % 2 else "kept", "source": "manual" if i % 4 == 1 else "extension" if i % 2 else "cleanup",
              "domain": "github.com" if i % 2 else "docs.example.com", "timestamp": NOW_MS - i * 60_000,
              "features": {k: float(i % 7 + 1) for k in NUMERIC_FEATURES}} for i in range(COLD_START_DECISIONS + 10)]
STATS = {"github.com": {"totalClosed": 5, "totalKept": 0, "totalOpened": 9, "avgLifespanMinutes": 30, "avgActivations": 1.2},
         "docs.example.com": {"totalClosed": 1, "totalKept": 8, "totalOpened": 60, "avgLifespanMinutes": 3000, "avgActivations": 6.0},
         "once.example": {"totalClosed": 1, "totalKept": 0, "totalOpened": 1, "avgLifespanMinutes": 2, "avgActivations": 1.0},
         "fresh.example": {"totalClosed": 0, "totalKept": 0, "totalOpened": 3}}
calls = []


def fake_send(action, payload, timeout=10, profile=None):
    """The extension's answers, by action; records (action, payload, profile)."""
    calls.append((action, payload, profile))
    return {"getTabs": TABS, "getDecisionLog": {"data": DECISIONS}, "getDomainStats": {"data": STATS},
            "getTabTracking": {"data": {}}, "recordCleanupResult": {"recorded": len(payload.get("kept", []))}}[action]


def use(send):
    """Answer every extension call with `send`: tools look ipc's transport up at call time (tools.results.ext_send)."""
    ipc.send_extension_command = send


use(fake_send)


def bm_run(*argv):
    """bm's output for `bm <argv>` (exit code too when it exits)."""
    out, code = io.StringIO(), 0
    sys.argv = ["bm", *argv]
    with contextlib.redirect_stdout(out):
        try:
            bm.main()
        except SystemExit as e:
            code = e.code
    return out.getvalue(), code


def main():
    out, _ = bm_run("help")
    assert out.startswith("Usage: bm <command> [profile]") and "work=edge-54f24d93" in out and "  seed-kept" in out, out
    out, code = bm_run("nope")
    assert code == 1 and "Unknown command: nope" in out, (code, out)
    print("PASS help, unknown command")

    calls.clear()
    out, _ = bm_run("status", "personal")
    assert f"Decisions: {len(DECISIONS)}/500" in out and "Domains:   4 tracked" in out and "Predictions: LOW CONFIDENCE" in out, out
    assert {c[2] for c in calls} == {"edge-59a2f80d"}, calls  # the alias, resolved
    out, _ = bm_run("domains")
    assert "github.com" in out and "once.example" in out and "fresh.example" not in out, out  # no decision, under 10 opened: left out
    out, _ = bm_run("log", "work")
    assert out.count("closed") + out.count("kept") >= 20 and "github.com" in out, out
    out, _ = bm_run("insights")
    assert "=== CLOSED TAB PROFILE ===" in out and "=== KEPT TAB PROFILE ===" in out and "ONE-SHOT DOMAINS" in out, out
    assert "github.com" in out.split("=== DISPOSABLE DOMAINS (close-only, 3+ closes) ===\n")[1].split("\n\n")[0] and "survived=  60" in out, out
    out, _ = bm_run("tabs")
    assert "github.com" in out and "grp-3" in out and "ungrouped" in out, out
    print("PASS status (alias resolved), domains, log, insights, tabs")

    out, _ = bm_run("predictions")
    assert "Prob" in out and ("github.com" in out or "docs.example.com" in out), out
    calls.clear()
    out, _ = bm_run("seed-kept", "edge-x")
    kept = [c[1] for c in calls if c[0] == "recordCleanupResult"][0]["kept"]
    # Browser pages are not seeded; the domain drops its www.
    assert kept == [{"tabId": 1, "domain": "github.com"}, {"tabId": 2, "domain": "docs.example.com"}] and "Recorded 2 tabs" in out, (kept, out)
    print("PASS predictions, seed-kept (browser pages skipped)")

    # A tool error ends the command with the tool's message, not a traceback
    use(lambda *a, **kw: {"error": "extension unreachable"})
    try:
        out, code = bm_run("status")
    finally:
        use(fake_send)
    assert isinstance(code, str) and code.startswith("browser_get_decision_log: ") and "extension unreachable" in code, (code, out)
    print("PASS a failed tool call exits with its message")


if __name__ == "__main__":
    main()
