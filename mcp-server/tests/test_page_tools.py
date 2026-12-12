"""Run: uv run python3 tests/test_page_tools.py — P1 page tools: schemas, validation, payloads (no live host)."""

import asyncio
import json
import os
import pwd
import resource
import subprocess
import sys
import tempfile

# Must be set before ipc/tools import: default screenshot and recording files land here, never in the live dir
os.environ["TAB_MANAGER_DIR"] = tempfile.mkdtemp(prefix="tm-tools-")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import ipc  # noqa: E402
import server  # noqa: E402,F401  (registers every tool)
import tools.page as page  # noqa: E402
from tools import REGISTRY, Failed, dispatch, ext_error, ext_result, fail, path_policy_error, tab_id_error, write_out  # noqa: E402
from tools.sheets import _landed, _first_cell  # noqa: E402

sent = []


def fake_send(action, payload, timeout=10, profile=None):
    """Record the call and answer like the extension would."""
    sent.append((action, payload, timeout))
    return {
        "readPage": {"url": "https://x.test/", "title": "X", "scroll": {"y": 0, "height": 900, "viewport": 900}, "nodes": 2,
                     "chars": 40, "truncated": False, "tree": 'button "Go" [ref=1]\nlink "Home" [ref=2] href="/"'},
        "findInPage": {"url": "https://x.test/", "matches": 1, "lines": ['button "Go" [ref=1]']},
        "getPageText": {"url": "https://x.test/", "title": "X", "source": "main", "chars": 5, "offset": 0, "returned": 5, "more": 0, "text": "hello"},
        "waitFor": {"ok": True, "matched": "selector #a", "elapsedMs": 12},
        "uploadFiles": {"ok": True, "uploaded": 1, "mode": "debugger"},
    }[action]


# The one transport every tool calls through (tools.results.ext_send looks it up in ipc at call time); the real one is put
# back for the profile and socket tests below
REAL_SEND = ipc.send_extension_command
ipc.send_extension_command = fake_send


def run(name, args):
    """Run one tool; its text parts joined by newlines."""
    return "\n".join(c.text for c in asyncio.run(dispatch(name, args)))


def read(path):
    """File bytes."""
    with open(path, "rb") as f:
        return f.read()


# Schemas
for name, required in {"browser_read_page": ["tab_id"], "browser_find": ["tab_id", "query"], "browser_get_page_text": ["tab_id"],
                       "browser_wait_for": ["tab_id"], "browser_upload": ["tab_id", "paths"]}.items():
    s = REGISTRY[name].tool.input_schema
    assert s["required"] == required, (name, s["required"])
    assert "profile" in s["properties"], name
assert "ref" in REGISTRY["browser_action"].tool.input_schema["properties"]
for name in ("browser_read_page", "browser_wait_for", "browser_upload"):
    assert "ref" in REGISTRY[name].tool.input_schema["properties"], name
print("PASS schemas")

# read_page / find / text formatting and payloads
out = run("browser_read_page", {"tab_id": 5, "filter": "all", "ref": "ref_3", "profile": "p"})
assert 'button "Go" [ref=1]' in out and "url: https://x.test/" in out, out
assert sent[-1][:2] == ("readPage", {"tabId": 5, "filter": "all", "maxChars": 30000, "ref": "ref_3"}), sent[-1]
assert 'button "Go"' in run("browser_find", {"tab_id": 5, "query": "go"})
assert "hello" in run("browser_get_page_text", {"tab_id": 5})
assert run("browser_read_page", {"tab_id": 5.5}).startswith("Error: tab_id")
assert "hello" in run("browser_get_page_text", {"tab_id": "5"}) and sent[-1][1]["tabId"] == 5  # a numeric string is an id
assert run("browser_find", {"tab_id": 5}).startswith("Error: query")
print("PASS read_page/find/page_text")

# get_page_text: header with the part shown, the text, and where the rest starts; scope and paging go to the extension
answer = {"url": "https://bank.test/statements", "title": "Statements", "source": "div#results (selector)", "chars": 23412,
          "offset": 0, "returned": 8000, "more": 15412, "text": "t" * 8000}
ipc.send_extension_command = lambda a, p, timeout=10, profile=None: (sent.append((a, p, timeout)), answer)[1]
out = run("browser_get_page_text", {"tab_id": 5, "selector": "#results"})
assert out == ("url: https://bank.test/statements\ntitle: Statements\nsource: <div#results> (selector) · chars 0-8000 of 23412\n\n"
               + "t" * 8000 + "\n\n[15412 more chars: offset=8000]"), out[:200] + out[-80:]
assert sent[-1][1] == {"tabId": 5, "selector": "#results", "ref": None, "offset": 0, "maxChars": 8000, "timeoutMs": 15000}, sent[-1][1]
assert sent[-1][2] == 25, sent[-1][2]  # DEFAULT_TIMEOUT_S + timeout_ms
answer.update(source="main (textContent)", offset=16000, returned=7412, more=0, text="end")
out = run("browser_get_page_text", {"tab_id": 5, "offset": 16000, "max_chars": 50, "timeout_ms": 999999})
assert out.splitlines()[2] == "source: <main> (textContent) · chars 16000-23412 of 23412" and out.endswith("\n\nend"), out
assert sent[-1][1]["maxChars"] == 100 and sent[-1][1]["timeoutMs"] == 60000 and sent[-1][1]["offset"] == 16000, sent[-1][1]
answer.update(source="article", offset=30000, returned=0, text="")
out = run("browser_get_page_text", {"tab_id": 5, "offset": 30000})
assert out.endswith("\n\n[offset 30000 is past the end: 23412 chars]") and "source: <article> · chars 30000-30000" in out, out
answer.clear()
answer.update(error="selector not found: #nope (the page has 23412 chars without a selector)")
assert run("browser_get_page_text", {"tab_id": 5, "selector": "#nope"}).startswith("Error: selector not found: #nope")
assert run("browser_get_page_text", {"tab_id": 5, "selector": "#a", "ref": 3}).startswith("Error: give selector or ref")
ipc.send_extension_command = fake_send
print("PASS get_page_text: header + part + offset of the rest, textContent source, clamps, past-end note, errors")

