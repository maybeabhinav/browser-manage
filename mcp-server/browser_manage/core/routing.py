"""routing.toml's rules, pure: the parsed file checked (parse_routing) and the profile a URL goes to (route_url)."""

# A rule must see the URL the browser will request, not the text an agent passed: a page can hand an agent a URL written
# so that a plain text match reads another host than the browser does. _normalize applies what a browser does first (the
# WHATWG URL rules that move the host or the path); anything it can't read as a URL matches no rule. The rule sees the
# URL as given: where a redirect or a short link leads is not known here
import fnmatch
import ipaddress
import re
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote, unquote

MATCHERS = ("host", "prefix", "pattern")
TOP_KEYS = {"default", "guidance", "rules"}
_SCHEME_NETLOC = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*://)([^/?#]*)(.*)$", re.S)
# A browser reads https:host, https:/host and https:\\\host as a scheme, :// and the host for these schemes, and a
# backslash before the query as a slash
_SPECIAL = re.compile(r"^(https?|wss?|ftp):[/\\]*", re.I)
_VIEW_SOURCE = re.compile(r"^(view-source:)+", re.I)
_DEFAULT_PORTS = {"https": "443", "http": "80", "wss": "443", "ws": "80", "ftp": "21"}
_URL_BOUNDARIES = ("/", "?", "#")
_TAIL = re.compile(r"[?#]")
# A browser drops these anywhere in a URL, and the C0 controls and spaces around it
_DROPPED = str.maketrans("", "", "\t\n\r")
_AROUND = "".join(map(chr, range(0x21)))
# A browser reads these path segments as . and ..
_ENCODED_DOTS = {"%2e", ".%2e", "%2e.", "%2e%2e"}
_HOST_RULE = re.compile(r"^(\*\.)?[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$")
_PATTERN_RULE = re.compile(r"^[^/]+://[^/?#]+")
# No URL with one of these in its host opens
_BAD_HOST = re.compile(r"[\x00-\x20\x7f#%/<>?@\\^|]")
_HOST_DOTS = re.compile("[.\u3002\uff0e\uff61]")
# What browsers ignore inside a host name (UTS 46's ignored characters: soft hyphen, fillers, invisible operators...)
_IGNORED = re.compile("[\u00ad\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u2060-\u2064\u206a-\u206f\u3164"
                      "\ufe00-\ufe0f\ufeff\uffa0\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0100-\U000e01ef]")
# Letters browsers keep as they are although case folding changes them (sharp s, final sigma), and the joiners
_KEPT = re.compile("[\u00df\u03c2\u200c\u200d]")
# An IPv4 address's last part, which makes a browser read the whole host as one: decimal, octal (0...) or hex (0x...)
_IPV4_PART = re.compile(r"[0-9]+|0x[0-9a-f]*")
_IPV4_PARTS = 4
# A path as given but for what a browser percent-encodes in it (quote() keeps letters, digits and _.-~ too)
_PATH_SAFE = "!$%&'()*+,/:;=?@[]|\\"
# host[:port], the host in brackets when it is an IPv6 address
_HOST_PORT = re.compile(r"(\[[^\]]*\]|[^:]*)(?::(\d*))?")
# Longer than any host name: not worth the punycode codec's time
_HOST_MAX = 1024


@dataclass(frozen=True)
class Rule:
    """One [[rules]] table: its matcher (host, prefix or pattern), the matcher's value and the target profile."""

    kind: str
    value: str
    target: str

    def shown(self) -> dict[str, str]:
        """The rule as routing.toml writes it."""
        return {self.kind: self.value, "target": self.target}


@dataclass(frozen=True)
class Routing:
    """A checked routing.toml."""

    default: str | None = None
    guidance: str | None = None
    rules: tuple[Rule, ...] = ()


@dataclass(frozen=True)
class Route:
    """Where a URL goes: the target (None: no rule and no default covers it) and the rule that chose it."""

    target: str | None
    rule: Rule | None = None
    # The URL names a host that can't be read for certain, so no rule was tried
    uncertain: bool = False


def _non_empty(value: object) -> bool:
    """Whether value is a string with something in it."""
    return isinstance(value, str) and value.strip() != ""


def _matcher_error(kind: str, value: str) -> str | None:
    """Why a rule's matcher could never match or is ambiguous, or None."""
    if kind == "host" and not _HOST_RULE.match(value):
        return "'host' is a bare host name such as example.com or *.example.com"
    if kind == "prefix" and not _normalize(value)[1]:
        return "'prefix' must start with a scheme, then :// and the host"
    if kind == "pattern" and not _PATTERN_RULE.match(value):
        return "'pattern' must have a scheme, :// and a host, such as *.example.com, then the path"
    return None


