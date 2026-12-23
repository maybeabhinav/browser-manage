"""core/routing.py and files/routing.py: which profile a URL goes to (RT1-RT3). Run: cd mcp-server && uv run python3 tests/unit/test_routing.py"""

# The rules are pure, so most checks are tables of (URL, target). The file checks use real files in private temp dirs;
# the user's own ~/.config is never read (RoutingFile gets its folder).
import os
import sys
import tempfile
from typing import Any

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

from browser_manage.core import routing as r  # noqa: E402
from browser_manage.files.routing import RoutingError, RoutingFile, config_dir  # noqa: E402

RULES = '''
default = "Personal"

[[rules]]
host = "github.com"
target = "Work"

[[rules]]
host = "*.corp.example"
target = "corp"

[[rules]]
prefix = "https://mail.example.com/u/1/"
target = "Work"

[[rules]]
pattern = "https://*.notion.site/*"
target = "Notes"
'''


def folder(content: str | bytes | None) -> str:
    """A fresh private config folder holding this routing.toml (none for None)."""
    d = tempfile.mkdtemp(prefix="cfg")
    if content is not None:
        path = os.path.join(d, "routing.toml")
        with open(path, "wb") as f:
            f.write(content.encode() if isinstance(content, str) else content)
        os.chmod(path, 0o600)
    return d


def loaded(content: str) -> r.Routing:
    """A routing.toml's rules, read from disk."""
    rules = RoutingFile(folder(content)).load()
    assert rules is not None
    return rules


def refusal(where: str) -> str:
    """Why RoutingFile refuses the file in a folder ('' when it loads)."""
    try:
        RoutingFile(where).load()
    except RoutingError as e:
        return str(e)
    return ""


def goes(rules: r.Routing, cases: dict[Any, str | None]) -> None:
    """Every URL of the table goes to its target."""
    wrong = {u: got for u, want in cases.items() if (got := r.route_url(u, rules).target) != want}
    assert not wrong, f"wrong target: {wrong}"


def check_rules() -> None:
    """[RT1] a host rule covers its subdomains, *.host only those, a prefix ends at a boundary, a pattern's parts match their own parts."""
    rules = loaded(RULES)
    assert rules.default == "Personal" and len(rules.rules) == 4
    first = r.route_url("https://github.com/org/repo", rules)
    assert first.rule is not None and first.rule.shown() == {"host": "github.com", "target": "Work"}
    goes(rules, {
        "https://github.com/org/repo": "Work", "https://gist.github.com/x": "Work", "https://notgithub.com/x": "Personal",
        "https://app.corp.example/": "corp", "https://corp.example/": "Personal", "https://mail.example.com/u/1/inbox": "Work",
        "https://mail.example.com/u/0/inbox": "Personal", "https://team.notion.site/page": "Notes",
        "HTTPS://Mail.Example.com/u/1/x": "Work", "https://mail.example.com/U/1/x": "Personal", "chrome://settings": "Personal",
        "http://[::1": "Personal", 5: "Personal", "  https://mail.example.com/u/1/inbox ": "Work", "mailto:github.com": "Personal"})
    assert r.route_url("chrome://settings", rules) == r.Route("Personal", None)
    assert r.route_url("https://x/", r.Routing()) == r.Route(None, None)
    loose = r.parse_routing({"rules": [{"pattern": "https://*.mycompany.com/*", "target": "Work"},
                                       {"prefix": "https://docs.mycompany.com", "target": "Work"}, {"host": "mycompany.com", "target": "Work"}]})
    goes(loose, dict.fromkeys(["https://evil.com/?x=.mycompany.com/", "https://evil.com/.mycompany.com/x", "https://docs.mycompany.com.evil.net/a",
                               "https://docs.mycompany.com@evil.net/"]))
    goes(loose, dict.fromkeys(["https://app.mycompany.com/x", "https://a.b.mycompany.com/", "https://docs.mycompany.com",
                               "https://docs.mycompany.com?x=1", "https://mycompany.com./x"], "Work"))
    globs = r.parse_routing({"rules": [{"pattern": "*://docs.example.test/*", "target": "Work"}, {"pattern": "https://api?.example.test/v?", "target": "Personal"},
                                       {"pattern": "https://docs.example.com/Work/*", "target": "Case"}]})
    goes(globs, {"http://docs.example.test/a?b": "Work", "https://api1.example.test/v1": "Personal", "https://docs.example.com/Work/r": "Case",
                 "https://docs.example.com/work/r": None})
    upper = r.parse_routing({"rules": [{"prefix": "HTTPS://Mail.Example.com/u/1/", "target": "Work"}, {"pattern": "https://*.Notion.site/*", "target": "Personal"}]})
    goes(upper, {"https://mail.example.com/u/1/x": "Work", "https://team.notion.site/p": "Personal"})
    narrow = r.parse_routing({"rules": [{"prefix": "https://x.example/search?", "target": "Work"}], "default": "Personal"})
    goes(narrow, {"https://x.example/searchlogs": "Personal", "https://x.example/search?q=1": "Work"})
    print("PASS [RT1] host, *.host, prefix and pattern rules: first match wins, look-alike hosts and URLs that only mention one don't match")


