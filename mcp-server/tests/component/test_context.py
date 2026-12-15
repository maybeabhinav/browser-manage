"""tools/context.py: ask, ask_raw and reply_fields over FakeExtension (the one place tools reach the extension). Run: cd mcp-server && uv run python3 tests/component/test_context.py"""

import json

import kit

from browser_manage.core.reply import ExtFailure, Ok  # noqa: E402
from browser_manage.core.results import Failed  # noqa: E402
from browser_manage.tools.context import ask, ask_raw, reply_fields  # noqa: E402
from browser_manage.transport.budget import budget_s  # noqa: E402

TAB = {"id": 5, "windowId": 1, "title": "Docs", "url": "https://docs.example.com/a", "groupId": -1}


def texts(content: list) -> list[str]:  # type: ignore[type-arg]
    """The text of each block."""
    return [b.text for b in content]


def check_ask_value() -> None:
    """[X1] ask: the answer when it has the expected type; sent with the caller's profile and the given extra_s."""
    ext = kit.fake(("getTabs", [TAB]), ("readPage", {"url": "u", "tree": "t"}))
    ctx = kit.make_ctx(ext)
    assert ask(ctx, "getTabs", {}, {"profile": "work"}, expect=list) == [TAB]
    assert ask(ctx, "readPage", {"tabId": 5}, {"profile": "personal"}, extra_s=7) == {"url": "u", "tree": "t"}
    assert [(c.action, c.profile, c.extra_s) for c in ext.calls] == [("getTabs", "work", 0), ("readPage", "personal", 7)], ext.calls
    assert ext.calls[1].wait_s == budget_s("readPage", {"tabId": 5}, 7)
    print("PASS [X1] ask returns the typed answer, sends the args' profile and passes extra_s to the port")


def check_ask_failure_keeps_flags() -> None:
    """[X1] ask: a failure is Failed with 'Error: <message>' first and every flag after it (retryable, gone, ...), in order."""
    ext = kit.fake(("readPage", {"error": "No tab with id: 5", "gone": True, "retryable": False}))
    out = ask(kit.make_ctx(ext), "readPage", {"tabId": 5}, {"profile": "work"})
    assert isinstance(out, Failed) and texts(out) == ["Error: No tab with id: 5", json.dumps({"gone": True, "retryable": False})], texts(out)
    ext = kit.fake(("getTabs", ExtFailure("native host for profile work isn't running", {"retryable": True})))
    out = ask(kit.make_ctx(ext), "getTabs", {}, {"profile": "work"}, expect=list)
    assert isinstance(out, Failed) and texts(out) == ["Error: native host for profile work isn't running", '{"retryable": true}'], texts(out)
    print("PASS [X1] ask turns an extension failure into Failed: the Error text, then its flags as BASE sent them")


def check_ask_wrong_type() -> None:
    """[X2] ask: an answer of another type than expected is 'Error: unexpected result: ...', never handed to the handler."""
    for value, expect in (("oops", dict), (None, dict), ({"a": 1}, list), (5, list)):
        out = ask(kit.make_ctx(kit.fake(("getTabs", Ok(value)))), "getTabs", {}, {"profile": "work"}, expect=expect)
        assert isinstance(out, Failed) and texts(out)[0] == f"Error: unexpected result: {value}", (value, texts(out))
    print("PASS [X2] ask refuses an answer of the wrong type with BASE's 'unexpected result' text")


def check_ask_raw() -> None:
    """[X1] ask_raw: the Reply as the port gave it (Ok or ExtFailure), nothing turned into content."""
    fail = ExtFailure("boom", {"retryable": True})
    ext = kit.fake(("getTabs", Ok([TAB]), fail))
    ctx = kit.make_ctx(ext)
    assert ask_raw(ctx, "getTabs", {}, {"profile": "work"}) == Ok([TAB])
    assert ask_raw(ctx, "getTabs", {}, {"profile": "work"}) == fail
    assert [c.profile for c in ext.calls] == ["work", "work"]
    print("PASS [X1] ask_raw hands back the port's Reply unchanged")


def check_reply_fields() -> None:
    """[X2] reply_fields: declared fields of the wrong type dropped (null only where the contract allows it), others kept."""
    shot = reply_fields("screenshot", {"data": 5, "format": "jpeg", "dpr": "2", "fullPage": True, "extra": [1]})
    assert shot == {"format": "jpeg", "fullPage": True, "extra": [1]}, shot
    dl = reply_fields("download", {"status": "200", "disposition": None, "mime": None, "b64": "aGk=", "bytes": True})
    assert dl == {"disposition": None, "b64": "aGk="}, dl
    print("PASS [X2] reply_fields drops declared fields of the wrong type (bools aren't ints; null only where declared), keeps the rest")


def main() -> None:
    """Run every check."""
    kit.checks(check_ask_value, check_ask_failure_keeps_flags, check_ask_wrong_type, check_ask_raw, check_reply_fields)


if __name__ == "__main__":
    main()
