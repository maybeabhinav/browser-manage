#!/bin/bash
# Run every check: lint, browserless node tests, headless-Chrome tests, the real extension in Chrome for Testing,
# Python tests, host.py under Python 3.9.
# Usage: scripts/test.sh [all|lint|js|chrome|smoke|py|py39]. CI runs these same targets, so a check or test file added here runs there too.
# Test files are found by glob (extension/*.test.{mjs,js}, extension/test/{unit,component,chrome}/*.test.mjs, extension/*.smoke.mjs, extension/test/smoke/*.smoke.mjs, mcp-server/tests/{,unit/,integration/}test_*.py); a node test that reads
# process.env.CHROME is a Chrome test. Works with the stock macOS bash 3.2 and without GNU coreutils.
# Env: CHROME=/path (else found), ALLOW_SKIP_CHROME=1 (no Chrome or Chrome for Testing: skip those suites instead of failing),
#      CFT=/path (a Chrome for Testing binary for smoke; else downloaded, see below), CFT_VERSION (default stable),
#      CFT_CACHE (download dir, default ~/.cache/browser-manage/chrome-for-testing), EXT_DIR=/path (smoke: load that
#      unpacked extension instead of extension/, e.g. the unzipped release), BM_PYTHON=/path (smoke: a Python 3.10+ for
#      host.py and the ipc.py client; default python3),
#      SKIP_TESTS="a.test.mjs ..." (basenames to skip, printed), PY39=/path (a Python 3.9 for py39),
#      COVERAGE=1 (py under coverage.py, report + floor from mcp-server/.coveragerc; js/chrome: a c8 report of
#      extension/src (without page.js, which runs in tabs) + preview.js from the node tests' V8 coverage; js has a floor)
set -euo pipefail
cd "$(dirname "$0")/.."
what="${1:-all}"
RUFF_VERSION=0.17.7
MYPY_VERSION=2.4.1
TYPES_JSONSCHEMA_VERSION=4.26.0.20261006
C8_VERSION=12.0.0
SHELLCHECK_PY_VERSION=0.11.0.1
PUPPETEER_BROWSERS_VERSION=3.3.2
run() { echo "== $*"; "$@"; }
# run_in DIR CMD...: run CMD in DIR (a subshell, so the caller's directory stays)
run_in() { (cd "$1" && shift && run "$@"); }
fail() { echo "FAIL: $*" >&2; exit 1; }
# A failing check or test file doesn't stop the run: each is noted here, and the run fails at the end listing them all
failed=""
check() { "$@" || { echo "FAILED: $*" >&2; failed="$failed"$'\n'"  $*"; }; }
case "$what" in all|lint|js|chrome|smoke|py|py39) ;; *) fail "unknown target '$what' (all|lint|js|chrome|smoke|py|py39)" ;; esac
want() { [[ $what == all || $what == "$1" ]]; }

