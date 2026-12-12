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

## Available MCP Tools (24)

| Tool | Description | Backend |
|------|-------------|---------|
| **Tabs** | | |
| `browser_get_tabs_ext` | List tabs: `tab_id` (`id` stays as an alias until v4.0), title, url, group, `handle`; filter by `group` / `url_contains` / `title_contains`, pick keys with `fields` | Extension |
| `browser_open_tabs` | Open URLs in the background, optionally into a group, and wait for them to load (`wait_until=none` doesn't); returns `[{tab_id, url, group_id, ready, title}]` JSON, refused URLs as `{failed}` | Extension |
| `browser_close_by_ids` | Close tabs by id or handle name (a list, one id or `1,2,3`); ids already gone are reported, not an error | Extension |
| `browser_create_group` | Create named/colored tab groups | Extension |
| `browser_close_group` | Close every tab in a named group | Extension |
| `browser_tab` | Named tab handle: find the tab a name points to (also after a restart) or open it; then `--tab_id=<name>` works in every tool | Extension |
| `browser_search_all_tabs` | Search tabs across all profiles (`profile` narrows it to one); a profile that doesn't answer is named in an `{errors}` block | Extension |
| `browser_list_profiles` | List connected browser profiles (`profile` narrows it) | Registry |
| `browser_tab_report` | Read-only reports by `kind`: cleanup (merged/closed PRs, exact-URL duplicates, sign-in/search/new-tab pages; ids safe to close), stale, activity, memory (JS heap, hogs), predictions, decisions, domains | Extension |
| `browser_reload_extension` | Reload extension code from disk | Extension |
| **Page** (background tabs, no focus) | | |
| `browser_action` | click/type/key/scroll/navigate/back/forward/reload/dialog by ref, selector, text or x,y; paint/visible keep a hidden tab rendering, activate brings it forward (`allow_focus=true`); navigations wait for load and settle; `expect_text`/`expect_selector`/`expect_url` wait for the result (text as in `browser_wait_for`); `changed` says what changed; `screenshot=true` is opt-in | Extension |
| `browser_run_script` | JS in page context, logged: last expression, top-level `await`/`return`, `timeout_ms` (20s default, 60s max), wakes sleeping tabs; `raw=true` prints only the value, `out_path` writes all of it, `info=true` shows the allowlist and last 20 runs | Extension |
| `browser_get_page_text` | Readable text (article/main/body, or a `selector`/`ref`), 8000 chars per call; the last line gives the `offset` of the rest | Extension |
| `browser_read_page` | Role/name tree with stable `[ref=N]` | Extension |
| `browser_find` | Elements matching words, with refs | Extension |
| `browser_wait_for` | Wait for selector/ref/text/URL (or gone), up to 600s: use instead of `sleep`. Text is a substring, whitespace runs ignored, in smart case: case-sensitive when it has a capital (`Saved` isn't met by "Unsaved changes"), else case ignored (as `click text=` always ignores it) | Extension |
| `browser_screenshot` | Viewport, element crop (`selector`/`ref`), `clip` box, or full page in 8000px tiles; hidden tabs too | Extension |
| `browser_upload` | Set files on `<input type=file>`; `expect_*` and `changed` as in `browser_action` | Extension |
| `browser_download` | Fetch a URL or a link's file with the tab's session (cookies) and write it to a file or folder (name from Content-Disposition, else the URL) | Extension |
| `browser_set_viewport` | Emulate width/height/dpr/mobile (stays until `reset=true`) | Extension |
| `browser_sheets_write` | Write Google Sheets cells in a background tab, verified by read-back (ok only if every cell landed) | Server |
| **Debugging** | | |
| `browser_debug` | Start/stop console + network capture (infobar shows while on); `duration_ms` = one-shot | Extension |
| `browser_read_console` / `browser_read_network` | Read captured logs / requests, response bodies; console hides extension/browser noise unless `page_only=false` | Extension |

Hidden tools (callable with unchanged results, left out of `tools/list`; all but `browser_record` go in v4.0): `browser_smart_cleanup`,
`browser_get_stale_tabs`, `browser_get_tab_activity`, `browser_get_memory`, `browser_get_predictions`, `browser_get_decision_log`,
`browser_get_domain_stats` (all now `browser_tab_report kind=...`), `browser_record_cleanup` (bm.py uses it), `browser_close_duplicates`,
`browser_script_info` (now `browser_run_script info=true`), `browser_batch`, `browser_record`.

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
├── extension/                 # Edge/Chrome extension (MV3, module service worker)
│   ├── manifest.json          # the only place the version lives (pyproject reads it from here)
│   ├── src/main.js            # native port + the single action registry, ACTIONS (native + popup)
│   ├── contract.json          # every action's traits (inPage, readOnly, keys), written once: ipc.py reads it, the worker
│   │                          #   through src/contract.js (GENERATED by scripts/gen-contract.mjs, checked in)
│   ├── src/cdp.js             # the only module touching chrome.debugger: shared sessions (refcounted, idle detach, pin)
│   ├── src/page.js            # GENERATED from page-src by scripts/gen-page.mjs (checked in): the in-page functions
│   ├── page-src/              # the in-page functions' sources (serialized into tabs), one file per caller module;
│   │                          #   lib/: the helpers they share (dom.js) and snapshotPage's units (snapshot.js)
│   ├── src/shared.js          # pure, shared by popup and worker: hog list, new-tab URLs, duplicate rule, classifier maths
│   ├── src/keys.js            # pure key tables for CDP keyboard input
│   ├── src/actions.js         # browser_action as one pipeline: SUB_ACTIONS, validate up front, normalize, act, report
│   ├── src/input.js           # click/type/key/scroll: real CDP input (a driver each), or the DOM fallback
│   ├── src/target.js          # ref/selector addressing, and click text=...: the element found by its text, marked for the selector path
│   ├── src/report.js          # the change report around an action, expect_*, the result's keys in order
│   ├── src/navigation.js      # navigate/back/forward/reload/activate and the wait for a load
│   ├── src/dialog.js          # JS dialogs: action=dialog, and an input that raises one ending at once
│   ├── src/limits.js          # browser_action's defaults and ranges (the drift test reads them)
│   ├── src/observe.js         # change reports (page snapshots diffed), settle and paint waits, action=paint
│   ├── src/read.js            # read_page, find, page text, wait_for
│   ├── src/upload.js          # browser_upload's step that sets the files (debugger, or the page fallback)
│   ├── src/capture.js         # screenshots (background tabs too)
│   ├── src/viewport.js        # viewport / device emulation
│   ├── src/visible.js         # makes a background tab render as if it were visible
│   ├── src/script.js          # run_script behind the popup-managed domain allowlist
│   ├── src/download.js        # browser_download: fetch with the page's session (cookies)
│   ├── src/handles.js         # named tab handles (browser_tab), found again after restarts
│   ├── src/debug.js           # console + network capture
│   ├── src/tabs.js            # tab listing, open/close/group, memory
│   ├── src/tracking.js        # time tracking, decision log, domain stats, checkpoint
│   ├── src/util.js            # small shared helpers (tab-edit retry, timeouts, focus gate)
│   ├── preview.html/js        # popup
│   ├── features.fixture.json  # one tab's features, checked by both the JS and the Python tests
│   ├── *.test.js / *.test.mjs # node tests, no deps (page/capture drive a throwaway headless Chrome)
│   ├── extension.smoke.mjs    # the real extension in Chrome for Testing, with the real native host and ipc.py
│   └── virtual-clock.mjs      # test helper: timers and Date on a virtual clock
├── native-host/
│   ├── host.py                # native messaging <-> Unix socket (<run dir>/tab-manager-<browser>-<profile>.sock)
│   └── install.sh             # registers the host for Chrome and Edge (macOS)
├── mcp-server/
│   ├── server.py              # thin: lists/dispatches from the tool registry
│   ├── ipc.py                 # profile registry + socket transport
│   ├── tools/                 # @tool modules: tabs, profiles, learning, report, page, download, actions, capture, script,
│   │                          #   sheets, debug, batch, record. Shared: results.py (content, fail, ext_call), schemas.py,
│   │                          #   shapes.py (extension results as TypedDicts), registry.py (@tool), args.py (argument checks),
│   │                          #   handles.py (handle names), dispatch.py; __init__.py only re-exports them (tool modules
│   │                          #   import the shared modules themselves)
│   ├── tools/files.py         # the file path policy for caller-given paths, and safe writes (write_out)
│   ├── analysis.py            # cleanup categories, PR status, dispose classifier
│   ├── bm.py                  # the owner's ad-hoc CLI over the tools (status, domains, predictions, insights);
│   │                          #   profile aliases are hard-coded at the top; test_bm.py runs every command once
│   └── tests/                 # plain scripts, one per area (see Development)
├── scripts/test.sh            # every check; CI runs the same targets
├── scripts/gen-page.mjs       # dev-only: writes extension/src/page.js from extension/page-src (--check: is it current?)
├── scripts/gen-contract.mjs   # dev-only: writes extension/src/contract.js from extension/contract.json (--check)
├── scripts/compare-actions.mjs # manual: browser_action's 113 scenarios on an older tree vs this one (docs/releasing.md)
├── scripts/lint/              # pinned ESLint (package-lock.json) and its config
├── CHANGELOG.md               # one section per release
├── docs/releasing.md          # release steps, and the evidence a release PR carries
└── .github/workflows/         # ci.yml (every PR and push to main), release.yml (on a v* tag: checks, the zip smoke-tested,
                               #   then a draft release published last)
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
everything on 24), and Google Chrome for the headless-Chrome
tests (found at the macOS path or as `google-chrome`/`chromium` on PATH; `CHROME=/path` overrides). The product itself is
macOS-only (install.sh writes the macOS NativeMessagingHosts paths); the tests also run on Linux.

```bash
scripts/test.sh            # everything: lint, js, chrome, smoke, py, and py39 when a Python 3.9 is found
scripts/test.sh lint       # ruff, mypy (in the server's locked env, with its real dependencies), node --check, ESLint
                           #   (scripts/lint), shellcheck; every version pinned
scripts/test.sh js         # browserless node tests: every extension/*.test.* that doesn't use Chrome
scripts/test.sh chrome     # node tests that read process.env.CHROME; a missing Chrome fails unless ALLOW_SKIP_CHROME=1
scripts/test.sh smoke      # extension/*.smoke.mjs: the real extension in headless Chrome for Testing (CFT=/path, else
                           #   downloaded once by @puppeteer/browsers into ~/.cache/browser-manage; CFT_CACHE moves it)
                           #   with the real native host and ipc.py (BM_PYTHON: a Python 3.10+, default python3;
                           #   EXT_DIR loads another unpacked copy, e.g. the unzipped release)
scripts/test.sh py         # every mcp-server/tests/test_*.py (TAB_MANAGER_DIR keeps them off the live sockets)
scripts/test.sh py39       # host.py imported and run as the native host under Python 3.9 (PY39=/path, else python3.9 or /usr/bin/python3)
```

Test files are found by glob, and CI calls these same targets, so a new test file runs in CI without editing the workflow.
A failing file doesn't stop the run: every failure is listed at the end. `SKIP_TESTS="a.test.mjs ..."` skips named files
(CI skips capture.test on Linux, where headless Chrome never paints a hidden tab). The run's temp files go in one dir
under `$TMPDIR`, removed at the end. No GNU coreutils needed: without `timeout` the script bounds each test with a perl watchdog.
`COVERAGE=1 scripts/test.sh py` runs the Python tests under coverage.py with branch coverage (host.py and server.py
subprocesses included) and prints the report; CI does this on Python 3.13, with the floor in `mcp-server/.coveragerc`.
`COVERAGE=1` with `js` or `chrome` prints a c8 report of `extension/src` and the popup, without page.js (it runs inside
Chrome's tabs, where node doesn't see it; page.test covers it there); `js` fails under its floor (lines 90%, branches 80%,
functions 88%, in test.sh; CI's node-unit job). Every ESLint finding fails the lint target: none is suppressed.

In-page functions (the ones serialized into tabs) are written in `extension/page-src/`, shared helpers once in
`page-src/lib/`. `node scripts/gen-page.mjs` writes `extension/src/page.js` from them, each function with the helpers it
uses copied into its body (executeScript and Runtime.evaluate send only a function's own source); the generated file is
checked in, so the unpacked extension needs no build step, and `--check` (or page_gen.test) says when it is stale. Read and
measure page-src: page.js repeats the helpers on purpose.

Waits in browserless JS tests run on a virtual clock: call `useVirtualClock()` from `extension/virtual-clock.mjs` before
importing the modules, and timers and `Date` advance 1ms per event-loop turn, so a 1s wait is measured exactly and takes no
real time. Python tests measure with `time.monotonic()` and give upper bounds room for a busy runner.

| Area | Tests |
|------|-------|
| Action registry, focus gate, unloaded tabs, popup messages | `extension/registry.test.mjs` |
| browser_action's pipeline: up-front validation, input channel and mode, text-click marks, DOM fallback texts, result key order, expect errors, limits | `extension/actions.test.mjs` |
| Tab listing, close/group, activity, stale tabs, checkpoint | `extension/tabs.test.mjs` |
| Decision log and domain stats under bulk closes | `extension/tracking.test.mjs` |
| Popup helpers and rendering (escaping) | `extension/popup.test.mjs` |
| Named tab handles: open, find, restart, replaced and closed tabs | `extension/handles.test.mjs` |
| Change reports (snapshot diffs) | `extension/observe.test.mjs` |
| Shared lists and classifier maths, in-page functions generated from page-src (gen-page.mjs, pageCall), key tables | `shared.test.mjs`, `page_gen.test.mjs`, `keys.test.mjs` |
| Debugger sessions and pins, console/network capture, script allowlist | `cdp.test.mjs`, `debug.test.mjs`, `host_allowed.test.js` |
| run_script's allowlist gate at the run and frozen-tab wake; download's one budget for find + fetch; wait_for, expect_* and upload on a page that takes no scripts | `script.test.mjs`, `download.test.mjs`, `read.test.mjs` |
| Page reading, actions, uploads, dialogs, screenshots in real headless Chrome | `extension/page.test.mjs`, `extension/capture.test.mjs` |
| The real extension in Chrome for Testing: manifest, module worker, chrome.runtime messaging, popup; the real native host and ipc.py through it (ping, getTabs) | `extension/extension.smoke.mjs` |
| Native host and socket IPC, every tool through the registry | `mcp-server/tests/test_host_ipc.py`, `test_host_frames.py` |
| server.py over stdio (raw JSON-RPC, as mcp-call speaks it) | `test_protocol.py` |
| Page tools, page text paging, wait_for slices, tab handles, run_script out_path, safe file writes, profile resolution, timeouts | `test_page_tools.py` |
| Argument coercion, unknown arguments/tools, profile filter | `test_args.py` |
| browser_download: file vs folder, path policy, file names, HTTP errors | `test_download.py` |
| Batch, browser_action settle/expect payloads, run_script raw/info, recording, tiled screenshots, debug output | `test_p2_tools.py` |
| browser_sheets_write: write path, every safety abort, dialogs, retry | `test_sheets.py` |
| Cleanup categories, PR status via gh, the dispose classifier, JS/Python feature parity | `test_analysis.py`, `test_classifier.py` |
| Odd extension results (wrong types, missing fields) sent to every tool | `test_result_shapes.py` |
| Values mirrored between the extension and the server (timeouts, ranges, defaults, action lists, runtime dir) | `test_extension_drift.py` |
| Python ↔ extension contract (action names, payload keys), README tool and test lists, CHANGELOG version | `test_contract.py` |
| tools package layout: import directions, a logic-free facade, dispatch's one tab_id check, ext_call results | `test_tools_layout.py` |
| Rewrite contract sources (contract/*.json): generators, validator, timeout inequalities, generated JS/Python vs BASE | `extension/contract.test.mjs`, `test_gen_contract.py` |
| Rewrite goldens recorded on 3.5.0: recorders replay every case, payloads and replies fit the contract | `test_golden_base.py` |
| Rewrite extension goldens: BASE's dispatch on FakeChrome answers every one as recorded | `extension/golden.test.mjs` |
| bm.py: every command once over the real tools, the extension faked | `test_bm.py` |
| native-host/install.sh run with a throwaway HOME: the manifest it writes, a bad id and closed input refused | `test_install.py` |

To add a tool: register the handler in `ACTIONS` (`extension/src/main.js`), add the `@tool` in `mcp-server/tools/`, add it to the
table above the Setup section (test_contract.py checks the names and the count), and test it with a stubbed `ipc.send_extension_command`
(the one transport every tool calls through) the way `test_page_tools.py` does. A new test file goes in the table above too (test_contract.py checks every one is named).
A release bumps `extension/manifest.json` and gives that version its CHANGELOG.md section; pushing the tag `v<version>` runs
every check, loads the unzipped extension zip with the native host, and only then drafts and publishes the GitHub release
with the zip ([docs/releasing.md](docs/releasing.md)).

## License

MIT (see [LICENSE](LICENSE))
