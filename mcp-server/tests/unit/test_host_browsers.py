"""bm_host/browsers.py: each platform's browser table, its override, the Firefox-family manifest dir; stdlib only, runs on Python 3.9. Run: /usr/bin/python3 mcp-server/tests/unit/test_host_browsers.py (or uv run python3)"""

from __future__ import annotations

import os
import sys
import tempfile
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "native-host"))

from bm_host import browsers  # noqa: E402


def env(home: str, **more: str) -> mock._patch_dict:
    """An environment with HOME=home, `more`, and neither of the variables the table reads unless given."""
    return mock.patch.dict(os.environ, {"HOME": home, **more}, clear=True)


def check_table(home: str) -> None:
    """The platform's own paths, whether present or not; user_data_dirs lists only the ones that exist."""
    with env(home), mock.patch.object(sys, "platform", "darwin"):
        support = os.path.join(home, "Library", "Application Support")
        known = browsers.known_user_data_dirs()
        for entry in (("chrome", "Google/Chrome"), ("edge", "Microsoft Edge"), ("brave", "BraveSoftware/Brave-Browser")):
            assert (entry[0], os.path.join(support, entry[1])) in known, (entry, known)
        assert browsers.user_data_dirs("brave") == [], "only existing dirs are returned"
        brave = os.path.join(support, "BraveSoftware/Brave-Browser")
        os.makedirs(brave)
        assert browsers.user_data_dirs("brave") == [brave] and browsers.user_data_dirs("chrome") == []
    with env(home, XDG_CONFIG_HOME="/cfg"), mock.patch.object(sys, "platform", "linux"):
        assert ("brave", "/cfg/BraveSoftware/Brave-Origin") in browsers.known_user_data_dirs()
    with env(home), mock.patch.object(sys, "platform", "linux"):
        assert ("chrome", os.path.join(home, ".config", "google-chrome")) in browsers.known_user_data_dirs()
    print("PASS browser table: macOS and Linux paths (XDG_CONFIG_HOME followed), only existing dirs returned")


def check_override(home: str) -> None:
    """$BROWSER_MANAGE_USER_DATA_DIRS replaces the table; a bare path counts for every browser."""
    with env(home, BROWSER_MANAGE_USER_DATA_DIRS=home):
        assert browsers.user_data_dirs("chrome") == [home] and browsers.user_data_dirs("brave") == [home]
        assert browsers.known_user_data_dirs() == [("*", home)]
    with env(home, BROWSER_MANAGE_USER_DATA_DIRS=f"Brave={home}{os.pathsep}/nowhere"):
        assert browsers.known_user_data_dirs() == [("brave", home), ("*", "/nowhere")]
        assert browsers.user_data_dirs("brave") == [home] and browsers.user_data_dirs("chrome") == []
    with env(home, BROWSER_MANAGE_USER_DATA_DIRS=f"brave-origin={home}"):
        try:
            browsers.known_user_data_dirs()
        except ValueError as e:
            assert "'brave-origin' is not a browser name" in str(e), e
        else:
            raise AssertionError("a browser name with a dash was taken")
    print("PASS browser table override: browser=path, a bare path for every browser, a bad name refused")


def check_gecko(home: str) -> None:
    """The Mozilla manifest dir once Firefox or Mullvad Browser is there, else None."""
    for platform, marker, hosts in (
            ("darwin", "Library/Application Support/MullvadBrowser", "Library/Application Support/Mozilla/NativeMessagingHosts"),
            ("linux", ".config/mozilla", ".mozilla/native-messaging-hosts")):
        with env(home), mock.patch.object(sys, "platform", platform):
            assert browsers.gecko_native_host_dir() is None, platform
            os.makedirs(os.path.join(home, marker))
            assert browsers.gecko_native_host_dir() == os.path.join(home, hosts), platform
    print("PASS Firefox-family manifest dir: only when Firefox or Mullvad Browser is there")


def main() -> None:
    """Run every check, each in its own HOME."""
    for check in (check_table, check_override, check_gecko):
        with tempfile.TemporaryDirectory() as home:
            check(home)


if __name__ == "__main__":
    main()
