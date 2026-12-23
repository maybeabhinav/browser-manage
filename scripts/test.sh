#!/bin/bash
# Run every check: lint, browserless node tests, headless-Chrome tests, the real extension in Chrome for Testing,
# Python tests, the native host under Python 3.9. CI runs these same targets, so a check or test file added here runs
# there too.
# Usage: scripts/test.sh [all|lint|js|chrome|smoke|py|py39|list]   (list: each test file and its target, nothing run)
# Test files are found by glob, one layer per directory (docs/architecture.md §4.1):
#   js      extension/test/unit/*.test.mjs, extension/test/component/*.test.mjs   (node, no browser)
#   chrome  extension/test/chrome/*.test.mjs   (a throwaway headless Chrome)
#   smoke   extension/test/smoke/*.smoke.mjs   (the unpacked extension in Chrome for Testing, the real native host)
#   py      mcp-server/tests/{unit,component,integration}/test_*.py
#   py39    mcp-server/tests/unit/test_{host,shared}*.py in-process under Python 3.9, then
#           mcp-server/tests/integration/test_host*.py with the host under 3.9
# Works with the stock macOS bash 3.2 and without GNU coreutils.
# Env: CHROME=/path (else found), ALLOW_SKIP_CHROME=1 (no Chrome or Chrome for Testing: skip those suites instead of failing),
#      CFT=/path (a Chrome for Testing binary for smoke; else downloaded, see below), CFT_VERSION (default stable),
#      CFT_CACHE (download dir, default ~/.cache/browser-manage/chrome-for-testing), EXT_DIR=/path (smoke: load that
#      unpacked extension instead of extension/, e.g. the unzipped release), BM_PYTHON=/path (smoke: a Python 3.10+ for
#      the host and the server-side client; default python3),
#      SKIP_TESTS="a.test.mjs ..." (test files to skip, by name or repo path; printed), ONLY_TESTS="..." (run only these
#      test files, by name or repo path: scripts/mutate.py runs one mutant's tests so), PY39=/path (a Python 3.9 for py39),
#      COVERAGE=1 (py under coverage.py, report + floor from mcp-server/.coveragerc; js/chrome: c8 reports from the node
#      tests' V8 coverage of extension/src without its generated files; js has floors), PAGE_COVERAGE=1 (chrome: also
#      page-src's coverage in the tests' pages, extension/test/harness/page-coverage.mjs; a second CDP client on every
#      page, so it runs in its own CI job, never in the required ones)
set -euo pipefail
cd "$(dirname "$0")/.."
what="${1:-all}"
RUFF_VERSION=0.17.7
MYPY_VERSION=2.4.1
TYPES_JSONSCHEMA_VERSION=4.26.0.20261006
C8_VERSION=12.0.0
SHELLCHECK_PY_VERSION=0.11.0.1
ACTIONLINT_PY_VERSION=1.7.12.25
PUPPETEER_BROWSERS_VERSION=3.3.2
run() { echo "== $*"; "$@"; }
# run_in DIR CMD...: run CMD in DIR (a subshell, so the caller's directory stays)
run_in() { (cd "$1" && shift && run "$@"); }
fail() { echo "FAIL: $*" >&2; exit 1; }
# A failing check or test file doesn't stop the run: each is noted here, and the run fails at the end listing them all
failed=""
check() { "$@" || { echo "FAILED: $*" >&2; failed="$failed"$'\n'"  $*"; }; }
case "$what" in all|lint|js|chrome|smoke|py|py39|list) ;; *) fail "unknown target '$what' (all|lint|js|chrome|smoke|py|py39|list)" ;; esac
want() { [[ $what == all || $what == "$1" ]]; }

# The test layers (above). Globs, expanded where they are used. TL1: running a target fails when one of its layer globs
# matches no file (a moved or renamed test dir must not drop a whole layer silently), unless the glob is written
# `?glob` (optional: none is now); `list` prints what there is and checks nothing
JS_TESTS="extension/test/unit/*.test.mjs extension/test/component/*.test.mjs"
CHROME_TESTS="extension/test/chrome/*.test.mjs"
SMOKE_TESTS="extension/test/smoke/*.smoke.mjs"
PY_TESTS="mcp-server/tests/unit/test_*.py mcp-server/tests/component/test_*.py mcp-server/tests/integration/test_*.py"
PY39_TESTS="mcp-server/tests/unit/test_host*.py mcp-server/tests/unit/test_shared*.py"
PY39_HOST_TESTS="mcp-server/tests/integration/test_host*.py"

