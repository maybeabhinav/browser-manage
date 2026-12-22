"""core/: results (R1), the one clamp, the clock. Run: cd mcp-server && uv run python3 tests/unit/test_core.py"""

import json
import math
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "component"))
import kit  # noqa: E402

from browser_manage.core import clock, numbers, results  # noqa: E402
from browser_manage.core.results import Failed, as_json, fail, text  # noqa: E402


def texts(content: list) -> list[str]:  # type: ignore[type-arg]
    """The text of each block."""
    return [b.text for b in content]


def check_fail_shape() -> None:
    """[R1] fail() puts the 'Error: ...' text first, then the fields other than error as one JSON line, in their order."""
    f = fail("Error: boom", {"error": "boom", "retryable": True, "gone": False, "url": "https://a.example.com/"})
    assert isinstance(f, Failed) and isinstance(f, list), type(f)
    assert texts(f) == ["Error: boom", json.dumps({"retryable": True, "gone": False, "url": "https://a.example.com/"})], texts(f)
    for fields in (None, {}, {"error": "boom"}):
        g = fail("Error: boom", fields) if fields is not None else fail("Error: boom")
        assert isinstance(g, Failed) and texts(g) == ["Error: boom"], (fields, texts(g))
    print("PASS [R1] fail: the Error text, then the non-error fields as one JSON line (key order kept); nothing more without fields")


def check_text_and_json() -> None:
    """[R1] text() is one text block; as_json() is the value as indented JSON (BASE's json.dumps(obj, indent=2)); neither fails."""
    assert texts([text("hi")]) == ["hi"] and getattr(text("hi"), "type", None) == "text"
    value = {"b": 1, "a": [1, {"c": None}]}
    out = as_json(value)
    assert not isinstance(out, Failed) and texts(out) == [json.dumps(value, indent=2)], texts(out)
    print("PASS [R1] text and as_json: one block each, JSON indented as BASE, not a failure")


def check_lone_surrogates() -> None:
    """[R2] text() makes each lone surrogate U+FFFD (every block goes through it), so UTF-8 can carry it; whole characters stay."""
    for s, want in (("a\ud83d", "a\ufffd"), ("\ude00b", "\ufffdb"), ("a\ud83db", "a\ufffdb"), ("\ud83d\ud83d", "\ufffd\ufffd"),
                    ("\ud83d\ude00", "\U0001f600"), ("\ufeffé \U0001f600\x00", "\ufeffé \U0001f600\x00"), ("", "")):
        got = texts([text(s)])[0]
        assert got == want, (ascii(s), ascii(got))
    assert texts(fail("Error: \ud83d", {"url": "\ud83d"})) == ["Error: \ufffd", '{"url": "\\ud83d"}']
    print("PASS [R2] text: a lone surrogate is U+FFFD, in a failure's message too; pairs, a BOM and other text are unchanged")


def check_clamp() -> None:
    """[core/numbers] clamp(v, lo, hi, default): within lo..hi for a finite number; default for a bool, NaN, inf, a string or None."""
    clamp = numbers.clamp
    assert (clamp(5, 1, 10, 3), clamp(0, 1, 10, 3), clamp(99, 1, 10, 3), clamp(-1e9, 1, 10, 3)) == (5, 1, 10, 1)
    assert clamp(2.5, 1, 10, 3) == 2.5 or clamp(2.5, 1, 10, 3) == 2
    for odd in (True, False, math.nan, math.inf, -math.inf, "5", None, [5], {"v": 5}):
        assert clamp(odd, 1, 10, 3) == 3, (odd, clamp(odd, 1, 10, 3))
    print("PASS [core/numbers] clamp: in range for finite numbers, the default for bools, NaN, infinities and non-numbers")


def check_clock() -> None:
    """[core/clock] SYSTEM is a Clock: monotonic and time give floats, monotonic never goes back, sleep(0) returns."""
    c = clock.SYSTEM
    a = c.monotonic()
    assert isinstance(a, float) and isinstance(c.time(), float) and c.monotonic() >= a
    assert c.sleep(0) is None
    # FakeClock satisfies the same structural type the tools take
    for name in ("monotonic", "time", "sleep"):
        assert callable(getattr(kit.fakes.FakeClock(), name)) and callable(getattr(c, name)), name
    assert hasattr(clock, "Clock")
    print("PASS [core/clock] SYSTEM: monotonic/time floats, monotonic non-decreasing, sleep(0) returns; FakeClock has the same shape")


def check_data_url() -> None:
    """[core/results] data_url_bytes parses with partition: a data: URL without a comma is an error, never an IndexError."""
    parse = results.data_url_bytes
    assert parse("data:text/plain;base64,aGVsbG8=") == b"hello"
    try:
        parse("data:abc")
    except ValueError as e:
        assert "comma" in str(e), e
    else:
        raise AssertionError("a data: URL without a comma parsed")
    print("PASS [core/results] data_url_bytes: base64 data URLs decode; one without a comma is a ValueError naming the comma")


def main() -> None:
    """Run every check."""
    kit.checks(check_fail_shape, check_text_and_json, check_lone_surrogates, check_clamp, check_clock, check_data_url)


if __name__ == "__main__":
    main()
