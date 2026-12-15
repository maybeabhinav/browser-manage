"""native-host/install.sh run for real with a throwaway HOME: the manifest it writes, and what it refuses. Run: cd mcp-server && uv run python3 tests/integration/test_install.py"""

import json
import os
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
NATIVE = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "native-host")
INSTALL, HOST = os.path.join(NATIVE, "install.sh"), os.path.join(NATIVE, "host.py")
EXT_ID = "abcdefghijklmnopabcdefghijklmnop"


def install(home, stdin):
    """install.sh with HOME=home and `stdin` as its input; the finished process."""
    return subprocess.run(["bash", INSTALL], input=stdin, capture_output=True, text=True, timeout=60,
                          env={**os.environ, "HOME": home})


def main():
    with tempfile.TemporaryDirectory() as home:
        support = os.path.join(home, "Library", "Application Support")
        chrome_dir = os.path.join(support, "Google", "Chrome", "NativeMessagingHosts")
        edge_dir = os.path.join(support, "Microsoft Edge", "NativeMessagingHosts")
        # Only Chrome "installed": Edge is skipped, not created
        os.makedirs(os.path.dirname(chrome_dir))
        r = install(home, EXT_ID + "\n")
        assert r.returncode == 0, (r.stdout, r.stderr)
        with open(os.path.join(chrome_dir, "com.tabmanager.host.json")) as f:
            manifest = json.load(f)
        assert manifest == {"name": "com.tabmanager.host", "description": "Tab Manager Native Messaging Host", "path": HOST,
                            "type": "stdio", "allowed_origins": [f"chrome-extension://{EXT_ID}/"]}, manifest
        assert "Skipping Edge (not installed)" in r.stdout and not os.path.exists(os.path.dirname(edge_dir)), r.stdout
        assert os.access(HOST, os.X_OK)
        print("PASS install.sh writes Chrome's manifest under HOME (path, origin), skips a browser that isn't there")

        # Refused: not an extension id, no input at all; nothing written either time
        os.makedirs(os.path.dirname(edge_dir))
        for stdin, says in (("not-an-id\n", "Not an extension ID: 'not-an-id'"), ("", "No extension ID given")):
            r = install(home, stdin)
            assert r.returncode == 1 and says in r.stdout, (stdin, r.stdout, r.stderr)
            assert not os.path.exists(edge_dir), stdin
        print("PASS install.sh refuses a bad extension id and closed input without writing anything")

        # A link planted at the manifest's name (to a file of the user's) is replaced, never written through
        victim = os.path.join(home, "victim.txt")
        with open(victim, "w") as f:
            f.write("the user's own file\n")
        manifest_path = os.path.join(chrome_dir, "com.tabmanager.host.json")
        os.unlink(manifest_path)
        os.symlink(victim, manifest_path)
        r = install(home, EXT_ID + "\n")
        assert r.returncode == 0, (r.stdout, r.stderr)
        with open(victim) as f:
            assert f.read() == "the user's own file\n", "install.sh wrote through a planted link"
        assert not os.path.islink(manifest_path), manifest_path
        with open(manifest_path) as f:
            assert json.load(f)["allowed_origins"] == [f"chrome-extension://{EXT_ID}/"]
        print("PASS [R7-PY-S5] install.sh replaces a link planted at the manifest's name instead of writing through it")


if __name__ == "__main__":
    main()
