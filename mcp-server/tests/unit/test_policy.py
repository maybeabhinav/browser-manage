"""files/policy.py: the path policy every caller-given path passes, read or write (F1-F4). Run: cd mcp-server && uv run python3 tests/unit/test_policy.py"""

# Real files in private temp dirs; HOME and the XDG variables are set per check and restored (the policy reads the
# environment at call time). The policy is a denylist: anything not hidden and outside the guarded folders is allowed.
import contextlib
import os
import pwd
import sys
import tempfile
import unicodedata
from collections.abc import Iterator

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

from browser_manage.files.policy import CODE_REFUSAL, guarded_dirs, out_path_error, path_policy_error  # noqa: E402

HIDDEN = "hidden or inside a hidden folder"
LIBRARY = "inside ~/Library"
REAL_HOME = pwd.getpwuid(os.getuid()).pw_dir
XDG = ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR")


@contextlib.contextmanager
def env(**values: str | None) -> Iterator[None]:
    """Environment variables set (None: unset) for the block, then restored."""
    saved = {k: os.environ.get(k) for k in values}
    try:
        for k, v in values.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        yield
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def no_xdg() -> dict[str, None]:
    """Every XDG variable unset."""
    return {k: None for k in XDG}


def why(path: str) -> str:
    """path_policy_error's reason, '' when the path is allowed."""
    return path_policy_error(path, kit.RUN) or ""


def check_hidden_parts() -> None:
    """[F1] a path with any part starting with '.' (file or folder, also reached through '..') is refused; others pass."""
    d = tempfile.mkdtemp()
    os.mkdir(os.path.join(d, "sub"))
    with env(**no_xdg()):
        for p in (os.path.join(d, ".zshrc"), os.path.join(d, ".ssh", "id_rsa"), os.path.join(d, "sub", "..", ".x"),
                  os.path.join(d, ".git", "hooks", "pre-commit")):
            assert HIDDEN in why(p), (p, why(p))
        for p in (os.path.join(d, "out.json"), os.path.join(d, "sub", "a.b.c"), os.path.join(d, "x.")):
            assert why(p) == "", (p, why(p))
    print("PASS [F1] hidden files and folders refused (also via '..'); dotted names that aren't hidden pass")


def check_code_dirs() -> None:
    """[R6-PY-S1] any path through site-packages, dist-packages or node_modules (any case) is refused; near names and a .pth elsewhere pass."""
    d = tempfile.mkdtemp()
    with env(**no_xdg()):
        for p in (os.path.join(d, "lib", "python3.13", "site-packages", "zz.pth"), os.path.join(d, "Site-Packages", "m.py"),
                  os.path.join(d, "dist-packages", "a", "b.txt"), os.path.join(d, "node_modules", "pkg", "index.js"),
                  "/opt/homebrew/lib/python3.11/site-packages/zz_bm_probe.pth"):
            assert why(p) == CODE_REFUSAL, (p, why(p))
        # A .pth runs only from a site folder (refused above): elsewhere it is a file like any other (a PyTorch checkpoint)
        for p in (os.path.join(d, "site-packages.txt"), os.path.join(d, "my_node_modules", "x"), os.path.join(d, "x.pth.txt"), os.path.join(d, "pth"),
                  os.path.join(d, "resnet50.pth"), os.path.join(d, "x.PTH")):
            assert why(p) == "", (p, why(p))
        # run_script's out_path into a site dir: refused before the extension is asked, nothing written (rescore 5 B3's repro)
        site = os.path.join(d, "lib", "python3.13", "site-packages")
        os.makedirs(site)
        for out, refused in ((os.path.join(site, "zz.pth"), True), (os.path.join(d, "model.pth"), False)):
            ext = kit.fake(("runScript", {"result": "import sys; print('pth ran')", "type": "string"}))
            content, failed = kit.run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": out, "profile": "work"}, ext)
            if refused:
                assert failed and content == [f"Error: refusing to write {out}: {CODE_REFUSAL}"] and ext.calls == [] and not os.path.exists(out), content
            else:
                assert not failed and os.path.exists(out), content
    print("PASS [R6-PY-S1] site-packages/dist-packages/node_modules paths refused (any case), before any extension call; a .pth elsewhere passes")


