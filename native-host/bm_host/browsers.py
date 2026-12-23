"""Where each browser keeps its user data on this platform, and where Firefox-family browsers look for native hosts."""

# Python 3.9-safe, like all of bm_host, and stdlib only: install.sh runs it with whatever python3 it found
from __future__ import annotations

import os
import sys

# browser (as the registry names it) -> user data dirs holding its profiles, relative to the platform's config base
BRAVE_USER_DATA_DIRS = ["BraveSoftware/Brave-Origin", "BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Browser-Beta",
                        "BraveSoftware/Brave-Browser-Dev", "BraveSoftware/Brave-Browser-Nightly"]
USER_DATA_DIRS = {
    "linux": {
        "chrome": ["google-chrome", "google-chrome-beta", "google-chrome-unstable", "chromium"],
        "brave": BRAVE_USER_DATA_DIRS,
        "edge": ["microsoft-edge", "microsoft-edge-beta", "microsoft-edge-dev"],
    },
    "darwin": {
        "chrome": ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium"],
        "brave": BRAVE_USER_DATA_DIRS,
        "edge": ["Microsoft Edge", "Microsoft Edge Beta", "Microsoft Edge Dev"],
    },
}
# Firefox-family native host manifest dir, and the dirs whose presence means such a browser is installed, relative to ~
GECKO_HOSTS = {
    "linux": (".mozilla/native-messaging-hosts", [".mozilla", ".config/mozilla", ".mullvad"]),
    "darwin": ("Library/Application Support/Mozilla/NativeMessagingHosts",
               ["Library/Application Support/Firefox", "Library/Application Support/MullvadBrowser"]),
}
# The add-on's id there: Chromium computes one from the folder, Firefox takes it from the manifest
# (extension/build-firefox.sh writes it)
GECKO_EXTENSION_ID = "tab-manager@browser-manage"
# $BROWSER_MANAGE_USER_DATA_DIRS replaces the table: os.pathsep-separated entries, each `browser=path`
# (a bare path counts for every browser in discovery but gets no native-host manifest)
OVERRIDE_ENV = "BROWSER_MANAGE_USER_DATA_DIRS"
ANY_BROWSER = "*"


def platform() -> str:
    """The table's key for this platform."""
    return "darwin" if sys.platform == "darwin" else "linux"


def config_base() -> str:
    """Where browsers keep user data: Application Support on macOS, else $XDG_CONFIG_HOME or ~/.config."""
    if platform() == "darwin":
        return os.path.expanduser("~/Library/Application Support")
    return os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")


def _override_entries(env: str) -> list[tuple[str, str]]:
    """(browser or ANY_BROWSER, path) for each `browser=path` or bare path in the override."""
    out = []
    for item in env.split(os.pathsep):
        browser, sep, path = item.partition("=")
        if sep and not browser.isalnum():
            raise ValueError(f"{OVERRIDE_ENV}: '{browser}' is not a browser name (letters and digits, e.g. "
                             f"brave={path})")
        out.append((browser.lower(), path) if sep else (ANY_BROWSER, item))
    return out


def known_user_data_dirs() -> list[tuple[str, str]]:
    """(browser, absolute user data dir) for every browser this platform could have, present or not."""
    env = os.environ.get(OVERRIDE_ENV)
    if env:
        return _override_entries(env)
    base = config_base()
    return [(b, os.path.join(base, d)) for b, dirs in USER_DATA_DIRS[platform()].items() for d in dirs]


def user_data_dirs(browser: str) -> list[str]:
    """Existing user data dirs where `browser` keeps its profiles."""
    return [d for b, d in known_user_data_dirs() if b in (browser, ANY_BROWSER) and os.path.isdir(d)]


def gecko_native_host_dir() -> str | None:
    """Where Firefox and Mullvad Browser look for native host manifests; None when neither is installed."""
    hosts, markers = GECKO_HOSTS[platform()]
    home = os.path.expanduser("~")
    if any(os.path.isdir(os.path.join(home, m)) for m in markers):
        return os.path.join(home, hosts)
    return None
