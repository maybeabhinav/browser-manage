"""native-host/install.sh run for real on a copy of native-host/ with a throwaway HOME: the manifests and launcher it writes, and what it refuses. Run: cd mcp-server && uv run python3 tests/integration/test_install.py"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
NAME = "com.tabmanager.host.json"
EXT_ID = "abcdefghijklmnopabcdefghijklmnop"
# install.sh refuses a virtualenv's Python, and these tests run in one: its python3 is the one behind this one
BASE_PYTHON = os.path.realpath(getattr(sys, "_base_executable", None) or sys.executable)
DARWIN = sys.platform == "darwin"
CONFIG = os.path.join("Library", "Application Support") if DARWIN else ".config"
CHROME, BRAVE, EDGE = (("Google/Chrome", "BraveSoftware/Brave-Browser", "Microsoft Edge") if DARWIN
                       else ("google-chrome", "BraveSoftware/Brave-Browser", "microsoft-edge"))


class Box:
    """One throwaway HOME with a copy of the repo's native-host/ and an (empty) extension/, in a folder of its own."""

    def __init__(self, tmp, folder="repo"):
        """Copy native-host/ to <tmp>/<folder> and put a python3 that is no virtualenv's first on PATH."""
        self.home = os.path.join(tmp, "home")
        self.repo = os.path.join(tmp, folder)
        self.native = os.path.join(self.repo, "native-host")
        shutil.copytree(os.path.join(REPO, "native-host"), self.native,
                        ignore=shutil.ignore_patterns("__pycache__", "run-host.sh"))
        self.extension = os.path.join(self.repo, "extension")
        self.bin = os.path.join(tmp, "bin")
        for d in (self.home, self.extension, self.bin):
            os.makedirs(d)
        # A wrapper, not a link: a relocated link would lose the interpreter's own prefix
        self.python3(f'exec "{BASE_PYTHON}" "$@"')

    def python3(self, body):
        """Make the python3 on PATH a shell script of `body`."""
        path = os.path.join(self.bin, "python3")
        with open(path, "w") as f:
            f.write(f"#!/bin/sh\n{body}\n")
        os.chmod(path, 0o755)

    def browser(self, rel):
        """Make a browser's user data dir exist; its manifest's path."""
        udd = os.path.join(self.home, CONFIG, rel)
        os.makedirs(udd, exist_ok=True)
        return os.path.join(udd, "NativeMessagingHosts", NAME)

    def install(self, *args, **env):
        """Run install.sh here; the finished process."""
        clean = {k: v for k, v in os.environ.items()
                 if k not in ("XDG_CONFIG_HOME", "BROWSER_MANAGE_USER_DATA_DIRS", "EXTENSION_DIR", "VIRTUAL_ENV")}
        return subprocess.run(["bash", os.path.join(self.native, "install.sh"), *args], stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=60, cwd=self.repo,
                              env={**clean, "HOME": self.home, "PATH": f"{self.bin}:/usr/bin:/bin", **env})

    def written(self):
        """Every manifest under HOME, and the launcher when there is one."""
        found = [os.path.join(d, f) for d, _, files in os.walk(self.home) for f in files if f == NAME]
        launcher = os.path.join(self.native, "run-host.sh")
        return found + ([launcher] if os.path.exists(launcher) else [])


def slurp(path):
    """A file's bytes and mode."""
    with open(path, "rb") as f:
        return f.read(), os.stat(path).st_mode


def load(path):
    """A manifest's JSON."""
    with open(path) as f:
        return json.load(f)


def unpacked_id(path):
    """Chromium's id for an extension loaded unpacked from path, worked out here on its own."""
    digest = hashlib.sha256(os.path.realpath(path).encode()).digest()[:16]
    return "".join(chr(97 + n) for b in digest for n in (b >> 4, b & 15))


def check_every_browser(tmp):
    """[IN1] A manifest for each browser present, with the unpacked extension's id; none for one that isn't there."""
    box = Box(tmp)
    chrome, brave = box.browser(CHROME), box.browser(BRAVE)
    r = box.install()
    assert r.returncode == 0, (r.stdout, r.stderr)
    launcher = os.path.join(box.native, "run-host.sh")
    want = {"name": "com.tabmanager.host", "description": "Tab Manager Native Messaging Host", "path": launcher,
            "type": "stdio", "allowed_origins": [f"chrome-extension://{unpacked_id(box.extension)}/"]}
    assert load(chrome) == want and load(brave) == want, (load(chrome), load(brave))
    assert not os.path.exists(os.path.join(box.home, CONFIG, EDGE)), "a browser that isn't there got a folder"
    assert os.access(launcher, os.X_OK) and os.access(os.path.join(box.native, "host.py"), os.X_OK)
    print("PASS [IN1] install.sh writes a manifest for every browser present, with the unpacked extension's id")