def check_pycache_dir() -> None:
    """[R7-P-5] any path through a __pycache__ folder (any case) is refused, for writes and reads: a .pyc there runs on import; near names pass."""
    d = tempfile.mkdtemp()
    cache = os.path.join(d, "pkg", "__pycache__")
    os.makedirs(cache)
    with env(**no_xdg()):
        for p in (os.path.join(cache, "json.cpython-313.pyc"), os.path.join(d, "__PyCache__", "m.pyc"), os.path.join(cache, "sub", "x.txt")):
            assert why(p) == CODE_REFUSAL, (p, why(p))
        for p in (os.path.join(d, "__pycache__.txt"), os.path.join(d, "pycache", "m.pyc"), os.path.join(d, "m.pyc")):
            assert why(p) == "", (p, why(p))
        out = os.path.join(cache, "json.cpython-313.pyc")
        ext = kit.fake(("runScript", {"result": "AAAA", "type": "string"}))
        content, failed = kit.run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": out, "out_encoding": "base64", "profile": "work"}, ext)
        assert failed and content == [f"Error: refusing to write {out}: {CODE_REFUSAL}"] and ext.calls == [] and not os.path.exists(out), content
        with open(os.path.join(cache, "m.txt"), "w", encoding="utf-8") as f:
            f.write("x")
        content, failed = kit.run("browser_upload", {"tab_id": 1, "paths": [os.path.join(cache, "m.txt")], "selector": "#f", "profile": "work"}, kit.fake())
        assert failed and content[0].endswith(CODE_REFUSAL) and "refusing to read" in content[0], content
    print("PASS [R7-P-5] __pycache__ paths refused (any case), a write before any extension call and an upload's read; near names pass")


def check_library_casefold() -> None:
    """[F2] ~/Library is guarded case-insensitively, for $HOME and for the account's real home when HOME points elsewhere."""
    d = tempfile.mkdtemp()
    with env(HOME=d, **no_xdg()):
        # No Library folder exists in this HOME: only the name can refuse these, never an inode
        for p in (os.path.join(d, "Library", "x"), os.path.join(d, "LIBRARY", "LaunchAgents", "x.plist"), os.path.join(d, "library"),
                  os.path.join(REAL_HOME, "Library", "LaunchAgents", "x.plist")):
            assert LIBRARY in why(p), (p, why(p))
        assert why(os.path.join(d, "Libraryx", "f")) == "" and why(os.path.join(d, "my-Library")) == "", why(os.path.join(d, "Libraryx", "f"))
    print("PASS [F2] ~/Library refused in any case, with HOME elsewhere too (the account's real home); Libraryx is not it")


def check_no_passwd_entry() -> None:
    """[R6-PY-S4] a uid without a passwd entry (containers) still gets the policy: $HOME's Library guarded, no KeyError."""
    def missing(uid: int) -> pwd.struct_passwd:
        """getpwuid for a uid the passwd database doesn't know."""
        raise KeyError(f"getpwuid(): uid not found: {uid}")
    home, real = tempfile.mkdtemp(), pwd.getpwuid
    pwd.getpwuid = missing
    try:
        with env(HOME=home, **no_xdg()):
            assert (os.path.join(home, "Library"), "~/Library") in guarded_dirs(kit.RUN)
            assert LIBRARY in why(os.path.join(home, "Library", "LaunchAgents", "x.plist"))
            assert why(os.path.join(home, "out.json")) == ""
    finally:
        pwd.getpwuid = real
    print("PASS [R6-PY-S4] no passwd entry for the uid: $HOME's ~/Library still refused, other paths pass, no KeyError")


