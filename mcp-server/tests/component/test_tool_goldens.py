"""The 661 tool goldens recorded on BASE (architecture.md §4.2a) replayed through the new pipeline: run_tool on FakeExtension, FakeClock, a fake gh. Run: cd mcp-server && uv run python3 tests/component/test_tool_goldens.py"""

# Each case: the BASE call's args through browser_manage.tools.pipeline.run_tool, the port-level replies BASE was served
# scripted on FakeExtension (it checks every payload against the contract: CT4), the case's clock, files and gh answers.
# Compared as golden.compare does: content byte for byte (texts, image hashes), is_error, the call log (action, payload,
# effective wait: TR3 through the tools' own extra_s), files written, which profile each call went to, every gh argv.
# Every scripted reply must be served (FakeExtension.unused() empty). The one translation: BASE built the Sheets snippets
# as strings, the rewrite calls page-src/server/sheets.js functions through js_call (D7), so a BASE snippet in an expected
# runScript call is rewritten to the js_call(...) of the function and arguments it stands for before comparing. A case may
# differ only when tests/golden/CHANGES.md names it, and then only as its new form (NEW_FORM) says.
import base64
import copy
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from collections.abc import Callable, Mapping
from typing import Any

import kit

import fakes  # noqa: E402  (kit put tests/ on sys.path)
import golden  # noqa: E402

from browser_manage.core.profiles import key, match  # noqa: E402
from browser_manage.gen.page_fns import js_call  # noqa: E402

CHANGES = os.path.join(kit.TESTS, "golden", "CHANGES.md")
# A case whose state outlives one call in BASE's module globals (PR state cache, recordings) runs in a child process of its
# own, so the replay doesn't depend on where the rewrite keeps that state
STATEFUL_TOOLS = {"browser_record"}

# BASE's Sheets snippets (tools/sheets.py at v3.5.0), as the goldens recorded them
SHEETS_FILTER = "const t = document.querySelector('#t-autofilter-toggle'); return !!t && t.getAttribute('aria-pressed') === 'true'"
SHEETS_NAME_BOX = "return document.querySelector('#t-name-box').value"
SHEETS_DIALOG = """const d = [...document.querySelectorAll('.modal-dialog')].find(x => x.offsetParent);
if (!d) return null;
const text = d.innerText.replace(/\\s+/g, ' ').trim().slice(0, 300);
const warning = /shouldn.t be changed accidentally|edit anyway/i.test(text);
const accept = %s && warning;
const btn = n => d.querySelector('button[name=' + n + ']');
const b = (accept && btn('ok')) || btn('cancel') || btn('ok') || d.querySelector('.modal-dialog-title-close');
if (b) for (const t of ['mousedown', 'mouseup', 'click']) b.dispatchEvent(new MouseEvent(t, { bubbles: true, view: window }));
return { text, warning, accepted: !!accept };"""
SHEETS_PASTE = """const ed = document.querySelector('#waffle-rich-text-editor');
ed.focus();
document.execCommand('selectAll');
const dt = new DataTransfer();
dt.setData('text/plain', %s);
ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
return ed.innerText;"""
SHEETS_READ = re.compile(r"const out = \{\}; for \(const ref of (\[.*\])\) \{ const r = await fetch\('/spreadsheets/d/([A-Za-z0-9_-]+)/gviz/tq\?"
                         r"tqx=out:csv&headers=0(?:&gid=([0-9]+))?&range=' \+ encodeURIComponent\(ref\) \+ '&t=' \+ Date\.now\(\), "
                         r"\{cache: 'no-store'\}\); out\[ref\] = await r\.text\(\); \} return out;", re.S)


def sheets_call(code: str) -> str | None:
    """The js_call(...) expression a BASE Sheets snippet became (D7), or None when code is no such snippet."""
    if code == SHEETS_FILTER:
        return js_call("sheetsFilterOn")
    if code == SHEETS_NAME_BOX:
        return js_call("sheetsNameBox")
    for flag in ("true", "false"):
        if code == SHEETS_DIALOG % flag:
            return js_call("sheetsDialog", flag == "true")
    head, tail = SHEETS_PASTE.split("%s")
    if code.startswith(head) and code.endswith(tail):
        return js_call("sheetsPaste", json.loads(code[len(head):-len(tail)]))
    if (m := SHEETS_READ.fullmatch(code)):
        return js_call("sheetsReadCells", m[2], m[3], json.loads(m[1]))
    return None


