"""What Python sends the extension is the contract's (CT3, CT4), and every tool survives odd answers without leaking page data to stderr (PV3). Run: cd mcp-server && uv run python3 tests/component/test_contract_calls.py"""

# CT3: ask/ask_raw take the generated ActionName Literal (mypy --strict then refuses an action outside the contract), and
# every action named in tools/ is one. CT4: FakeExtension validates each payload against the contract's schema
# (additionalProperties false); a sweep over REGISTRY (every tool, new ones too, never a hand list) sends each tool's
# calls through it while every action answers one of BASE's odd values (test_result_shapes' ODD): no payload is refused,
# no exception reaches the pipeline's boundary, and no page text reaches stderr.
import ast
import os
import re
import tempfile
import typing
from typing import Any

import kit

import fakes  # noqa: E402

from browser_manage.shared.contract import ACTIONS, SUB_ACTIONS, ActionName  # noqa: E402
from browser_manage.tools import actions, context  # noqa: E402

MARK = "SECRET-7f3a"
ODD: list[Any] = [None, "oops", 5, [1, "x", None], [{"id": "a", "url": None, "title": None, "groupInfo": "g", "groupId": None}],
                  {"ok": True}, {"error": "boom"},
                  {"tabs": "x", "tabIds": "x", "opened": None, "lines": "x", "scroll": None, "matches": None, "messages": None,
                   "requests": [None, 1], "result": None, "data": "x", "viewport": "x", "crop": None, "truncated": True},
                  # Page data in every field a tool might print or log: it may reach the caller, never stderr
                  {"title": MARK, "url": f"https://{MARK.lower()}.example/", "text": MARK, "tree": MARK, "result": MARK, "lines": [MARK],
                   "messages": [{"text": MARK}], "body": MARK, "data": MARK}]
OUT_DIR = tempfile.mkdtemp(prefix="o")
# Arguments that take a tool past its argument checks (BASE's test_result_shapes ARGS); a tool not named here gets
# arguments made from its schema's required properties
ARGS: dict[str, dict[str, Any]] = {
    "browser_create_group": {"name": "G", "tab_ids": [1]}, "browser_close_group": {"name": "G"},
    "browser_search_all_tabs": {"query": "example"}, "browser_smart_cleanup": {"check_prs": False},
    "browser_close_by_ids": {"tab_ids": [1]}, "browser_open_tabs": {"urls": ["https://example.com/"], "group": "G"},
    "browser_run_script": {"tab_id": 1, "code": "1"}, "browser_screenshot": {"tab_id": 1, "full_page": True, "tile": True},
    "browser_action": {"tab_id": 1, "action": "click", "x": 1, "y": 1},
    "browser_debug": {"tab_id": 1}, "browser_read_console": {"tab_id": 1}, "browser_read_network": {"tab_id": 1},
    "browser_batch": {"actions": [{"tool": "browser_get_tabs_ext", "args": {}}]}, "browser_record": {"tab_id": 1, "action": "start"},
    "browser_read_page": {"tab_id": 1}, "browser_find": {"tab_id": 1, "query": "more"}, "browser_get_page_text": {"tab_id": 1},
    "browser_wait_for": {"tab_id": 1, "selector": "a"}, "browser_upload": {"tab_id": 1, "selector": "input", "paths": [os.path.abspath(__file__)]},
    "browser_set_viewport": {"tab_id": 1, "width": 390, "height": 844}, "browser_sheets_write": {"tab_id": 1, "cells": {"B2": "hi"}},
    "browser_tab": {"name": "ex", "url": "https://example.com/"},
    "browser_download": {"tab_id": 1, "url": "https://example.com/a.txt", "out_path": OUT_DIR},
    "browser_tab_report": {"kind": "cleanup", "check_prs": False},
}
# The pipeline's exception boundary: 'Error: <Python exception type>: ...'
BOUNDARY = re.compile(r"^Error: [A-Z][A-Za-z]*(Error|Exception|Exit|Interrupt|Iteration): ")


def sample(prop: dict[str, Any]) -> Any:
    """A plain valid value for a schema property."""
    types = prop.get("type")
    t = types[0] if isinstance(types, list) else types
    if "enum" in prop:
        return prop["enum"][0]
    if t == "array":
        return [sample(prop.get("items") or {"type": "string"})]
    if t == "object":
        extra = prop.get("additionalProperties")
        return {"A1": sample(extra)} if isinstance(extra, dict) else {}
    return {"integer": 1, "number": 1, "boolean": False, "string": "x"}.get(str(t), "x")