def check_xdg_dirs() -> None:
    """[F2] non-hidden $XDG_CONFIG/DATA/STATE/RUNTIME dirs are guarded; one set to the home or a temp dir is ignored."""
    d = tempfile.mkdtemp()
    dirs = {k: os.path.join(d, k.lower()) for k in XDG}
    for v in dirs.values():
        os.makedirs(os.path.join(v, "systemd", "user"))
    with env(**dirs):
        for k, v in dirs.items():
            p = os.path.join(v, "systemd", "user", "evil.service")
            assert f"inside ${k}" in why(p), (k, why(p))
        assert why(os.path.join(d, "fine.txt")) == ""
    # The home or a temp dir (some containers and dotfiles set one there) would refuse every path in it: ignored
    for broad in ("/tmp", "/var/tmp", "/", tempfile.gettempdir(), os.path.dirname(tempfile.gettempdir()), REAL_HOME):
        with env(**{k: broad for k in XDG}):
            for p in ("/tmp/shot.png", os.path.join(tempfile.gettempdir(), "out.json"), os.path.join(d, "fine.txt")):
                assert why(p) == "", (broad, p, why(p))
    print("PASS [F2] $XDG_CONFIG_HOME/DATA/STATE/RUNTIME_DIR guarded by name; one pointing at a temp dir or the home is ignored")


def check_run_dir() -> None:
    """[F2] the server's run dir (registry, sockets) is guarded: a page's bytes must never replace the registry."""
    registry = os.path.join(kit.RUN, "tab-manager-registry.json")
    with env(**no_xdg()):
        assert "inside the server's run dir" in why(registry), why(registry)
        assert "inside the server's run dir" in why(os.path.join(kit.RUN, "x", "y.png")), why(os.path.join(kit.RUN, "x", "y.png"))
        assert any(os.path.realpath(g[0]) == os.path.realpath(kit.RUN) for g in guarded_dirs(kit.RUN)), guarded_dirs(kit.RUN)
    print("PASS [F2] the run dir is a guarded folder (registry and anything under it refused)")


def check_given_and_real_path() -> None:
    """[F3] both the path as given and where its symlinks lead are checked: an innocent name into a hidden or guarded dir is refused."""
    d = tempfile.mkdtemp()
    os.makedirs(os.path.join(d, ".secret"))
    cfg = os.path.join(d, "cfg")
    os.makedirs(os.path.join(cfg, "autostart"))
    os.symlink(os.path.join(d, ".secret"), os.path.join(d, "innocent"))
    os.symlink(cfg, os.path.join(d, "cfg-link"))
    with env(**{**no_xdg(), "XDG_CONFIG_HOME": cfg}):
        assert HIDDEN in why(os.path.join(d, "innocent", "id_rsa")), why(os.path.join(d, "innocent", "id_rsa"))
        assert "inside $XDG_CONFIG_HOME" in why(os.path.join(d, "cfg-link", "autostart", "evil.desktop"))
    # And a link pointing out of a guarded dir doesn't clear the path as given
    os.symlink(d, os.path.join(cfg, "out"))
    with env(**{**no_xdg(), "XDG_CONFIG_HOME": cfg}):
        assert "inside $XDG_CONFIG_HOME" in why(os.path.join(cfg, "out", "fine.txt")), why(os.path.join(cfg, "out", "fine.txt"))
    print("PASS [F3] given path and realpath both checked: links into hidden/guarded dirs refused, a guarded name through a link out too")


