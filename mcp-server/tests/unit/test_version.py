"""One version: extension/manifest.json; pyproject reads it, the installed package carries it, CHANGELOG.md has its section. Run: cd mcp-server && uv run --locked python3 tests/unit/test_version.py"""

# What the old CI "Versions agree" step meant to guard: a release bumps only the manifest (Chrome needs the version
# there) and gives it its CHANGELOG section (the release workflow checks the tag)
import importlib.metadata
import json
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

from browser_manage.app import server_version  # noqa: E402


def read(*parts: str) -> str:
    """A repo file's text."""
    with open(os.path.join(kit.ROOT, *parts), encoding="utf-8") as f:
        return f.read()


MANIFEST = json.loads(read("extension", "manifest.json"))["version"]


def check_pyproject_reads_manifest() -> None:
    """pyproject.toml pins no version: it is dynamic, and hatch reads ../extension/manifest.json."""
    pyproject = read("mcp-server", "pyproject.toml")
    assert re.search(r'^dynamic = \["version"\]$', pyproject, re.M) and not re.search(r"^version\s*=", pyproject, re.M), "pyproject must not pin a version"
    assert re.search(r'^\[tool\.hatch\.version\]\npath = "\.\./extension/manifest\.json"$', pyproject, re.M), "hatch must read the manifest"
    print(f"PASS version {MANIFEST} lives only in manifest.json; pyproject's version is dynamic, read by hatch from ../extension/manifest.json")


def check_installed_version() -> None:
    """The installed browser-tabs-mcp (uv run --locked) carries the manifest's version, which the server reports (D11)."""
    installed = importlib.metadata.version("browser-tabs-mcp")
    assert installed == MANIFEST == server_version(), f"installed browser-tabs-mcp {installed} (server_version {server_version()}) != manifest {MANIFEST}"
    print(f"PASS the installed browser-tabs-mcp is {installed}, the manifest's version (server_version too)")


def check_changelog_section() -> None:
    """CHANGELOG.md has a '## <manifest version> (YYYY-MM-DD)' section."""
    assert re.search(rf"^## {re.escape(MANIFEST)} \(\d{{4}}-\d\d-\d\d\)$", read("CHANGELOG.md"), re.M), f"CHANGELOG.md has no '## {MANIFEST} (YYYY-MM-DD)' section"
    print(f"PASS CHANGELOG.md has its '## {MANIFEST} (YYYY-MM-DD)' section")


def main() -> None:
    """Run every check."""
    kit.checks(check_pyproject_reads_manifest, check_installed_version, check_changelog_section)


if __name__ == "__main__":
    main()