def _parse_rule(i: int, table: object) -> Rule:
    """The i-th [[rules]] table as a Rule; ValueError saying what is wrong with it."""
    if not isinstance(table, dict) or not _non_empty(table.get("target")):
        raise ValueError(f"routing rule {i}: 'target' (string) is required")
    if unknown := set(table) - {*MATCHERS, "target"}:
        raise ValueError(f"routing rule {i}: unknown key(s) {sorted(unknown)}")
    kinds = [k for k in MATCHERS if k in table]
    if len(kinds) != 1 or not _non_empty(table[kinds[0]]):
        raise ValueError(f"routing rule {i}: needs exactly one of 'host', 'prefix' or 'pattern', as a non-empty string")
    kind, value = kinds[0], table[kinds[0]]
    if error := _matcher_error(kind, value):
        raise ValueError(f"routing rule {i}: {error}")
    return Rule(kind, _normalize(value)[0] if kind == "prefix" else value, table["target"])


def parse_routing(data: Mapping[str, Any]) -> Routing:
    """routing.toml's parsed content checked; ValueError for anything that isn't exactly a usable rule set."""
    if unknown := set(data) - TOP_KEYS:
        raise ValueError(f"routing: unknown key(s) {sorted(unknown)}; expected default, guidance and [[rules]]")
    default, guidance, rules = data.get("default"), data.get("guidance"), data.get("rules", [])
    if default is not None and not _non_empty(default):
        raise ValueError("routing: 'default' must be a profile name or id")
    if guidance is not None and not _non_empty(guidance):
        raise ValueError("routing: 'guidance' must be text for agents about which profile suits which kind of site")
    if not isinstance(rules, list):
        raise ValueError("routing: 'rules' must be an array of [[rules]] tables")
    return Routing(default, guidance, tuple(_parse_rule(i, r) for i, r in enumerate(rules, 1)))


def _folded(c: str) -> str:
    """One character of a host name as a browser folds it: compatibility form, lower case."""
    # By itself: str.lower() of a whole word ends it in a final sigma, which a browser keeps only when typed as one
    return c if _KEPT.match(c) else unicodedata.normalize("NFKC", c).lower().replace("\u03c2", "\u03c3")


def _ascii_label(label: str) -> str:
    """One label of a host name as DNS has it (xn--... for a non-ASCII one); ValueError without a certain reading."""
    if label.isascii():
        return label
    # A letter this Python's Unicode tables lack, or one that folds further than lower case (Cherokee): the browser may
    # well read another name
    plain = _KEPT.sub("", label)
    if plain != plain.casefold() or any(unicodedata.category(c) == "Cn" for c in label):
        raise ValueError(label)
    return "xn--" + label.encode("punycode").decode("ascii")


def _ip_address(host: str) -> str:
    """An IP address in the one spelling a browser writes (127.1 is 127.0.0.1), any other host as is."""
    if host.startswith("["):
        return f"[{ipaddress.IPv6Address(host[1:-1])}]"
    parts = host.split(".")
    if not _IPV4_PART.fullmatch(parts[-1]):
        return host
    numbers = [int(p[2:] or "0", 16) if p.startswith("0x") else int(p, 8 if p.startswith("0") else 10) for p in parts]
    # The last part fills the bytes the others leave
    *first, last = numbers
    if len(parts) > _IPV4_PARTS or any(n > 0xFF for n in first) or last >= 1 << 8 * (_IPV4_PARTS - len(first)):
        raise ValueError(host)
    return str(ipaddress.IPv4Address(last + sum(n << 8 * (3 - i) for i, n in enumerate(first))))


def _ascii_host(host: str) -> str:
    """The host as a browser sees it (percent-decoded, folded, xn--, no final dot); '' without a certain reading."""
    # Python's idna codec isn't used: it follows an older standard, which drops or replaces letters browsers keep, so
    # another site's name could come out as the user's
    host = unquote(host)
    if not host.isascii():
        if len(host) > _HOST_MAX:
            return ""
        host = unicodedata.normalize("NFKC", _IGNORED.sub("", "".join(map(_folded, host))))
    host = host.lower()
    try:
        host = _ip_address(".".join(map(_ascii_label, _HOST_DOTS.split(host))).removesuffix("."))
    except ValueError:
        return ""
    return "" if _BAD_HOST.search(host) else host


def _remove_dot_segments(path: str) -> str:
    """RFC 3986 dot-segment removal, which a browser applies before the request (/u/0/../1/ -> /u/1/)."""
    out: list[str] = []
    segments = [s.lower().replace("%2e", ".") if s.lower() in _ENCODED_DOTS else s for s in path.split("/")]
    for segment in segments:
        if segment == "..":
            if len(out) > 1:
                out.pop()
        elif segment != ".":
            out.append(segment)
    if len(segments) > 1 and segments[-1] in (".", ".."):
        out.append("")
    return "/".join(out)


