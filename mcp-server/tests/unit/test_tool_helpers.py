"""Pure tool helpers: download file names (Content-Disposition, unsafe names, URL, MIME extension) and Sheets read-back (_first_cell, _landed). Run: cd mcp-server && uv run python3 tests/unit/test_tool_helpers.py"""

# BASE's test_download.py check_names and test_page_tools.py's read-back asserts, against the rewrite's helpers in
# tools/download.py and tools/sheets.py (docs/architecture.md §4.8: _landed/_first_cell become unit tests of tools/sheets).
# test_tools.py's check_sheets_read_back_rules already runs formulas, a ' prefix, numbers with commas, a gviz error answer
# and quoted CSV through the tool; these are the rest of BASE's cases.
import os
import sys
import typing

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

from browser_manage.tools.download import disposition_name, pick_name, safe_name, url_name  # noqa: E402
from browser_manage.tools import context  # noqa: E402
from browser_manage.tools.sheets import _first_cell, _landed  # noqa: E402
from browser_manage.tools.shapes import Tab, tab_list  # noqa: E402


def check_disposition_name() -> None:
    """Content-Disposition file names as RFC 6266: filename* first (charset, percent-decoded), quoting, case, malformed or unknown charset."""
    cases = [
        ("attachment; filename*=UTF-8''%E2%82%AC%20rates.pdf", "€ rates.pdf"),
        ("attachment; filename=\"fallback.pdf\"; filename*=utf-8'en'na%C3%AFve.pdf", "naïve.pdf"),  # filename* wins
        ("attachment; filename*=iso-8859-1'en'%A3%20rates.txt", "£ rates.txt"),
        ('attachment; filename="a \\"q\\" b.pdf"', 'a "q" b.pdf'),
        ("attachment; filename=plain.txt; size=3", "plain.txt"),
        ("ATTACHMENT; FILENAME=Upper.CSV", "Upper.CSV"),
        ("attachment; filename*=bogus; filename=ok.pdf", "ok.pdf"),  # malformed filename*: the plain one
        ("attachment; filename*=x-nope''abc.pdf; filename=ok2.pdf", "ok2.pdf"),  # unknown charset
        ("attachment; filename*=undefined''a%20b.txt; filename=ok3.txt", "ok3.txt"),  # a codec that only raises UnicodeError
        # Charsets that decode to a lone surrogate, which no file name can hold
        ("attachment; filename*=unicode_escape''%5Cud83d.txt; filename=ok4.txt", "ok4.txt"),
        ("attachment; filename*=utf-7''%2B2D0-.txt", None),
        ("attachment; filename*=utf\x008''a.txt; filename=ok5.txt", "ok5.txt"),  # a NUL in the charset: a plain ValueError
        ("inline", None), (None, None),
    ]
    for header, want in cases:
        assert disposition_name(header) == want, (header, disposition_name(header), want)
    print(f"PASS download names: {len(cases)} Content-Disposition cases (RFC 6266 filename*, charsets, quoting, case, fallbacks)")


def check_safe_name() -> None:
    """Unsafe names: last path part, no leading dot, unsafe and bidi chars as _, trimmed, at most 120 chars and 255 UTF-8 bytes."""
    unsafe = [("../../.ssh/authorized_keys", "authorized_keys"), (".bashrc", "bashrc"), ("..", ""), ("C:\\Windows\\evil.exe", "evil.exe"),
              ('a:b*?"<>|.pdf', "a_b______.pdf"), ("tab\there\x00.pdf", "tab_here_.pdf"), ("  spaced.pdf ", "spaced.pdf"),
              ("x" * 200 + ".pdf", "x" * 116 + ".pdf"), ("invoice\u202efdp.exe", "invoice_fdp.exe"),
              ("a\u2066b\u2069\u200f\u061c.txt", "a_b___.txt"),
              ("a\ud83d.txt", "a_.txt"), ("\ude00b\ud83d\ude00.txt", "_b__.txt"),  # lone surrogates: no UTF-8 name can hold one
              # 255 bytes at most (ext4): 110 CJK chars are 330 bytes, cut to 83 (249) plus the extension
              ("文" * 110 + ".pdf", "文" * 83 + ".pdf"), ("é" * 119 + ".tar", "é" * 116 + ".tar")]
    for raw, want in unsafe:
        assert safe_name(raw) == want, (raw, safe_name(raw), want)
    print(f"PASS download names: {len(unsafe)} unsafe names made safe (traversal, dotfiles, reserved, control and bidi chars, length in chars and bytes)")


