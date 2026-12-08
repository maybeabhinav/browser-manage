"""Profile lookup over the registry the native hosts write, and routing.toml (URL -> profile)."""
import fnmatch
import os
import re
import tomllib
import unicodedata
from urllib.parse import unquote, urlsplit


def config_dir() -> str:
    """Directory of routing.toml."""
    xdg = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return os.environ.get("BROWSER_MANAGE_CONFIG_DIR") or os.path.join(xdg, "browser-manage")

NO_PROFILE_MSG = "No browser profile is connected (is the extension loaded and the native host installed?)"


def entry_id(entry: dict) -> str:
    """'browser-profileid' key of a registry entry."""
    return f"{entry['browser']}-{entry['profile']}"


def describe(entries: list) -> list:
    """Registry entries plus id and display name: the popup name, else the browser's own, else None."""
    return [dict(p, id=entry_id(p), name=p.get("name") or p.get("browser_name"), directory=p.get("directory")) for p in entries]


def _by_id(entries: list, wanted_id: str) -> list:
    """Entries whose registry id, or bare profile id, equals `wanted_id` (any case)."""
    w = wanted_id.lower()
    return [p for p in entries if w in (entry_id(p).lower(), p["profile"].lower())]


def _by_name(entries: list, described: list, wanted: str) -> list:
    """Registry entries whose display name (per `described`, same order) equals `wanted` (any case), optionally as browser/name; failing that, whose profile directory does."""
    browser, sep, name = wanted.lower().partition("/")
    if not sep:
        browser, name = None, browser
    if not name:
        return []
    for key in ("name", "directory"):
        found = [p for p, e in zip(entries, described)
                 if (e[key] or "").lower() == name and browser in (None, p["browser"].lower())]
        if found:
            return found
    return []


def _by_id_part(entries: list, wanted: str) -> list:
    """Entries whose id contains `wanted` (any case)."""
    return [p for p in entries if wanted.lower() in entry_id(p).lower()]


def active_list(described: list) -> list:
    return [f"{e['name']} ({e['id']})" if e.get("name") else e["id"] for e in described]


def lookup(entries: list, wanted: str, partial: bool = True) -> tuple:
    """(entry, None) when `wanted` means exactly one registry entry, else (None, why). Tiers: id (full or bare profile id), display name, profile directory, then (if partial) a part of an id; routing targets use partial=False."""
    if not wanted:
        return None, "Profile is required"
    if not entries:
        return None, NO_PROFILE_MSG
    found = _by_id(entries, wanted)
    if len(found) == 1:
        return found[0], None
    described = None
    if not found:
        described = describe(entries)
        found = _by_name(entries, described, wanted) or (_by_id_part(entries, wanted) if partial else [])
    if len(found) == 1:
        return found[0], None
    if len(found) > 1:
        return None, f"Profile '{wanted}' is ambiguous: {[entry_id(p) for p in found]}. Use browser/name or the id."
    if not partial and _by_id_part(entries, wanted):
        return None, f"Profile '{wanted}' must be an exact id or display name here (a part of an id is not enough)."
    return None, f"Profile '{wanted}' not found. Active: {active_list(described)}"


# --- routing -----------------------------------------------------------------

def load_routing() -> dict | None:
    """Parsed routing.toml, or None when the file does not exist."""
    path = os.path.join(config_dir(), "routing.toml")
    if not os.path.exists(path):
        return None
    try:
        with open(path, "rb") as f:
            return parse_routing(tomllib.load(f))
    except OSError as e:
        raise RuntimeError(f"cannot read {path}: {e.strerror}") from e
    except tomllib.TOMLDecodeError as e:
        raise ValueError(f"{path}: {e}") from e


def _non_empty_str(value) -> bool:
    return isinstance(value, str) and value != ""


def routing_or_error() -> tuple:
    """(routing or None, None) from routing.toml, or (None, 'Error: ...') when the file is broken."""
    try:
        return load_routing(), None
    except (ValueError, RuntimeError) as e:
        return None, f"Error: routing config: {e}"


def parse_routing(data: dict) -> dict:
    """Validated {default, rules}; a rule needs a string target and one of host, prefix or pattern (strings)."""
    unknown = set(data) - {"default", "guidance", "rules"}
    if unknown:
        raise ValueError(f"routing: unknown key(s) {sorted(unknown)}; expected default, guidance and [[rules]]")
    default = data.get("default")
    if default is not None and not _non_empty_str(default):
        raise ValueError("routing: 'default' must be a profile name or id")
    guidance = data.get("guidance")
    if guidance is not None and not _non_empty_str(guidance):
        raise ValueError("routing: 'guidance' must be text for agents about which profile suits which kind of site")
    if "rules" in data and not isinstance(data["rules"], list):
        raise ValueError("routing: 'rules' must be an array of [[rules]] tables")
    rules = []
    for i, r in enumerate(data.get("rules") or [], 1):
        if not isinstance(r, dict) or not _non_empty_str(r.get("target")):
            raise ValueError(f"routing rule {i}: 'target' (string) is required")
        unknown = set(r) - {"host", "prefix", "pattern", "target"}
        if unknown:
            raise ValueError(f"routing rule {i}: unknown key(s) {sorted(unknown)}")
        keys = [k for k in ("host", "prefix", "pattern") if k in r]
        if len(keys) != 1 or not _non_empty_str(r[keys[0]]):
            raise ValueError(f"routing rule {i}: needs exactly one of 'host', 'prefix' or 'pattern', as a non-empty string")
        kind, value = keys[0], r[keys[0]]
        if kind == "host" and not _HOST_RULE.match(value):
            raise ValueError(f"routing rule {i}: 'host' is a bare host name such as example.com or *.example.com")
        if kind == "prefix" and not _SCHEME_NETLOC.match(value):
            raise ValueError(f"routing rule {i}: 'prefix' must start with a scheme, such as https://host/path")
        if kind == "pattern" and not re.match(r"^[^/]+://[^/?#]+", value):
            raise ValueError(f"routing rule {i}: 'pattern' must have a scheme and a host, such as https://*.example.com/*")
        rules.append({kind: _normalize(value)[0] if kind == "prefix" else value, "target": r["target"]})
    return {"default": default, "guidance": guidance, "rules": rules}


