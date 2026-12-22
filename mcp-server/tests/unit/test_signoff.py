"""[R6-SIGNOFF] scripts/check_signoff.py: the release's golden sign-off check. Run: cd mcp-server && uv run python3 tests/unit/test_signoff.py"""

# release.yml publishes only when every row of CHANGES.md has the owner's approval: the check reads each row's
# Approved cell (a case that mentions a "pending TTL" must not block a signed row), never lets a pending row through
# whatever shape the row has, and fails closed on a missing, unreadable or table-less file
import contextlib
import io
import os
import sys
import tempfile
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import check_signoff  # noqa: E402

HEAD = "# Golden changes\n\n| Case | Old | New | Why | Approved |\n|---|---|---|---|---|\n"
SIGNED = "| signed case | x | y | z | Approved by the owner 2026-12-16 |\n"


def run(text: str | bytes | None) -> int:
    """The check's exit status on a CHANGES.md with this content (None: no file at all), its ::error:: lines kept quiet."""
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "CHANGES.md")
        if text is not None:
            with open(path, "wb") as f:
                f.write(text if isinstance(text, bytes) else text.encode())
        with contextlib.redirect_stdout(io.StringIO()):
            return check_signoff.main(["check_signoff.py", path])


def check_signed_rows_pass() -> None:
    """[R6-SIGNOFF] signed rows pass: a case or column that says pending (a pending TTL), an escaped pipe, any header case."""
    rows = (SIGNED + "| A reply in flight past the host's pending TTL | x | y | z | Approved |\n"
            "| `a \\| b` in code | x | y | pending TTL | Approved |\n")
    assert run(HEAD + rows) == 0
    assert run(HEAD.replace("| Approved |", "| approved |") + SIGNED) == 0
    print("PASS [R6-SIGNOFF] signed rows pass, with a pending TTL in the case or a column, an escaped pipe, any header case")


def check_pending_rows_fail() -> None:
    """[R6-SIGNOFF] a pending (any case) or empty Approved cell blocks, indented rows too."""
    for approved in ("owner sign-off pending", "Pending", "PENDING (owner)", ""):
        assert run(HEAD + SIGNED + f"| case | x | y | z | {approved} |\n") == 1, approved
    assert run(HEAD + "  | indented case | x | y | z | sign-off pending |\n") == 1
    print("PASS [R6-SIGNOFF] a pending (any case) or empty Approved cell blocks the release, indented rows too")


def check_only_an_approval_passes() -> None:
    """[R8-SIGNOFF] a cell passes only by saying approved: any other text, or approved with a condition, blocks."""
    for cell in ("Approved", "approved 2026-12-22", "Round 7 WS-A; approved 2026-12-22 (the owner delegated the call to b)",
                 "Crop follow-up; approved by the owner 2026-12-16"):
        assert run(HEAD + f"| case | x | y | z | {cell} |\n") == 0, cell
    refused = ("not approved", "Round 8; not approved", "unapproved", "TBD", "rejected by the owner", "awaiting the owner", "-",
               "Round 8 WS-A", "to be approved", "approved?", "approved; rejected 2026-12-22", "approved (sign-off pending)",
               # A refusal before the approval or in its note
               "rejected; approved", "not; approved", "TBD; approved", "approved (not yet)", "Approved (TBD)", "approved (rejected 2026-12-22)",
               "approved 2026-12-22 (revoked)")
    for cell in refused:
        assert run(HEAD + SIGNED + f"| case | x | y | z | {cell} |\n") == 1, cell
        assert run(HEAD + SIGNED + f"\n| case | x | y | z | {cell} |\n") == 1, f"after a blank line: {cell}"
    assert run(HEAD + SIGNED + "\n| case | x | y | z | |\n") == 1, "an empty cell after a blank line"
    assert run(HEAD + SIGNED + "\n| Term | Meaning |\n|---|---|\n| a | b |\n") == 0, "another table needs no approval"
    print(f"PASS [R8-SIGNOFF] only a cell saying approved passes; {len(refused)} other texts block, in a split table too")


def check_odd_shapes_never_pass() -> None:
    """[R6-SIGNOFF] a pending row blocks whatever its shape: no trailing or leading pipe, a short row, a stray pipe, a split table."""
    shapes = {
        "no trailing pipe": "| c | x | y | z | owner sign-off pending\n",
        "no leading pipe": "c | x | y | z | owner sign-off pending |\n",
        "short row": "| c | x | y | z |\n",
        "pipe after the cell": "| c | x | y | z | pending | Approved |\n",
        "blank line in the table": "\n| c | x | y | z | owner sign-off pending |\n",
        "comment line in the table": "<!-- note -->\n| c | x | y | z | owner sign-off pending |\n",
        "line separator in a cell": "| c d | x | y | z | Approved |\n| e | x | y | z | owner sign-off pending |\n",
    }
    for name, row in shapes.items():
        assert run(HEAD + SIGNED + row) == 1, name
    print(f"PASS [R6-SIGNOFF] a pending row blocks in each of {len(shapes)} odd shapes (pipes, short rows, split tables)")


def check_fails_closed() -> None:
    """[R6-SIGNOFF] a missing or undecodable file, or one with no Approved table, is an error (2), never a pass."""
    assert run(None) == 2
    assert run(HEAD.encode() + b"| c | x | y | z | \xff |\n") == 2
    assert run("# Golden changes\n\nno table here\n") == 2
    assert run("| Case | Old |\n|---|---|\n| a | b |\n") == 2
    print("PASS [R6-SIGNOFF] a missing or undecodable file, or no Approved table, fails closed (exit 2)")


def check_real_file_reads() -> None:
    """[R6-SIGNOFF] the repository's CHANGES.md parses: it has the Approved table (its rows' state is the owner's)."""
    with open(os.path.join(ROOT, check_signoff.DEFAULT), encoding="utf-8") as f:
        bad, found = check_signoff.unapproved(f.read())
    assert found, "the real CHANGES.md has no table with an Approved column"
    print(f"PASS [R6-SIGNOFF] the real CHANGES.md parses ({len(bad)} row(s) awaiting sign-off today)")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_signed_rows_pass, check_pending_rows_fail, check_only_an_approval_passes, check_odd_shapes_never_pass,
                  check_fails_closed, check_real_file_reads):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
