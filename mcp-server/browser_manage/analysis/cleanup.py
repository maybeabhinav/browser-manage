"""Cleanup categories for a tab list, and the duplicate rule (the popup's: extension/src/core/classifier.js)."""

import re
from collections.abc import Mapping, Sequence
from typing import Any

from browser_manage.shared.contract import RULES

from .prs import PrStatus, github_path

# --- Personalized cleanup patterns ---
# One-time tabs: usually opened, used once, forgotten
ONE_TIME_PATTERNS = [
    'slack.com/files',         # slack file downloads
    'mail.google.com',         # email opened in browser
]
# Sign-in / auth pages, by URL only: a title like "Sign in fails on Safari" (an issue, a doc) doesn't make one. signin
# and oauth count as whole words after a slash, as a path part or a host: /signin?next=..., /signin.html, /signin-oidc
# and signin.ebay.com are sign-in pages, /signing-commits is not (AN2)
SIGNIN_URL_RE = re.compile(r'accounts\.google\.com|/(signin|oauth)(?![A-Za-z0-9])')
SEARCH_PATTERNS = ('google.com/search', 'bing.com/search')
# New-tab pages, matched as URL prefixes (find_duplicates closes them all); the popup reads the same contract list
NEW_TAB_URLS: tuple[str, ...] = tuple(RULES["newTabUrls"])
# Categories whose tabs are safe to close, in report order, and the ones only counted
SAFE_TO_CLOSE = ('merged_prs', 'closed_prs', 'signin_pages', 'new_tabs', 'search_results', 'one_time', 'duplicates')
COUNTED = ('open_prs', 'grouped', 'keep')
NO_GROUP = -1
Tab = Mapping[str, Any]


def duplicate_key(url: str) -> str:
    """What makes tabs duplicates: the exact full URL, query and hash included (the popup's duplicateKey)."""
    return url


def find_duplicates(tabs: Sequence[Tab]) -> list[int]:
    """Ids to close for Close Duplicates: every new-tab page, and each tab of a URL after its first (popup's rule)."""
    same_key: dict[str, list[Tab]] = {}
    for t in tabs:
        same_key.setdefault(duplicate_key(t.get('url') or ''), []).append(t)
    to_close: list[int] = []
    for same in same_key.values():
        if (same[0].get('url') or '').startswith(NEW_TAB_URLS):
            to_close.extend(t['id'] for t in same)
        elif len(same) > 1:
            to_close.extend(t['id'] for t in same[1:])
    return to_close


def _is_pr(url: str) -> bool:
    """A GitHub pull request page, or GitHub's page that opens one (/pull/new/...): a path on GitHub's own host."""
    # A PR URL elsewhere in a URL (a CI page's ?pr=https://github.com/...) makes no PR tab; gh is asked only about a
    # PR page with a number (prs.pr_slug)
    return '/pull/' in (github_path(url) or '')


def _pr_category(t: Tab, prs: PrStatus | None) -> tuple[str, Tab]:
    """(category, tab) for a PR tab: merged/closed/open by gh, or open_prs when PR status isn't checked."""
    if prs is None:
        return 'open_prs', t
    status = prs.check(t.get('url', ''))
    # A copy: the caller's tab list stays as it was
    t = {**t, 'pr_status': status}
    return {'merged': 'merged_prs', 'closed': 'closed_prs'}.get(status, 'open_prs'), t


def _page_category(url: str) -> str | None:
    """The category a URL alone puts a tab in (sign-in, new tab, search, one-time), else None."""
    if SIGNIN_URL_RE.search(url):
        return 'signin_pages'
    if url.startswith(NEW_TAB_URLS):
        return 'new_tabs'
    if any(p in url for p in SEARCH_PATTERNS):
        return 'search_results'
    if any(p in url for p in ONE_TIME_PATTERNS):
        return 'one_time'
    return None


def categorize_tabs(tabs: Sequence[Tab], prs: PrStatus | None = None) -> dict[str, list[Tab]]:
    """Tabs by cleanup category; prs: ask gh for PR tabs' state (None: every PR tab counts as open)."""
    categories: dict[str, list[Tab]] = {c: [] for c in (*SAFE_TO_CLOSE, *COUNTED)}
    if prs is not None:
        # Ungrouped PR tabs are the ones the loop below checks; fetch them all up front
        prs.prefetch(t.get('url', '') for t in tabs if t.get('groupId', NO_GROUP) == NO_GROUP
                     and _is_pr(t.get('url', '')))
    seen_urls = set()
    for t in tabs:
        url = t.get('url', '')
        # Grouped tabs are the user's own order: kept (AN1)
        if t.get('groupId', NO_GROUP) != NO_GROUP:
            categories['grouped'].append(t)
            continue
        if _is_pr(url):
            cat, t = _pr_category(t, prs)
        elif not (cat := _page_category(url) or ''):
            # Duplicates: the exact full URL, as browser_close_duplicates and the popup count them (GCP console tabs
            # for ?project=a and ?project=b are different pages)
            cat = 'duplicates' if duplicate_key(url) in seen_urls else 'keep'
            seen_urls.add(duplicate_key(url))
        categories[cat].append(t)
    return categories
