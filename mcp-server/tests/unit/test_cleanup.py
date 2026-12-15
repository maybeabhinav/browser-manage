"""analysis/cleanup.py: the duplicate rule (exact full URL; every new-tab page), the new-tab URLs and categorize_tabs on a mixed tab list. Run: cd mcp-server && uv run python3 tests/unit/test_cleanup.py"""

# Pure functions on literal tab lists; PR states come from PrStatus with an injected runner. The tools on top
# (browser_smart_cleanup, browser_close_duplicates, browser_tab_report) replay as goldens, and
# tests/component/test_tools.py checks grouped tabs (AN1) and sign-in by segment (AN2) through the cleanup report
import os
import sys
from typing import Any

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

import fakes  # noqa: E402

from browser_manage.analysis.cleanup import NEW_TAB_URLS, categorize_tabs, duplicate_key, find_duplicates  # noqa: E402
from browser_manage.analysis.prs import PrStatus, pr_slug  # noqa: E402
from browser_manage.shared.contract import RULES  # noqa: E402

# Pairs of URLs and whether the duplicate rule calls them the same page: the exact full URL, query and hash included
SAME_PAGE = [
    ("https://example.com/a", "https://example.com/a", True),
    ("https://example.com/a#x", "https://example.com/a#y", False),
    ("https://example.com/a?p=1", "https://example.com/a?p=2", False),
    ("https://console.cloud.google.com/logs?project=alpha", "https://console.cloud.google.com/logs?project=beta", False),
    ("https://example.com/a", "https://example.com/a/", False),
    ("https://example.com/a", "https://EXAMPLE.com/a", False),
    ("http://example.com/a", "https://example.com/a", False),
]
GCP = "https://console.cloud.google.com/logs/query?project="
TABS = [
    {"id": 1, "url": GCP + "alpha", "title": "Logs", "groupId": -1},
    {"id": 2, "url": GCP + "beta", "title": "Logs", "groupId": -1},  # another project: a different page
    {"id": 3, "url": GCP + "alpha", "title": "Logs", "groupId": -1},  # exact repeat of 1
    {"id": 4, "url": "https://example.com/a#x", "title": "A", "groupId": -1},
    {"id": 5, "url": "https://example.com/a#y", "title": "A", "groupId": -1},  # other fragment: a different page
    {"id": 6, "url": "https://github.com/o/r/issues/9", "title": "Sign in fails on Safari · Issue #9", "groupId": -1},  # not a sign-in page
    {"id": 7, "url": "https://accounts.google.com/v3/signin/identifier", "title": "Sign in - Google Accounts", "groupId": -1},
    {"id": 14, "url": "https://app.example.com/oauth/callback?code=1", "title": "", "groupId": -1},
    {"id": 15, "url": "https://app.example.com/signin?next=%2Fhome", "title": "Sign in", "groupId": -1},
    # A sign-in host, and /signin as a file or with a suffix
    {"id": 18, "url": "https://signin.ebay.com/ws/eBayISAPI.dll?SignIn", "title": "Sign in or Register | eBay", "groupId": -1},
    {"id": 19, "url": "https://old.example.com/signin.html", "title": "Login", "groupId": -1},
    {"id": 20, "url": "https://app.example.com/signin-oidc", "title": "", "groupId": -1},
    # /signing... is a word, not the /signin page: never safe to close
    {"id": 16, "url": "https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-commits", "title": "Signing commits",
     "groupId": -1},
    {"id": 17, "url": "https://example.com/blog/signing-day", "title": "Signing day", "groupId": -1},
    {"id": 8, "url": "edge://newtab/", "title": "New tab", "groupId": -1},
    {"id": 9, "url": "about:newtab", "title": "", "groupId": -1},
    {"id": 10, "url": "https://github.com/o/r/pull/1", "title": "PR 1", "groupId": -1},
    {"id": 11, "url": "https://github.com/o/r/pull/2", "title": "PR 2", "groupId": -1},
    {"id": 12, "url": GCP + "alpha", "title": "Logs", "groupId": 5},  # grouped: smart_cleanup never offers it
    {"id": 13, "url": "https://www.google.com/search?q=x", "title": "x - Google Search", "groupId": -1},
]


def ids(cats: dict[str, list[Any]], name: str) -> list[int]:
    """Tab ids in one category."""
    return [t["id"] for t in cats[name]]


def check_new_tab_urls() -> None:
    """The new-tab pages are BASE's four URL prefixes, from the contract (the popup reads the same list)."""
    assert list(NEW_TAB_URLS) == RULES["newTabUrls"] == ["edge://newtab/", "chrome://newtab/", "about:newtab", "about:blank"], NEW_TAB_URLS
    print("PASS NEW_TAB_URLS: edge://newtab/, chrome://newtab/, about:newtab, about:blank, the contract's list")


