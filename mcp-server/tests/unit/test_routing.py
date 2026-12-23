"""core/routing.py and files/routing.py: which profile a URL goes to, and which routing.toml is trusted (RT1-RT3). Run: cd mcp-server && uv run python3 tests/unit/test_routing.py"""

# The rules are pure, so most checks are tables of (URL, target). The file checks use real files in private temp dirs;
# the user's own ~/.config is never read (RoutingFile gets its folder).
import os
import sys
import tempfile
from typing import Any

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

from browser_manage.core import routing as r  # noqa: E402
from browser_manage.files.policy import path_policy_error  # noqa: E402
from browser_manage.files.routing import MAX_BYTES, RoutingError, RoutingFile, config_dir  # noqa: E402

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
            "https://x.example/p#": "https://x.example/p#", "https://x.example": "https://x.example/", "https://x.example?a": "https://x.example/?a", "mailto:Someone@Example.com": "mailto:Someone@Example.com",
            "https://x.example/a/./b/../c?q=/../d#f": "https://x.example/a/c?q=/../d#f",
            "https://User:PassWord@Host.Example:8443/P": "https://User:PassWord@host.example:8443/P", "https://x.example:443/a": "https://x.example/a", "https://x.example:0/a": "https://x.example:0/a",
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


def check_hostile_urls() -> None:
    """[RT1] more ways to hide or fake a host: blanks inside, view-source:, IDNA look-alikes, user info, ports, broken hosts."""
    goes(loaded(RULES), {
        **dict.fromkeys(["https://git\thub.com/x", "ht\ntps://github.com/x", "\x00\x1f https://github.com/x", "view-source:https://github.com/x",
                         "View-Source:view-source:https://github.com/x", "https:\\\\github.com\\x", "https://github。com/x", "https://git\u00adhub.com/x",
                         "https://github.com:443/x", "https://github.com:/x", "https://a:b@github.com/x", "https://evil.example@github.com/x", "https://[@github.com/x", "https://\uff0f@github.com/x",
                         "https://me@mail.example.com/u/1/x", "https://mail.example.com:443/u/1/x", "https://mail.example.com/a\\..\\u\\1\\x"], "Work"),
        **dict.fromkeys(["https://github.com@evil.example/", "https://evil.example\\@github.com/", "https://evil.example/https://github.com/",
                         "https://evil.example#@github.com/", "https://evil.example?@github.com/", "https://evil.example%2f.github.com/",
                         "https://github.com%2eevil.example/", "https://github.com.evil.example/", "https://mail.example.com:8443/u/1/x",
                         "https://mail.example.com/u/1", "https://mail.example.com/u/1%2f..%2f0/", "javascript:location='https://github.com/'",
                         "data:text/html,https://github.com/", "github.com/x", "//github.com/x", "https://", "https://gıthub.com/",
                         "https://\ud800.example/", "https://" + "ü" * 5000 + ".example/", "", None], "Personal")})
    # Its own domain to a browser, ss to Python's IDNA codec: someone else's site must not pass for the user's
    sharp = r.parse_routing({"default": "Personal", "rules": [{"host": "strasse.example", "target": "Work"}]})
    goes(sharp, {"https://strasse.example/": "Work", "https://stra\u00dfe.example/": "Personal", "https://stra\u200dsse.example/": "Personal", "https://stra\u00ad\u00dfe.example/": "Personal"})
    assert r._normalize("https://stra\u00dfe.example/")[1] == "xn--strae-oqa.example"
    assert r._normalize("https://stra\u00ad\u00dfe.example/")[1] == "xn--strae-oqa.example"
    print("PASS [RT1] hostile spellings: the browser's host decides, a URL no browser opens matches no rule, nothing raises")


def check_bare_address() -> None:
    """[RT1] a site's bare address is its / page: a prefix that ends in the host's slash covers it, with a query too."""
    slash = r.parse_routing({"default": "Personal", "rules": [{"prefix": "https://x.com/", "target": "Work"}]})
    bare = r.parse_routing({"default": "Personal", "rules": [{"prefix": "https://x.com", "target": "Work"}]})
    for rules in (slash, bare):
        goes(rules, {**dict.fromkeys(["https://x.com", "https://x.com/", "https://x.com?q=1", "https://x.com#f", "https://x.com/a", "https://me@x.com"], "Work"),
                     "https://x.com.evil.example": "Personal", "https://x.com:8443": "Personal"})
    print("PASS [RT1] https://x.com, https://x.com/ and https://x.com?q=1 are one site's page to a prefix")


