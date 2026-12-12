"""browser_download with the extension mocked: file vs folder out_path, path policy, file names, HTTP errors. Run: cd mcp-server && uv run python3 tests/test_download.py"""

import asyncio
import base64
import json
import os
import subprocess
import sys
import tempfile

# Must be set before ipc/tools import: they read it once
os.environ["TAB_MANAGER_DIR"] = tempfile.mkdtemp(prefix="tm-dl-")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import ipc  # noqa: E402
import server  # noqa: E402,F401  (registers every tool)
import tools.download as dl  # noqa: E402
from tools import Failed, dispatch, write_out  # noqa: E402

PDF = b"%PDF-1.7 statement"
sent = []
answer = {}


def fake_send(action, payload, timeout=10, profile=None):
    """The extension's download action: answers with whatever `answer` holds."""
    sent.append((action, payload, timeout))
    return dict(answer)


ipc.send_extension_command = fake_send


def ok(data=PDF, mime="application/pdf", url="https://bank.test/doc/abc.pdf", disposition=None, **extra):
    """A successful download answer."""
    return {"status": 200, "mime": mime, "url": url, "disposition": disposition, "bytes": len(data),
            "b64": base64.b64encode(data).decode(), "mode": "page", **extra}


def run(args):
    """browser_download's content for args (profile and tab filled in)."""
    return asyncio.run(dispatch("browser_download", {"tab_id": 812, "profile": "p", **args}))


def read(path):
    """File bytes."""
    with open(path, "rb") as f:
        return f.read()


def check_file_and_dir():
    d = tempfile.mkdtemp(prefix="tm-dl-")
    answer.clear()
    answer.update(ok(disposition='attachment; filename="stmt-2026-11.pdf"'))
    out = run({"url": "https://bank.test/doc/abc.pdf", "out_path": d})
    r = json.loads(out[0].text)
    assert r == {"path": os.path.join(d, "stmt-2026-11.pdf"), "bytes": len(PDF), "mime": "application/pdf", "status": 200,
                 "url": "https://bank.test/doc/abc.pdf", "filename_from": "content-disposition", "mode": "page"}, r
    assert read(r["path"]) == PDF and os.stat(r["path"]).st_mode & 0o777 == 0o600
    action, payload, timeout = sent[-1]
    assert action == "download" and payload == {"tabId": 812, "url": "https://bank.test/doc/abc.pdf", "timeoutMs": 30000}, payload
    assert timeout == 30 + ipc.CDP_S + ipc.TRANSFER_S, timeout
    # A file path: written there as is
    path = os.path.join(d, "mine.bin")
    r = json.loads(run({"selector": "a.download", "out_path": path, "timeout_ms": 999999})[0].text)
    assert r["path"] == path and r["filename_from"] == "out_path" and read(path) == PDF, r
    assert sent[-1][1] == {"tabId": 812, "selector": "a.download", "timeoutMs": 90000}, sent[-1][1]
    # Same name again: refused without overwrite (nothing changed), replaced with it
    answer.update(ok(data=b"new", disposition='attachment; filename="stmt-2026-11.pdf"'))
    out = run({"ref": 12, "out_path": d})
    assert isinstance(out, Failed) and out[0].text == f"Error: {os.path.join(d, 'stmt-2026-11.pdf')} already exists; pass overwrite=true to replace it", out
    assert read(os.path.join(d, "stmt-2026-11.pdf")) == PDF
    assert json.loads(run({"ref": 12, "out_path": d, "overwrite": True})[0].text)["bytes"] == 3 and read(os.path.join(d, "stmt-2026-11.pdf")) == b"new"
    assert isinstance(run({"text": "Download", "out_path": path}), Failed)  # an existing file path, no overwrite
    print("PASS folder out_path names the file from Content-Disposition, a file path is used as is, 0600, overwrite rules, payload and budget")


def check_policy():
    d = tempfile.mkdtemp(prefix="tm-dl-")
    hidden = os.path.join(d, ".secret")
    os.mkdir(hidden)
    library = os.path.join(os.path.expanduser("~"), "Library")
    answer.clear()
    answer.update(ok())
    n = len(sent)
    for path, why in ((hidden, "hidden"), (os.path.join(hidden, "x.pdf"), "hidden"), (os.path.join(d, ".x.pdf"), "hidden"),
                      (library, "inside ~/Library"), (os.path.join(library, "Caches"), "inside ~/Library")):
        out = run({"url": "https://bank.test/a.pdf", "out_path": path})
        assert isinstance(out, Failed) and out[0].text.startswith(f"Error: refusing to write {path}: ") and why in out[0].text, (path, out)
    for path in ("relative.pdf", os.path.join(d, "missing", "x.pdf")):
        out = run({"url": "https://bank.test/a.pdf", "out_path": path})
        assert isinstance(out, Failed) and out[0].text.startswith("Error: out_path must be an absolute path in an existing directory"), (path, out)
    assert len(sent) == n, "refused before any fetch"
    # A symlink planted at the final name is refused, not followed
    victim = os.path.join(d, "victim")
    with open(victim, "wb") as f:
        f.write(b"keep")
    os.symlink(victim, os.path.join(d, "abc.pdf"))
    out = run({"url": "https://bank.test/doc/abc.pdf", "out_path": d, "overwrite": True})
    assert isinstance(out, Failed) and out[0].text.startswith("Error: refusing to write") and read(victim) == b"keep", out
    print("PASS path policy: hidden and ~/Library refused (folder and file), relative or missing folder refused before fetching, symlink not followed")