# wait_for: needs a condition; IPC timeout outlives each slice
assert run("browser_wait_for", {"tab_id": 5}).startswith("Error: give at least one")
out = run("browser_wait_for", {"tab_id": 5, "selector": "#a", "timeout_ms": 90000})
action, payload, timeout = sent[-1]
assert payload["timeoutMs"] == 50000 and payload["paint"] is True and timeout > 50, (payload, timeout)
assert json.loads(out)["ok"]
run("browser_wait_for", {"tab_id": 5, "text": "x", "paint": False})
assert sent[-1][1]["paint"] is False and sent[-1][1]["timeoutMs"] == 10000, sent[-1][1]

# A long wait: slices of at most 50s that together cover the whole budget, then one timeout error over the total
slices = []


def slow_page(action, payload, timeout=10, profile=None):
    """waitFor that never matches: each slice times out like the extension does."""
    slices.append((payload["timeoutMs"], timeout))
    return {"error": f"timed out after {payload['timeoutMs']}ms waiting for text \"Done\"", "last": {"text": False}, "elapsedMs": payload["timeoutMs"]}


ipc.send_extension_command = slow_page
out = asyncio.run(dispatch("browser_wait_for", {"tab_id": 5, "text": "Done", "timeout_ms": 120000}))
assert [s for s, _ in slices] == [50000, 50000, 20000] and all(t <= 60 for _, t in slices), slices
assert isinstance(out, Failed) and out[0].text == 'Error: timed out after 120000ms waiting for text "Done"', out[0].text
assert json.loads(out[1].text) == {"last": {"text": False}, "elapsedMs": 120000}, out[1].text
slices.clear()
asyncio.run(dispatch("browser_wait_for", {"tab_id": 5, "text": "Done", "timeout_ms": 10 ** 7}))
assert sum(s for s, _ in slices) == page.WAIT_TOTAL_MAX_MS == 600000 and len(slices) == 12, slices
# Matched in the second slice: elapsedMs counts the first one too
answers = iter([{"error": "timed out after 50000ms waiting for x", "last": {}, "elapsedMs": 50000}, {"ok": True, "matched": "x", "elapsedMs": 700}])
ipc.send_extension_command = lambda a, p, timeout=10, profile=None: next(answers)
assert json.loads(run("browser_wait_for", {"tab_id": 5, "text": "x", "timeout_ms": 200000})) == {"ok": True, "matched": "x", "elapsedMs": 50700}
# Any other error ends the wait at once
answers = iter([{"error": "No tab with id: 5"}])
assert run("browser_wait_for", {"tab_id": 5, "text": "x", "timeout_ms": 200000}) == "Error: No tab with id: 5"
ipc.send_extension_command = fake_send
print("PASS wait_for: paint flag, 50s slices covering up to 600s, one timeout error over the total, elapsed across slices")

# Tab handles: a name in tab_id / tab_ids is resolved once per call via resolveTab, then the handler sees an int

resolved = []


def resolve_send(action, payload, timeout=10, profile=None):
    """The extension's resolveTab: one bound handle, one whose tab is gone."""
    resolved.append((action, payload, profile))
    return {"stmt": {"tabId": 812, "how": "bound"},
            "gone": {"error": "tab handle 'gone' has no open tab (last at https://x.test/). Reopen it: browser_tab name=gone", "handle": "gone"}
            }.get(payload["name"], {"error": f"no tab handle '{payload['name']}' in profile p. Handles: stmt. Create it: browser_tab name={payload['name']} url=<URL>"})


# resolveTab answered by resolve_send, every other action by other[0]
other = [fake_send]
ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: \
    (resolve_send if action == "resolveTab" else other[0])(action, payload, timeout, profile)
run("browser_read_page", {"tab_id": "stmt", "profile": "p"})
assert resolved == [("resolveTab", {"name": "stmt"}, "p")] and sent[-1][1]["tabId"] == 812, (resolved, sent[-1])
closed = []
other[0] = lambda a, p, timeout=10, profile=None: (closed.append(p), {"closed": 3})[1]
resolved.clear()
assert run("browser_close_by_ids", {"tab_ids": ["stmt", "STMT ", 5, "7"], "profile": "p"}) == "Closed 3 tabs"
assert closed[-1] == {"tabIds": [812, 812, 5, 7]} and len(resolved) == 1, (closed, resolved)  # one lookup per name
other[0] = fake_send
resolved.clear()
run("browser_find", {"tab_id": " 5 ", "query": "go", "profile": "p"})
assert not resolved and sent[-1][1]["tabId"] == 5, (resolved, sent[-1])  # a numeric string needs no lookup
out = asyncio.run(dispatch("browser_read_page", {"tab_id": "gone", "profile": "p"}))
assert isinstance(out, Failed) and out[0].text.startswith("Error: tab handle 'gone' has no open tab") and json.loads(out[1].text) == {"handle": "gone"}, out
out = asyncio.run(dispatch("browser_get_page_text", {"tab_id": "nope", "profile": "p"}))
assert isinstance(out, Failed) and out[0].text.startswith("Error: no tab handle 'nope' in profile p. Handles: stmt."), out
resolved.clear()
out = asyncio.run(dispatch("browser_read_page", {"tab_id": "my tab", "profile": "p"}))
assert isinstance(out, Failed) and "is neither a tab id nor a handle name" in out[0].text and not resolved, out
for s_ in REGISTRY.values():
    props = s_.tool.input_schema["properties"]
    if "tab_id" in props and s_.tool.name != "browser_tab":
        assert props["tab_id"]["type"] == ["integer", "string"], s_.tool.name

# browser_tab: find-or-open payload, list, forget; names checked before any IPC
handles = []
other[0] = lambda a, p, timeout=10, profile=None: (handles.append((a, p, timeout)), {"tab_id": 812, "name": p["name"], "how": "opened"})[1]
out = json.loads(run("browser_tab", {"name": "Stmt", "url": "https://bank.test/statements?x=1", "group": "agent", "profile": "p"}))
assert out["tab_id"] == 812 and handles[-1][0] == "tabHandle", handles[-1]
assert handles[-1][1] == {"op": "get", "name": "stmt", "url": "https://bank.test/statements?x=1", "match": None, "group": "agent", "color": "blue",
                          "tabId": None, "open": True, "waitUntil": "load", "timeoutMs": 15000}, handles[-1][1]