# What browsers ignore inside a host name (Unicode's IDNA table), beyond the ones Python's IDNA codec knows
IGNORED = (0xAD, 0x200B, 0x34F, 0x115F, 0x1160, 0x17B4, 0x17B5, 0x180E, 0x180F, 0x2061, 0x2064, 0x206A, 0x206F, 0x3164, 0xFFA0, 0x1BCA0, 0x1BCA3,
           0x1D173, 0x1D17A, 0xE0100, 0xE01EF)
# Letters this Python's tables may not have, or that fold the other way in a browser (Cherokee): no certain reading
UNCERTAIN = ("https://git\U000e0fffhub.com/", "https://\uab70.example/", "https://" + "\u00fc" * 5000 + ".example/", "https://1.2.3.4.5/", "https://300.1.1.1/",
             "https://github.com%2f.example/", "http://[::1")


def check_uncertain_hosts() -> None:
    """[RT1] a character a browser ignores is dropped; a host that can't be read for certain matches no rule and is marked."""
    rules = loaded(RULES)
    goes(rules, dict.fromkeys([f"https://git{chr(c)}hub.com/" for c in IGNORED], "Work"))
    # U+1806 is a letter to a browser (someone else's domain) and nothing at all to Python's IDNA codec
    goes(rules, {"https://git\u1806hub.com/": "Personal"})
    assert r._normalize("https://git\u1806hub.com/")[1].startswith("xn--github")
    # Sigma's forms: a browser keeps only a final sigma typed as one
    sigma = r.parse_routing({"rules": [{"prefix": "https://\u03c3.example/", "target": "Work"}]})
    goes(sigma, {**dict.fromkeys(["https://\u03a3.example/", "https://\u03f2.example/", "https://\U0001d6d3.example/"], "Work"), "https://\u03c2.example/": None})
    assert r._normalize("https://\u0391\u03a3.example/")[1] == r._normalize("https://\u03b1\u03c3.example/")[1]
    anything = r.parse_routing({"rules": [{"pattern": "*://*/*", "target": "Work"}]})
    for url in UNCERTAIN:
        assert r.route_url(url, anything) == r.Route(None, None, uncertain=True), (url[:60], r.route_url(url, anything))
    for url in ("https://github.com/", "mailto:a@github.com", "about:blank", "https://", "", 5):
        assert not r.route_url(url, rules).uncertain, url
    print("PASS [RT1] ignored characters dropped, U+1806 kept, unassigned or oddly folding letters and broken hosts match no rule and are marked")


def check_ip_and_path_spellings() -> None:
    """[RT1] an IP address and a path are compared as the browser writes them, whatever the spelling."""
    rules = r.parse_routing({"default": "Personal", "rules": [
        {"host": "127.0.0.1", "target": "Work"}, {"prefix": "http://[::1]/", "target": "Work"}, {"prefix": "https://x.com/\u00e9 1", "target": "Work"},
        {"pattern": "https://y.com/\u00e9/*", "target": "Work"}]})
    goes(rules, {**dict.fromkeys(["http://127.1/", "http://2130706433/", "http://0x7f.0.0.1/", "http://0177.0.0.1/", "http://127.0.0.1./",
                                  "http://[0:0:0:0:0:0:0:1]/a", "https://x.com/%C3%A9%201", "https://x.com/\u00e9 1/a", "https://y.com/%C3%A9/z",
                                  "https://y.com/\u00e9/z"], "Work"),
                 **dict.fromkeys(["http://127.0.0.2/", "http://2130706434/", "http://0128.0.0.1/", "http://" + "9" * 5000 + "/", "http://[::2]/", "http://[x]/",
                                  "https://x.com/e%201"], "Personal")})
    print("PASS [RT1] short, decimal, hex and octal IPv4, long IPv6, spaces and non-ASCII letters in a path")