def check_relative_folder(tmp):
    """[IN1] A relative EXTENSION_DIR gives that folder's id, also with CDPATH exported (cd prints the folder then)."""
    box = Box(tmp)
    chrome = box.browser(CHROME)
    r = box.install(EXTENSION_DIR="extension", CDPATH=box.repo)
    assert r.returncode == 0, (r.stdout, r.stderr)
    assert load(chrome)["allowed_origins"] == [f"chrome-extension://{unpacked_id(box.extension)}/"], r.stdout
    print("PASS [IN1] install.sh computes a relative folder's id with CDPATH exported")


def check_given_id(tmp):
    """An id given wins; a bad one is refused with nothing written."""
    box = Box(tmp)
    chrome = box.browser(CHROME)
    for bad in ("not-an-id", EXT_ID + "a", EXT_ID.upper(), EXT_ID + "\n", EXT_ID[:-1] + '"'):
        r = box.install(bad)
        assert r.returncode == 1 and "Not an extension ID" in r.stderr, (bad, r.stdout, r.stderr)
        assert box.written() == [], (bad, box.written())
    assert box.install(EXT_ID).returncode == 0
    assert load(chrome)["allowed_origins"] == [f"chrome-extension://{EXT_ID}/"]
    print("PASS [IN1] install.sh takes a given id, and refuses a bad one without writing anything")


def check_planted_links(tmp):
    """[IN2] A link planted at the manifest's or the launcher's name is replaced, never written through."""
    box = Box(tmp)
    manifest, launcher = box.browser(CHROME), os.path.join(box.native, "run-host.sh")
    os.makedirs(os.path.dirname(manifest))
    victim = os.path.join(tmp, "victim.txt")
    with open(victim, "w") as f:
        f.write("the user's own file\n")
    for link in (manifest, launcher):
        os.symlink(victim, link)
    r = box.install()
    assert r.returncode == 0, (r.stdout, r.stderr)
    with open(victim) as f:
        assert f.read() == "the user's own file\n", "install.sh wrote through a planted link"
    assert not os.access(victim, os.X_OK), "install.sh made a planted link's target executable"
    assert not os.path.islink(manifest) and not os.path.islink(launcher)
    assert load(manifest)["path"] == launcher
    print("PASS [IN2] [R7-PY-S5] install.sh replaces a link planted at a file's name instead of writing through it")


def check_odd_paths(tmp):
    """Quotes, spaces, $ and backslashes in the path survive the JSON and the launcher; a control character is refused."""
    box = Box(os.path.join(tmp, "a"), folder="it's \"$HOME\" `x` \\ dir")
    manifest = box.browser(CHROME)
    r = box.install()
    assert r.returncode == 0, (r.stdout, r.stderr)
    launcher = load(manifest)["path"]
    assert launcher == os.path.join(box.native, "run-host.sh"), launcher
    # The launcher starts host.py with an empty environment and passes its arguments: a host.py that prints them
    with open(os.path.join(box.native, "host.py"), "w") as f:
        f.write("import sys\nprint(sys.argv[0], sys.argv[1:], sys.version_info >= (3, 9))\n")
    out = subprocess.run([launcher, "chrome-extension://x/", "a b"], env={}, capture_output=True, text=True, timeout=30)
    assert out.stdout.strip() == f"{box.native}/host.py ['chrome-extension://x/', 'a b'] True", (out.stdout, out.stderr)
    bad = Box(os.path.join(tmp, "b"), folder="new\nline")
    bad.browser(CHROME)
    r = bad.install()
    assert r.returncode == 1 and "control character" in r.stderr and bad.written() == [], (r.stdout, r.stderr)
    print("PASS [IN2] odd characters in the path survive the manifest and the launcher; a control character is refused")


def check_python(tmp):
    """[IN3] The launcher pins the Python found; one older than 3.9 or a virtualenv's is refused before anything is written."""
    box = Box(tmp)
    box.browser(CHROME)
    fake = "import sys; sys.version_info = (3, 8, 0); sys.version = '3.8.0 (fake)'; exec(sys.stdin.read())"
    box.python3(f'exec "{BASE_PYTHON}" -I -c "{fake}"')
    r = box.install()
    assert r.returncode == 1 and "needs Python 3.9+, found 3.8.0" in r.stderr and box.written() == [], (r.stdout, r.stderr)
    fake = "import sys; sys.prefix = '/some/venv'; exec(sys.stdin.read())"
    box.python3(f'exec "{BASE_PYTHON}" -I -c "{fake}"')
    r = box.install()
    assert r.returncode == 1 and "outside the virtualenv" in r.stderr and box.written() == [], (r.stdout, r.stderr)
    print("PASS [IN3] install.sh refuses a Python older than 3.9 and a virtualenv's, with nothing written")


