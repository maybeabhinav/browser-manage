"""Where Chromium-family browsers keep their user data on this platform (no dependencies: install.sh imports it with the system python3)."""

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
# $BROWSER_MANAGE_USER_DATA_DIRS replaces the table: os.pathsep-separated entries, each `browser=path`
OVERRIDE_ENV = "BROWSER_MANAGE_USER_DATA_DIRS"


def platform() -> str:
    return "darwin" if sys.platform == "darwin" else "linux"


def xdg_config_home() -> str:
    return os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")


def config_base() -> str:
    """Where this platform's browsers keep user data: $XDG_CONFIG_HOME or ~/.config on Linux, Application Support on macOS."""
    if platform() == "darwin":
        return os.path.expanduser("~/Library/Application Support")
    return xdg_config_home()


def _override_entries(env: str) -> list:
    """(browser, path) for each `browser=path` in the override."""
    out = []
    for item in env.split(os.pathsep):
        browser, sep, path = item.partition("=")
        if not sep or not browser.isalnum():
            raise ValueError(f"{OVERRIDE_ENV}: '{item}' is not browser=path (e.g. brave=/path/to/user-data)")
        out.append((browser.lower(), path))
    return out


def known_user_data_dirs() -> list:
    """(browser, absolute user data dir) for every browser this platform could have, present or not."""
    env = os.environ.get(OVERRIDE_ENV)
    if env:
        return _override_entries(env)
    base = config_base()
    return [(b, os.path.join(base, d)) for b, dirs in USER_DATA_DIRS[platform()].items() for d in dirs]


def gecko_native_host_dir() -> str | None:
    """Where Firefox and Mullvad Browser look for native host manifests; None when neither is installed."""
    hosts, markers = GECKO_HOSTS[platform()]
    home = os.path.expanduser("~")
    if any(os.path.isdir(os.path.join(home, m)) for m in markers):
        return os.path.join(home, hosts)
    return None
