"""Display names for browser profiles, aliases.json, and routing.toml (URL -> profile), all read from disk."""
import fnmatch
import json
import os
import re
import time
import tomllib
import unicodedata
from urllib.parse import unquote, urlsplit

import leveldb
from browser_dirs import user_data_dirs, xdg_config_home

STORAGE_SUBDIR = "Local Extension Settings"
_EXTENSION_ID = re.compile(r"^[a-p]{32}$")

# (browser, profile id, extension id) -> ({directory, user_data_dir} or None, time the entry expires). A profile
# never moves while the process lives, so a hit is kept for good. A miss is kept MISS_TTL_S: long enough that a
# profile the scan cannot place (custom --user-data-dir, sandboxed browser) costs one scan per interval, not one
# per command, and short enough to pick up a profile that writes its storage right after registering. The display
# name is not cached: the user can rename a profile at any time.
_discovered = {}
MISS_TTL_S = 600


def config_dir() -> str:
    """Directory of aliases.json and routing.toml."""
    return os.environ.get("BROWSER_MANAGE_CONFIG_DIR") or os.path.join(xdg_config_home(), "browser-manage")


# user data dir -> (Local State mtime_ns, names); re-read only when the file changes
_local_state = {}


def local_state_names(user_data_dir: str) -> dict:
    """Profile directory -> the name the browser's profile menu shows, from Local State."""
    path = os.path.join(user_data_dir, "Local State")
    try:
        mtime = os.stat(path).st_mtime_ns
        cached = _local_state.get(user_data_dir)
        if cached and cached[0] == mtime:
            return cached[1]
        with open(path, encoding="utf-8") as f:
            cache = json.load(f).get("profile", {}).get("info_cache", {})
    except (OSError, ValueError):
        return {}
    names = {d: _display_name(d, v) for d, v in cache.items() if isinstance(v, dict)}
    _local_state[user_data_dir] = (mtime, names)
    return names


def _display_name(directory: str, info: dict) -> str:
    """Chromium shows the account (GAIA) name while the local name is still the default 'Person N'."""
    if info.get("is_using_default_name") and info.get("gaia_name"):
        return info["gaia_name"]
    return info.get("name") or directory


def _storage_dirs(profile_dir: str, extension_id: str | None) -> list:
    """Extension storage dirs to search in a profile: ours when the id is known, else every extension's."""
    base = os.path.join(profile_dir, STORAGE_SUBDIR)
    if extension_id:
        if not _EXTENSION_ID.match(extension_id):  # registry data: never a path component unchecked
            return []
        return [os.path.join(base, extension_id)]
    try:
        return [os.path.join(base, e) for e in os.listdir(base)]
    except OSError:
        return []


def discover_profile(browser: str, profile_id: str, extension_id: str = None) -> dict | None:
    """{name, directory, user_data_dir} of the profile whose extension storage holds `profile_id`, else None."""
    key = (browser, profile_id, extension_id)
    cached = _discovered.get(key)
    if cached and (cached[0] is not None or cached[1] > time.monotonic()):
        location = cached[0]
    else:
        location, searched = _scan_for_profile(browser, profile_id, extension_id)
        if location or searched:
            # a miss is only a miss when some profile was actually searched; an unreadable Local State is not cached
            _discovered[key] = (location, float("inf") if location else time.monotonic() + MISS_TTL_S)
    if location is None:
        return None
    name = local_state_names(location["user_data_dir"]).get(location["directory"], location["directory"])
    return {"name": name, **location}


def _stored_ids(profile_dir: str, extension_id: str | None) -> set:
    """profileId values the extension storage in `profile_dir` holds now."""
    ids = set()
    for storage in _storage_dirs(profile_dir, extension_id):
        value = leveldb.current_value(storage, b"profileId")
        try:
            stored = json.loads(value) if value else None
        except ValueError:
            continue
        if isinstance(stored, str):
            ids.add(stored)
    return ids


def _scan_for_profile(browser: str, profile_id: str, extension_id: str | None) -> tuple:
    """({directory, user_data_dir} of the `browser` profile whose current profileId is `profile_id`, else None; whether any profile was searched)."""
    searched = False
    for udd in user_data_dirs(browser):
        for directory in local_state_names(udd):
            searched = True
            if profile_id in _stored_ids(os.path.join(udd, directory), extension_id):
                return {"directory": directory, "user_data_dir": udd}, searched
    return None, searched


NO_PROFILE_MSG = "No browser profile is connected (is the extension loaded and the native host installed?)"


def load_aliases() -> dict:
    """Lower-cased alias -> registry id (or bare profile id) from aliases.json; {} when absent. A broken file raises ValueError."""
    path = os.path.join(config_dir(), "aliases.json")
    if not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except OSError as e:
        raise ValueError(f"aliases config: cannot read {path}: {e.strerror}") from e
    except ValueError as e:
        raise ValueError(f"aliases config: {path}: {e}") from e
    if not isinstance(data, dict) or not all(isinstance(v, str) and v for v in data.values()):
        raise ValueError(f"aliases config: {path}: expected an object of alias -> profile id strings")
    aliases = {str(k).lower(): v for k, v in data.items()}
    if len(aliases) != len(data):
        raise ValueError(f"aliases config: {path}: aliases are case-insensitive and two of them clash")
    return aliases