def _as_browser_reads(url: str) -> str:
    """The URL's text with what a browser drops or rewrites before parsing it (blanks, view-source:, slashes)."""
    url = _VIEW_SOURCE.sub("", url.translate(_DROPPED).strip(_AROUND))
    if m := _SPECIAL.match(url):
        rest = url[m.end():]
        tail = _TAIL.search(rest)
        end = tail.start() if tail else len(rest)
        url = m.group(1) + "://" + rest[:end].replace("\\", "/") + rest[end:]
    return url


def _normalize(url: object) -> tuple[str, str]:
    """(the URL as a browser would request it, its host); the host is '' when there is none or no browser opens it."""
    if not isinstance(url, str):
        return "", ""
    url = _as_browser_reads(url)
    m = _SCHEME_NETLOC.match(url)
    # Split by hand: urllib refuses URLs a browser opens (a bracket or a full-width slash in the user info)
    userinfo, at, address = m.group(2).rpartition("@") if m else ("", "", "")
    host_port = _HOST_PORT.fullmatch(address)
    host = _ascii_host(host_port.group(1)) if host_port else ""
    # Without a scheme it is no page's address (the browser reads it as a path of the extension's own)
    if not m or not host_port or not host:
        return url, ""
    scheme, rest = m.group(1).lower(), m.group(3)
    digits = host_port.group(2)
    port = (digits.lstrip("0") or "0") if digits else ""
    port = f":{port}" if port and port != _DEFAULT_PORTS.get(scheme.removesuffix("://")) else ""
    tail = _TAIL.search(rest)
    end = tail.start() if tail else len(rest)
    path = quote(_remove_dot_segments(rest[:end]), safe=_PATH_SAFE, errors="replace")
    # https://host is its / page
    path = path or ("/" if _SPECIAL.match(scheme) else "")
    return scheme + userinfo + at + host + port + path + rest[end:], host


def _host_matches(rule_host: str, host: str) -> bool:
    """'example.com' matches itself and its subdomains; '*.example.com' matches subdomains only."""
    rule_host = rule_host.lower()
    if rule_host.startswith("*."):
        return host.endswith(rule_host[1:])
    return host == rule_host or host.endswith("." + rule_host)


def _prefix_matches(prefix: str, url: str) -> bool:
    """Whether url starts with prefix and prefix ends there at a URL boundary."""
    return url.startswith(prefix) and (prefix.endswith(_URL_BOUNDARIES)
                                       or url[len(prefix):len(prefix) + 1] in ("", *_URL_BOUNDARIES))


def _pattern_matches(pattern: str, url: str, host: str) -> bool:
    """Shell-style globs, each part on its own part of the URL: scheme, host, path (query and fragment ignored)."""
    parts = _SCHEME_NETLOC.match(url)
    if not parts:
        return False
    scheme, _, rest = pattern.partition("://")
    pattern_host, slash, pattern_path = rest.partition("/")
    path = _TAIL.split(parts.group(3), maxsplit=1)[0] or "/"
    pattern_path = quote(pattern_path.split("#")[0], safe=_PATH_SAFE)
    return (fnmatch.fnmatchcase(parts.group(1).removesuffix("://"), scheme.lower())
            and fnmatch.fnmatchcase(host, pattern_host.lower())
            and fnmatch.fnmatchcase(path, slash + pattern_path if slash else "/*"))


def _matches(rule: Rule, url: str, host: str) -> bool:
    """Whether a rule covers a normalised URL (one without a readable host is covered by none)."""
    if not host:
        return False
    if rule.kind == "host":
        return _host_matches(rule.value, host)
    if rule.kind == "pattern":
        return _pattern_matches(rule.value, url, host)
    # user:password@ doesn't change the page: a rule written without it covers the URL with it
    scheme, sep, rest = url.partition("://")
    netloc = _SCHEME_NETLOC.match(url)
    userinfo = netloc.group(2).rpartition("@")[0] if netloc else ""
    bare = scheme + sep + rest[len(userinfo) + 1:] if userinfo else url
    return _prefix_matches(rule.value, url) or _prefix_matches(rule.value, bare)


def route_url(url: object, routing: Routing) -> Route:
    """The first matching rule's target, else the default (target None when there is none)."""
    seen, host = _normalize(url)
    for rule in routing.rules:
        if _matches(rule, seen, host):
            return Route(rule.target, rule)
    named = _SCHEME_NETLOC.match(seen)
    return Route(routing.default, uncertain=not host and named is not None and named.group(2) != "")