def args_for(name: str) -> dict[str, Any]:
    """Arguments that pass a tool's schema: ARGS' when given, else its required properties' samples; profile 'work'."""
    schema = kit.input_schema(name)
    props = schema.get("properties", {})
    args = dict(ARGS[name]) if name in ARGS else {k: sample(props[k]) for k in schema.get("required", [])}
    if "profile" in props:
        args["profile"] = "work"
    return args


def every_action(value: Any) -> list[tuple[str, Any]]:
    """Every contract action answering value."""
    return [(a, value) for a in ACTIONS]


def check_ask_takes_action_names() -> None:
    """[CT3] ask and ask_raw type their action as the generated ActionName, which is exactly the contract's actions."""
    assert typing.get_args(ActionName) == tuple(ACTIONS), typing.get_args(ActionName)
    for fn in (context.ask, context.ask_raw):
        hint = typing.get_type_hints(fn)["action"]
        assert hint == ActionName, (fn.__name__, hint)
    print(f"PASS [CT3] ask/ask_raw take ActionName = Literal of the contract's {len(ACTIONS)} actions (mypy --strict holds tools to it)")


def literal_actions() -> list[tuple[str, int, str]]:
    """(module file, line, action) for every action string literal given to ask/ask_raw in tools/."""
    out = []
    tools_dir = os.path.join(kit.PACKAGE, "tools")
    for name in sorted(os.listdir(tools_dir)):
        if not name.endswith(".py"):
            continue
        with open(os.path.join(tools_dir, name), encoding="utf-8") as f:
            tree = ast.parse(f.read())
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            fname = node.func.id if isinstance(node.func, ast.Name) else node.func.attr if isinstance(node.func, ast.Attribute) else ""
            if fname not in ("ask", "ask_raw"):
                continue
            arg = node.args[1] if len(node.args) > 1 else next((k.value for k in node.keywords if k.arg == "action"), None)
            if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                out.append((name, node.lineno, arg.value))
    return out


def check_named_actions_in_contract() -> None:
    """[CT3] every action string tools/ hands to ask/ask_raw is in contract/actions.json."""
    found = literal_actions()
    bad = [f"tools/{f}:{line} {a}" for f, line, a in found if a not in ACTIONS]
    assert found and not bad, bad or "no ask/ask_raw call with a literal action found in tools/"
    print(f"PASS [CT3] all {len(found)} literal actions tools/ sends are contract actions")


def check_fake_refuses_undeclared() -> None:
    """[CT4] FakeExtension refuses a payload key the contract doesn't declare, a wrong type and an unknown action."""
    ext = fakes.FakeExtension([("getTabs", [])])
    for action, payload in (("getTabs", {"bogus": 1}), ("readPage", {"tabId": "5"}), ("teleport", {})):
        try:
            ext.call(action, payload, profile="work")
        except fakes.PayloadError:
            continue
        raise AssertionError(f"FakeExtension accepted {action} {payload}")
    print("PASS [CT4] FakeExtension refuses undeclared keys, wrong types and unknown actions (the sweep below relies on it)")


class Recorder(fakes.FakeExtension):
    """FakeExtension noting every contract violation before it propagates."""

    def __post_init__(self) -> None:
        """As FakeExtension, plus the problem list."""
        super().__post_init__()
        self.problems: list[str] = []

    def call(self, action: str, payload: dict[str, Any], *, profile: str | None, extra_s: float = 0) -> Any:
        """FakeExtension.call, its PayloadError noted."""
        try:
            return super().call(action, payload, profile=profile, extra_s=extra_s)
        except fakes.PayloadError as e:
            self.problems.append(str(e)[:300])
            raise


