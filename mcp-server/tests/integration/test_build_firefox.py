"""extension/build-firefox.sh run for real on a copy: the manifest it makes from extension/manifest.json, and the packed add-on. Run: cd mcp-server && uv run python3 tests/integration/test_build_firefox.py"""

import json
import os
import shutil
import subprocess
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))


def build(repo, *args):
    """build-firefox.sh of the copy; the finished process."""
    return subprocess.run(["bash", os.path.join(repo, "extension", "build-firefox.sh"), *args], capture_output=True, text=True, timeout=60)


def main():
    """[IN5] Stage and pack a copy of the repo's extension; compare the manifests."""
    with tempfile.TemporaryDirectory() as tmp:
        for part in ("extension", "native-host"):
            shutil.copytree(os.path.join(REPO, part), os.path.join(tmp, part), ignore=shutil.ignore_patterns("test", "__pycache__"))
        r = build(tmp, "--xpi")
        assert r.returncode == 0, (r.stdout, r.stderr)
        with open(os.path.join(REPO, "extension", "manifest.json")) as f:
            chromium = json.load(f)
        with open(os.path.join(tmp, "dist", "firefox", "manifest.json")) as f:
            firefox = json.load(f)
        for key in ("manifest_version", "name", "version", "description", "action", "host_permissions"):
            assert firefox[key] == chromium[key], key
        # Pinned whole: a permission added to manifest.json must be looked at here (does Firefox have it?) before it ships
        assert firefox["permissions"] == ["tabs", "tabGroups", "nativeMessaging", "storage", "alarms", "scripting"], firefox["permissions"]
        assert firefox["background"] == {"scripts": ["src/worker.js"], "type": "module"}, firefox["background"]
        assert firefox["browser_specific_settings"]["gecko"]["id"] == "tab-manager@browser-manage", firefox
        assert "minimum_chrome_version" not in firefox
        with zipfile.ZipFile(os.path.join(tmp, "dist", "tab-manager-firefox.xpi")) as z:
            names = set(z.namelist())
        assert {"manifest.json", "src/worker.js", "popup/popup.html", "src/gen/contract.js"} <= names, names
        assert not any(n.startswith(("test/", "page-src/")) for n in names), names
        print("PASS [IN5] build-firefox.sh: the version and settings of manifest.json, no debugger or favicon permission")

        # A second build leaves nothing of the first; an unknown option touches nothing
        stale = os.path.join(tmp, "dist", "firefox", "src", "stale.js")
        with open(stale, "w"):
            pass
        assert build(tmp, "--nope").returncode == 2 and os.path.exists(stale)
        assert build(tmp).returncode == 0 and not os.path.exists(stale)
        print("PASS [IN5] build-firefox.sh starts afresh each time and refuses an unknown option")


if __name__ == "__main__":
    main()