def check_duplicate_rule() -> None:
    """The duplicate rule is the exact full URL (query, hash, trailing slash, host case, scheme) for the key, the close list and the categories."""
    for a, b, same in SAME_PAGE:
        assert (duplicate_key(a) == duplicate_key(b)) is same, (a, b, same)
        tabs = [{"id": 1, "url": a, "groupId": -1}, {"id": 2, "url": b, "groupId": -1}]
        assert find_duplicates(tabs) == ([2] if same else []), (a, b)
        assert ids(categorize_tabs(tabs), "duplicates") == ([2] if same else []), (a, b)
    # New-tab pages: every one of them goes (the popup's findDuplicates does the same)
    assert find_duplicates([{"id": 3, "url": "edge://newtab/"}, {"id": 4, "url": "about:blank"}]) == [3, 4]
    print(f"PASS duplicate rule: the exact full URL on {len(SAME_PAGE)} URL pairs (key, find_duplicates, categorize_tabs); every new-tab page goes")


def check_categories() -> None:
    """categorize_tabs: exact-URL duplicates only (other ?project= or #fragment kept), sign-in, new tabs, search, PRs by gh, grouped."""
    # gh: PR 1 merged, the rest open
    prs = PrStatus(runner=lambda argv: "MERGED\n" if argv[3].endswith("/pull/1") else "OPEN\n", clock=fakes.FakeClock())
    cats = categorize_tabs(TABS, prs)
    assert ids(cats, "duplicates") == [3], ids(cats, "duplicates")
    assert ids(cats, "keep") == [1, 2, 4, 5, 6, 16, 17], ids(cats, "keep")
    assert ids(cats, "new_tabs") == [8, 9] and ids(cats, "signin_pages") == [7, 14, 15, 18, 19, 20] and ids(cats, "search_results") == [13]
    assert ids(cats, "merged_prs") == [10] and ids(cats, "open_prs") == [11] and ids(cats, "grouped") == [12]
    assert not cats["closed_prs"] and not cats["one_time"], cats
    # Without PR states (check_prs=false) every PR tab counts as open
    cats = categorize_tabs(TABS)
    assert ids(cats, "merged_prs") == [] and ids(cats, "open_prs") == [10, 11], cats
    print("PASS categories: exact-URL duplicates only (other ?project= or #fragment is kept), sign-in by URL host or path word (not title, "
          "not /signing-...), new tabs, PRs (all open without gh), grouped")


def check_pr_pages_only() -> None:
    """[R7-P-4] a PR tab is a page on github.com (gh asked about /<owner>/<repo>/pull/<n> only): a PR URL in another site's query or path is no PR, never asked about."""
    asked: list[str] = []
    prs = PrStatus(runner=lambda argv: asked.append(argv[3]) or "MERGED\n", clock=fakes.FakeClock())
    pages = ["https://github.com/o/r/pull/7", "https://github.com/o/r/pull/7/files#diff-1", "https://www.github.com/o/r/pull/8?w=1"]
    others = ["https://ci.example.com/build/42?pr=https://github.com/o/r/pull/9", "https://evil.example/github.com/o/r/pull/9",
              "https://github.com.evil.example/o/r/pull/9", "https://gist.github.com/o/r/pull/9", "https://[github.com/o/r/pull/9"]
    # GitHub's own pages under /pull/ without a PR number: PR tabs (counted open, as before), never asked about
    unnumbered = ["https://github.com/o/r/pull/new/branch", "https://github.com/o/r/pull/9abc"]
    tabs = [{"id": i, "url": u, "groupId": -1} for i, u in enumerate(pages + others + unnumbered)]
    cats = categorize_tabs(tabs, prs)
    assert ids(cats, "merged_prs") == [0, 1, 2] and ids(cats, "keep") == list(range(3, 3 + len(others))), cats
    assert ids(cats, "open_prs") == [8, 9], cats
    assert sorted(asked) == ["https://github.com/o/r/pull/7", "https://github.com/o/r/pull/8"], asked
    assert [pr_slug(u) for u in others + unnumbered] == [None] * 7 and pr_slug(pages[1]) == "o/r/pull/7"
    print("PASS [R7-P-4] PR tabs are pages on github.com: a PR URL in a CI page's query or on another host is kept, never asked about; gh is "
          "asked only about /<owner>/<repo>/pull/<n>")


def main() -> None:
    """Run every check."""
    kit.checks(check_new_tab_urls, check_duplicate_rule, check_categories, check_pr_pages_only)


if __name__ == "__main__":
    main()