def check_inode_walk() -> None:
    """[F4] a guarded folder under another name (a symlinked XDG dir, a macOS firmlink, a Unicode twin) is refused by inode."""
    ran = []
    data_alias = "/System/Volumes/Data" + REAL_HOME
    if sys.platform == "darwin" and os.path.isdir(os.path.join(data_alias, "Library")):
        with env(**no_xdg()):
            p = os.path.join(data_alias, "Library", "LaunchAgents", "x.plist")
            assert os.path.realpath(p) == p, "the firmlink must not be a symlink here"
            assert LIBRARY in why(p), why(p)
        ran.append("firmlink")
    # APFS opens a name in NFC and NFD as one folder: no string check sees it, only the folder's identity
    d = tempfile.mkdtemp()
    nfc, nfd = unicodedata.normalize("NFC", "café"), unicodedata.normalize("NFD", "café")
    guarded = os.path.join(d, nfc)
    os.makedirs(os.path.join(guarded, "autostart"))
    twin = os.path.join(d, nfd)
    if os.path.isdir(twin) and os.stat(twin).st_ino == os.stat(guarded).st_ino and os.path.realpath(twin) != os.path.realpath(guarded):
        with env(**{**no_xdg(), "XDG_CONFIG_HOME": guarded}):
            p = os.path.join(twin, "autostart", "evil.desktop")
            assert "inside $XDG_CONFIG_HOME" in why(p), (p, why(p))
        ran.append("normalization twin")
    # Every OS: an XDG variable naming its folder through a symlink is guarded by that name, so a path to the real
    # folder passes every name check; only the folder's identity refuses it
    real = os.path.join(d, "real-config")
    os.makedirs(os.path.join(real, "autostart"))
    link = os.path.join(d, "config-link")
    os.symlink(real, link)
    with env(**{**no_xdg(), "XDG_CONFIG_HOME": link}):
        p = os.path.join(real, "autostart", "evil.desktop")
        assert "inside $XDG_CONFIG_HOME" in why(p), (p, why(p))
    ran.append("symlinked XDG dir")
    print(f"PASS [F4] a guarded folder under another name is refused by inode ({', '.join(ran) or 'no alias on this OS'})")


def check_out_path_error() -> None:
    """[F1] [F2] [F3] out_path_error: relative or missing folder, an existing file without overwrite, and the policy, as BASE's texts."""
    d = tempfile.mkdtemp()
    existing = os.path.join(d, "have.json")
    with open(existing, "w", encoding="utf-8") as f:
        f.write("{}")
    with env(**no_xdg()):
        assert out_path_error("net.json", kit.RUN) == "Error: out_path must be an absolute path in an existing directory: net.json"
        missing = os.path.join(d, "no-such-dir", "f.json")
        assert out_path_error(missing, kit.RUN) == f"Error: out_path must be an absolute path in an existing directory: {missing}"
        assert out_path_error(existing, kit.RUN) == f"Error: {existing} already exists; pass overwrite=true to replace it"
        assert out_path_error(existing, kit.RUN, True) is None and out_path_error(os.path.join(d, "new.json"), kit.RUN) is None
        hidden = os.path.join(d, ".x.json")
        assert out_path_error(hidden, kit.RUN, True) == f"Error: refusing to write {hidden}: it is hidden or inside a hidden folder (a path part starts with '.')"
    print("PASS [F1] [F2] [F3] out_path_error: BASE's texts for relative, missing folder, existing without overwrite, refused by the policy")


def check_upload_reads_too() -> None:
    """[F1] the policy guards reads as well: browser_upload of a hidden or ~/Library file is refused before the extension is asked."""
    d = tempfile.mkdtemp()
    os.makedirs(os.path.join(d, ".secret"))
    key = os.path.join(d, ".secret", "id_rsa")
    with open(key, "w", encoding="utf-8") as f:
        f.write("KEY")
    with env(**no_xdg()):
        for p, reason in ((key, "hidden"), ("~/Library/Preferences/x.plist", LIBRARY)):
            ext = kit.fake()
            content, failed = kit.run("browser_upload", {"tab_id": 5, "paths": [p], "ref": 1, "profile": "work"}, ext)
            assert failed and content[0].startswith("Error: refusing to read ") and reason in content[0], content
            assert ext.calls == [], ext.call_log
    print("PASS [F1] uploads of hidden or ~/Library files refused before any extension call")


def main() -> None:
    """Run every check."""
    kit.checks(check_hidden_parts, check_code_dirs, check_pycache_dir, check_no_passwd_entry, check_library_casefold, check_xdg_dirs, check_run_dir, check_given_and_real_path, check_inode_walk,
               check_out_path_error, check_upload_reads_too)


if __name__ == "__main__":
    main()
