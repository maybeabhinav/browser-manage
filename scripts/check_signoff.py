#!/usr/bin/env python3
"""Refuse a release while a golden change in CHANGES.md lacks the owner's approval (its Approved cell says pending)."""

# Usage: python3 scripts/check_signoff.py [mcp-server/tests/golden/CHANGES.md]
# Reads only each table row's last cell (the Approved column), so a row whose case text mentions "pending" (a pending
# TTL) never blocks; exit 0 when every row is approved, 1 when a row is pending or empty, 2 when the file is missing,
# unreadable or has no table with an Approved column (fail closed: release.yml publishes only on 0)
import re
import sys

DEFAULT = "mcp-server/tests/golden/CHANGES.md"
PENDING = re.compile(r"\bpending\b", re.IGNORECASE)
# A table cell boundary: a pipe not escaped with a backslash
CELL = re.compile(r"(?<!\\)\|")
SEPARATOR = re.compile(r"^[\s|:-]+$")


def cells(line: str) -> list[str]:
    """The cells of a markdown table row, outer pipes dropped."""
    parts = [p.strip() for p in CELL.split(line.strip())]
    if len(parts) < 2:
        return []
    return parts[parts[0] == "" : len(parts) - (parts[-1] == "")]


def unapproved(text: str) -> tuple[list[tuple[int, str]], bool]:
    """(line number, case) of every row whose Approved cell is empty or says pending, and whether a table was found."""
    found, bad = False, []
    # None outside a table; inside one, whether its header's last column is Approved. In that table a row's Approved
    # cell is everything from the header's last column on (a short row reads empty, a stray pipe can't hide a
    # pending); in any other table (a blank or comment line splits the Approved one) a line saying pending blocks, as
    # the old grep did
    approvals: bool | None = None
    width = 0
    for n, line in enumerate(text.split("\n"), 1):
        row = cells(line)
        if not row:
            approvals = None
        elif approvals is None:
            approvals, width = row[-1].lower() == "approved", len(row)
            found = found or approvals
            if not approvals and PENDING.search(line):
                bad.append((n, row[0][:100]))
        elif not approvals:
            if PENDING.search(line):
                bad.append((n, row[0][:100]))
        elif not SEPARATOR.match(line):
            cell = " | ".join(row[width - 1 :])
            if not cell or PENDING.search(cell):
                bad.append((n, row[0][:100]))
    return bad, found


def main(argv: list[str]) -> int:
    """Check the file; print the rows that block the release."""
    path = argv[1] if len(argv) > 1 else DEFAULT
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except (OSError, UnicodeDecodeError) as e:
        print(f"::error::{path}: can't read it ({e}), so the golden changes' sign-offs are unchecked")
        return 2
    bad, found = unapproved(text)
    if not found:
        print(f"::error::{path}: no table with an Approved column, so the golden changes' sign-offs are unchecked")
        return 2
    for n, case in bad:
        print(f"::error::{path}:{n}: awaits the owner's sign-off: {case}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