def check_url_and_pick_name() -> None:
    """url_name: an http(s) URL's last segment decoded ('' for blob:, data:, a trailing /); pick_name: header, URL, default, MIME extension."""
    assert url_name("https://x.test/files/report%202026.pdf?x=1#y") == "report 2026.pdf" and url_name("https://x.test/dir/") == ""
    assert url_name("blob:https://x.test/0f1e-22") == "" and url_name("data:text/plain,hi") == ""
    assert pick_name(None, "https://x.test/export", "text/csv; charset=utf-8") == ("export.csv", "url")
    assert pick_name(None, "blob:https://x.test/0f1e", "application/pdf") == ("download.pdf", "default")
    assert pick_name('attachment; filename="../.env"', None, "application/octet-stream") == ("env", "content-disposition")
    assert pick_name('attachment; filename="/"', "https://x.test/r.zip", "application/zip") == ("r.zip", "url")
    assert pick_name(None, "https://x.test/data.json", "text/plain") == ("data.json", "url")  # has an extension: kept
    print("PASS download names: URL segment (decoded; none for blob:/data:/dir), header > URL > 'download', MIME extension only when there is none")


def check_first_cell() -> None:
    """Sheets read-back: a one-cell gviz CSV's value (quotes, escaped quotes), '' for an empty answer or a JSON / /*...*/ error answer."""
    assert _first_cell('"can\'t stop"') == "can't stop" and _first_cell('"say ""hi"""') == 'say "hi"' and _first_cell("") == ""
    assert _first_cell('{"version":"0.6","status":"error"}') == "" and _first_cell("/*O_o*/ google.visualization.Query.setResponse({})") == ""
    print("PASS sheets read-back: a cell's CSV value unquoted (escaped quotes too); empty, JSON and /*O_o*/ gviz error answers read as ''")


def check_landed() -> None:
    """Sheets read-back: '42' landed as '42.0', '=A1' reading '' didn't, a ' prefix isn't stored (read back verbatim it didn't land)."""
    assert not _landed("x", "") and _landed("42", "42.0") and not _landed("=A1", "")
    assert _landed("'=literal", "=literal") and not _landed("'=literal", "'=literal")
    print("PASS sheets read-back: numbers compare as numbers (42 = 42.0), an empty read is no value nor formula result, ' is not stored")


def check_tab_types_honest() -> None:
    """[R7-PY-T2] each field Tab declares has that type in what tab_list returns, whatever the extension sent: a field tab_list passes through is typed object."""
    odd = [None, "7", 7, True, 1.5, [], {}]
    hints = typing.get_type_hints(Tab)
    lies = []
    for field, hint in hints.items():
        for value in odd:
            rows = tab_list([{"id": 1, "url": "u", "title": "t", "groupInfo": None, field: value}])
            if rows and field in rows[0] and hint is not object and not context._is(rows[0][field], hint):
                lies.append((field, value))
    assert not lies, f"Tab claims a type tab_list doesn't check: {lies[:6]}"
    print(f"PASS [R7-PY-T2] Tab's {len(hints)} fields hold their declared types in tab_list's rows for odd values (the unchecked ones are object)")


def main() -> None:
    """Run every check."""
    kit.checks(check_disposition_name, check_safe_name, check_url_and_pick_name, check_first_cell, check_landed, check_tab_types_honest)


if __name__ == "__main__":
    main()