# files GLOBS...: the existing files the globs (each arg: space-separated globs, `?` marking an optional one) match, one
# per line
files() {
  local g p f ps
  for g in "$@"; do
    read -ra ps <<< "$g"
    for p in "${ps[@]}"; do for f in ${p#\?}; do [[ -e $f ]] && echo "$f"; done; done
  done
  return 0
}
# layers_found TARGET: fail naming each of the target's layer globs (not the optional ones) that matches no file (TL1)
layers_found() {
  local globs g f missing=""
  case $1 in
    js) globs=$JS_TESTS ;;
    chrome) globs=$CHROME_TESTS ;;
    smoke) globs=$SMOKE_TESTS ;;
    py) globs=$PY_TESTS ;;
    py39) globs="$PY39_TESTS $PY39_HOST_TESTS" ;;
  esac
  read -ra globs <<< "$globs"
  for g in "${globs[@]}"; do
    [[ $g == \?* ]] && continue
    for f in $g; do [[ -e $f ]] && continue 2; done
    missing="$missing $g"
  done
  [[ -z $missing ]] || fail "$1: no test file matches$missing (a test dir moved or renamed? an optional glob is written ?glob)"
}
# tests_of TARGET: every test file of a target (py39-host: the ones run with the host under 3.9)
tests_of() {
  case $1 in
    js) files "$JS_TESTS" ;;
    chrome) files "$CHROME_TESTS" ;;
    smoke) files "$SMOKE_TESTS" ;;
    py) files "$PY_TESTS" ;;
    py39) files "$PY39_TESTS" ;;
    py39-host) files "$PY39_HOST_TESTS" ;;
  esac
  return 0
}
# named LIST FILE: FILE is in the space-separated LIST, by repo path or by name
named() { [[ " $1 " == *" $2 "* || " $1 " == *" $(basename "$2") "* ]]; }
# picked TARGET: the target's test files ONLY_TESTS and SKIP_TESTS leave (each skip is printed)
picked() {
  local t
  for t in $(tests_of "$1"); do
    if [[ -n ${ONLY_TESTS:-} ]] && ! named "$ONLY_TESTS" "$t"; then continue; fi
    if [[ -n ${SKIP_TESTS:-} ]] && named "$SKIP_TESTS" "$t"; then echo "== SKIP $t (SKIP_TESTS)" >&2; continue; fi
    echo "$t"
  done
}
# none_run TARGET N: fail when a target ran no test file, unless SKIP_TESTS explains it (the target has test files and
# every one was skipped; a target with none fails whatever SKIP_TESTS says)
none_run() {
  (($2 > 0)) || [[ -n ${SKIP_TESTS:-} && -z ${ONLY_TESTS:-} && -n $(tests_of "$1") ]] ||
    fail "no $1 tests found${ONLY_TESTS:+ (ONLY_TESTS=$ONLY_TESTS)}"
}

if [[ $what == list ]]; then
  for t in js chrome smoke py py39 py39-host; do for f in $(tests_of "$t"); do echo "$t $f"; done; done
  exit 0
fi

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
# COVERAGE=1 for node tests: each writes V8 coverage (child processes too), and c8 reports on the extension's code.
# Generated files are left out (src/gen/): page.js's functions run inside Chrome's tabs, where node can't see them (the
# Chrome tests cover them there)
node_coverage() {
  [[ ${COVERAGE:-} == 1 ]] || return 0
  scratch "v8-$1"
  export NODE_V8_COVERAGE="$tmp_root/v8-$1"
}
# The extension's code (architecture.md §4.6: src/ minus gen/)
EXT_SRC=(--include 'extension/src/core/**' --include 'extension/src/platform/**' --include 'extension/src/services/**'
  --include 'extension/src/features/**' --include extension/src/registry.js --include extension/src/dispatch.js
  --include extension/src/worker.js)
# node_coverage_report TARGET [c8 options: what to include, a floor]
node_coverage_report() {
  [[ ${COVERAGE:-} == 1 ]] || return 0
  local target=$1; shift
  check run npx --yes "c8@$C8_VERSION" report --temp-directory "$tmp_root/v8-$target" --reporter text "$@"
}

