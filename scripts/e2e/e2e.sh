#!/bin/bash
# The live e2e: the installed server (mcp-call browser-manage) against the owner's browser, in one background tab of the
# personal profile, on the local site in scripts/e2e/site served from 127.0.0.1, small values only. Manual and
# merger-only (docs/releasing.md): never run by scripts/test.sh or CI, never on another profile, never focusing a tab.
# Usage: python3 -m http.server 8765 --bind 127.0.0.1 --directory scripts/e2e/site &   then   scripts/e2e/e2e.sh [port]
# Env: WITH_BACK=1 (test `back` instead of navigating home), E2E_OUT=/dir (where downloads go; default a new temp dir)
PORT=${1:-8765}
BASE="http://127.0.0.1:$PORT"
D=${E2E_OUT:-$(mktemp -d "${TMPDIR:-/tmp}/bm-e2e.XXXXXX")}
echo "downloads go to $D"
P=personal
pass=0; failn=0
# call TOOL ARGS...: one tool call; its output in OUT, its exit status in RC
call() { OUT=$(mcp-call browser-manage "$@" 2>&1); RC=$?; }
ok() { [ "$RC" = 0 ]; }
refused() { [ "$RC" != 0 ]; }
says() { echo "$OUT" | grep -q "$1"; }
# check NAME, right after the condition: PASS when it held (its exit status), else FAIL with the call's output
check() {
  if [ $? = 0 ]; then pass=$((pass+1)); echo "PASS $1"
  else failn=$((failn+1)); echo "FAIL $1 :: rc=$RC :: $(echo "$OUT" | tr '\n' ' ' | cut -c1-300)"; fi
}

call browser_tab --profile=$P --name=e2e --url="$BASE/index.html"
ok && says '"how": *"opened"'; check "browser_tab opens a background tab"
T=$(echo "$OUT" | grep -o '"tab_id": *[0-9]*' | head -1 | grep -o '[0-9]*$'); echo "tab=$T"

call browser_tab --profile=$P --name=e2e
ok && says "\"tab_id\": *$T"; check "browser_tab finds the same tab again"

call browser_action --profile=$P --tab_id=e2e --action=navigate --url="$BASE/page2.html" --expect_text="Page two"
ok && says "page2.html" && says '"met": *true'; check "navigate by handle waits, reports the url change, expect met"

if [ -n "$WITH_BACK" ]; then
  call browser_action --profile=$P --tab_id="$T" --action=back
  ok && says '"ready": *"complete"'; check "back reports ready"
else
  call browser_action --profile=$P --tab_id="$T" --action=navigate --url="$BASE/index.html"
  ok && says '"ready": *"complete"'; check "navigate home reports ready"
fi

call browser_action --profile=$P --tab_id="$T" --action=click --text="Open dialog"
ok && says "dialog_opened"; check "click reports the dialog it opened"

call browser_action --profile=$P --tab_id="$T" --action=key --key=Escape
ok; check "Escape closes it (key still works)"

call browser_action --profile=$P --tab_id="$T" --action=click --text="Save later" --expect_text="Saved OK" --timeout_ms=5000
ok && says '"met": *true'; check "click with expect_text waits for the late text"

call browser_action --profile=$P --tab_id="$T" --action=click --text="Nothing here" --expect_text="never appears" --timeout_ms=1500
refused && says "did not appear"; check "unmet expect is an error (exit 1) that keeps changed"

call browser_get_page_text --profile=$P --tab_id="$T" --selector="#results" --max_chars=100
ok && says "RESULTS-START" && says "(selector)"; check "page text scoped to a selector"

call browser_run_script --profile=$P --tab_id="$T" --code='JSON.stringify({a: 1})' --raw=true
ok && [ "$(echo "$OUT" | tr -d "[:space:]")" = '{"a":1}' ]; check "run_script raw prints the bare value"

call browser_run_script --profile=$P --tab_id="$T" --script='1+1'
refused && says "code"; check "unknown argument is refused with did-you-mean"

call browser_list_tabs --profile=$P
refused && says "get_tabs_ext"; check "unknown tool suggests the right one"

rm -f "$D/report.txt"
call browser_download --profile=$P --tab_id="$T" --url=report.txt --out_path="$D"
ok && grep -q "hello from the e2e server" "$D/report.txt"; check "download writes the file with the page's session"

call browser_download --profile=$P --tab_id="$T" --url=missing.txt --out_path="$D"
refused && says "404" && [ ! -e "$D/missing.txt" ]; check "download of a 404 writes nothing and fails"

call browser_wait_for --profile=$P --tab_id="$T" --text="Home" --timeout_ms=5000
ok && says '"ok": *true'; check "wait_for still works"

call browser_get_tabs_ext --profile=$P --fields=tab_id,url,handle --url_contains="127.0.0.1:$PORT"
ok && says '"handle": *"e2e"'; check "tab rows: tab_id and handle columns"

call browser_close_by_ids --profile=$P --tab_ids="[$T, 999999999]"
ok; check "close: a gone id is not an error"

call browser_tab --profile=$P --name=e2e --forget=true
ok; check "forget the handle"

echo "== $pass passed, $failn failed"
[ "$failn" = 0 ]