def translate(calls: list[Any]) -> list[Any]:
    """Expected calls with every BASE Sheets snippet in a runScript code written as its js_call form."""
    out = []
    for action, payload, wait in calls:
        if action == "runScript" and isinstance(payload.get("code"), str) and (new := sheets_call(payload["code"])) is not None:
            payload = {**payload, "code": new}
        out.append([action, payload, wait])
    return out


def changed_cases() -> set[str]:
    """Tool golden case names tests/golden/CHANGES.md lists as approved changes (a row naming golden/tools/<tool>.json and "case")."""
    names: set[str] = set()
    with open(CHANGES, encoding="utf-8") as f:
        for line in f:
            cells = line.split("|")
            if len(cells) > 2 and "golden/tools/" in cells[1]:
                names.update(re.findall(r'"([^"]+)"', cells[1]))
    return names


# The approved new form of each tool golden case CHANGES.md names: case name -> a check of its replay (the case, what came
# back) answering how the replay differs from that form ([] when it has it). A named case is held to its form, never let
# differ in any way; a named case without one, or a form CHANGES.md doesn't name, fails the replay (the extension side
# does the same: dispatch-goldens.test.mjs NEW_FORM)
Form = Callable[[dict[str, Any], dict[str, Any]], list[str]]
# The file test_download.py's folder cases name (the server's Content-Disposition)
FOLDER_FILE = "stmt-2026-11.pdf"


def as_after(files: dict[str, Any]) -> dict[str, Any]:
    """A case's files as given before its call, in the form a replay reports them after it (bytes as their sha256)."""
    out = copy.deepcopy(files)
    for snap in out.values():
        for entry in snap.get("entries", {}).values():
            if "b64" in entry:
                entry["sha256"] = hashlib.sha256(base64.b64decode(entry.pop("b64"))).hexdigest()
    return out


def folder_never_replaces(case: dict[str, Any], got: dict[str, Any]) -> list[str]:
    """R7 P-1: a download into a folder over an existing file is refused, naming the full-path remedy; the file stays."""
    path = f"{case['args']['out_path']}/{FOLDER_FILE}"
    text = (f"Error: {path} already exists; a download into a folder never replaces a file: pass out_path={path} and "
            "overwrite=true to replace it")
    want = {**case["expect"], "content": [text], "is_error": True, "files": as_after(case["files"])}
    return diffs_of({**case, "expect": want}, got)


def one_more_listed(case: dict[str, Any], got: dict[str, Any]) -> list[str]:
    """PR #72: browser_route_urls is listed, so the unknown-tool text counts 25 tools, not 24; nothing else differs."""
    content = [c.replace("--tools lists all 24)", "--tools lists all 25)") if isinstance(c, str) else c for c in case["expect"]["content"]]
    return diffs_of({**case, "expect": {**case["expect"], "content": content}}, got)


# Tools BASE doesn't have, so no golden can be recorded: their answers are pinned by their component tests
SINCE_BASE = {"browser_route_urls"}
UNKNOWN_TOOL_CASES = ("test_p2_tools.py#1", "explicit:unknown-tool-synonym", "test_args.py#15", "explicit:unknown-tool")
NEW_FORM: dict[str, Form] = {**dict.fromkeys(UNKNOWN_TOOL_CASES, one_more_listed), "test_download.py#2": folder_never_replaces, "test_download.py#3": folder_never_replaces}


def form_problems(allowed: set[str], names: set[str], forms: Mapping[str, Form] = NEW_FORM) -> list[str]:
    """What doesn't match between the cases CHANGES.md names, the cases recorded and the new forms written here."""
    out = [f'CHANGES.md allows "{n}", and NEW_FORM has no form for it: add one' for n in sorted(allowed - set(forms))]
    out += [f'NEW_FORM has "{n}", which CHANGES.md doesn\'t list' for n in sorted(set(forms) - allowed)]
    out += [f'CHANGES.md names tool golden "{n}", which doesn\'t exist' for n in sorted(allowed - names)]
    return out


def case_verdict(case: dict[str, Any], got: dict[str, Any], allowed: set[str], forms: Mapping[str, Form] = NEW_FORM) -> tuple[str, list[str]]:
    """("identical" | "approved" | "differs", the differences): a case CHANGES.md names must have its new form, the rest BASE's."""
    if case["name"] in allowed:
        form = forms.get(case["name"])
        diffs = form(case, got) if form else ["CHANGES.md names it, and NEW_FORM has no form for it"]
        return ("differs", diffs) if diffs else ("approved", [])
    diffs = diffs_of(case, got)
    return ("differs", diffs) if diffs else ("identical", [])