def check_normalize() -> None:
    """[RT1] a URL is compared as the browser requests it: scheme and host folded, dot segments gone, everything else as given."""
    for given, want in {
            "HTTPS://User:PassWord@Host.Example/P": "https://User:PassWord@host.example/P", "https://x.example/search?": "https://x.example/search?",
            "https://x.example/p#": "https://x.example/p#", "mailto:Someone@Example.com": "mailto:Someone@Example.com",
            "https://x.example/a/./b/../c?q=/../d#f": "https://x.example/a/c?q=/../d#f",
            "https://User:PassWord@Host.Example:8443/P": "https://User:PassWord@host.example:8443/P", "https://x.example:443/a": "https://x.example/a",
            "http://[::1]:8080/a": "http://[::1]:8080/a", "https://x.example/a?u=\\b": "https://x.example/a?u=\\b"}.items():
        assert r._normalize(given)[0] == want, (given, r._normalize(given))
    assert r._normalize("https://bücher.example/x")[1] == "xn--bcher-kva.example"
    print("PASS [RT1] normalising folds only what a browser folds (the path's case, the query, user info and a port stay)")


def check_browser_spellings() -> None:
    """[RT1] every spelling a browser reads as github.com or /u/1/ is routed as that."""
    goes(loaded(RULES), {
        **dict.fromkeys(["https://github.com\\@x.example/", "https://%67ithub.com/x", "https:github.com/x", "https:///github.com/x", "HTTPS:/github.com/x",
                         "https://ＧＩＴＨＵＢ.com/x", "https://mail.example.com/u/0/../1/inbox"], "Work"),
        "https://mail.example.com/u/1/%2e%2E/0/inbox": "Personal"})
    print("PASS [RT1] backslashes, missing or extra slashes, percent-encoded and full-width hosts, dot segments: read as a browser does")


def check_bad_files() -> None:
    """[RT2] a rule set that isn't exactly usable is refused, never half applied."""
    for bad in ({"rules": [{"host": "a"}]}, {"rules": [{"target": "x"}]}, {"rules": [{"host": ["a", "b"], "target": "x"}]},
                {"rules": [{"host": "a", "target": 1}]}, {"rules": [{"prefix": "", "target": "x"}]}, {"default": ["x"]},
                {"rules": [{"host": "a", "prefix": "https://a/x", "target": "x"}]},  # two matchers: AND or OR? refuse
                {"rules": [{"host": ".corp.example", "target": "x"}]}, {"rules": [{"host": "corp.example/x", "target": "x"}]},
                {"rules": [{"prefix": "mail.google.com/u/1/", "target": "x"}]},  # could never match: say so now
                {"rules": [{"host": "git*.com", "target": "x"}]}, {"rules": [{"host": "*", "target": "x"}]}, {"rules": [{"host": "a-", "target": "x"}]},
                {"rules": 1}, {"rules": False}, {"rules": ["x"]}, {"rules": [{"pattern": "*.example.com/*", "target": "x"}]}, {"default": " "},
                {"rules": [{"host": "a", "target": " "}]}, {"guidance": 5}, {"rule": []}, {"rules": [{"host": "a", "target": "x", "profile": "y"}]}):
        try:
            r.parse_routing(bad)
        except ValueError as e:
            assert str(e).startswith("routing"), e
        else:
            raise AssertionError(f"accepted {bad}")
    for text, said in ((b'default = "Personal"\n[[rules]\n', "routing.toml: "), (b"\xff\xfe", "routing.toml: "), (b"[[rules]]\nhost = 'a'\n", "routing rule 1: 'target'"),
                       (b"x = " + b"[" * 100_000, "routing.toml: ")):
        assert said in refusal(folder(text)), (text[:40], refusal(folder(text)))
    print("PASS [RT2] unknown keys, missing or doubled matchers, wrong types, rules that could never match and broken TOML are refused with the reason")


def check_no_file() -> None:
    """[RT3] no file, no folder or no folder given: no routing, and the config folder is $BROWSER_MANAGE_CONFIG_DIR, else XDG's."""
    empty = folder(None)
    for where in (empty, os.path.join(empty, "none"), os.path.join(folder(RULES), "routing.toml"), None):
        assert RoutingFile(where).load() is None, where
    assert kit.make_ctx(kit.fake()).routing.folder is None, "a test's context never reads the user's file"
    assert config_dir({"BROWSER_MANAGE_CONFIG_DIR": "/c", "XDG_CONFIG_HOME": "/x"}) == "/c"
    assert config_dir({"XDG_CONFIG_HOME": "/x"}) == "/x/browser-manage" and config_dir({}) == os.path.expanduser("~/.config/browser-manage")
    print("PASS [RT3] without a file there is no routing; the config folder's place")


if __name__ == "__main__":
    kit.checks(check_rules, check_normalize, check_browser_spellings, check_bad_files, check_no_file)