assert handles[-1][2] == ipc.DEFAULT_TIMEOUT_S + 15, handles[-1][2]
run("browser_tab", {"name": "mail", "tab_id": 9, "open": False, "wait_until": "none", "profile": "p"})
assert {k: handles[-1][1][k] for k in ("tabId", "open", "waitUntil")} == {"tabId": 9, "open": False, "waitUntil": "none"}, handles[-1][1]
run("browser_tab", {"list": True, "profile": "p"})
assert handles[-1][1]["op"] == "list" and handles[-1][1]["name"] is None, handles[-1][1]
run("browser_tab", {"name": "mail", "forget": True, "profile": "p"})
assert handles[-1][1]["op"] == "forget" and handles[-1][1]["name"] == "mail", handles[-1][1]
n = len(handles)
assert run("browser_tab", {"name": "1stmt", "profile": "p"}).startswith("Error: bad handle name '1stmt'")
assert run("browser_tab", {"name": "x" * 41, "profile": "p"}).startswith("Error: bad handle name")
assert run("browser_tab", {"profile": "p"}).startswith("Error: name is required")
assert len(handles) == n
other[0] = lambda a, p, timeout=10, profile=None: {"error": "nothing matches stmt and open=false", "matches": 0}
out = asyncio.run(dispatch("browser_tab", {"name": "stmt", "open": False, "profile": "p"}))
assert isinstance(out, Failed) and out[0].text == "Error: nothing matches stmt and open=false", out
ipc.send_extension_command = fake_send
print("PASS tab handles: a name resolves once per call (handler sees an int), numeric strings need no lookup, unresolved/bad names are errors; browser_tab payloads")

# upload: absolute existing files only; base64 for the fallback only under 700KB total
with tempfile.TemporaryDirectory() as d:
    small = os.path.join(d, "s.txt")
    big = os.path.join(d, "b.bin")
    with open(small, "w") as f:
        f.write("hi")
    with open(big, "wb") as f:
        f.write(b"\0" * (page.UPLOAD_FALLBACK_MAX + 1))
    assert run("browser_upload", {"tab_id": 5, "paths": ["rel.txt"], "ref": 1}).startswith("Error: path must be absolute")
    assert run("browser_upload", {"tab_id": 5, "paths": [os.path.join(d, "nope")], "ref": 1}).startswith("Error: not a file")
    assert run("browser_upload", {"tab_id": 5, "paths": [small]}).startswith("Error: give ref or selector")
    assert run("browser_upload", {"tab_id": 5, "paths": []}).startswith("Error: paths")
    run("browser_upload", {"tab_id": 5, "paths": [small], "ref": 7})
    p = sent[-1][1]
    assert p["paths"] == [small] and p["files"][0]["name"] == "s.txt" and p["files"][0]["type"] == "text/plain", p
    # Settle/expect/report like browser_action (no waitUntil: an upload is no navigation); the IPC wait covers the expect budget
    assert {k: p[k] for k in ("timeoutMs", "paint", "report", "expectGone")} == {"timeoutMs": 15000, "paint": True, "report": True, "expectGone": False}, p
    assert "waitUntil" not in p and sent[-1][2] == ipc.ACTION_TIMEOUT_S + 15, sent[-1][2]
    run("browser_upload", {"tab_id": 5, "paths": [small], "ref": 7, "expect_text": "uploaded", "timeout_ms": 30000, "report": False})
    p = sent[-1][1]
    assert p["expectText"] == "uploaded" and p["timeoutMs"] == 30000 and p["report"] is False and sent[-1][2] == ipc.ACTION_TIMEOUT_S + 30, (p, sent[-1][2])
    run("browser_upload", {"tab_id": 5, "paths": [small, big], "selector": "#f"})
    assert "files" not in sent[-1][1], "over the cap: no base64 payload"
    # The fallback payload at the cap, as ipc sends it, still fits the browser's 1MB message limit
    with open(big, "wb") as f:
        f.write(b"\0" * page.UPLOAD_FALLBACK_MAX)
    resolved, files = page._upload_files([big])
    line = json.dumps({"id": "0" * 32, "action": "uploadFiles", "payload": {"tabId": 5, "paths": resolved, "ref": 1, "selector": None, "files": files}})
    assert files and len(line) + 1 < ipc.MAX_REQUEST_BYTES - 50_000, len(line)
    home_rel = "~/" + os.path.relpath(small, os.path.expanduser("~")) if small.startswith(os.path.expanduser("~")) else None
    if home_rel:
        run("browser_upload", {"tab_id": 5, "paths": [home_rel], "ref": 1})
        assert sent[-1][1]["paths"] == [small]
    # A file this user can't read is refused by name, before anything is sent (it raised PermissionError), also past the cap
    n = len(sent)
    for path in (small, big):
        os.chmod(path, 0)
        try:
            out = asyncio.run(dispatch("browser_upload", {"tab_id": 5, "paths": [path], "ref": 1}))
        finally:
            os.chmod(path, 0o600)
        assert isinstance(out, Failed) and out[0].text == f"Error: can't read {path}: Permission denied" and len(sent) == n, out
print("PASS upload validation")

# Shared error helpers
assert ext_error({"error": "boom"}) == "Error: boom" and ext_error([1]) is None and ext_error({"ok": True}, dict) is None
assert ext_error("oops", dict) == "Error: unexpected result: oops"
assert ext_result({"error": "boom"})[0].text == "Error: boom" and ext_result([1])[0].text == "[\n  1\n]"
assert tab_id_error({"tab_id": 5}) is None and tab_id_error({"tab_id": "5"}) == "Error: tab_id (integer) is required"
# A failure is flagged (Failed: MCP isError) and keeps the error's other fields as a JSON line after the text
out = ext_result({"error": "tab is frozen", "frozen": True, "retryable": True})
assert isinstance(out, Failed) and [c.text for c in out] == ["Error: tab is frozen", '{"frozen": true, "retryable": true}'], out
assert isinstance(fail("Error: x"), Failed) and len(fail("Error: x", {"error": "x"})) == 1 and not isinstance(ext_result([1]), Failed)
print("PASS error helpers (Failed flag, extra error fields kept)")

