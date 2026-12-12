# Browser Tab Manager - MCP Server + Extension

Control browser tabs across Chrome and Edge profiles from terminal/CLI via MCP.

## Architecture

```
┌─────────────┐     ┌─────────────┐     ┌──────────────┐     ┌─────────────┐
│  Claude /   │────▶│ MCP Server  │────▶│ Native Host  │────▶│  Browser    │
│  LLM        │     │ (Python)    │     │ (Python)     │     │  Extension  │
└─────────────┘     └─────────────┘     └──────────────┘     └─────────────┘
                          │                                         │
                 Unix socket (per-profile)                     Chrome APIs
                          ▼                                         ▼
              <run dir>/tab-manager-{browser}-{profile}.sock tabs, groups,
              <run dir>/tab-manager-registry.json            memory, debugger
```

The server and the extension share one contract (`contract/*.json`: every action's traits, payload and reply, the limits,
the shared rules), generated into both; the host relays frames and never looks inside them. The layers, each module's
invariants and how they are tested: [docs/architecture.md](docs/architecture.md).

<!-- BEGIN GENERATED tools (scripts/gen/docs.py, from the tool registry: edit a tool's description, then run scripts/gen/all) -->
## Available MCP Tools (24)

| Tool | What it does (its description) |
|------|------|
| `browser_create_group` | Group tabs under a title (joins an existing group with that title). |
| `browser_get_tabs_ext` | List tabs (tab_id, title, url, group, handle...; id = tab_id until v5.0). Filters: group (exact title), url_contains, title_contains. |
| `browser_close_group` | Close every tab in the group(s) titled name (e.g. tabs opened with open_tabs group=...); refuses a name no group has. |
| `browser_close_by_ids` | Close tabs by id or handle name. Ids already gone are reported, not an error. |
| `browser_open_tabs` | Open URLs as background tabs (optionally in a group, reused by title) and wait for them to load (wait_until=none: don't). Returns a summary, JSON [{tab_id, url, group_id, ready, title}], then {failed} for refused URLs. |
| `browser_tab` | Named tab handle (find or open): the tab bound to name, else an open tab matching url/match (also after a restart renumbered tabs), else url opened in the background. Then use the name as tab_id anywhere. list=true lists handles, forget=true deletes one. Never takes focus. |
| `browser_list_profiles` | List the connected browser profiles. |
| `browser_search_all_tabs` | Search tabs of every connected profile by title or URL substring. |
| `browser_reload_extension` | Reload the extension from disk in one profile (after extension code changes). |
| `browser_tab_report` | Read-only tab reports, kind: cleanup (merged/closed PRs, duplicates, sign-in/search/new-tab pages; safe_to_close_ids), stale (idle over threshold_hours), activity, memory (JS heap, hogs), predictions, decisions (close/keep log), domains. |
| `browser_run_script` | Run JavaScript in a tab's page: raw=true prints only the value (a string verbatim, so JSON.stringify(rows) arrives unescaped); out_path=/abs/file writes the whole result (up to 60 MB; out_encoding=base64 writes a base64 string as bytes). Don't sleep in page JS: use browser_wait_for. The last expression is the result; top-level await/return work; frozen tabs are woken. Results over 20,000 chars are cut. info=true: allowlist + last 20 runs. |
| `browser_read_page` | Accessibility tree of a tab: `role "name" [ref=N]` per element, refs for browser_action/upload/wait_for. filter=all adds headings, landmarks and text. |
| `browser_find` | Find elements by words ("login button", "email") in role, name, value and placeholder: up to 20 lines with refs. |
| `browser_get_page_text` | Readable text of a tab (article/main, else body), or of the element selector/ref names; 8000 chars at a time: the last line gives the offset of the rest. |
| `browser_wait_for` | Use instead of sleep. Wait until an element (selector, ref) or text (case-sensitive if it has a capital) appears (gone=true: disappears) and/or the URL contains url_contains. Up to 600s (over 100s: raise the shell timeout). Hidden tabs get frames unless paint=false. |
| `browser_upload` | Put local files into an &lt;input type=file> (ref or selector), like the user picking them; never click file inputs. expect_* waits for the reaction; `changed` reports it. |
| `browser_download` | Download with a tab's session (cookies, origin) to out_path: a file, or an existing folder (named by the server, else the URL). Give url (absolute, page-relative, blob:, data:) or the element (selector, ref, text). Up to 47.9 MB. Not for POST forms or downloads a navigation starts. |
| `browser_screenshot` | Screenshot a tab (background too): image + saved path. Crop with selector, ref or clip; full_page up to 8000px, tile=true for all of it as several images. |
| `browser_set_viewport` | Emulate a viewport (width x height CSS px, dpr, mobile) on a tab until reset=true (the infobar shows meanwhile). No size and no reset: report the current one. |
| `browser_action` | Act in a tab (background tabs too, no focus change). click by ref, selector, text (any case) or x,y (several: the visible topmost, `hit`); type text (\n = Enter; clear=true replaces); key (Enter, Shift+Tab...); scroll; navigate url; back; forward; reload (hard=true: no cache); dialog (answer alert/confirm/prompt: accept, text); paint (keep a hidden tab rendering ms); visible (hidden tab acts visible and focused for ms, 0 = off: real input, infobar); activate (steals focus: needs allow_focus=true). On hidden tabs type/key are real input, click/scroll synthetic (real=true: real mouse). Navigations, also ones a click/key starts, wait for load and settle (wait_until=none: don't). expect_text (case-sensitive if it has a capital)/selector/url then wait for that result (expect_gone: to vanish); not met in timeout_ms is an error, but the action was sent: don't repeat it blindly. Result: url, title, ready, `changed` (url/title, dialogs, alerts, headings, new tabs; nothing=true). screenshot=true adds one. |
| `browser_debug` | Start, stop or check console + network capture on a tab (last 500 each). reload=true captures from page load; duration_ms stops it after that long. Shows the debugging infobar. |
| `browser_read_console` | Read a tab's console (console.*, exceptions, browser log). Starts capture if off (the first read has only what came since). Shows the debugging infobar. |
| `browser_read_network` | Read a tab's network requests. request_id: that response's body (20KB; out_path writes all of it). Starts capture if off (browser_debug start reload=true catches the page load). Shows the debugging infobar. |
| `browser_sheets_write` | Write Google Sheets cells in a tab and read each back: ok only when all landed (misses retried once). =... is a formula, a leading ' stores text. Sheets dialogs are reported per cell and closed. |

Hidden tools (12: callable with unchanged results, left out of `tools/list`):

- `browser_close_duplicates`: Find and close all duplicate tabs (same URL). Keeps one per URL.
- `browser_record_cleanup`: Record cleanup results for learning: call AFTER closing tabs. The kept tabs are logged as 'kept' decisions (closed tabs are already logged when they close, so `closed` is only counted).
- `browser_smart_cleanup`: Auto-categorize tabs: checks GitHub PR merge status, finds duplicates, sign-in pages, search results, one-time tabs. Returns categorized report with tab IDs ready for closing.
- `browser_get_memory`: Get memory usage per tab with memory hog detection. Returns tabs sorted by memory.
- `browser_get_tab_activity`: Get tab activity data: open duration, last visited, idle time for each tab.
- `browser_get_stale_tabs`: Find tabs not visited in X hours. Default threshold is 2 hours.
- `browser_get_decision_log`: Get raw decision log (last 500 tab close/keep decisions with features).
- `browser_get_domain_stats`: Get per-domain aggregates: close rate, avg lifespan, avg activations.
- `browser_get_predictions`: Get dispose probability for all current tabs. Shows which tabs the model predicts you'll close.
- `browser_script_info`: Read-only: the script allowlist and the last 20 script runs (url, code, ok/error).
- `browser_batch`: Run up to 50 browser tools in one round trip, in order: each action is {tool, args} with the same args you'd pass that tool directly. Outputs (screenshots included) come back labelled by step. Stops at the first failing step unless stop_on_error=false. A top-level profile applies to every step that doesn't set its own.
- `browser_record`: Record what happens in a tab as a GIF storyboard. start grabs a first frame; after that every screenshot of the tab (including the automatic one after each browser_action) becomes a labelled frame, with a red circle where clicks landed. stop pauses, export writes the GIF (≤960px wide, ~0.8s per frame), status reports frame count. No video: frames only appear when screenshots are taken.
<!-- END GENERATED tools -->

All hidden tools but `browser_record` go in v5.0: the old report tools are `browser_tab_report kind=...`,
`browser_script_info` is `browser_run_script info=true`, `browser_record_cleanup` is what `bm` uses.

Every `tab_id` takes a tab id or a `browser_tab` handle name. Shell-typed values are coerced to the schema (`--text=5551234` arrives as
the string `"5551234"`, `--tab_ids=1,2,3` as a list); mcp-call already turned `1.10` into `1.1`, so quote it as JSON (`--text='"1.10"'`).
Unknown arguments and tool names are errors that name what you probably meant.

Note: before #55 (2026-10-19), typing several refs into the Sheets name box could leave junk *named ranges* (e.g. `A1F25H25I25J25`) in sheets edited with `browser_action`; check Data > Named ranges there. `browser_sheets_write` only presses Enter once the name box holds exactly the requested ref.

Focus-changing calls (`activate`, `open_tabs active=true`) need `allow_focus=true`.

In-page tools load a tab that has no page yet (restored after a browser restart, or discarded) before they run, one tab at
a time, and say so in the result's `loaded` field.

File paths the caller gives (`out_path` of `browser_run_script` / `browser_read_network` / `browser_download`, `path` of `browser_screenshot` / `browser_record` export, `browser_upload` paths) may not be hidden (any path part starting with `.`, e.g. `~/.zshrc`, `~/.ssh/...`) or under `~/Library` (macOS) or a non-hidden `$XDG_CONFIG_HOME` / `$XDG_DATA_HOME` / `$XDG_STATE_HOME` / `$XDG_RUNTIME_DIR` (Linux; the default `~/.config` and `~/.local` are hidden already; one set to the home, a temp dir like `/tmp`, or a folder above them is ignored) or the server's run dir, also after following symlinks or another name for the same folder. Writes never replace an existing file unless the call passes `overwrite=true` (then through a temp file and a rename), never replace an executable one, and leave the file 0600; on macOS, page bytes (`browser_download`, `out_path` of `browser_run_script` / `browser_read_network`) get `com.apple.quarantine`, as a browser's downloads do. `browser_upload` reads by the same rule only: any other file you can read can be uploaded into a page, as if picked in its file dialog. The server's own default screenshot and recording files in its run dir are exempt.

Failed calls come back as MCP errors (`isError`): the `Error: ...` text first, then any extra fields the extension or transport reported (`retryable`, `extension_alive`, `frozen`, `unsupported`...) as a JSON line.

All extension-based tools take `--profile`: the name you gave the profile in the popup (e.g. `--profile=work`, set it in the field next to the profile badge) or its ID (`edge-54f24d93`). Leaving it out fails at once with the list of connected profiles.

## Setup

### 1. Install Extension
1. Open `edge://extensions` or `chrome://extensions`
2. Enable "Developer mode"
3. Click "Load unpacked" → select `extension/` folder
4. Repeat for each browser profile you want to manage

### 2. Install Native Host
```bash
cd native-host
./install.sh
```
This registers the native messaging host for Chrome and Edge (macOS paths under `~/Library/Application Support`; it asks for the extension ID).

The browser runs `native-host/host.py` directly through its first line, `#!/usr/bin/env python3`, with a minimal PATH (`/usr/bin:/bin:/usr/sbin:/sbin`), so on a Mac that is usually `/usr/bin/python3`, the system Python 3.9 from the Xcode command line tools. install.sh warns when that finds no Python 3.9+; then install the tools (`xcode-select --install`) or put a full interpreter path on that line. host.py needs only the standard library and runs on Python 3.9+ (CI runs it under 3.9 on Linux and under `/usr/bin/python3` on macOS).

### 3. Configure MCP Server
Add to Claude settings:
```bash
mcp-call --add browser-manage uv run --directory /path/to/browser-manage/mcp-server server.py
```

Or manually in `~/.claude/settings.json`:
```json
{
  "mcpServers": {
    "browser-manage": {
      "command": "uv",
      "args": ["run", "--directory", "/path/to/browser-manage/mcp-server", "server.py"]
    }
  }
}
```

## Multi-Profile Support

Each browser profile generates a unique ID (stored in `chrome.storage.local`) and registers itself in the registry. The native host listens on a per-profile socket. All of it lives in one private (0700, ownership-checked) per-user run dir:

```
~/Library/Application Support/tab-manager/   # macOS; elsewhere $XDG_RUNTIME_DIR/tab-manager or ~/.local/state/tab-manager
├── tab-manager-registry.json                # profiles with a live host (+ .lock)
├── tab-manager-edge-<profile-id>.sock       # one per browser profile
├── tab-manager-host.log                     # host log (+ .1 once it passes 5MB)
└── tab-manager-shot-*.jpg, tab-manager-rec-* # default screenshot / recording files, pruned after a day
```

A socket path that would pass the 104-byte AF_UNIX limit (a long home dir) goes to `/tmp/tab-manager-<uid>/` instead (also 0700 and ownership-checked); the registry records where. `TAB_MANAGER_DIR` overrides the run dir (the tests use it).

## Memory Hog Detection

Tabs are flagged as memory hogs via two methods:
- **URL patterns**: Known heavy sites (GCP Logs, BigQuery, Figma, IDEs, monitoring tools)
- **Actual memory**: Tabs using >100MB JS heap (measured via Chrome Debugger API)

## Files

```
browser-manage/
├── contract/                  # the facts both sides use, written once: actions.json (each action's traits, payload,
│                              #   reply and budget), sub_actions.json (browser_action's), limits.json, rules.json
├── extension/                 # Edge/Chrome extension (MV3, module service worker); no build step
│   ├── manifest.json          # the only place the version lives (pyproject reads it from here)
│   ├── src/worker.js          # L5 entry: the native port, popup messages, alarms
│   ├── src/dispatch.js        # L4 the guards from the contract's traits, then the handler; never rejects
│   ├── src/registry.js        # L4 ACTIONS = the contract's actions joined with the features' handlers, checked at import
│   ├── src/features/          # L3 one module per area: action/ (browser_action as one pipeline), read, upload, capture,
│   │                          #   script, download, debug, handles, tabs, tracking/, profile, runtime; none imports another
│   ├── src/services/          # L2 mechanisms features share: loader (one tab loads at a time), observe, paint, visible,
│   │                          #   viewport, dialog, targets, wait, navigation, report, evaluate
│   ├── src/platform/          # L1 the only modules that touch chrome.*, one owner per namespace: cdp (debugger: refcounted
│   │                          #   sessions, owned pins), scripting, tabs (tabs/windows/groups; focusTab), store, native, runtime
│   ├── src/core/              # L0 pure: errors (fail, classify), async, numbers, urls, keys, classifier, allowlist, diff, traits
│   ├── src/gen/               # GENERATED, checked in: contract.js (scripts/gen/contract.mjs), page.js (scripts/gen/page.mjs)
│   ├── page-src/              # in-page functions (serialized into tabs) by caller; lib/: their helpers, written once;
│   │                          #   server/: the ones the MCP server runs in a page (Google Sheets)
│   ├── popup/                 # popup.html; api.js (its only chrome.* use), state.js, views.js (escaping html tag), main.js
│   └── test/                  # harness/ (FakeChrome, virtual clock, golden replay), unit/, component/, chrome/, smoke/,
│                              #   golden/ (extension answers recorded on 3.5.0)
├── native-host/
│   ├── host.py                # native messaging <-> Unix socket; Python 3.9-safe (the macOS system Python runs it)
│   ├── bm_host/               # its classes, one per module: link, clients, pending, registry, listener, log, host
│   ├── bm_shared/             # GENERATED copies of mcp-server/browser_manage/shared/ (run dir, wire codecs, contract)
│   └── install.sh             # registers the host for Chrome and Edge (macOS)
├── mcp-server/
│   ├── server.py, bm.py       # entry shims: browser_manage.app (the MCP server), browser_manage.cli (bm, the owner's CLI)
│   ├── browser_manage/
│   │   ├── app.py, cli.py     # MCP wiring with a bounded pool; bm's commands (profile aliases from BROWSER_MANAGE_ALIASES)
│   │   ├── tools/             # @tool handlers (args, ctx) -> Content, sync, one module per area; registry, pipeline (one
│   │   │                      #   path for server, batch and composition), context (ToolContext, ask), args, schemas, handles
│   │   ├── analysis/          # cleanup categories, PR status (gh), the dispose classifier
│   │   ├── files/             # the path policy for caller-given paths, safe writes, the run dir's own files
│   │   ├── transport/         # the profiles registry, the socket, the client (recovery, resend), budgets
│   │   ├── core/              # results (Content/Failed), the one clamp, the clock, the extension port type, profiles
│   │   ├── shared/            # 3.9-safe run dir + wire codecs (copied to the host), GENERATED contract.py
│   │   └── gen/               # GENERATED page_fns.py: page-src/server/ functions as strings, called with js_call
│   └── tests/                 # fakes.py (FakeExtension, FakeClock), unit/, component/, integration/, golden/ (tool
│                              #   results recorded on 3.5.0, CHANGES.md: the approved differences)
├── scripts/
│   ├── test.sh                # every check, by target; CI runs the same targets
│   ├── gen/                   # dev-only generators, `scripts/gen/all [--check]`: contract.mjs, page.mjs, docs.py
│   ├── lint/                  # pinned ESLint and tsc (package-lock.json), their configs, and the repo's own checks:
│   │                          #   tscheck.mjs (D5), invariants.mjs (CT6), py_numbers.py (§3.8)
│   ├── mutants.json, mutate.py # the curated mutants (docs/architecture.md §4.7) and their runner
│   └── e2e/                   # the live e2e (manual, merger-only): e2e.sh + site/
├── docs/architecture.md       # the design: layers, modules and their invariants, testing, migration, decisions
├── docs/releasing.md          # release steps, and the evidence a release PR carries
├── CHANGELOG.md               # one section per release
└── .github/workflows/         # ci.yml (every PR and push to main, weekly; mutants weekly), release.yml (on a v* tag:
                               #   checks and mutants, the zip smoke-tested, then a draft release published last)
```

## Debug

```bash
# Check native host logs (macOS run dir; see Multi-Profile Support for other systems)
tail -f ~/Library/Application\ Support/tab-manager/tab-manager-host.log

# Check active profiles
python3 -m json.tool ~/Library/Application\ Support/tab-manager/tab-manager-registry.json

# Test a specific profile (tool output is already JSON: pipe it straight to jq / python3 -m json.tool;
# mcp-call's -o flag is only for --servers / --tools / --search)
mcp-call browser-manage browser_get_tabs_ext --profile=work | python3 -m json.tool
```

## Development

Needs [uv](https://docs.astral.sh/uv/), Node 22.13 or newer (npm/npx included; CI runs the browserless tests on 22.13 and
everything on 24), and Google Chrome for the headless-Chrome tests (found at the macOS path or as
`google-chrome`/`chromium` on PATH; `CHROME=/path` overrides). The product itself is macOS-only (install.sh writes the
macOS NativeMessagingHosts paths); the tests also run on Linux.

```bash
scripts/test.sh            # everything: lint, js, chrome, smoke, py, and py39 when a Python 3.9 is found
scripts/test.sh lint       # ruff, mypy --strict, ESLint and tsc (scripts/lint, pinned), shellcheck, the style gates;
                           #   scripts/gen/all --check (generated files and README's tables current, CT1/CT5) and
                           #   scripts/lint/invariants.mjs (every invariant in docs/architecture.md has a test, CT6)
scripts/test.sh js         # extension/test/{unit,component}: node, no browser (FakeChrome, the virtual clock, goldens)
scripts/test.sh chrome     # extension/test/chrome: a throwaway headless Chrome; a missing Chrome fails unless ALLOW_SKIP_CHROME=1
scripts/test.sh smoke      # extension/test/smoke: the unpacked extension in Chrome for Testing (CFT=/path, else downloaded
                           #   once by @puppeteer/browsers into ~/.cache/browser-manage; CFT_CACHE moves it) with the real
                           #   native host and the server's client (BM_PYTHON: a Python 3.10+, default python3;
                           #   EXT_DIR loads another unpacked copy, e.g. the unzipped release)
scripts/test.sh py         # mcp-server/tests/{unit,component,integration} (TAB_MANAGER_DIR keeps them off the live sockets)
scripts/test.sh py39       # the host's classes and the shared codecs under Python 3.9, then the host under 3.9 on the
                           #   wire (PY39=/path, else python3.9 or /usr/bin/python3)
scripts/test.sh list       # every test file and the target that runs it
python3 scripts/mutate.py  # the curated mutants: each must make its named tests fail (CI: weekly, and on release)
```

Test files are found by glob, one layer per directory, and CI calls these same targets, so a new test file runs in CI
without editing the workflow; `scripts/gen/all` then adds it to the table below. A failing file doesn't stop the run: every
failure is listed at the end. `SKIP_TESTS="a.test.mjs ..."` skips named files (CI skips capture.test on Linux, where
headless Chrome never paints a hidden tab); `ONLY_TESTS="..."` runs only those (by name or repo path). The run's temp files
go in one dir under `$TMPDIR`, removed at the end. No GNU coreutils needed: without `timeout` the script bounds each test
with a perl watchdog.

Tests wait on conditions, not time: browserless JS tests run on a virtual clock (`extension/test/harness/virtual-clock.mjs`:
timers and `Date` advance 1ms per event-loop turn, so a 1s wait is measured exactly and takes no real time), Python tests on
`tests/fakes.FakeClock` through the injected `Clock`; only the integration and Chrome tests see real time, with ceilings far
from the failure. No test patches a module global or reads source text: handlers get a `ToolContext` (Python) or run
through `dispatch` on FakeChrome (JS). The goldens (`mcp-server/tests/golden/`, `extension/test/golden/`) were recorded on
3.5.0 and pin every tool result and extension answer; a golden changes only with an approved row in
`mcp-server/tests/golden/CHANGES.md`.

`COVERAGE=1 scripts/test.sh py` runs the Python tests under coverage.py with branch coverage (host and server
subprocesses included) and fails under 90% (`mcp-server/.coveragerc`); CI does this on Python 3.13. `COVERAGE=1` with
`js` or `chrome` prints a c8 report of `extension/src` without its generated files; `js` fails under 85% of lines (CI's
node-unit job).

Generated files are checked in, so the unpacked extension and `uv run` need no build step: `scripts/gen/all` writes them
(`contract/*.json` → `src/gen/contract.js`, `browser_manage/shared/contract.py` and the host copies; `page-src/` →
`src/gen/page.js` and `browser_manage/gen/page_fns.py`, each in-page function with the helpers it uses copied in; the tool
registry and the test tree → the tables in this README), and `--check` says what is stale. Read and measure the sources:
the generated files repeat the helpers on purpose.

Style gates (fail the lint target; none is suppressed): 120 columns, functions of at most 40 lines, complexity 10, at most 6
parameters, no magic numbers in `extension/src` (a named constant or the contract's), `// @ts-check` with JSDoc types
under `tsc --strict`, ruff and `mypy --strict`. Generated files and tests are not measured.

The mutants (`scripts/mutants.json`, `scripts/mutate.py`) are the behaviours a review once found unpinned: each entry
breaks one on purpose and names the tests that must fail. `mutate.py` works in a throwaway copy of the tree, runs each
named test once unmutated first, and exits 1 when a mutant survives.

The live e2e (`scripts/e2e/e2e.sh`, its pages in `scripts/e2e/site/`) drives the installed server against the owner's
browser, one background tab in the personal profile: manual, run once per release by whoever merges, never by CI.

<!-- BEGIN GENERATED tests (scripts/gen/docs.py, from `scripts/test.sh list` and each file's header: edit the header, then run scripts/gen/all) -->
| Test | Target | What it checks (its header) |
|------|------|------|
| `extension/test/unit/contract.test.mjs` | js | The contract (docs/architecture.md §1.2–1.3, §3.2, §4.3): contract/*.json is the one place the facts both sides use live; scripts/gen/contract.mjs writes extension/src/gen/contract.js, mcp-server/browser_manage/shared/contract.py and its copy in native-host/bm_shared/ from it, and refuses a contract that breaks a timeout or size inequality (BU1–BU5) or misses a trait (CT2); scripts/gen/all --check exits 1 naming a stale file (CT1). |
| `extension/test/unit/core-allowlist.test.mjs` | js | core/allowlist.js (spec §2.1 L0): hostAllowed(host, list), the script allowlist rule run_script and download apply. |
| `extension/test/unit/core-async.test.mjs` | js | core/async.js (spec §2.1 L0, §3.3): withTimeout bounds a promise and leaves no timer behind once it settled (frame pumps call it in hot loops); serialByKey/serialQueue run calls for one key one after another, a failure not stopping the next; mapLimit keeps at most n calls in flight and the results in the items' order. |
| `extension/test/unit/core-classifier.test.mjs` | js | core/classifier.js (spec §2.1 L0): what the popup and the worker share about tabs: the memory-hog list, a tab's feature vector, and the dispose classifier (nearest centroid over the decision log, with a cold start). |
| `extension/test/unit/core-diff.test.mjs` | js | core/diff.js (spec §2.1 L0): diffState(before, after, extras), what an action changed on the page from two page snapshots ({url, title, dialogs, notes, target, focus, elements, text}, or {url, title, failed} when one failed) and what was heard meanwhile (extras: jsDialog, newTabs, closed). |
| `extension/test/unit/core-errors.test.mjs` | js | core/errors.js (spec §2.1 L0, §3.1): fail() makes a frozen, branded Failure from a message and failure fields; toWire turns it into BASE's wire answer ({error, ...fields}, error first) and leaves data alone; classify(thrown, action) turns whatever a handler throws into a Failure and never throws itself. |
| `extension/test/unit/core-keys.test.mjs` | js | core/keys.js (spec §2.1 L0): the key events real CDP input sends, as a US keyboard would. |
| `extension/test/unit/core-urls.test.mjs` | js | core/urls.js and core/numbers.js (spec §2.1 L0): which pages the browser keeps extensions out of (rules.browserPage in the contract), a URL's domain, the two url/pendingUrl precedences (the only place that reads pendingUrl), and the one clamp. |
| `extension/test/unit/ct6-invariants.test.mjs` | js | [CT6] (spec §4.3, §4.5): every invariant ID in docs/architecture.md appears in some test title ("[ID] &lt;behaviour>"); scripts/lint/invariants.mjs is the checker. |
| `extension/test/unit/layers.test.mjs` | js | The extension's layers (spec §1.4, §3.8), from the `import … from` lines of extension/src (no dependencies): L0 core/, gen/ (pure) L1 platform/ (the only chrome.* users) L2 services/ L3 features/ L4 dispatch.js, registry.js L5 worker.js A module imports only its own layer or lower; a feature imports no other feature (modules of one feature's own folder may import each other); no import cycles; each chrome.* namespace has one owner module (debugger: platform/cdp.js, scripting: platform/scripting.js, tabs/windows/tabGroups: platform/tabs.js, storage: platform/store.js, runtime.connectNative: platform/native.js), other chrome.* only in platform/ and worker.js; `.pendingUrl` only in core/urls.js; L0 imports with no chrome at all and starts nothing at import. |
| `extension/test/unit/page_gen.test.mjs` | js | scripts/gen/page.mjs (spec §1.3: BASE's gen-page.mjs moved, same grammar and errors) writes extension/src/gen/page.js from extension/page-src, and, from page-src/server/, mcp-server/browser_manage/gen/page_fns.py (D7: the server's in-page sources as Python strings, 3.9 syntax). |
| `extension/test/unit/page_keys.test.mjs` | js | The no-debugger channel's key tables (page-src/lib/input.js keyChord: in-page code can't import core/, so they are a second copy) against the CDP channel's (src/core/keys.js keyEvent), over every key name, alias, printable ASCII character and a few others, each bare and under 12 modifier prefixes (odd ones too): the same key, code, modifier bits and bare-modifier bit wherever keyEvent takes the spec. |
| `extension/test/unit/page_text.test.mjs` | js | page-src/lib/text.js (spec §2.1 page-src): normText and textMatch, the one text matcher behind click text=, wait_for/expect_text and find's fallback, loaded straight from page-src (a lib file is a plain ES module). |
| `extension/test/unit/popup.test.mjs` | js | The popup's modules in node (spec §2.1 popup/, §3.5): api.js's contract, found through its exports (a failure reply throws, a good one doesn't), PU1 for views.js's `html` tag (interpolated strings escaped), PU4 (two allowlist edits at once both land: api.updateAllowlist is one read-modify-write at a time), PV2 (importing the modules and using the api reaches no network API: fetch, XHR, WebSocket, EventSource, sendBeacon and Image are fakes that record), and PV1: no URL literal in extension/{src,page-src,popup} or mcp-server/browser_manage outside the allowlist (comments, docs.google.com paths used on the open tab, names reserved for examples and tests). |
| `extension/test/unit/popup_state.test.mjs` | js | BASE's popup.test.mjs assertions on the popup's pure helpers (spec §4.8: re-homed before WS7 deletes preview.js), against popup/state.js: temperature thresholds, stale tabs and their idle minutes, duplicates (the first of a URL kept), and the dispose classifier's cold start and picks. |
| `extension/test/unit/se2-eval.test.mjs` | js | [SE2] (spec §3.4, §1.4): no code the extension hands the page is built from a template literal outside pageCall() (gen/page.js functions applied to JSON-encoded arguments). |
| `extension/test/component/ct4-keys.test.mjs` | js | [CT4] extension side (spec §4.3): every extension golden (extension/test/golden, recorded on BASE) runs through the rewrite's worker and dispatch with its payload wrapped in a Proxy that records which keys the extension reads; the keys read must be among the action's declared payload keys in the contract (contract/actions.json through the generated src/gen/contract.js). |
| `extension/test/component/dispatch-focus.test.mjs` | js | Focus (spec §3.6): the user's window and tab change focus only in platform/tabs.focusTab, and only on paths dispatch gates by the contract's focus traits: openTabs {whenKey: active} (dispatch), sub-action activate (the action pipeline, after validation, as BASE: AC4). |
| `extension/test/component/dispatch-goldens.test.mjs` | js | The extension goldens (spec §4.2b, extension/test/golden: recorded on BASE) replayed through the rewrite's worker and dispatch (dispatch-golden-entry.mjs), one child process per case, a few at a time: results byte for byte (key order included), the mutating chrome calls in order, the virtual elapsed time where a case says timing: exact (test/harness/golden.mjs compare). |
| `extension/test/component/dispatch-registry.test.mjs` | js | src/registry.js (spec §2.1 L4, §4.3 CT3, JS side): ACTIONS = the contract's actions joined with the features' handlers, checked at import both ways: a contract action without a handler, or a handler the contract doesn't name, throws naming it, so the worker fails at start (the smoke and unit tests see it) instead of answering "Unknown action" in the field. |
| `extension/test/component/dispatch-worker.test.mjs` | js | src/worker.js (spec §1.4 L5, §2.1 L4/L5): what it wires at import, seen from outside. |
| `extension/test/component/dispatch.test.mjs` | js | src/dispatch.js (spec §2.1 L4/L5) on FakeChrome, through the worker: dispatch(action, payload, ctx) → the wire value, guards in BASE's order: unknown action · source (a popup-only action refused from native) · browser-page refusal (inPage) · focus gate (focus trait) · ensureLoaded (inPage) · run · normalise (Failure → wire, gone rewrite, `loaded` note) / classify(throw). |
| `extension/test/component/features-action.test.mjs` | js | features/action/ (spec §2.1 L3: browser_action as one pipeline) through dispatch on FakeChrome. |
| `extension/test/component/features-capture.test.mjs` | js | features/capture.js (spec §2.1 L3, §3.7) through dispatch on FakeChrome. |
| `extension/test/component/features-debug.test.mjs` | js | features/debug.js (spec §2.1 L3: debugCapture, readConsole, readNetwork) through dispatch on FakeChrome. |
| `extension/test/component/features-download.test.mjs` | js | features/download.js (spec §2.1 L3: download) through dispatch on FakeChrome. |
| `extension/test/component/features-handles.test.mjs` | js | features/handles.js (spec §2.1 L3) through dispatch on FakeChrome: tabHandle (browser_tab), resolveTab (a handle name in another tool's tab_id) and the getTabs rows' `handle`. |
| `extension/test/component/features-read.test.mjs` | js | features/read.js and features/upload.js (spec §2.1 L3) through dispatch on FakeChrome. |
| `extension/test/component/features-review.test.mjs` | js | WS2 cross-review regressions on one worker (spec §3.3, §3.6): the tab event that wakes the worker reaches a bound handle (the handle listeners wait for the startup read); two gets of a new handle name at once open one tab (one name's gets run one after another); a call whose ctx names no source gets the agent gates (fail closed); a closed tab on host `__proto__` gets its own domain stats and never touches Object.prototype. |
| `extension/test/component/features-script.test.mjs` | js | features/script.js (spec §2.1 L3: runScript, getScriptInfo) through dispatch on FakeChrome. |
| `extension/test/component/features-tabs.test.mjs` | js | features/tabs.js (spec §2.1 L3, §3.7) through dispatch on FakeChrome. |
| `extension/test/component/features-tracking.test.mjs` | js | features/tracking/ (spec §2.1 L3, §3.3) through the worker on FakeChrome. |
| `extension/test/component/native.test.mjs` | js | platform/native.js (spec §2.1 L1, WS4): the native port to the host. |
| `extension/test/component/platform-cdp-missing.test.mjs` | js | platform/cdp.js in a browser without chrome.debugger (spec §2.1 C10, Firefox-based ones): every entry that needs it rejects with DebuggerUnavailableError('missing'), which classify turns into BASE's refusal with unsupported: true; subscriptions are no-ops. |
| `extension/test/component/platform-cdp-start.test.mjs` | js | platform/cdp.js at worker start (spec §2.1 C9): Chrome may have kept this extension's attachments across a worker restart, with their infobar, emulation and screencast, which nothing in the new worker owns. |
| `extension/test/component/platform-cdp.test.mjs` | js | platform/cdp.js (spec §2.1 L1, §3.3) on FakeChrome: the one owner of chrome.debugger. |
| `extension/test/component/platform-scripting.test.mjs` | js | platform/scripting.js (spec §2.1 L1) on FakeChrome: the one owner of chrome.scripting. |
| `extension/test/component/platform-store.test.mjs` | js | platform/store.js (spec §2.1 L1, §3.3) on FakeChrome: the one owner of chrome.storage. |
| `extension/test/component/platform-tabs.test.mjs` | js | platform/tabs.js (spec §2.1 L1, §3.6) on FakeChrome: the one owner of chrome.tabs, chrome.windows and chrome.tabGroups. |
| `extension/test/component/services-dialog.test.mjs` | js | services/dialog.js (spec §2.1 L2) on FakeChrome: JS dialogs around browser_action. |
| `extension/test/component/services-loader.test.mjs` | js | services/loader.js (spec §2.1 L2, §3.7) on FakeChrome: ensureLoaded(tabId) loads a tab the browser discarded or never loaded since its restart, one tab at a time browser-wide (attaching to many unloaded tabs at once stalled the owner's 150-tab browser), and answers BASE's note, or null when there was nothing to load. |
| `extension/test/component/services-navigation.test.mjs` | js | services/navigation.js (spec §2.1 L2) on FakeChrome: the wait after a navigation. |
| `extension/test/component/services-observe.test.mjs` | js | services/observe.js (spec §2.1 L2) on FakeChrome: watching a tab around an action. |
| `extension/test/component/services-paint.test.mjs` | js | services/paint.js (spec §2.1 L2) on FakeChrome: frames for hidden tabs and the waits after a load. |
| `extension/test/component/services-report.test.mjs` | js | services/report.js (spec §2.1 L2; result shapes in quality/rewrite-spec.md §2.3) on FakeChrome: an action with its change report. |
| `extension/test/component/services-targets.test.mjs` | js | services/targets.js (spec §2.1 L2) on FakeChrome: what an action targets. |
| `extension/test/component/services-visible.test.mjs` | js | services/visible.js and services/viewport.js (spec §2.1 L2, §3.3) on FakeChrome: two modes that live in a pinned debugger session. |
| `extension/test/component/services-wait.test.mjs` | js | services/wait.js (spec §2.1 L2) on FakeChrome: waitFor(tabId, { selector \| ref \| text \| urlContains, gone, timeoutMs, paint }) polls the page from the worker (hidden tabs throttle in-page timers) until the condition holds or the time is up. |
| `extension/actions.test.mjs` | js | browser_action as one pipeline (validateAction → normalizeAction → resolveTarget → runInput → reportAround), browserless, against a chrome stub with a fake page: every validation row (none of them touches chrome.*), the normalized payload, which input channel each tab state takes and the mode its result names, text-click marks and their release, the DOM fallback's texts, the result's key order (agents parse it), expectation errors, and the limits the clamps use. |
| `extension/cdp.test.mjs` | js | Debugger session manager: shared attach, no detach under a concurrent caller, keep=false, timeout drop, error passthrough. |
| `extension/debug.test.mjs` | js | Folds fake CDP events through the console/network reducer; no browser needed. |
| `extension/download.test.mjs` | js | download.js against a chrome stub with no debugger: timeout_ms is one budget for finding the element and fetching it (the server's wait is timeout_ms plus a margin, not twice it). |
| `extension/golden.test.mjs` | js | Extension goldens (spec §4.2b): a dispatch on FakeChrome answers every golden in extension/test/golden exactly as recorded: results byte for byte, mutating calls in order (sorted argument keys, generated ids normalized), elapsed virtual time where a case says timing: exact (test/harness/golden.mjs compare). |
| `extension/handles.test.mjs` | js | Named tab handles (handles.js) against a chrome stub: open, bind, find by match and group, a browser restart that renumbers the tabs, closed tabs, tab events, list/forget, getTabs' handle column, eviction past 100. |
| `extension/keys.test.mjs` | js | Key tables and the CDP key events built from them (src/keys.js is pure, no browser or chrome stub needed). |
| `extension/observe.test.mjs` | js | The change report's diff (diffState), pure: snapshots in, `changed` out. |
| `extension/page_gen.test.mjs` | js | In-page functions are written once in extension/page-src; scripts/gen-page.mjs copies the shared helpers each one uses into its body (they run serialized inside tabs, so they can't import), writing extension/src/page.js. |
| `extension/popup.test.mjs` | js | The popup (preview.js) under a minimal DOM + chrome stub: its pure helpers (stale, disposable, duplicates, temperature, escaping) and what it renders, including a hostile tab title that must stay text. |
| `extension/read.test.mjs` | js | read.js and upload.js against a chrome stub with no debugger: wait_for on a page that never takes scripts says why, an expectation that could not be checked says so instead of "did not match", and an upload with no answer is an error. |
| `extension/registry.test.mjs` | js | Imports the service worker modules against a minimal chrome stub; checks the action registry and the focus gate. |
| `extension/script.test.mjs` | js | run_script's allowlist gate where it is called (runScript), against a chrome stub: a tab on a host the allowlist doesn't name is refused before any script runs, subdomains and the default are allowed, and a tab that navigated to another host between the check and the run is refused on the debugger path and on the page-eval fallback. |
| `extension/shared.test.mjs` | js | The pieces the popup and the worker share (src/shared.js): lists, duplicate rule, dispose-classifier maths. |
| `extension/tabs.test.mjs` | js | The tab-management core against a chrome.tabs/tabGroups stub: getTabs, closeTabs (and how its closes are logged), createGroup/addToGroup, activity, stale tabs, checkpoint. |
| `extension/tracking.test.mjs` | js | Decision log + domain stats under bulk tab closes: no lost writes, reads flush the queue first, log capped. |
| `extension/host_allowed.test.js` | js | Pulls the real hostAllowed out of src/script.js (an ES module that touches chrome.* on import, so read the source). |
| `extension/test/chrome/page_fns.test.mjs` | chrome | The in-page functions as the generator writes them (extension/src/gen/page.js, and the server's sources in mcp-server/browser_manage/gen/page_fns.py), called by name in a real page served from 127.0.0.1 (spec §2.1 page-src, §4.4's PS fixtures): PS1 which element click text= marks, PS2 DOM type with clear, PS3 pageEval running code once, W1 one matcher (lib/text.js): click text= and wait_for agree on lower-case needles and keep v3.5.0's case split on capitals, every server function parsing in a page and the five Sheets functions behaving as BASE's snippets (D7, called through page_fns.js_call), and PV3 (no page function writes to the page's console). |
| `extension/test/chrome/parity.test.mjs` | chrome | The real-browser parity sweep (spec §4.4, AC3): every field browser_action's input sub-actions honour (contract sub_actions.json `honors`) is driven through the action pipeline on three channels against one fixture page, and must change the page the same way on each, or be excused by its `domLimits` reason on the channel that can't: cdpVisible debugger present, background tab in visible mode (frames streamed, the tab never focused) cdpHidden debugger present, background tab: mouse input takes the DOM path, keys and text go in as CDP input dom no chrome.debugger at all: every input is synthetic DOM events through chrome.scripting The fixture exposes each effect: the clicked element (and isTrusted), double and context clicks, the mouse buttons pressed, a keydown log with modifiers, field values, submits, window and box scroll positions. |
| `extension/test/chrome/popup.test.mjs` | chrome | The popup (extension/popup/popup.html, spec §2.1 popup/) in a real page: the extension directory served from 127.0.0.1 (module scripts don't load from file://), a chrome.* stub injected before its scripts run that answers the worker's actions and keeps storage, and every request the page makes watched over CDP. |
| `extension/capture.test.mjs` | chrome | Drives the real capture/viewport/actions modules against a throwaway headless Chrome with two tabs: tab 1 is a normal (visible) target, tab 2 a background target, which Chrome reports as hidden and which reproduces the hidden-tab input hang. |
| `extension/page.test.mjs` | chrome | Drives the real read/actions/capture modules against a throwaway headless Chrome: chrome.scripting and chrome.debugger are stubbed onto one CDP connection to a local test page. |
| `extension/test/smoke/extension.smoke.mjs` | smoke | The real extension, loaded unpacked into a throwaway headless Chrome for Testing profile (branded Chrome ignores --load-extension), with the rewrite's real native host (native-host/host_next.py until WS7's swap makes it host.py): Chrome starts the host from the throwaway profile's own NativeMessagingHosts dir (Chromium's user-level dir), the worker identifies itself, the host registers in a temp run dir, and the server's real transport (browser_manage.transport.client.ExtensionClient) sends ping and getTabs through it. |
| `extension/extension.smoke.mjs` | smoke | The real extension, loaded unpacked into a throwaway headless Chrome for Testing profile (branded Chrome ignores --load-extension): the manifest is accepted, the module service worker starts with its whole import graph, and the ACTIONS registry answers an extension page through the real chrome.runtime messaging, as the popup uses it. |
| `mcp-server/tests/unit/test_budget.py` | py | transport/budget.budget_s against BASE's recorded IPC waits and the contract's budget formula (TR3). |
| `mcp-server/tests/unit/test_core.py` | py | core/: results (R1), the one clamp, the clock. |
| `mcp-server/tests/unit/test_docs.py` | py | [CT5] README's tables are docs.py's; removal promises name a later version. |
| `mcp-server/tests/unit/test_host.py` | py, py39 | The native host's classes in-process (ExtensionLink, ClientHub, Pending, RegistryFile, Listener, Log, Host), stdlib only: runs on Python 3.9. |
| `mcp-server/tests/unit/test_layers.py` | py | The server package's layers (spec §1.5) and its layout rules (X1, X2, the one clamp), from each module's AST. |
| `mcp-server/tests/unit/test_policy.py` | py | files/policy.py: the path policy every caller-given path passes, read or write (F1-F4). |
| `mcp-server/tests/unit/test_shared.py` | py, py39 | shared/runtime.py and shared/wire.py, both copies (the server's and native-host/bm_shared/), stdlib only: runs on Python 3.9 too. |
| `mcp-server/tests/unit/test_store.py` | py | files/store.py: safe writes (F5-F8) and the run dir's own files (F9). |
| `mcp-server/tests/unit/test_transport.py` | py | transport/ (profiles, sock, client) on a FakeClock and a fake AF_UNIX world (TR1, TR2, TR4-TR7), BASE's after-timeout goldens. |
| `mcp-server/tests/component/test_app.py` | py | app.py: tools/list as BASE listed it, isError from Failed, and the bounded pool (AP1, AP2). |
| `mcp-server/tests/component/test_cli.py` | py | cli.py (D8): every command once on FakeExtension, aliases from BROWSER_MANAGE_ALIASES (no profile id in the code), tool errors as exit messages. |
| `mcp-server/tests/component/test_context.py` | py | tools/context.py: ask, ask_raw and reply_fields over FakeExtension (the one place tools reach the extension). |
| `mcp-server/tests/component/test_contract_calls.py` | py | What Python sends the extension is the contract's (CT3, CT4), and every tool survives odd answers without leaking page data to stderr (PV3). |
| `mcp-server/tests/component/test_pipeline.py` | py | tools/pipeline.run_tool (PL1, PL2) and tools/args coercion (AR1), through FakeExtension's call log. |
| `mcp-server/tests/component/test_tool_goldens.py` | py | The 661 tool goldens recorded on BASE (spec §4.2a) replayed through the new pipeline: run_tool on FakeExtension, FakeClock, a fake gh. |
| `mcp-server/tests/component/test_tools.py` | py | Tool rows of spec §2.3 and their mutants (M21-M25): cleanup categories (AN1, AN2), PR status via gh, search_all_tabs, Sheets, wait_for slices, out_path checks. |
| `mcp-server/tests/integration/test_host_wire.py` | py, py39 | The native host as a subprocess, a fake extension on its stdio, the real transport over real sockets (H1-H12, TR1-TR6 end to end). |
| `mcp-server/tests/test_analysis.py` | py | Rules that pick tabs to close: smart_cleanup categories and browser_close_duplicates. |
| `mcp-server/tests/test_args.py` | py | Argument hygiene, pure: shell-typed values coerced by schema, unknown arguments and tools refused with a did-you-mean. |
| `mcp-server/tests/test_bm.py` | py | bm.py, the ad-hoc CLI, end to end over the real tools with the extension faked: every command once. |
| `mcp-server/tests/test_classifier.py` | py | The close-or-keep predictor (analysis.py): features, cold start, direction, confidence, top features, the tools. |
| `mcp-server/tests/test_contract.py` | py | Contract across the IPC boundary and the docs, read from source: action names, payload keys, host messages, tool list. |
| `mcp-server/tests/test_download.py` | py | browser_download with the extension mocked: file vs folder out_path, path policy, file names, HTTP errors. |
| `mcp-server/tests/test_extension_drift.py` | py | What the server mirrors from the extension (its JS read as text, never run) and from host.py still matches. |
| `mcp-server/tests/test_gen_contract.py` | py | The generated Python contract (browser_manage/shared/contract.py, its native-host copy) and core/reply.py, against contract/*.json. |
| `mcp-server/tests/test_golden_base.py` | py | The goldens recorded on BASE (§4.2) against the contract, and BASE replaying its own tool goldens (the extension goldens replay in extension/golden.test.mjs). |
| `mcp-server/tests/test_host_frames.py` | py, py39 | Host frame reassembly from split stdin chunks, in-process. |
| `mcp-server/tests/test_host_ipc.py` | py, py39 | Host + IPC tests against a fake extension; never touches live hosts. |
| `mcp-server/tests/test_install.py` | py | native-host/install.sh run for real with a throwaway HOME: the manifest it writes, and what it refuses. |
| `mcp-server/tests/test_p2_tools.py` | py | Batch, recording and debug-output tests with the extension mocked. |
| `mcp-server/tests/test_page_tools.py` | py | P1 page tools: schemas, validation, payloads (no live host). |
| `mcp-server/tests/test_protocol.py` | py | server.py over stdio with raw JSON-RPC, as mcp-call speaks it; never touches live hosts. |
| `mcp-server/tests/test_result_shapes.py` | py | Every tool survives odd extension results (wrong type, missing or null fields): text back, never an exception. |
| `mcp-server/tests/test_sheets.py` | py | browser_sheets_write against a fake Google Sheet: the write path, every safety abort, dialogs, retry. |
| `mcp-server/tests/test_tools_layout.py` | py | The tools package's layout: import directions, a logic-free facade, dispatch's one tab_id check, ext_call. |
<!-- END GENERATED tests -->

To add an extension action or a tool: CLAUDE.md, "Adding New Features". A release bumps `extension/manifest.json` and
gives that version its CHANGELOG.md section; pushing the tag `v<version>` runs every check and the mutants, loads the
unzipped extension zip with the native host, and only then drafts and publishes the GitHub release with the zip
([docs/releasing.md](docs/releasing.md)).

## License

MIT (see [LICENSE](LICENSE))