def _host_matches(rule_host: str, host: str) -> bool:
    """'example.com' matches itself and its subdomains; '*.example.com' matches subdomains only."""
    rule_host, host = rule_host.lower(), host.lower()
    if rule_host.startswith("*."):
        return host.endswith(rule_host[1:])
    return host == rule_host or host.endswith("." + rule_host)


_SCHEME_NETLOC = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*://)([^/?#]*)(.*)$", re.S)
# a browser reads `https:host`, `https:/host` and `https:///host` as `https://host` for these schemes
_SPECIAL_SCHEME_SLASHES = re.compile(r"^(https?|wss?|ftp):/*", re.I)
_DEFAULT_PORTS = {"https://": ":443", "http://": ":80", "wss://": ":443", "ws://": ":80"}
_URL_BOUNDARIES = ("/", "?", "#")
# a browser reads these path segments as . and ..
_ENCODED_DOTS = {"%2e", ".%2e", "%2e.", "%2e%2e"}
_HOST_RULE = re.compile(r"^(\*\.)?[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$")


def _ascii_host(host: str) -> str:
    """The host as a browser sees it: percent-decoded, compatibility-normalised (ＧＩＴＨＵＢ -> github), IDNA-encoded, lower-case, without a trailing dot."""
    host = unicodedata.normalize("NFKC", unquote(host)).lower()
    try:
        host = host.encode("idna").decode("ascii")
    except UnicodeError:
        pass
    return host.rstrip(".")


def _remove_dot_segments(path: str) -> str:
    """RFC 3986 dot-segment removal, which a browser applies before the request (/u/0/../1/ -> /u/1/)."""
    out = []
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


def _normalize(url: str) -> tuple:
    """(url as a browser would request it: scheme and host lower-cased and ASCII, dot segments removed, the rest as given; host) — host '' when it does not parse."""
    if not isinstance(url, str):
        return "", ""
    url = url.strip().replace("\\", "/")  # a browser treats a backslash as a slash; urlsplit does not
    url = _SPECIAL_SCHEME_SLASHES.sub(lambda m: m.group(1) + "://", url)
    try:
        parts = urlsplit(url)
    except ValueError:
        return url, ""
    host = _ascii_host(parts.hostname or "")
    m = _SCHEME_NETLOC.match(url)
    if not m:
        return url, host
    scheme, netloc, rest = m.groups()
    userinfo, sep, hostport = netloc.rpartition("@")
    hostport = hostport.lower()
    if parts.hostname:  # replace only the host part of host[:port], keeping brackets and port
        raw = parts.hostname.lower()
        hostport = hostport.replace(unquote(raw) if "%" in hostport else raw, host, 1)
    path_end = min((i for i in (rest.find("?"), rest.find("#")) if i >= 0), default=len(rest))
    path, tail = rest[:path_end], rest[path_end:]
    default_port = _DEFAULT_PORTS.get(scheme.lower())
    if default_port and hostport.endswith(default_port):
        hostport = hostport[:-len(default_port)]
    return scheme.lower() + userinfo + sep + hostport + _remove_dot_segments(path) + tail, host


def _rule_matches(rule: dict, url: str, host: str) -> bool:
    if "host" in rule:
        return bool(host) and _host_matches(rule["host"], host)
    if "prefix" in rule:
        prefix = rule["prefix"]
        return url.startswith(prefix) and (prefix.endswith(_URL_BOUNDARIES) or url[len(prefix):len(prefix) + 1] in ("", *_URL_BOUNDARIES))
    scheme, _, rest = rule["pattern"].partition("://")
    pattern_host, slash, pattern_path = rest.partition("/")
    scheme, pattern_host = scheme.lower(), pattern_host.lower()
    parts = _SCHEME_NETLOC.match(url)
    if not (parts and host):
        return False
    path = re.split(r"[?#]", parts.group(3), maxsplit=1)[0] or "/"
    return (fnmatch.fnmatchcase(parts.group(1)[:-3], scheme) and fnmatch.fnmatchcase(host, pattern_host)
            and fnmatch.fnmatchcase(path, slash + pattern_path.split("#")[0] if slash else "/*"))


def route_url(url: str, routing: dict) -> dict:
    """{target, rule}: the first matching rule, else the default with rule None (target None when there is none)."""
    if not routing:
        return {"target": None, "rule": None}
    url, host = _normalize(url)
    for rule in routing["rules"]:
        if _rule_matches(rule, url, host):
            return {"target": rule["target"], "rule": rule}
    return {"target": routing.get("default"), "rule": None}