# bounded SECS CMD...: GNU timeout, else Homebrew's gtimeout, else a perl watchdog (stock macOS has perl, not timeout).
# All three send SIGTERM first (the Chrome tests clean up on it) and exit 124 on a timeout
bounded() {
  local secs=$1; shift
  if command -v timeout >/dev/null; then timeout "$secs" "$@"
  elif command -v gtimeout >/dev/null; then gtimeout "$secs" "$@"
  else
    perl -MPOSIX=WNOHANG -e 'my $s = shift; my $pid = fork() // die "fork: $!";
      if (!$pid) { exec { $ARGV[0] } @ARGV or die "exec $ARGV[0]: $!" }
      $SIG{ALRM} = sub { print STDERR "timed out after ${s}s: @ARGV\n"; kill "TERM", $pid;
        for (1 .. 50) { exit 124 if waitpid($pid, WNOHANG) > 0; select(undef, undef, undef, 0.1) } kill "KILL", $pid; exit 124 };
      alarm $s; waitpid($pid, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$secs" "$@"
  fi
}

# One private dir for this run's temp files (the Python tests' TMPDIR, V8 coverage), removed when the run ends
tmp_root=""
scratch() {
  # Under TMPDIR when set (macOS mktemp ignores it without a template)
  if [[ -z $tmp_root ]]; then tmp_root=$(mktemp -d "${TMPDIR:-/tmp}/bm-test.XXXXXX"); trap 'rm -rf "$tmp_root"' EXIT; fi
  mkdir -p "$tmp_root/$1"
}
# COVERAGE=1 for node tests: each writes V8 coverage (child processes too), and c8 reports the extension's share.
# page.js (and its generated twin src/gen/page.js) is left out: its functions run inside Chrome's tabs, where node can't see them (page.test covers them there)
node_coverage() {
  [[ ${COVERAGE:-} == 1 ]] || return 0
  scratch "v8-$1"
  export NODE_V8_COVERAGE="$tmp_root/v8-$1"
}
# node_coverage_report TARGET [c8 options, e.g. a floor]
node_coverage_report() {
  [[ ${COVERAGE:-} == 1 ]] || return 0
  unset NODE_V8_COVERAGE
  local target=$1; shift
  check run npx --yes "c8@$C8_VERSION" report --temp-directory "$tmp_root/v8-$target" --include 'extension/src/**' --include extension/preview.js \
    --exclude extension/src/page.js --exclude extension/src/gen/page.js --reporter text "$@"
}

skipped() { [[ " ${SKIP_TESTS:-} " == *" $(basename "$1") "* ]] && echo "== SKIP $1 (SKIP_TESTS)"; }
is_chrome_test() { grep -q 'process\.env\.CHROME' "$1"; }

if want lint; then
  check run uvx "ruff@$RUFF_VERSION" check mcp-server native-host
  # Settings and file list in mypy.ini at the repo root. In the server's locked environment, so mcp, PIL and jsonschema
  # are type-checked as installed, not Any (jsonschema's types come from types-jsonschema)
  check run uv run --project mcp-server --locked --with "mypy==$MYPY_VERSION" --with "types-jsonschema==$TYPES_JSONSCHEMA_VERSION" mypy
  echo "== node --check extension JS"
  for f in extension/src/*.js extension/preview.js extension/*.test.mjs extension/*.test.js; do check node --check "$f"; done
  # ESLint, pinned by scripts/lint/package-lock.json (installed there again only when the lockfile changes); correctness
  # rules in scripts/lint/eslint.config.mjs. Every finding fails (none is suppressed)
  [[ scripts/lint/node_modules/.package-lock.json -nt scripts/lint/package-lock.json ]] ||
    check run npm ci --prefix scripts/lint --no-audit --no-fund
  check run scripts/lint/node_modules/.bin/eslint --config scripts/lint/eslint.config.mjs --max-warnings 0 extension scripts
  # Pinned through PyPI's shellcheck-py, so it runs locally too (not only on CI's preinstalled one)
  check run uvx --from "shellcheck-py==$SHELLCHECK_PY_VERSION" shellcheck native-host/install.sh scripts/test.sh
fi
if want js; then
  node_coverage js
  n=0
  # The rewrite's tests live under extension/test/ (unit, component); a glob with no match is skipped
  for t in extension/*.test.mjs extension/*.test.js extension/test/unit/*.test.mjs extension/test/component/*.test.mjs; do
    [[ -e $t ]] || continue
    is_chrome_test "$t" && continue
    skipped "$t" && continue
    check run bounded 60 node "$t"; n=$((n + 1))
  done
  ((n > 0)) || fail "no browserless node tests found"
  # The floor: a bit under what the browserless tests measured (2026-12: lines 93.6%, branches 83.0%, functions 90.9%)
  node_coverage_report js --check-coverage --lines 90 --branches 80 --functions 88
fi
if want chrome; then
  # Real headless Chrome; each test cleans up its own Chrome and temp profile (also on SIGTERM)
  if [[ -z ${CHROME:-} ]]; then
    for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" google-chrome google-chrome-stable chromium chromium-browser; do
      if [[ -x $c ]] || command -v "$c" >/dev/null; then CHROME=$(command -v "$c" || echo "$c"); break; fi
    done
  fi
  if [[ -n ${CHROME:-} && -x $CHROME ]]; then
    export CHROME
    run "$CHROME" --version
    node_coverage chrome
    n=0
    for t in extension/*.test.mjs extension/*.test.js extension/test/chrome/*.test.mjs; do
      [[ -e $t ]] || continue
      is_chrome_test "$t" || continue
      skipped "$t" && continue
      check run bounded 180 node "$t"; n=$((n + 1))
    done
    ((n > 0)) || [[ -n ${SKIP_TESTS:-} ]] || fail "no Chrome tests found"
    node_coverage_report chrome
  elif [[ ${ALLOW_SKIP_CHROME:-} == 1 ]]; then
    echo "== SKIP chrome suite: no Chrome found (ALLOW_SKIP_CHROME=1)"
  else
    fail "Chrome not found${CHROME:+ at $CHROME}: set CHROME=/path/to/chrome, or ALLOW_SKIP_CHROME=1 to skip the Chrome tests"
  fi
fi
# The real extension, loaded unpacked into Chrome for Testing (branded Chrome ignores --load-extension) with a
# throwaway profile, talking to the real native host (host.py, through the profile's own NativeMessagingHosts dir) and
# ipc.py: CFT=/path, else @puppeteer/browsers (pinned) downloads chrome@${CFT_VERSION:-stable} into CFT_CACHE
# (once per Chrome version; resolving "stable" needs the network)
if want smoke; then
  if [[ -z ${CFT:-} ]]; then
    cft_cache=${CFT_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/browser-manage/chrome-for-testing}
    echo "== Chrome for Testing ${CFT_VERSION:-stable} in $cft_cache"
    # Its last line: "chrome@<version> <path to the binary>"
    if line=$(bounded 600 npx --yes "@puppeteer/browsers@$PUPPETEER_BROWSERS_VERSION" install "chrome@${CFT_VERSION:-stable}" --path "$cft_cache" | tail -n 1); then
      CFT=${line#* }
    fi
  fi
  if [[ -n ${CFT:-} && -x $CFT ]]; then
    export CFT
    run "$CFT" --version
    n=0
    for t in extension/*.smoke.mjs extension/test/smoke/*.smoke.mjs; do
      [[ -e $t ]] || continue
      skipped "$t" && continue
      check run bounded 180 node "$t"; n=$((n + 1))
    done
    ((n > 0)) || [[ -n ${SKIP_TESTS:-} ]] || fail "no smoke tests found"
  elif [[ ${ALLOW_SKIP_CHROME:-} == 1 ]]; then
    echo "== SKIP smoke: no Chrome for Testing (ALLOW_SKIP_CHROME=1)"
  else
    fail "no Chrome for Testing${CFT:+ at $CFT}: set CFT=/path, let npx download it (needs the network), or ALLOW_SKIP_CHROME=1 to skip"
  fi
fi
# The Python tests' temp dirs (and a default TAB_MANAGER_DIR) go in the run's private dir
py_scratch() { scratch py; export TMPDIR="$tmp_root/py"; }
if want py; then
  py_scratch
  # TAB_MANAGER_DIR keeps the tests away from the live hosts' sockets and registry
  export TAB_MANAGER_DIR="${TAB_MANAGER_DIR:-$(mktemp -d "$TMPDIR/tm.XXXXXX")}"
  # COVERAGE=1: run them under coverage.py (mcp-server/.coveragerc; uv fetches it for this run, not a project dependency)
  py=(uv run --locked python3)
  cov=(uv run --locked --with "coverage>=7.10" python3 -m coverage)
  if [[ ${COVERAGE:-} == 1 ]]; then
    export COVERAGE_FILE="$TAB_MANAGER_DIR/.coverage"
    py=("${cov[@]}" run)
  fi
  n=0
  # The rewrite's tests also live in tests/unit, tests/component and tests/integration; a glob with no match is skipped
  for t in mcp-server/tests/test_*.py mcp-server/tests/unit/test_*.py mcp-server/tests/component/test_*.py \
    mcp-server/tests/integration/test_*.py; do
    [[ -e $t ]] || continue
    skipped "$t" && continue
    check run_in mcp-server bounded 300 "${py[@]}" "${t#mcp-server/}"; n=$((n + 1))
  done
  ((n > 0)) || fail "no Python tests found"
  if [[ ${COVERAGE:-} == 1 ]]; then
    check run_in mcp-server "${cov[@]}" combine -q
    check run_in mcp-server "${cov[@]}" report
  fi
fi
# host.py must keep starting on the macOS system Python (3.9): import it in-process, then run the host IPC tests with
# the host under 3.9 (the tests themselves run on the server's Python, which needs 3.10+)
if want py39; then
  py39=${PY39:-}
  if [[ -z $py39 ]]; then
    for c in python3.9 /usr/bin/python3; do
      if command -v "$c" >/dev/null && "$c" -c 'import sys; sys.exit(sys.version_info[:2] != (3, 9))' 2>/dev/null; then py39=$(command -v "$c"); break; fi
    done
  fi
  if [[ -n $py39 ]]; then
    "$py39" -c 'import sys; assert sys.version_info[:2] == (3, 9), sys.version' || fail "PY39=$py39 is not Python 3.9"
    py_scratch
    export TAB_MANAGER_DIR="${TAB_MANAGER_DIR:-$(mktemp -d "$TMPDIR/tm.XXXXXX")}"
    check run bounded 60 "$py39" -B mcp-server/tests/test_host_frames.py
    # The rewrite's host and its shared codecs run under 3.9 in-process too, then its wire test with the host under 3.9
    for t in mcp-server/tests/unit/test_host.py mcp-server/tests/unit/test_shared.py; do
      [[ -e $t ]] && check run bounded 60 "$py39" -B "$t"
    done
    export BM_HOST_PYTHON="$py39"
    check run_in mcp-server bounded 300 uv run --locked python3 tests/test_host_ipc.py
    [[ -e mcp-server/tests/integration/test_host_wire.py ]] && check run_in mcp-server bounded 300 uv run --locked python3 tests/integration/test_host_wire.py
  elif [[ $what == py39 ]]; then
    fail "no Python 3.9 found: set PY39=/path/to/python3.9"
  else
    echo "== SKIP py39: no Python 3.9 found (set PY39=/path; CI runs it)"
  fi
fi
[[ -z $failed ]] || fail "these failed ($what):$failed"
echo "== all checks passed ($what)"