if want lint; then
  check run uvx "ruff@$RUFF_VERSION" check mcp-server native-host scripts
  # Settings and file list in mypy.ini at the repo root. In the server's locked environment, so mcp, PIL and jsonschema
  # are type-checked as installed, not Any (jsonschema's types come from types-jsonschema)
  check run uv run --project mcp-server --locked --with "mypy==$MYPY_VERSION" --with "types-jsonschema==$TYPES_JSONSCHEMA_VERSION" mypy
  # §3.8: no numeric literal >= 100 in browser_manage/tools outside module constants; no Python function over 40 lines
  check run uv run --project mcp-server --locked python3 scripts/lint/py_numbers.py
  check run uv run --project mcp-server --locked python3 scripts/lint/py_sizes.py
  echo "== node --check extension JS"
  while IFS= read -r f; do check node --check "$f"; done < <(find extension/src extension/popup -name '*.js')
  # ESLint and tsc, pinned by scripts/lint/package-lock.json (installed there again only when the lockfile changes); rules
  # in scripts/lint/eslint.config.mjs (correctness everywhere, §3.8's gates on the rewrite's code). Every finding fails
  # (none is suppressed)
  [[ scripts/lint/node_modules/.package-lock.json -nt scripts/lint/package-lock.json ]] ||
    check run npm ci --prefix scripts/lint --no-audit --no-fund
  check run scripts/lint/node_modules/.bin/eslint --config scripts/lint/eslint.config.mjs --max-warnings 0 extension scripts
  # D5: JSDoc types, strict, in every file of scripts/lint/tsconfig.json (the extension) and tsconfig.gen.json (the
  # generators); each file opts in with // @ts-check
  check run node scripts/lint/tscheck.mjs
  check run scripts/lint/node_modules/.bin/tsc --noEmit -p scripts/lint/tsconfig.json
  check run scripts/lint/node_modules/.bin/tsc --noEmit -p scripts/lint/tsconfig.gen.json
  # Pinned through PyPI's shellcheck-py, so it runs locally too (not only on CI's preinstalled one)
  check run uvx --from "shellcheck-py==$SHELLCHECK_PY_VERSION" shellcheck native-host/install.sh extension/build-firefox.sh scripts/test.sh scripts/gen/all \
    scripts/e2e/e2e.sh
  # The workflows are valid Actions YAML: a release.yml that doesn't parse runs no checks and publishes nothing
  check run uvx --from "actionlint-py==$ACTIONLINT_PY_VERSION" actionlint -shellcheck= -pyflakes= .github/workflows/*.yml
  # CT1 + CT5: every generated file current (contract, page functions, README's tables) and removal promises ahead of
  # the manifest's version; CT6: every invariant of docs/architecture.md has a test titled with its ID
  check run scripts/gen/all --check
  check run node scripts/lint/invariants.mjs
  # D10's mutants still point at code that exists: each one's text found once (the mutants themselves run weekly in CI
  # and on release: scripts/mutate.py)
  check run python3 scripts/mutate.py --check
fi
for t in js chrome smoke py py39; do want "$t" && layers_found "$t"; done
if want js; then
  node_coverage js
  n=0
  # 300 s: ct4-keys and dispatch-goldens start a node process per golden (18 s normally, over 120 s on a slow CI runner)
  for t in $(picked js); do check run bounded 300 node "$t"; n=$((n + 1)); done
  none_run js "$n"
  # Floors: architecture.md §4.6, the measure minus 2 (4.0.1's CI: lines 98.65, branches 92.34)
  unset NODE_V8_COVERAGE
  node_coverage_report js "${EXT_SRC[@]}" --check-coverage --lines 96 --branches 90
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
    # page-src runs inside the tests' pages, where node can't see it: chrome-bridge.mjs takes V8's precise coverage there
    # (report only, architecture.md §4.6)
    if [[ ${PAGE_COVERAGE:-} == 1 ]]; then scratch page-cov; export BM_PAGE_COVERAGE="$tmp_root/page-cov"; fi
    n=0
    for t in $(picked chrome); do check run bounded 180 node "$t"; n=$((n + 1)); done
    none_run chrome "$n"
    unset NODE_V8_COVERAGE
    node_coverage_report chrome "${EXT_SRC[@]}"
    if [[ ${PAGE_COVERAGE:-} == 1 ]]; then
      unset BM_PAGE_COVERAGE
      check run node extension/test/harness/page-coverage.mjs report "$tmp_root/page-cov"
    fi
  elif [[ ${ALLOW_SKIP_CHROME:-} == 1 ]]; then
    echo "== SKIP chrome suite: no Chrome found (ALLOW_SKIP_CHROME=1)"
  else
    fail "Chrome not found${CHROME:+ at $CHROME}: set CHROME=/path/to/chrome, or ALLOW_SKIP_CHROME=1 to skip the Chrome tests"
  fi
fi
# The real extension, loaded unpacked into Chrome for Testing (branded Chrome ignores --load-extension) with a
# throwaway profile, talking to the real native host (through the profile's own NativeMessagingHosts dir) and the
# server's client: CFT=/path, else @puppeteer/browsers (pinned) downloads chrome@${CFT_VERSION:-stable} into CFT_CACHE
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
    for t in $(picked smoke); do check run bounded 180 node "$t"; n=$((n + 1)); done
    none_run smoke "$n"
  elif [[ ${ALLOW_SKIP_CHROME:-} == 1 ]]; then
    echo "== SKIP smoke: no Chrome for Testing (ALLOW_SKIP_CHROME=1)"
  else
    fail "no Chrome for Testing${CFT:+ at $CFT}: set CFT=/path, let npx download it (needs the network), or ALLOW_SKIP_CHROME=1 to skip"
  fi
fi
# The Python tests' temp dirs (and a default TAB_MANAGER_DIR, which keeps them away from the live hosts' sockets and
# registry) go in the run's private dir. It must be under HOME: the tool golden written with a ~/ path
# (tests/golden/golden.py, <~TMP>) replays only from a scratch dir HOME can name, so when TMPDIR isn't under HOME (CI's
# /tmp, macOS's /var/folders) the Python tests get a private dir of their own there, removed when the run ends
py_home_root=""
under_home() { [[ $(cd "$1" && pwd -P)/ == "$(cd "$HOME" && pwd -P)"/* ]]; }
py_scratch() {
  scratch py
  if [[ -z $py_home_root ]] && ! under_home "$tmp_root/py"; then
    py_home_root=$(mktemp -d "$HOME/bm-test.XXXXXX")
    trap 'rm -rf "$tmp_root" "$py_home_root"' EXIT
  fi
  export TMPDIR="${py_home_root:-$tmp_root/py}"
  export TAB_MANAGER_DIR="${TAB_MANAGER_DIR:-$(mktemp -d "$TMPDIR/tm.XXXXXX")}"
  # A host some test starts without tests/host_proc.py still finds no real browser's folders
  export BROWSER_MANAGE_USER_DATA_DIRS="$TMPDIR/no-browser"
}
if want py; then
  py_scratch
  # COVERAGE=1: run them under coverage.py (mcp-server/.coveragerc; uv fetches it for this run, not a project dependency)
  py=(uv run --locked python3)
  cov=(uv run --locked --with "coverage>=7.10" python3 -m coverage)
  if [[ ${COVERAGE:-} == 1 ]]; then
    export COVERAGE_FILE="$TAB_MANAGER_DIR/.coverage"
    py=("${cov[@]}" run)
  fi
  n=0
  for t in $(picked py); do check run_in mcp-server bounded 300 "${py[@]}" "${t#mcp-server/}"; n=$((n + 1)); done
  none_run py "$n"
  if [[ ${COVERAGE:-} == 1 ]]; then
    check run_in mcp-server "${cov[@]}" combine -q
    check run_in mcp-server "${cov[@]}" report
  fi
fi
# The native host must keep starting on the macOS system Python (3.9): its classes and the shared codecs tested
# in-process under 3.9, then the wire tests with the host under 3.9 (the tests themselves run on the server's Python,
# which needs 3.10+)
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
    n=0
    for t in $(picked py39); do check run bounded 60 "$py39" -B "$t"; n=$((n + 1)); done
    export BM_HOST_PYTHON="$py39"
    for t in $(picked py39-host); do check run_in mcp-server bounded 300 uv run --locked python3 "${t#mcp-server/}"; n=$((n + 1)); done
    none_run py39 "$n"
  elif [[ $what == py39 ]]; then
    fail "no Python 3.9 found: set PY39=/path/to/python3.9"
  else
    echo "== SKIP py39: no Python 3.9 found (set PY39=/path; CI runs it)"
  fi
fi
[[ -z $failed ]] || fail "these failed ($what):$failed"
echo "== all checks passed ($what)"