assert _first_cell('"can\'t stop"') == "can't stop" and _first_cell("") == "" and _first_cell('"a,b"') == "a,b"
assert _first_cell('{"version":"0.6","status":"error"}') == "" and _first_cell("/*O_o*/ google.visualization.Query.setResponse({})") == ""
assert _landed("x", "x") and not _landed("x", "") and _landed("42", "42.0") and _landed("1,000", "1000")
assert _landed("=2*21", "42") and not _landed("=1/0", "#DIV/0!") and not _landed("=A1", "")
assert _landed("'=literal", "=literal") and not _landed("'=literal", "'=literal")
print("PASS sheets read-back checks")
# run_script out_path: the full result goes to a file (string as-is, other values as JSON, base64 decoded to bytes)
import base64  # noqa: E402
with tempfile.TemporaryDirectory() as d:
    answers = {"s": {"result": "a,b\n1,2", "type": "string"}, "o": {"result": {"k": [1, 2]}, "type": "object"},
               "b": {"result": "data:application/pdf;base64," + base64.b64encode(b"%PDF-1.7 x").decode(), "type": "string"}}
    for key, want in (("s", b"a,b\n1,2"), ("o", b'{"k": [1, 2]}'), ("b", b"%PDF-1.7 x")):
        ipc.send_extension_command = lambda a, p, timeout=10, profile=None, key=key: (sent.append((a, p, timeout)), answers[key])[1]
        out = os.path.join(d, key)
        r = json.loads(run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": out, "out_encoding": "base64" if key == "b" else "text"}))
        assert r["path"] == out and r["bytes"] == len(want) and read(out) == want, (key, r)
        assert sent[-1][1]["full"] is True and sent[-1][2] > 40, sent[-1]
    assert run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": "relative.txt"}).startswith("Error: out_path must be an absolute path")
    # A page's "data:" string with no comma is refused with the base64 error, nothing written (it raised IndexError)
    ipc.send_extension_command = lambda a, p, timeout=10, profile=None: {"result": "data:abc", "type": "string"}
    out = os.path.join(d, "nocomma")
    assert run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": out, "out_encoding": "base64"}) == \
        "Error: result is not valid base64: a data: URL without a comma" and not os.path.exists(out)
print("PASS run_script out_path")

# write_out (run_script/read_network/screenshot/record): new files 0600; never through a symlink, into a FIFO or a hard-linked file
with tempfile.TemporaryDirectory() as d:
    new = os.path.join(d, "new.bin")
    assert write_out(new, b"abc") is None and read(new) == b"abc" and os.stat(new).st_mode & 0o777 == 0o600
    # A relative path is refused by write_out itself (it would land in the server's working directory)
    rel = os.path.basename(new) + ".rel"
    assert write_out(rel, b"x") == f"Error: refusing to write {rel}: it is not an absolute path" and not os.path.exists(rel)
    os.chmod(new, 0o644)
    assert write_out(new, b"x") == f"Error: {new} already exists; pass overwrite=true to replace it" and read(new) == b"abc"
    # A replaced file ends up 0600 too: what a page sent is this user's only
    assert write_out(new, b"x", overwrite=True) is None and read(new) == b"x" and os.stat(new).st_mode & 0o777 == 0o600
    # An overwrite that fails part way (here past a file size limit, as on a full disk) leaves the old file whole, no temp file
    keep = os.path.join(d, "keep.txt")
    assert write_out(keep, b"old content") is None
    soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
    resource.setrlimit(resource.RLIMIT_FSIZE, (64, hard))
    try:
        err = write_out(keep, b"x" * 4096, overwrite=True)
    finally:
        resource.setrlimit(resource.RLIMIT_FSIZE, (soft, hard))
    assert (err or "").startswith(f"Error: could not write {keep}: ") and read(keep) == b"old content", (err, read(keep)[:20])
    assert sorted(os.listdir(d)) == ["keep.txt", "new.bin"], os.listdir(d)
    # Without the limit the same overwrite lands
    assert write_out(keep, b"new content", overwrite=True) is None and read(keep) == b"new content"
    os.remove(keep)
    # Page bytes never replace a program or script: a file with any execute bit is refused, untouched
    for mode in (0o755, 0o744, 0o601):
        os.chmod(new, mode)
        assert write_out(new, b"evil", overwrite=True) == f"Error: refusing to write {new}: it is executable", mode
        assert read(new) == b"x" and os.stat(new).st_mode & 0o777 == mode, mode
    os.chmod(new, 0o600)
    victim, link, hard, fifo = (os.path.join(d, n) for n in ("victim", "link", "hard", "fifo"))
    with open(victim, "wb") as f:
        f.write(b"keep")
    os.symlink(victim, link)
    os.link(victim, hard)
    os.mkfifo(fifo)
    assert write_out(link, b"evil", overwrite=True).startswith("Error: refusing to write") and read(victim) == b"keep"
    assert write_out(hard, b"evil", overwrite=True).startswith("Error: refusing to write") and read(victim) == b"keep"
    assert write_out(fifo, b"x", overwrite=True).startswith("Error:")  # and doesn't hang waiting for a reader
    assert write_out(os.path.join(d, "missing", "f"), b"x").startswith("Error: could not write")
    ipc.send_extension_command = lambda a, p, timeout=10, profile=None: {"result": "page data", "type": "string"}
    assert run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": link}).startswith(f"Error: {link} already exists; pass overwrite=true")
    assert run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": link, "overwrite": True}).startswith("Error: refusing to write")
    assert read(victim) == b"keep"
    # FAT/exFAT/SMB volumes report rwx for every file, also one this call just made: a new file is written; a refused
    # write never leaves a file it created behind (a hard link made between the check and the open, here)
    real_fstat, real_open = os.fstat, os.open
    os.fstat = lambda fd: os.stat_result((real_fstat(fd).st_mode | 0o111, *real_fstat(fd)[1:10]))
    try:
        fat = os.path.join(d, "fat.json")
        assert write_out(fat, b"{}") is None and read(fat) == b"{}", os.listdir(d)
        assert write_out(fat, b"evil", overwrite=True) == f"Error: refusing to write {fat}: it is executable" and read(fat) == b"{}"
    finally:
        os.fstat = real_fstat
    raced = os.path.join(d, "raced")
    os.open = lambda p, flags, mode=0o777: (fd := real_open(p, flags, mode), os.link(p, p + ".2"), fd)[2] if p == raced else real_open(p, flags, mode)
    try:
        assert write_out(raced, b"x") == f"Error: refusing to write {raced}: not a regular file, or it has other hard links"
    finally:
        os.open = real_open
    assert not os.path.exists(raced), os.listdir(d)
    # A file another process makes just before the open (overwrite=true) is replaced whole, and an executable one refused:
    # whether it existed comes from the open itself, so no old tail survives and its exec bit is checked
    appears = os.path.join(d, "appears.sh")
    for mode, want, kept in ((0o644, None, b"PAGE"), (0o755, f"Error: refusing to write {appears}: it is executable", b"#!/bin/sh\necho original long script\n")):
        def racing_open(p, flags, open_mode=0o777, mode=mode):
            if p == appears and not os.path.exists(p):
                with open(p, "wb") as f:
                    f.write(b"#!/bin/sh\necho original long script\n")
                os.chmod(p, mode)
            return real_open(p, flags, open_mode)
        os.open = racing_open
        try:
            assert write_out(appears, b"PAGE", overwrite=True) == want and read(appears) == kept, (mode, read(appears))
        finally:
            os.open = real_open
        os.remove(appears)
print("PASS write_out: 0600 (also a replaced file), no overwrite without overwrite=true, executable/symlink/hard link/FIFO refused, errors as text, "
      "new files on rwx volumes written, a refused new file not left behind, a file appearing before the open replaced whole")

# Path policy: hidden paths and ~/Library are never written or read; the server's own run-dir files are exempt
with tempfile.TemporaryDirectory() as d:
    hidden = os.path.join(d, ".secret")
    os.mkdir(hidden)
    os.mkdir(os.path.join(d, "sub"))
    key = os.path.join(hidden, "id_rsa")
    with open(key, "w") as f:
        f.write("KEY")
    escape = os.path.join(d, "innocent.txt")
    os.symlink(key, escape)  # a plain-looking name that leads into a hidden dir
    library = os.path.join(os.path.expanduser("~"), "Library", "tm-policy-test.txt")
    for p, why in ((key, "hidden"), (os.path.join(d, ".zshrc"), "hidden"), (escape, "hidden"), (library, "inside ~/Library"),
                   (os.path.join(d, "sub", "..", ".x"), "hidden")):
        assert why in (write_out(p, b"evil", overwrite=True) or ""), p
        out = run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": p, "overwrite": True})
        assert out.startswith(f"Error: refusing to write {p}: ") and why in out, (p, out)
        out = run("browser_upload", {"tab_id": 5, "paths": [p], "ref": 1})
        assert out.startswith(f"Error: refusing to read {p}: ") and why in out, (p, out)
    assert not os.path.exists(library) and read(key) == b"KEY"
    home_lib = "~/Library/Preferences/x.plist"
    assert "inside ~/Library" in run("browser_upload", {"tab_id": 5, "paths": [home_lib], "ref": 1})
    # The same ~/Library under another name (macOS firmlink of the data volume), and with HOME pointed elsewhere
    real_home = pwd.getpwuid(os.getuid()).pw_dir
    data_alias = "/System/Volumes/Data" + real_home
    if sys.platform == "darwin" and os.path.isdir(os.path.join(data_alias, "Library")):
        assert "inside ~/Library" in (path_policy_error(os.path.join(data_alias, "Library", "LaunchAgents", "x.plist")) or "")
    saved_home = os.environ["HOME"]
    try:
        os.environ["HOME"] = d
        assert "inside ~/Library" in (path_policy_error(os.path.join(real_home, "Library", "LaunchAgents", "x.plist")) or "")
    finally:
        os.environ["HOME"] = saved_home
    # Linux: XDG config/data/state dirs moved to non-hidden folders are guarded too (autostart, systemd user units),
    # also through a symlink; one pointed at the home itself is ignored rather than refusing everything
    cfg = os.path.join(d, "cfg")
    os.makedirs(os.path.join(cfg, "autostart"))
    os.symlink(cfg, os.path.join(d, "cfg-link"))
    saved_xdg = {k: os.environ.get(k) for k in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR")}
    try:
        os.environ["XDG_CONFIG_HOME"], os.environ["XDG_DATA_HOME"] = cfg, saved_home
        for p in (os.path.join(cfg, "autostart", "evil.desktop"), os.path.join(d, "cfg-link", "autostart", "evil.desktop")):
            assert "inside $XDG_CONFIG_HOME" in (path_policy_error(p) or ""), p
            assert "inside $XDG_CONFIG_HOME" in run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": p, "overwrite": True}), p
        assert path_policy_error(os.path.join(d, "fine.txt")) is None
        # $XDG_RUNTIME_DIR (systemd runtime units) and the server's run dir (the registry clients trust, sockets): a
        # caller's out_path could replace the registry with page bytes there
        run_root = os.path.join(d, "run")
        os.makedirs(os.path.join(run_root, "systemd", "user"))
        os.environ["XDG_RUNTIME_DIR"] = run_root
        unit = os.path.join(run_root, "systemd", "user", "evil.service")
        assert "inside $XDG_RUNTIME_DIR" in run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": unit}) and not os.path.exists(unit)
        # One set to a temp dir (/tmp, $TMPDIR: some containers and dotfiles do that) or a folder above one is ignored, as
        # the home is: it would refuse every temp path for writes and uploads
        for broad in ("/tmp", "/var/tmp", "/", tempfile.gettempdir(), os.path.dirname(tempfile.gettempdir()), os.path.realpath("/tmp")):
            os.environ["XDG_RUNTIME_DIR"] = broad
            for p in ("/tmp/shot.png", os.path.join(tempfile.gettempdir(), "out.json"), os.path.join(d, "fine.txt")):
                assert path_policy_error(p) is None, (broad, p, path_policy_error(p))
        os.environ["XDG_RUNTIME_DIR"] = run_root
        registry = ipc.REGISTRY_FILE
        assert "inside the server's run dir" in (path_policy_error(registry) or "") and os.path.dirname(registry) == ipc.BASE_DIR, registry
        assert "inside the server's run dir" in run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": registry, "overwrite": True})
        assert not os.path.exists(registry)
    finally:
        for k, v in saved_xdg.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    # Elsewhere is fine, as before; and files the server makes in its own run dir are exempt even under a hidden dir
    ok = os.path.join(d, "out.txt")
    assert json.loads(run("browser_run_script", {"tab_id": 1, "code": "x", "out_path": ok}))["path"] == ok and read(ok) == b"page data"
    own = os.path.join(hidden, "shot.jpg")
    assert write_out(own, b"img", own=True) is None and read(own) == b"img"
print("PASS path policy: hidden files/dirs (also via .. or a symlink) and ~/Library refused for writing and upload; the rest and own files allowed")

# Profiles: popup name (any case), exact key or a unique part of it; an ambiguous one is refused, never guessed; stale entries ignored
import socket  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402


ipc.send_extension_command = REAL_SEND


def key_of(p):
    """Registry key of a resolved entry, or None."""
    return p and ipc.profile_key(p)


# Socket dirs under /tmp: a long TMPDIR passes AF_UNIX's 104-byte path limit
with tempfile.TemporaryDirectory(dir="/tmp") as d:
    registry_file, ipc.REGISTRY_FILE = ipc.REGISTRY_FILE, os.path.join(d, "registry.json")
    now = time.time()
    with open(ipc.REGISTRY_FILE, "w") as f:
        json.dump({"edge-54f24d93": {"browser": "edge", "profile": "54f24d93", "name": "work", "sock": os.path.join(d, "w.sock"), "last_seen": now},
                   "edge-59a2f80d": {"browser": "edge", "profile": "59a2f80d", "name": None, "sock": os.path.join(d, "p.sock"), "last_seen": now},
                   "chrome-0ld": {"browser": "chrome", "profile": "0ld", "name": "stale", "sock": "/nope", "last_seen": now - 400}}, f)
    assert key_of(ipc.resolve_profile("work")) == key_of(ipc.resolve_profile(" WORK ")) == key_of(ipc.resolve_profile("edge-54f24d93")) == "edge-54f24d93"
    assert key_of(ipc.resolve_profile("59a2")) == "edge-59a2f80d" and ipc.resolve_profile("stale") is None and ipc.resolve_profile("edge") is None
    for amb in ("edge", "e", "5"):
        r = ipc.send_extension_command("getTabs", {}, profile=amb)
        assert "matches several" in r["error"] and "work (edge-54f24d93)" in r["error"] and "edge-59a2f80d" in r["error"], (amb, r)
    assert "not found" in ipc.send_extension_command("getTabs", {}, profile="chrome")["error"]
    # Transport: a socket file nobody listens on is a host that isn't running; a host hanging up mid-request is an error, not an exception
    dead = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    dead.bind(os.path.join(d, "w.sock"))
    dead.close()
    t0 = time.monotonic()
    r = ipc.send_extension_command("getTabs", {}, profile="work")
    # At once, not after a timeout (3s: room for a busy runner, still far under the 10s call timeout)
    assert "native host for profile work (edge-54f24d93) isn't running" in r["error"] and r["retryable"] and time.monotonic() - t0 < 3, r
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(os.path.join(d, "p.sock"))
    srv.listen(1)

    def hang_up():
        """Read one request, then close without answering."""
        conn = srv.accept()[0]
        conn.recv(1 << 16)
        conn.close()
    # A host gone mid-call (an extension reload restarts it): a read may be retried, an action may have run already
    for action, payload, retryable in (("getTabs", {}, True), ("action", {"tabId": 1}, False), ("readConsole", {"clear": True}, False)):
        threading.Thread(target=hang_up, daemon=True).start()
        r = ipc.send_extension_command(action, payload, profile="59a2")
        assert r["error"].startswith("native host closed the connection before answering (it restarts on an extension reload)") and r["retryable"] is retryable, r
        assert ("check the page before retrying" in r["error"]) is not retryable, r
    saved = ipc._send_to_socket
    ipc._send_to_socket = lambda *a, **kw: (_ for _ in ()).throw(BrokenPipeError(32, "Broken pipe"))
    r = ipc.send_extension_command("readPage", {"tabId": 1}, profile="59a2")
    assert r == {"error": "native host socket error: [Errno 32] Broken pipe (it restarts on an extension reload); retry in a few seconds", "retryable": True}, r
    # An aborted connection is a host gone mid-call too, not a socket the OS refused
    ipc._send_to_socket = lambda *a, **kw: (_ for _ in ()).throw(ConnectionAbortedError(53, "Software caused connection abort"))
    r = ipc.send_extension_command("action", {"tabId": 1}, profile="59a2")
    assert r["error"].startswith("native host socket error: [Errno 53] Software caused connection abort (it restarts on an extension reload); check the page") \
        and r["retryable"] is False, r
    assert ipc.send_extension_command("readPage", {"tabId": 1}, profile="59a2")["retryable"] is True
    ipc._send_to_socket = saved
    srv.close()
    ipc.REGISTRY_FILE = registry_file
print("PASS profile resolution (ambiguous refused, stale ignored) and transport errors")

# Deadline: the reply must start within the timeout; bytes still flowing extend it (big replies finish), a dribble is cut at the cap
with tempfile.TemporaryDirectory(dir="/tmp") as d:
    srv_path = os.path.join(d, "h.sock")
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(srv_path)
    srv.listen(4)

    def serve(chunks, gap):
        """Answer one request with `chunks` (bytes): the first at once, the rest `gap` seconds apart; hang up 3s after the last."""
        conn = srv.accept()[0]
        conn.recv(1 << 16)
        try:
            for i, c in enumerate(chunks):
                time.sleep(gap if i else 0)
                conn.sendall(c)
            time.sleep(3)
        except OSError:
            pass  # the client gave up
        conn.close()

    def call(chunks, gap, timeout, idle, transfer):
        """One request against serve() with REPLY_IDLE_S/REPLY_TRANSFER_S set for it; (result, seconds)."""
        ipc.REPLY_IDLE_S, ipc.REPLY_TRANSFER_S = idle, transfer
        threading.Thread(target=serve, args=(chunks, gap), daemon=True).start()
        t0 = time.monotonic()
        return ipc.send_to_entry({"sock": srv_path}, "x", {}, timeout), time.monotonic() - t0
    # Lower bounds follow from the sleeps; every other window is wide enough for a runner stalled for over a second
    # (the old 0.3s idle / 0.8s cap with a 6 x 0.1s reply failed macos-15 CI at 1.10s, run 48919694635)
    idle, transfer = ipc.REPLY_IDLE_S, ipc.REPLY_TRANSFER_S
    try:
        # No byte at all: the timeout alone ends the call, long before the server hangs up (3s) or the cap (10.3s)
        r, dt = call([], 0, 0.3, 5, 10)
        assert r == {"error": ipc.TIMEOUT_ERROR} and 0.25 < dt < 2.5, (r, dt)
        # A big reply that starts in time and is still arriving past the timeout (1s; 5 x 0.4s gaps, each well under
        # the 2s idle allowance): kept, not cut at the timeout
        body = json.dumps({"id": 1, "result": "y" * 600_000}).encode() + b"\n"
        r, dt = call([body[i:i + 100_000] for i in range(0, len(body), 100_000)], 0.4, 1.0, 2, 30)
        assert r == "y" * 600_000 and dt > 1.0, (str(r)[:200], dt)
        # A dribble that never ends its line: cut at timeout + transfer cap (0.3 + 0.8s), not after 100 x 0.05s; each
        # byte extends the wait by the 1s idle allowance, so the cut comes no earlier than 1s
        r, dt = call([b"x"] * 100, 0.05, 0.3, 1, 0.8)
        assert r == {"error": ipc.TIMEOUT_ERROR} and 0.95 < dt < 4, (r, dt)
    finally:
        ipc.REPLY_IDLE_S, ipc.REPLY_TRANSFER_S = idle, transfer
    srv.close()
print("PASS socket deadline: no reply times out on time, a flowing big reply completes, a dribble is cut at the cap")

# A corrupt registry entry (last_seen not a number) is skipped, not a TypeError
# Socket dirs under /tmp: a long TMPDIR passes AF_UNIX's 104-byte path limit
with tempfile.TemporaryDirectory(dir="/tmp") as d:
    registry_file, ipc.REGISTRY_FILE = ipc.REGISTRY_FILE, os.path.join(d, "registry.json")
    with open(ipc.REGISTRY_FILE, "w") as f:
        json.dump({"edge-a": {"browser": "edge", "profile": "a", "last_seen": "yesterday"},
                   "edge-b": {"browser": "edge", "profile": "b", "last_seen": time.time()},
                   # A field of another type (sock 5 would stat and connect to fd 5; name a list) skips the entry too
                   "edge-c": {"browser": "edge", "profile": "c", "sock": 5, "last_seen": time.time()},
                   "edge-d": {"browser": "edge", "profile": "d", "name": ["w"], "last_seen": time.time()},
                   "edge-e": {"browser": "edge", "profile": "e", "name": None, "sock": None, "pid": 7, "last_seen": 1e10}}, f)
    assert [ipc.profile_key(p) for p in ipc.get_active_profiles()] == ["edge-b", "edge-e"]
    # After the Mac slept: a stale entry whose host process still runs is pinged and kept if it answers; a stale entry whose
    # host is gone isn't pinged at all
    dead = subprocess.Popen(["true"])
    dead.wait()
    with open(ipc.REGISTRY_FILE, "w") as f:
        json.dump({"edge-w": {"browser": "edge", "profile": "w", "pid": os.getpid(), "sock": os.path.join(d, "w.sock"), "last_seen": time.time() - 3600},
                   "edge-x": {"browser": "edge", "profile": "x", "pid": dead.pid, "sock": os.path.join(d, "x.sock"), "last_seen": time.time() - 3600},
                   "edge-y": {"browser": "edge", "profile": "y", "pid": os.getpid(), "sock": os.path.join(d, "y.sock"), "last_seen": time.time() - 3600}}, f)
    pinged = []
    real_send = ipc.send_to_entry
    ipc.send_to_entry = lambda entry, action, payload, timeout=0, transfer=None: (pinged.append((entry["profile"], action)), "pong" if entry["profile"] == "w" else {"error": "no"})[1]
    try:
        assert [ipc.profile_key(p) for p in ipc.get_active_profiles()] == ["edge-w"]
        assert pinged == [("w", "ping"), ("y", "ping")], pinged
    finally:
        ipc.send_to_entry = real_send
    # A call reads the registry once and pings only the stale entries its profile could name, once each: a hung profile
    # (its host runs, its extension never answers: 3s a ping) doesn't slow the calls to another one
    with open(ipc.REGISTRY_FILE, "w") as f:
        json.dump({"edge-f": {"browser": "edge", "profile": "f", "name": "work", "pid": os.getpid(), "sock": os.path.join(d, "f.sock"), "last_seen": time.time()},
                   "edge-y": {"browser": "edge", "profile": "y", "name": "personal", "pid": os.getpid(), "sock": os.path.join(d, "y.sock"), "last_seen": time.time() - 3600},
                   "edge-z": {"browser": "edge", "profile": "z", "pid": os.getpid(), "sock": os.path.join(d, "z.sock"), "last_seen": time.time() - 3600}}, f)
    sent_to, reads = [], []
    real_read = ipc.read_registry
    ipc.read_registry = lambda: reads.append(1) or real_read()
    ipc.send_to_entry = lambda entry, action, payload, timeout=0, transfer=None: (sent_to.append((entry["profile"], action)), (
        ("pong" if entry["profile"] == "z" else {"error": "no answer"}) if action == "ping" else ["tab"]))[1]
    try:
        assert ipc.send_extension_command("getTabs", {}, profile="work") == ["tab"] and sent_to == [("f", "getTabs")] and reads == [1], (sent_to, reads)
        sent_to.clear()
        r = ipc.send_extension_command("getTabs", {}, profile="personal")
        assert r == {"error": "Profile 'personal' not found. Active: ['work (edge-f)', 'edge-z']"} and sent_to == [("y", "ping"), ("z", "ping")], (r, sent_to)
        sent_to.clear()
        assert ipc.send_extension_command("getTabs", {}, profile="z") == ["tab"] and sent_to == [("z", "ping"), ("z", "getTabs")], sent_to
    finally:
        ipc.send_to_entry, ipc.read_registry = real_send, real_read
    # Another user's registry, or socket, is never trusted
    getuid = os.getuid
    os.getuid = lambda: getuid() + 1
    try:
        assert ipc.get_active_profiles() == []
        sock = os.path.join(d, "s.sock")
        socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).bind(sock)
        r = ipc.send_to_entry({"sock": sock, "browser": "edge", "profile": "b"}, "getTabs", {})
        assert r == {"error": f"refusing to connect to {sock}: it belongs to another user", "retryable": False}, r
    finally:
        os.getuid = getuid
    ipc.REGISTRY_FILE = registry_file
print("PASS registry entry with a non-numeric last_seen or a wrong-typed field is skipped; a stale entry whose host runs is kept if it answers a ping, and a call pings only the stale entries its profile could name; another user's registry or socket is refused")

# Tool calls run off the event loop: two slow calls overlap, and the loop keeps ticking while they block on IPC


both_in = threading.Barrier(2)
loop_ticked = threading.Event()


def slow_send(action, payload, timeout=10, profile=None):
    """An extension call that blocks like a busy tab, until the other call is in too and the event loop ticked meanwhile."""
    # Calls run one after another: the barrier breaks (after 5s) and the call fails
    both_in.wait(timeout=5)
    # Calls run on the event loop: the ticker can't tick while one blocks
    if not loop_ticked.wait(timeout=5):
        return {"error": "the event loop never ticked while the call blocked"}
    return {"ok": action}


async def overlapped():
    """Two concurrent call_tool()s plus a ticker that marks the loop as live; (ticks, results)."""
    ticks = 0

    async def tick():
        nonlocal ticks
        while True:
            await asyncio.sleep(0.01)
            ticks += 1
            if ticks == 3:
                loop_ticked.set()
    ticker = asyncio.create_task(tick())
    out = await asyncio.gather(server.call_tool("browser_get_tab_activity", {"profile": "p"}),
                               server.call_tool("browser_get_stale_tabs", {"profile": "p"}))
    ticker.cancel()
    return ticks, out


ipc.send_extension_command = slow_send
ticks, out = asyncio.run(overlapped())
assert [json.loads(o[0].text) for o in out] == [{"ok": "getTabActivity"}, {"ok": "getStaleTabs"}], out
print(f"PASS two blocking tool calls overlap (both inside at once) and the loop stays live ({ticks} ticks)")

# A lost answer: a ping tells a stuck command (extension alive) from a silent extension; reads are retried once it's back
replies = []
ipc.send_to_entry = lambda entry, action, payload, timeout=10, **kw: replies.pop(0)
recover_wait, ipc.RECOVER_WAIT_S = ipc.RECOVER_WAIT_S, 2
replies[:] = ["pong"]
r = ipc._after_timeout({"pid": 1, "last_seen": 0}, "action", {}, 18)
assert r["extension_alive"] and not r["retryable"] and "may still have run" in r["error"], r
replies[:] = [{"error": ipc.TIMEOUT_ERROR}, "pong", [{"id": 1}]]
assert ipc._after_timeout({"pid": 1, "last_seen": 0}, "getTabs", {}, 10) == [{"id": 1}]
replies[:] = ["pong"]
r = ipc._after_timeout({"pid": 1, "last_seen": 0}, "readConsole", {"tabId": 1, "clear": True}, 30)
assert not r["retryable"] and "may still have run" in r["error"], r  # a read that clears isn't repeated
replies[:] = [{"error": ipc.TIMEOUT_ERROR}] * 10
r = ipc._after_timeout({"pid": 1, "last_seen": 0}, "runScript", {}, 18)
assert not r["extension_alive"] and not r["retryable"] and "still silent" in r["error"], r
print("PASS timeout diagnosis")


class Clock:
    """A fake clock for ipc: moved only by sleeps and by each fake send's own wait."""

    def __init__(self) -> None:
        self.t = 0.0

    def monotonic(self) -> float:
        return self.t

    def time(self) -> float:
        return 1e9 + self.t

    def sleep(self, s: float) -> None:
        self.t += s


def hung_send(entry, action, payload, timeout=10, **kw):
    """An extension that answers pings again from 5s on and never answers anything else (a reply that dribbles to its cap)."""
    sends.append((action, timeout))
    if action == "ping":
        alive = clock.t >= 5
        clock.t += 0.01 if alive else timeout
        return "pong" if alive else {"error": ipc.TIMEOUT_ERROR}
    clock.t += timeout + kw.get("transfer", ipc.REPLY_TRANSFER_S)
    return {"error": ipc.TIMEOUT_ERROR}


# The whole after-timeout path stays within AFTER_TIMEOUT_S, and a call with a long timeout isn't sent again
saved_time, ipc.RECOVER_WAIT_S, ipc.send_to_entry = ipc.time, recover_wait, hung_send
try:
    for action, timeout, resent in (("getTabs", 10, True), ("readPage", 30, True), ("screenshot", 60, False), ("getPageText", 45, False)):
        clock, sends = Clock(), []
        ipc.time = clock
        r = ipc._after_timeout({"pid": 1, "last_seen": 1e9}, action, {}, timeout)
        assert clock.t <= ipc.AFTER_TIMEOUT_S, (action, clock.t, sends)
        assert (action in [a for a, _ in sends]) is resent and r["retryable"] and r["extension_alive"], (action, sends, r)
finally:
    ipc.time = saved_time
print(f"PASS after a timeout: ping, recovery wait and resend all within {ipc.AFTER_TIMEOUT_S}s; no resend past {ipc.RESEND_MAX_S}s timeouts")

# A backlog of tool calls is refused at once (retryable) instead of queueing behind calls that may each take minutes
held = [server._SLOTS.acquire(blocking=False) for _ in range(server.TOOL_WORKERS + server.TOOL_QUEUE)]
try:
    assert all(held)
    out = asyncio.run(server.call_tool("browser_get_tab_activity", {"profile": "p"}))
    assert isinstance(out, Failed) and "tool calls are already running or waiting" in out[0].text and json.loads(out[1].text) == {"retryable": True}, out
finally:
    for _ in held:
        server._SLOTS.release()
# One call alone: slow_send would wait for a second one at its barrier
ipc.send_extension_command = lambda action, payload, timeout=10, profile=None: {"ok": action}
assert json.loads(asyncio.run(server.call_tool("browser_get_tab_activity", {"profile": "p"}))[0].text) == {"ok": "getTabActivity"}
print(f"PASS tool calls run on their own pool: past {server.TOOL_WORKERS} running + {server.TOOL_QUEUE} waiting one is refused, retryable")
print("ALL PASS")