def check_pin_gone(tmp):
    """[IN3] run-host.sh passes over a pinned Python that is gone or too old by now, and takes one that is there."""
    box = Box(tmp)
    box.browser(CHROME)
    r = box.install()
    assert r.returncode == 0 and "version-named" not in r.stderr, (r.stdout, r.stderr)
    with open(os.path.join(box.native, "host.py"), "w") as f:
        f.write("import sys\nprint('ran', sys.stdin.read(), sys.version_info >= (3, 9))\n")
    launcher = os.path.join(box.native, "run-host.sh")
    with open(launcher) as f:
        text = f.read()
    pin = BASE_PYTHON if BASE_PYTHON in text else None
    assert pin, f"{BASE_PYTHON} isn't in {text}"
    old = os.path.join(tmp, "old-python")
    with open(old, "w") as f:
        f.write("#!/bin/sh\nexit 1\n")
    os.chmod(old, 0o755)
    for stand_in in (os.path.join(tmp, "gone", "python3"), old):
        with open(launcher, "w") as f:
            f.write(text.replace(pin, stand_in))
        out = subprocess.run([launcher], input="frame", env={"PATH": f"{box.bin}:/usr/bin:/bin"}, capture_output=True, text=True, timeout=30)
        assert out.stdout.strip() == "ran frame True", (stand_in, out.returncode, out.stdout, out.stderr)
    print("PASS [IN3] run-host.sh falls back to another Python when the pinned one is gone or too old")


def check_earlier_manifest(tmp):
    """[IN4] A manifest from before is replaced, and what changes is said: it started host.py directly, it had another id."""
    box = Box(tmp)
    manifest = box.browser(CHROME)
    os.makedirs(os.path.dirname(manifest))
    with open(manifest, "w") as f:
        json.dump({"path": "/old/native-host/host.py", "allowed_origins": [f"chrome-extension://{EXT_ID}/"]}, f)
    r = box.install()
    assert r.returncode == 0 and "started host.py directly" in r.stdout, (r.stdout, r.stderr)
    assert f"manifest was for chrome-extension://{EXT_ID}/" in r.stdout, r.stdout
    before = {p: slurp(p) for p in box.written()}
    again = box.install()
    assert {p: slurp(p) for p in box.written()} == before, "a second run changed what the first wrote"
    assert "Replacing" not in again.stdout and "NOTE" not in again.stdout, again.stdout
    print("PASS [IN4] install.sh says when it replaces a manifest that started host.py directly or had another id")


def check_one_bad_browser(tmp):
    """[IN1] A browser whose manifest can't be written is reported and passed over; the others are installed; exit 1."""
    for n, spoil in enumerate(("folder in the way", "dangling link", "unwritable")):
        box = Box(os.path.join(tmp, str(n)))
        chrome, edge = box.browser(CHROME), box.browser(EDGE)
        hosts = os.path.dirname(chrome)
        if spoil == "folder in the way":
            os.makedirs(chrome)
        elif spoil == "dangling link":
            os.symlink(os.path.join(tmp, "nowhere", "x"), hosts)
        else:
            os.makedirs(hosts, mode=0o500)
        if spoil == "unwritable" and os.access(hosts, os.W_OK):
            continue  # root writes anywhere
        r = box.install()
        assert r.returncode == 1 and f"Could not install for chrome: {chrome}" in r.stderr, (spoil, r.stdout, r.stderr)
        assert load(edge)["name"] == "com.tabmanager.host", spoil
        assert f"Installed for chrome: {chrome}" not in r.stdout and "No supported browser" not in r.stderr, (spoil, r.stdout)
    print("PASS [IN1] a browser whose manifest can't be written is reported, the others are installed, exit 1")


def check_firefox_and_override(tmp):
    """Firefox's folder gets the add-on's own manifest; the override names browsers, and none at all is an error."""
    box = Box(tmp)
    r = box.install()
    assert r.returncode == 1 and "No supported browser found" in r.stderr, (r.stdout, r.stderr)
    mozilla = os.path.join("Library", "Application Support", "Mozilla", "NativeMessagingHosts") if DARWIN \
        else os.path.join(".mozilla", "native-messaging-hosts")
    os.makedirs(os.path.join(box.home, "Library/Application Support/Firefox" if DARWIN else ".mozilla"))
    r = box.install()
    assert r.returncode == 0, (r.stdout, r.stderr)
    manifest = load(os.path.join(box.home, mozilla, NAME))
    assert manifest["allowed_extensions"] == ["tab-manager@browser-manage"] and "allowed_origins" not in manifest, manifest
    named, bare = os.path.join(tmp, "named"), os.path.join(tmp, "bare")
    os.makedirs(named)
    os.makedirs(bare)
    r = box.install(BROWSER_MANAGE_USER_DATA_DIRS=f"brave={named}:{bare}")
    assert r.returncode == 0 and f"Skipping {bare}: name its browser" in r.stdout, (r.stdout, r.stderr)
    assert os.path.exists(os.path.join(named, "NativeMessagingHosts", NAME)) and os.listdir(bare) == []
    print("PASS [IN1] Firefox gets its own manifest; the override's named browsers one each; no browser is an error")


def main():
    """Run every check, each in a folder of its own."""
    for check in (check_every_browser, check_relative_folder, check_given_id, check_planted_links, check_odd_paths, check_python, check_pin_gone,
                  check_earlier_manifest, check_one_bad_browser, check_firefox_and_override):
        # realpath: macOS's temp dir is behind a link, and the paths written are compared as text
        with tempfile.TemporaryDirectory() as tmp:
            check(os.path.realpath(tmp))


if __name__ == "__main__":
    main()
