#!/usr/bin/env python3
"""Refuse a release while a golden change in CHANGES.md lacks the owner's approval (a cell not saying approved)."""

# Usage: python3 scripts/check_signoff.py [mcp-server/tests/golden/CHANGES.md]
# Reads only each table row's last cell (the Approved column), so a row whose case text mentions "pending" (a pending
# TTL) never blocks; exit 0 when every row says approved, 1 when one doesn't (empty, pending, TBD, not approved), 2 when
# the file is missing, unreadable or has no table with an Approved column (fail closed: release.yml publishes only on 0)
import re
import sys

DEFAULT = "mcp-server/tests/golden/CHANGES.md"
PENDING = re.compile(r"\bpending\b", re.IGNORECASE)
# Words that take an approval back, wherever they are in its cell: before the last `;` or in the note
REFUSED = re.compile(r"\b(?:pending|not|tbd|reject(?:ed|s)?|revoked)\b", re.IGNORECASE)
# The whole of an approval, from the cell's start or its last `;` to its end: nothing else can follow it
APPROVED = re.compile(r"(?:^|;)\s*approved(?: by the owner)?(?: \d{4}-\d\d-\d\d)?(?: \([^()]*\))?$", re.IGNORECASE)
# A table cell boundary: a pipe not escaped with a backslash
CELL = re.compile(r"(?<!\\)\|")
SEPARATOR = re.compile(r"^[\s|:-]+$")


def cells(line: str) -> list[str]:
    """The cells of a markdown table row, outer pipes dropped."""
    parts = [p.strip() for p in CELL.split(line.strip())]
    if len(parts) < 2:
        return []
    return parts[parts[0] == "" : len(parts) - (parts[-1] == "")]


def approved(cell: str) -> bool:
    """Whether an Approved cell says so, after an optional 'Round 7 WS-A; ': approved [by the owner] [date] [(note)]."""
    return bool(APPROVED.search(cell)) and not REFUSED.search(cell)


def unapproved(text: str) -> tuple[list[tuple[int, str]], bool]:
    """(line number, case) of every row whose Approved cell doesn't say approved, and whether a table was found."""
    found, bad = False, []
    # None outside a table; inside one, whether its rows need an approval: under a header whose last column is
    # Approved, and in the rest of such a table split by a blank or comment line (rows with no header of their own). A
    # row's Approved cell is everything from the header's last column on (a short row reads empty, a stray pipe can't
    # hide a pending); in any other table a line saying pending blocks, as the old grep did
    approvals: bool | None = None
    width = 0
    lines = text.split("\n")
    for n, line in enumerate(lines, 1):
        row = cells(line)
        if not row:
            approvals = None
            continue
        if approvals is None:
            header = n < len(lines) and bool(cells(lines[n])) and bool(SEPARATOR.match(lines[n]))
            if header and row[-1].lower() == "approved":
                approvals, width, found = True, len(row), True
                continue
            approvals = found and not header
        if approvals:
            blocked = not SEPARATOR.match(line) and not approved(" | ".join(row[width - 1 :]))
        else:
            blocked = bool(PENDING.search(line))
        if blocked:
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