def check_names():
    cases = [
        ("attachment; filename*=UTF-8''%E2%82%AC%20rates.pdf", "€ rates.pdf"),
        ("attachment; filename=\"fallback.pdf\"; filename*=utf-8'en'na%C3%AFve.pdf", "naïve.pdf"),  # filename* wins
        ("attachment; filename*=iso-8859-1'en'%A3%20rates.txt", "£ rates.txt"),
        ('attachment; filename="a \\"q\\" b.pdf"', 'a "q" b.pdf'),
        ("attachment; filename=plain.txt; size=3", "plain.txt"),
        ("ATTACHMENT; FILENAME=Upper.CSV", "Upper.CSV"),
        ("attachment; filename*=bogus; filename=ok.pdf", "ok.pdf"),  # malformed filename*: the plain one
        ("attachment; filename*=x-nope''abc.pdf; filename=ok2.pdf", "ok2.pdf"),  # unknown charset
        ("inline", None), (None, None),
    ]
    for header, want in cases:
        assert dl.disposition_name(header) == want, (header, dl.disposition_name(header), want)
    unsafe = [("../../.ssh/authorized_keys", "authorized_keys"), (".bashrc", "bashrc"), ("..", ""), ("C:\\Windows\\evil.exe", "evil.exe"),
              ('a:b*?"<>|.pdf', "a_b______.pdf"), ("tab\there\x00.pdf", "tab_here_.pdf"), ("  spaced.pdf ", "spaced.pdf"),
              ("x" * 200 + ".pdf", "x" * 116 + ".pdf"), ("invoice\u202efdp.exe", "invoice_fdp.exe"),
              ("a\u2066b\u2069\u200f\u061c.txt", "a_b___.txt"),
              # 255 bytes at most (ext4): 110 CJK chars are 330 bytes, cut to 83 (249) plus the extension
              ("文" * 110 + ".pdf", "文" * 83 + ".pdf"), ("é" * 119 + ".tar", "é" * 116 + ".tar")]
    for raw, want in unsafe:
        assert dl.safe_name(raw) == want, (raw, dl.safe_name(raw), want)
    assert dl.url_name("https://x.test/files/report%202026.pdf?x=1#y") == "report 2026.pdf" and dl.url_name("https://x.test/dir/") == ""
    assert dl.url_name("blob:https://x.test/0f1e-22") == "" and dl.url_name("data:text/plain,hi") == ""
    assert dl.pick_name(None, "https://x.test/export", "text/csv; charset=utf-8") == ("export.csv", "url")
    assert dl.pick_name(None, "blob:https://x.test/0f1e", "application/pdf") == ("download.pdf", "default")
    assert dl.pick_name('attachment; filename="../.env"', None, "application/octet-stream") == ("env", "content-disposition")
    assert dl.pick_name('attachment; filename="/"', "https://x.test/r.zip", "application/zip") == ("r.zip", "url")
    assert dl.pick_name(None, "https://x.test/data.json", "text/plain") == ("data.json", "url")  # has an extension: kept
    # Through the tool: an unsafe server name lands inside the folder, never outside it
    d = tempfile.mkdtemp(prefix="tm-dl-")
    answer.clear()
    answer.update(ok(disposition='attachment; filename="../../.zshrc"'))
    r = json.loads(run({"url": "https://bank.test/x", "out_path": d})[0].text)
    assert r["path"] == os.path.join(d, "zshrc.pdf") and not os.path.exists(os.path.join(os.path.dirname(d), ".zshrc")), r
    print(f"PASS file names: {len(cases)} Content-Disposition cases (RFC 6266 filename*, charsets, quoting), {len(unsafe)} unsafe names, URL segment, MIME extension")