class Recorder(fakes.FakeExtension):
    """FakeExtension noting every contract violation and unscripted action (the pipeline may turn the raise into content)."""

    def __post_init__(self) -> None:
        """As FakeExtension, plus the problem list."""
        super().__post_init__()
        self.problems: list[str] = []

    def call(self, action: str, payload: dict[str, Any], *, profile: str | None, extra_s: float = 0) -> Any:
        """FakeExtension.call, its PayloadError or LookupError noted before it propagates."""
        try:
            return super().call(action, payload, profile=profile, extra_s=extra_s)
        except (fakes.PayloadError, LookupError) as e:
            self.problems.append(f"{type(e).__name__}: {e}"[:300])
            raise


def paths(value: Any) -> list[str]:
    """Absolute path strings anywhere in value."""
    if isinstance(value, str):
        return [value] if value.startswith("/") and "\n" not in value and len(value) < 1024 else []
    if isinstance(value, list):
        return [p for v in value for p in paths(v)]
    if isinstance(value, dict):
        return [p for v in value.values() for p in paths(v)]
    return []


def run_case(case: dict[str, Any], tmp: str) -> dict[str, Any]:
    """One case through run_tool: content, is_error, calls, profiles_called, gh_calls, files, problems (normalized)."""
    golden.clear_dir(kit.RUN)
    golden.clear_dir(tmp)
    dirs = golden.dirs_map(kit.RUN, tmp)
    clock = fakes.FakeClock(**case.get("clock", {}))
    golden.materialize(case.get("files", {}), dirs)
    kit.gh_states(case.get("gh", {}))
    ext = Recorder(golden.substitute(case["replies"], dirs), profile_list=golden.substitute(case.get("profiles", []), dirs), clock=clock)
    args = golden.substitute(case["args"], dirs)
    watched = sorted({p for p in paths(args) if p.startswith(tmp)} | {golden.substitute(p, dirs) for p in case.get("files", {})})
    with kit.stderr_text() as err:
        out = kit.run_tool(case["tool"], copy.deepcopy(args), kit.make_ctx(ext, clock))
    result = {"content": golden.content_json(out), "is_error": isinstance(out, kit.Failed),
              "calls": [list(c) for c in ext.call_log], "profiles_called": [c.profile for c in ext.calls], "gh_calls": kit.gh_calls(),
              "files": {p: golden.snapshot(p, dirs, hashed=True) for p in watched if p.startswith(tmp)},
              "problems": ext.problems + [f"unused replies {ext.unused()}"] * bool(ext.unused()), "stderr": err.getvalue()[-2000:]}
    normalized: dict[str, Any] = golden.normalize(result, dirs)
    return normalized


def diffs_of(case: dict[str, Any], got: dict[str, Any]) -> list[str]:
    """Every difference between the case's expect and a replay; [] when identical."""
    expect = {**case["expect"], "calls": translate(case["expect"]["calls"]), "gh_calls": case["expect"].get("gh_calls", [])}
    if "profiles_called" in expect:
        # The pipeline gives the port a call's profile as its key (NM2); BASE gave it as the caller wrote it
        expect["profiles_called"] = [key(m[0]) if p and len(m := match(p, case.get("profiles", []))) == 1 else p
                                     for p in expect["profiles_called"]]
    keys = ("content", "is_error", "calls", "files", "gh_calls") + (("profiles_called",) if "profiles_called" in expect else ())
    out = golden.compare(expect, got, keys)
    if got.get("problems"):
        out.append(f"FakeExtension: {got['problems']}")
    if out and got.get("stderr"):
        out.append(f"stderr: {got['stderr'][-600:]}")
    return out


def child(index: int) -> None:
    """--case N: replay case N alone in this fresh process and print its result as the last line."""
    tmp = tempfile.mkdtemp(prefix="g")
    print(json.dumps(run_case(golden.load_cases()[index], tmp)))


def stateful(case: dict[str, Any]) -> bool:
    """Whether a case needs a process of its own (PR states or a recording: BASE kept them in module globals)."""
    text = json.dumps(case["args"])
    return bool(case.get("gh")) or case["tool"] in STATEFUL_TOOLS or any(f'"{t}"' in text for t in STATEFUL_TOOLS)


def in_child(index: int) -> dict[str, Any]:
    """Case `index` replayed by a child process of this script."""
    p = subprocess.run([sys.executable, "-B", os.path.abspath(__file__), "--case", str(index)], capture_output=True, text=True,
                       timeout=300, check=False)
    lines = p.stdout.strip().splitlines()
    if p.returncode or not lines:
        return {"problems": [f"child exited {p.returncode}: {p.stderr[-1500:]}"]}
    got: dict[str, Any] = json.loads(lines[-1])
    return got