def entry_id(entry: dict) -> str:
    """'browser-profileid' key of a registry entry."""
    return f"{entry['browser']}-{entry['profile']}"


# Firefox-family browsers keep no Chromium profile data to scan; each runs one profile here, named after the browser
GECKO_NAMES = {"mullvad": {"name": "Mullvad"}, "firefox": {"name": "Firefox"}, "tor": {"name": "Tor"}}


def describe(entries: list, aliases: dict = None) -> list:
    """Registry entries plus id, display name (the popup name, else the browser's own, else None), profile directory (or None) and aliases."""
    aliases = load_aliases() if aliases is None else aliases
    out = []
    for p in entries:
        pid = entry_id(p)
        found = discover_profile(p["browser"], p["profile"], p.get("extension_id")) or GECKO_NAMES.get(p["browser"], {})
        out.append(dict(p, id=pid, name=p.get("name") or found.get("name"), directory=found.get("directory"), aliases=_aliases_of(p, aliases)))
    return out


def _by_id(entries: list, wanted_id: str) -> list:
    """Entries whose registry id, or bare profile id, equals `wanted_id` (any case)."""
    w = wanted_id.lower()
    return [p for p in entries if w in (entry_id(p).lower(), p["profile"].lower())]


def _aliases_of(entry: dict, aliases: dict) -> list:
    """Alias names that resolve to `entry`, by the same id rule lookup uses."""
    return sorted(a for a, v in aliases.items() if _by_id([entry], v))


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


def lookup(entries: list, wanted: str, partial: bool = True, aliases: dict = None) -> tuple:
    """(entry, None) when `wanted` means exactly one registry entry, else (None, why). Tiers: id (full or bare profile id), alias, display name, profile directory, then (if partial) a part of an id; routing targets use partial=False."""
    if not wanted:
        return None, "Profile is required"
    if not entries:
        return None, NO_PROFILE_MSG
    found = _by_id(entries, wanted)
    if len(found) == 1:
        return found[0], None
    try:
        aliases = load_aliases() if aliases is None else aliases
    except ValueError as e:
        return None, str(e)
    alias_target = aliases.get(wanted.lower()) if not found else None
    if alias_target:
        found = _by_id(entries, alias_target)
    described = None
    if not found:
        try:
            described = describe(entries, aliases)
        except ValueError as e:
            return None, str(e)
        if alias_target:
            return None, f"Alias '{wanted}' -> {alias_target} is not active. Active: {active_list(described)}"
        found = _by_name(entries, described, wanted) or (_by_id_part(entries, wanted) if partial else [])
    if len(found) == 1:
        return found[0], None
    if len(found) > 1:
        return None, f"Profile '{wanted}' is ambiguous: {[entry_id(p) for p in found]}. Use browser/name or the id."
    if not partial and _by_id_part(entries, wanted):
        return None, f"Profile '{wanted}' must be an exact id, alias or display name here (a part of an id is not enough)."
    return None, f"Profile '{wanted}' not found. Active: {active_list(described)}. Aliases live in {config_dir()}/aliases.json"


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
        raise ValueError("routing: 'default' must be a profile name, alias or id")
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
        rules.append({kind: value if kind == "host" else _normalize(value)[0], "target": r["target"]})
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
_HOST_RULE = re.compile(r"^(\*\.)?[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$")


def _ascii_host(host: str) -> str:
    """The host as a browser sees it: percent-decoded, compatibility-normalised (ＧＩＴＨＵＢ -> github), IDNA-encoded, lower-case."""
    host = unicodedata.normalize("NFKC", unquote(host)).lower()
    try:
        return host.encode("idna").decode("ascii")
    except UnicodeError:
        return host


def _remove_dot_segments(path: str) -> str:
    """RFC 3986 dot-segment removal, which a browser applies before the request (/u/0/../1/ -> /u/1/)."""
    out = []
    for segment in path.split("/"):
        if segment == "..":
            if len(out) > 1:
                out.pop()
        elif segment != ".":
            out.append(segment)
    if path.endswith(("/.", "/..")):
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
        return url.startswith(rule["prefix"])
    return fnmatch.fnmatchcase(url, rule["pattern"])


def route_url(url: str, routing: dict) -> dict:
    """{target, rule}: the first matching rule, else the default with rule None (target None when there is none)."""
    if not routing:
        return {"target": None, "rule": None}
    url, host = _normalize(url)
    for rule in routing["rules"]:
        if _rule_matches(rule, url, host):
            return {"target": rule["target"], "rule": rule}
    return {"target": routing.get("default"), "rule": None}