def check_answers():
    d = tempfile.mkdtemp(prefix="tm-dl-")
    answer.clear()
    answer.update(ok(data=b"<html>login</html>", mime="text/html; charset=utf-8", url="https://bank.test/login"))
    r = json.loads(run({"url": "https://bank.test/doc/abc.pdf", "out_path": d})[0].text)
    assert r["warning"] == dl.HTML_WARNING and r["path"] == os.path.join(d, "login.html"), r
    # HTTP errors: nothing written, the start of a text body in the message (either answer shape)
    for a in ({"error": "GET https://bank.test/doc/abc.pdf returned 403; nothing written", "status": 403, "url": "https://bank.test/doc/abc.pdf",
               "bodyStart": "Forbidden: session expired " + "x" * 400, "mode": "page"},
              ok(data=b"Forbidden: session expired", mime="text/plain", status=403)):
        answer.clear()
        answer.update(a)
        before = set(os.listdir(d))
        out = run({"url": "https://bank.test/doc/abc.pdf", "out_path": d})
        assert isinstance(out, Failed) and out[0].text.startswith("Error: GET https://bank.test/doc/abc.pdf returned 403; nothing written: Forbidden: session expired"), out
        assert len(out[0].text) < 420 and json.loads(out[1].text)["status"] == 403 and set(os.listdir(d)) == before, out
    # Other failures pass the extension's error and flags through; nothing written
    answer.clear()
    answer.update({"error": "fetch failed in page and extension mode: TypeError: Failed to fetch", "mode": "extension"})
    out = run({"url": "https://other.test/x.pdf", "out_path": d})
    assert isinstance(out, Failed) and out[0].text == "Error: fetch failed in page and extension mode: TypeError: Failed to fetch", out
    answer.clear()
    answer.update(ok(b64="@@not base64@@"))
    out = run({"url": "https://bank.test/doc/z.pdf", "out_path": d})
    assert isinstance(out, Failed) and "isn't valid base64" in out[0].text and not os.path.exists(os.path.join(d, "z.pdf")), out
    for b64, data in (("data:", None), ("data:application/pdf;base64," + base64.b64encode(PDF).decode(), PDF)):
        answer.clear()
        answer.update(ok(b64=b64))
        out = run({"url": "https://bank.test/doc/z.pdf", "out_path": d})
        if data is None:
            # A data: URL with no comma: the same refusal, not an IndexError
            assert isinstance(out, Failed) and "isn't valid base64: a data: URL without a comma" in out[0].text, out
            assert not os.path.exists(os.path.join(d, "z.pdf")), os.listdir(d)
        else:
            path = json.loads(out[0].text)["path"]
            assert read(path) == data, out
            os.remove(path)
    answer.clear()
    answer.update({"status": 200, "mime": "application/pdf"})
    assert run({"url": "https://bank.test/doc/z.pdf", "out_path": d})[0].text.startswith("Error: the extension sent no file data")
    for odd in ([1], "oops"):
        ipc.send_extension_command = lambda a, p, timeout=10, profile=None, odd=odd: odd
        assert run({"url": "https://bank.test/doc/z.pdf", "out_path": d})[0].text.startswith("Error: unexpected result")
    ipc.send_extension_command = fake_send
    # Past the cap (its base64 wouldn't fit one 64 MiB native message): refused, nothing written
    answer.clear()
    answer.update(ok(data=bytes(dl.DOWNLOAD_MAX_BYTES + 1)))
    out = run({"url": "https://bank.test/doc/big.pdf", "out_path": d})
    assert isinstance(out, Failed) and out[0].text.startswith("Error: the file is over the 47.9 MB limit"), out[0].text
    assert not os.path.exists(os.path.join(d, "big.pdf"))
    # Targets: exactly one of url, selector, ref, text
    n = len(sent)
    assert run({"out_path": d})[0].text == "Error: give exactly one of url, selector, ref, text"
    assert run({"url": "https://x.test/a", "selector": "a", "out_path": d})[0].text == "Error: give exactly one of url, selector, ref, text (got url, selector)"
    assert len(sent) == n
    print("PASS answers: HTML warning, HTTP 403 (both shapes) writes nothing and quotes the body, other errors, bad base64, odd answers, "
          "over the size cap, one target")


def quarantine_of(path):
    """The file's com.apple.quarantine value, or None."""
    r = subprocess.run(["/usr/bin/xattr", "-p", "com.apple.quarantine", path], capture_output=True, text=True, check=False)
    return r.stdout.strip() if r.returncode == 0 else None


def check_quarantine():
    """macOS: a downloaded file (and run_script / read_network out_path files) carry com.apple.quarantine, like a browser's downloads."""
    if sys.platform != "darwin":
        print("SKIP quarantine: macOS only")
        return
    d = tempfile.mkdtemp(prefix="tm-dl-")
    answer.clear()
    answer.update(ok())
    for overwrite in (False, True):
        r = json.loads(run({"url": "https://bank.test/doc/abc.pdf", "out_path": os.path.join(d, "q.pdf"), "overwrite": overwrite})[0].text)
        tag = quarantine_of(r["path"])
        assert tag and tag.startswith("0081;") and tag.endswith(";browser-manage;"), (overwrite, tag)
    ipc.send_extension_command = lambda a, p, timeout=10, profile=None: {"result": "page data", "type": "string"}
    out = os.path.join(d, "s.txt")
    assert json.loads(asyncio.run(dispatch("browser_run_script", {"tab_id": 1, "code": "x", "out_path": out, "profile": "p"}))[0].text)["path"] == out
    assert quarantine_of(out), out
    ipc.send_extension_command = fake_send
    # The server's own files (screenshots, GIFs) aren't tagged
    own = os.path.join(d, "own.bin")
    assert write_out(own, b"x", own=True) is None and quarantine_of(own) is None
    print("PASS quarantine: downloads (new and replaced) and run_script out_path files carry com.apple.quarantine; own files don't")


if __name__ == "__main__":
    check_file_and_dir()
    check_policy()
    check_names()
    check_answers()
    check_quarantine()