def check_empty_file() -> None:
    """[RT3] a routing.toml that says nothing (no default, rules or guidance) counts as no file."""
    for text in ("", "# later\n", "rules = []\n"):
        assert RoutingFile(folder(text)).load() is None, text
    for text in ('default = "Work"\n', 'guidance = "x"\n'):
        assert RoutingFile(folder(text)).load() is not None, text
    print("PASS [RT3] an empty or commented-out routing.toml is no routing")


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


def check_whose_file() -> None:
    """[RT3] only a regular file this user alone can write, in a folder this user alone can write, is used."""
    good = folder(RULES)
    path = os.path.join(good, "routing.toml")
    assert refusal(good) == "" and RoutingFile(good).load() is not None
    for mode in (0o620, 0o602, 0o666):
        os.chmod(path, mode)
        assert "other users can write to it" in refusal(good) and path in refusal(good), (oct(mode), refusal(good))
    os.chmod(path, 0o644)
    assert refusal(good) == "", "others may read it"
    os.chmod(good, 0o770)
    assert "other users can write to it" in refusal(good), "whoever can write the folder can replace the file"
    os.chmod(good, 0o755)
    if os.geteuid() != 0:
        os.chmod(path, 0)
        assert refusal(good).startswith(f"cannot read {path}: "), refusal(good)
        os.chmod(path, 0o600)
    big = folder("#" * (MAX_BYTES + 1))
    assert "KB" in refusal(big), refusal(big)
    odd = folder(None)
    os.mkfifo(os.path.join(odd, "routing.toml"), 0o600)
    assert "not a regular file" in refusal(odd), refusal(odd)
    linked = folder(None)
    os.symlink(path, os.path.join(linked, "routing.toml"))
    assert refusal(linked) == "", "a dotfile manager's link works"
    os.chmod(path, 0o666)
    assert "other users can write to it" in refusal(linked), "the file the link leads to is the one checked"
    os.unlink(path)
    assert "a link to a file that isn't there" in refusal(linked), refusal(linked)
    print("PASS [RT3] routing.toml or its folder writable by others, a FIFO, an oversized, unreadable or dangling one is refused; a link is followed and its file checked")


def check_no_file() -> None:
    """[RT3] no file, no folder or no folder given: no routing, and the config folder is $BROWSER_MANAGE_CONFIG_DIR, else XDG's."""
    empty = folder(None)
    for where in (empty, os.path.join(empty, "none"), os.path.join(folder(RULES), "routing.toml"), None):
        assert RoutingFile(where).load() is None, where
    assert kit.make_ctx(kit.fake()).routing.folder is None, "a test's context never reads the user's file"
    assert config_dir({"BROWSER_MANAGE_CONFIG_DIR": "/c", "XDG_CONFIG_HOME": "/x"}) == "/c"
    assert config_dir({"XDG_CONFIG_HOME": "/x"}) == "/x/browser-manage" and config_dir({}) == os.path.expanduser("~/.config/browser-manage")
    print("PASS [RT3] without a file there is no routing; the config folder's place")


def check_config_dir_guarded() -> None:
    """[F2] no tool writes page bytes into $BROWSER_MANAGE_CONFIG_DIR (a downloaded routing.toml would route the user's links)."""
    d = os.path.join(kit.SERVER, "no-such-config")
    before = os.environ.get("BROWSER_MANAGE_CONFIG_DIR")
    os.environ["BROWSER_MANAGE_CONFIG_DIR"] = d
    try:
        assert "$BROWSER_MANAGE_CONFIG_DIR" in (path_policy_error(os.path.join(d, "routing.toml"), kit.RUN) or "")
    finally:
        if before is None:
            del os.environ["BROWSER_MANAGE_CONFIG_DIR"]
        else:
            os.environ["BROWSER_MANAGE_CONFIG_DIR"] = before
    print("PASS [F2] $BROWSER_MANAGE_CONFIG_DIR is off limits to caller-given paths")


if __name__ == "__main__":
    kit.checks(check_rules, check_normalize, check_browser_spellings, check_hostile_urls, check_bare_address, check_uncertain_hosts, check_ip_and_path_spellings, check_empty_file, check_bad_files, check_whose_file, check_no_file,
               check_config_dir_guarded)