def check_odd_answers_sweep() -> None:
    """[CT4] [PV3] every registered tool, every odd answer: contract payloads only, text back (no exception), no page text on stderr."""
    bad, calls = [], 0
    work = {"browser": "edge", "profile": "00e13ed7", "name": "work", "sock": os.path.join(kit.RUN, "s.sock"), "pid": 1, "last_seen": kit.CLOCK_TIME}
    for value in ODD:
        for name in kit.REGISTRY:
            kit.golden.clear_dir(kit.RUN)
            ext = Recorder(every_action(value), profile_list=[work], clock=fakes.FakeClock())
            with kit.stderr_text() as err:
                content, _ = kit.run(name, args_for(name), ext)
            calls += len(ext.calls)
            texts = [c for c in content if isinstance(c, str)]
            if ext.problems:
                bad.append(f"{name} on {str(value)[:40]}: payload refused: {ext.problems[0]}")
            if any(BOUNDARY.match(t) for t in texts) or "Traceback" in err.getvalue():
                bad.append(f"{name} on {str(value)[:40]}: raised: {texts[:1]} {err.getvalue()[-300:]}")
            if MARK in err.getvalue() or MARK.lower() in err.getvalue():
                bad.append(f"{name}: page text on stderr: {err.getvalue()[-300:]}")
    assert not bad, "\n".join(bad[:30])
    assert calls > len(kit.REGISTRY), calls
    print(f"PASS [CT4] [PV3] {len(kit.REGISTRY)} tools x {len(ODD)} odd answers ({calls} calls): every payload in contract, no exception, "
          "no page text on stderr")


def check_action_schema_props() -> None:
    """[R6-ST-E3] every browser_action schema property that goes into the payload is a key of the contract's action payload; a stray one is named."""
    props = list(kit.input_schema("browser_action")["properties"])
    assert actions.stray_props(props) == [], actions.stray_props(props)
    # A property added to the schema but not to contract/actions.json would be sent as is and refused by the extension
    assert actions.stray_props([*props, "deltaZ"]) == ["deltaZ"]
    print(f"PASS [R6-ST-E3] browser_action's {len(props)} schema properties: each is the tool's own or an action payload key")


def check_action_schema_from_contract() -> None:
    """[R7-S-2] browser_action's enum is the contract's sub-actions in its order, and every action payload key has a schema property that sends it."""
    schema = kit.input_schema("browser_action")
    assert schema["properties"]["action"]["enum"] == list(SUB_ACTIONS), (schema["properties"]["action"]["enum"], list(SUB_ACTIONS))
    props = list(schema["properties"])
    assert actions.unsent_keys(props) == [], actions.unsent_keys(props)
    # A payload key added to contract/actions.json without a schema property: agents could never send it
    assert actions.unsent_keys([p for p in props if p != "deltaX"]) == ["deltaX"]
    # Only what is sent counts: the tool's own arguments never go in as is (a contract key named screenshot or profile
    # would be unsent), and the keys the handler sets itself go in whatever the schema says (tabId, allowFocus, observe)
    sent = actions.sent_keys(props)
    assert not {"screenshot", "profile", "tab_id", "allow_focus", "timeout_ms"} & sent, sent
    assert {"tabId", "allowFocus", "timeoutMs", "waitUntil", "expectText"} <= actions.sent_keys(["action"]), actions.sent_keys(["action"])
    print(f"PASS [R7-S-2] browser_action's enum is contract/sub_actions.json's {len(SUB_ACTIONS)} names in order; each action payload key is "
          "a property passed through or a key the handler sets (never the tool's own arguments)")


def check_action_schema_guard() -> None:
    """[R7-XR-N2] the import-time guard (check_schema) refuses a schema missing a property for a payload key, or one with a property the payload lacks."""
    props = list(kit.input_schema("browser_action")["properties"])
    actions.check_schema(props)
    for bad, says in (([p for p in props if p != "deltaX"], "can't send: ['deltaX']"), ([*props, "deltaZ"], "payload doesn't: ['deltaZ']")):
        try:
            actions.check_schema(bad)
        except RuntimeError as e:
            assert says in str(e), (says, e)
        else:
            raise AssertionError(f"check_schema let through {says}")
    print("PASS [R7-XR-N2] browser_action's import-time guard passes its own schema, refuses an unsent payload key and a stray property")


def main() -> None:
    """Run every check."""
    kit.checks(check_ask_takes_action_names, check_named_actions_in_contract, check_fake_refuses_undeclared, check_odd_answers_sweep,
               check_action_schema_props, check_action_schema_from_contract, check_action_schema_guard)


if __name__ == "__main__":
    main()