def check_every_tool_has_goldens() -> None:
    """[golden] every registered tool (listed and hidden) has recorded goldens: none can change unseen."""
    recorded = {c["tool"] for c in golden.load_cases()}
    missing = sorted(set(kit.REGISTRY) - recorded - SINCE_BASE)
    assert not missing, f"tools without a golden: {missing}"
    print(f"PASS [golden] all {len(recorded)} recorded tools have goldens, {sorted(SINCE_BASE)} came later")


def check_sheets_translation() -> None:
    """[golden] D7: every BASE Sheets snippet in the goldens maps to a page-src function (none is left as a string)."""
    seen, unmapped = 0, []
    for case in golden.load_cases():
        for action, payload, _ in case["expect"]["calls"]:
            if action == "runScript" and (case["tool"] == "browser_sheets_write" or "browser_sheets_write" in json.dumps(case["args"])):
                seen += 1
                if sheets_call(payload["code"]) is None:
                    unmapped.append((case["name"], payload["code"][:80]))
    assert seen and not unmapped, (seen, unmapped[:5])
    print(f"PASS [golden] all {seen} Sheets runScript snippets in the goldens map to page-src/server/sheets.js functions (D7)")


def check_replay() -> None:
    """[PL2] [TR3] every tool golden replays identically through run_tool (content, isError, calls and waits, files, gh, profiles)."""
    cases = golden.load_cases()
    tmp = tempfile.mkdtemp(prefix="g")
    home = os.path.realpath(os.path.expanduser("~"))
    under_home = bool(golden.home_form(os.path.realpath(tmp), home))
    allowed = changed_cases()
    bad, skipped, approved, isolated = form_problems(allowed, {c["name"] for c in cases}), [], [], 0
    for i, case in enumerate(cases):
        if golden.needs_home_tmp(case) and not under_home:
            skipped.append(case["name"])
            continue
        if stateful(case):
            isolated += 1
            got = in_child(i)
        else:
            got = run_case(case, tmp)
        verdict, diffs = case_verdict(case, got, allowed)
        if verdict == "approved":
            approved.append(case["name"])
        elif diffs:
            bad.append(f"DIFF {case['tool']} {case['name']} ({case['source']}):\n  " + "\n  ".join(diffs))
    for line in bad[:40]:
        print(line)
    if skipped:
        print(f"skipped (scratch dir not under HOME): {', '.join(skipped)}")
    if approved:
        print(f"have the new form tests/golden/CHANGES.md approves: {', '.join(approved)}")
    ran = len(cases) - len(skipped)
    assert not bad, f"{len(bad)} of {ran} tool goldens differ"
    print(f"PASS [PL2] [TR3] {ran - len(approved)} of {ran} tool goldens replay identically through run_tool ({isolated} in a process of their own)")


def check_new_forms() -> None:
    """[R7-T-5] a case CHANGES.md names replays as its written new form, not in any way; a form or a name without its pair fails."""
    case = golden.load_cases()[0]
    new = {**case["expect"], "content": [{"type": "text", "text": "the approved new text"}]}
    forms: dict[str, Form] = {case["name"]: lambda c, got: [] if got["content"] == new["content"] else [f"content {got['content']}"]}
    named = {case["name"]}
    assert case_verdict(case, new, named, forms) == ("approved", [])
    other = {**new, "content": [{"type": "text", "text": "some other text"}]}
    assert case_verdict(case, other, named, forms)[0] == "differs", "a named case differing in another way passed"
    assert case_verdict(case, new, named, {})[0] == "differs", "a named case without a new form passed"
    assert case_verdict(case, new, set(), forms)[0] == "differs", "an unnamed case passed with a difference"
    assert len(form_problems(named, {case["name"]}, {})) == 1 and len(form_problems(set(), {case["name"]}, forms)) == 1
    assert len(form_problems({"no such case"}, {case["name"]}, {"no such case": forms[case["name"]]})) == 1
    assert not form_problems(changed_cases(), {c["name"] for c in golden.load_cases()})
    print("PASS [R7-T-5] a CHANGES.md-named tool golden replays as its written new form only; a form or a name without its pair fails")


def main() -> None:
    """Run every check (or one case for a parent: --case N)."""
    if "--case" in sys.argv:
        child(int(sys.argv[sys.argv.index("--case") + 1]))
        return
    kit.checks(check_every_tool_has_goldens, check_sheets_translation, check_new_forms, check_replay)


if __name__ == "__main__":
    main()
