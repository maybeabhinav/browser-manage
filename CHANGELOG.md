# Changelog

One section per release, newest first; the GitHub release notes have the details. The version lives only in
`extension/manifest.json`: a release bumps it and renames "Unreleased" to that version (the release workflow checks
the tag matches the manifest and the version has a section here).

## Unreleased

- `install.sh` registers the host with every browser it finds (Chrome, Chromium, Brave, Edge and their channels, Firefox,
  Mullvad Browser; macOS and Linux) and works the extension's id out itself; an id can still be given, as an argument (it
  no longer asks for one, and one piped to its stdin is ignored). The manifest starts a generated `run-host.sh` with the Python found at install time. Nobody has
  to reinstall: a manifest that starts `host.py` directly keeps working.
- A Brave profile is `brave-<id>` now (it registered as `chrome-<id>`): change the key where a config or script names it.
  Edge and Chrome profiles keep their keys (but for an Edge with a custom user agent, `edge-<id>` now), and popup names
  keep working.
- Firefox 140+ and Mullvad Browser, experimental: `extension/build-firefox.sh` makes the add-on. Without the debugger API
  there, reload and screenshots use the browser's own calls (background tabs included), and what needs the debugger answers
  `unsupported`.
- A profile without a popup name goes by the name the browser's own profile menu shows: `--profile=Work`, or
  `--profile=edge/Work` when two browsers have one. A popup name still wins, ids work as before, and a profile's folder
  name ("Profile 1") is not accepted. The native host finds the name in the browser's `Local State` and in this
  extension's own storage folder, beside its other work, and reads nothing else there. A name keeps meaning its profile
  while that profile's browser is closed (for 30 days): the call says not found, it never goes to another profile of
  that name. A tool call looks its profile up once, so a rename in the middle can't split it. (Contributed by Abhinav, #71.)
- Tests: a headless Chrome the browser tests start is killed, with its throwaway dir, when its test process is killed
  outright (SIGKILL runs no exit handler): a detached reaper per Chrome watches the test's pid. Two leaked Chromes had
  run for 13 h, each with a search item in the macOS menu bar.
- Server: an optional `routing.toml` says which profile opens which site. `browser_open_tabs` without `profile` then opens
  each URL in the profile its rule picks, and the new `browser_route_urls` shows the choice without opening anything.
  The file's `guidance` text goes to every MCP client in the server instructions. Without the file nothing changes.
  Python 3.10 needs `tomli` for it, installed with the server. (Contributed by Abhinav, #72.)

## 4.0.4 (2026-12-22)

- Extension: `click text=` and `browser_download text=` no longer hang a page when the text is in a form that has a field
  named `parentElement`. 4.0.3 fixed the other climbs and said so as if for all of them; this was the last unbounded one.
  On a page or pane with `scroll-behavior: smooth`, a real click on an element out of view lands the first time (it was
  refused as off-screen), an element's screenshot shows it (it could come back blank, as a success) and the scroll
  positions are put back; the scroll and click used without the debugger act at once there too.
  A screenshot of an element inside a web component (an open shadow root) puts that component's scroll back.
  Ending a `browser_set_viewport` emulation turns touch emulation off even when clearing the size fails.

## 4.0.3 (2026-12-22)

- Extension: a tab where another extension has a frame (a password manager's inline menu on a focused field) no longer
  loses every debugger tool. Chrome refuses the debugger there; the extension now removes other extensions' frames
  (closed shadow roots included) and attaches again for a call that acts on the page (`browser_run_script`, click, type,
  key and scroll, `browser_upload`, `browser_screenshot`), and the answer's `warning` says which extensions' frames went.
  Calls that only read or watch (waits, captures, paint, the memory report) leave them and answer as before.
  Before, `browser_run_script` fell back to page eval, which a strict page CSP refuses, and `type`, clicks and
  screenshots failed. (Contributed by Abhinav, #117.)
- Server: a lone UTF-16 surrogate in a tool's answer (half an emoji, where the extension cut a long `raw=true` result,
  a response body or an alert's text) is sent as U+FFFD; it ended the MCP server.
  A write with `overwrite=true` whose first open fails (out of file descriptors, an I/O error) leaves the old file; it
  was deleted.
  A `browser_sheets_write` cancelled just before an Enter sends Escape, so no cell editor stays open with the value.
  `browser_download` into a folder ignores a `filename*` whose charset can't be decoded to a usable name.
  A registry entry with a huge `last_seen` or `pid` is skipped; it failed every call.
  A reply nested too deep to decode is a "bad reply" error like any other undecodable one.
- Extension: `browser_screenshot`'s size limits use the browser's own dpr and viewport, not the page's (a page that
  redefined `devicePixelRatio` could take the browser down on a full page); in a tab zoomed out below 100%, a full page
  wider than 16384 CSS px is cut there with the usual warning and a crop over the limits is refused at once (both timed
  out after 20 s), while under a `set_viewport` override a dpr below 1 still counts, so a wide page is captured whole.
  An extension-mode `browser_download` refuses a redirect to a host off the script allowlist without reading its body.
  A click on a web component whose own shadow content, or a slotted child, is under the point goes through (it was
  refused). A `set_viewport` that fails while a capture holds the tab no longer leaves it emulated. Walking up the page
  no longer loops forever on a page whose form has a field named `parentElement`.
- Process: the release's sign-off check passes only an Approved cell that says approved; the release wiring test covers
  every gate; the tracking retry's guards and mutate.py's verdicts have tests; the browserless test job gets 10 minutes;
  the hidden-tab paint check waits for a frame; a pull request that changes a replay golden must add a CHANGES.md row.

## 4.0.2 (2026-12-16)

- Extension: the reports built on tab tracking (`browser_tab_report` activity, stale and predictions,
  `browser_record_cleanup`; cleanup leaves its predictions out with a warning) answer a retryable error while the
  stored history can't be loaded, after trying the load themselves, instead of answering as if every tab had just
  opened; a tab activated meanwhile keeps its stored domain, so its close is logged on it. Survivals are counted every
  30 min even when the worker restarts more often (the checkpoint alarm is no longer made again at every start).
  `browser_download` in page mode falls back to the extension's fetch when a timeout other than the page script's own
  comes on its way (a slow debugger attach), and reads a body without a Content-Length only up to the size cap; in
  both modes an HTTP error's text is read only as far as the start it quotes. Two offscreen `browser_screenshot`
  captures of one tab run one after the other (the page was left scrolled); one that waited 20 s for its turn is
  refused as retryable. A `browser_debug` one-shot whose tab closed says so (it read as superseded); `constructor` is
  a handle name like any other; only the extension's own pages run as the popup; a storage write no longer caches its
  value over a change another extension page made meanwhile.
- Server: `browser_download` into a folder appends `.download` to a server-given name with a code or script extension
  (`json.py.download`) and never replaces a file there, `overwrite` or not (pass the full `out_path` and
  `overwrite=true` to replace one). A cancelled call, or one still running when the session ends, sends no further
  extension call (it answers a retryable `cancelled`), so Sheets writes, full-page screenshot tiles, report reads and
  grouping stop too; Sheets still sends the Escape that closes an edit it opened. A cleanup report counts a tab as a PR
  only on github.com and asks gh only about `/<owner>/<repo>/pull/<n>` pages (a page that merely mentions a merged PR
  is no longer offered for closing). The path policy refuses `__pycache__` folders like the other code folders.
  `bm seed-kept` skips browser pages by the contract's `browserPage` rule, as the extension does.
- Process: the generated Python contract is two modules: `shared/contract.py` holds the data both processes read (the
  native host imports its 1,200-line copy instead of 3,000 lines of the server's typing), and the server-only
  `gen/contract_types.py` holds the typed boundary (payload and reply TypedDicts, the `Ask`/`AskRaw`/`ReplyFields`
  overloads, `PAYLOAD_SCHEMAS`, `BUDGET_SAMPLES`). No behaviour change.
- Release: the workflow publishes only a commit of main with a successful CI run (`scripts/check_release.py`, waiting
  for a run still going), and runs `capture.test.mjs` on macOS before publishing.
- Tests: coverage floors at the measure minus 2 (JS lines 96 and branches 90, Python 93); the page-src coverage helper
  asks every page at once and folds late answers, at the end too, so a busy page's counts are no longer dropped. A tool
  golden case a CHANGES.md row names must replay as the new form written for it. Python functions are held to 40
  lines by the lint target (`scripts/lint/py_sizes.py`), and mutant IDs no longer reuse invariant IDs (M29-M32).

## 4.0.1 (2026-12-15)

- Extension: an in-page call on a discarded or never-loaded tab whose turn in the one-at-a-time load queue comes after
  the 20 s load wait is refused as retryable, with nothing loaded or done (it used to act after the server had already
  answered it as timed out, so a retry acted twice). `browser_screenshot` crops on a hidden tab show their target:
  before measuring, the page is told of the scroll (a chat pane pinned to the bottom used to snap back, showing the
  neighbour); a hidden tab's crop or view inside the viewport is captured without the beyond-viewport render, whose
  resize event let a list that keeps its place move, and an element crop there is measured again after a frame is
  rendered for the page, so a list that settles in that frame is cropped where it settled. An extension-mode
  `browser_download` stops reading past the size cap even without a Content-Length.
  A navigation an input started is followed only until the action's deadline (it overshot by about a second).
  `browser_wait_for` refuses a ref without digits also beside `text` or `url_contains`; a DOM fallback the page didn't
  answer says the page isn't scriptable. A failed load of the tracking history no longer lets the next write replace
  it, and the reports wait for that load; `browser_run_script` refuses a tab that navigates to a host off the
  allowlist while the script is sent. The popup reaches storage and focus through the same modules as the worker.
- Server and host: a cancelled call, or one still running when the MCP session ends, stops between steps
  (`browser_batch`, `browser_wait_for`'s slices) and queued calls never start. The path policy refuses any caller path
  through a `site-packages`, `dist-packages` or `node_modules` folder, and writes (and the upload bytes the server
  reads) go through the file's folder opened from `/` without following links, so a folder swapped for a link after
  the check is refused. The client checks the socket's folder before connecting. A reply the host can't relay is answered at once
  with `reply could not be relayed: ...` (it waited out the whole budget); the host's request bookkeeping runs on the
  monotonic clock, so a Mac's sleep no longer drops a late answer. A cleanup report warns how many PR states are unknown
  (and asks gh once per PR); one malformed console or network row no longer fails the listing; `browser_record
  action=start` needs a profile; `gh` and `xattr` no longer inherit the server's stdin; a registry nested past the
  recursion limit reads as corrupt, and a uid with no passwd entry works with the path policy.
- Types: the extension's handlers and the popup take their action's generated payload typedef (tsc checks every payload
  read), and the server's tools build every payload as its action's generated TypedDict through `ask`, `ask_raw` and
  `reply_fields` bound to the generated Protocols (mypy checks every key, and the type of each value the tool
  computes; `browser_action`'s pass-through arguments by their keys); `ACTIONS` and `RULES` are typed. No behaviour
  change.
- Process: the contract generator is split into `scripts/gen/lib/` (types, limits, budget, validate, render) and every
  generator passes the style gates (ESLint's size gates, `// @ts-check` with `tsc --strict`). The generated contract
  carries the typed boundary: an `<Action>Payload` JSDoc typedef per action in `src/gen/contract.js`, and the `Ask`,
  `AskRaw` and `ReplyFields` overload Protocols in `shared/contract.py`; and `BUDGET_SAMPLES`, the generator's own budget
  formula on sample calls, which the server's `budget_s` must equal (the test fakes keep no copy of the formula).
- Tests: `tests/component/tools_list.golden.json` (every tool as tools/list shows it) is written and checked by
  `scripts/gen/docs.py`; the chrome target reports page-src's coverage in the tests' pages under `PAGE_COVERAGE=1`
  (its own CI job); the smoke test runs a real page action (a click and get_page_text on a local fixture) through the loaded extension and the
  server's transport; the tool golden written with a `~/` path runs in CI too (the Python tests' scratch dir is under
  HOME); `scripts/test.sh` fails a target whose test-layer glob matches no file; the checks that needed 3.5.0's files
  are gone.
- CI and release: the curated mutants run on every PR into main that touches them, on Linux and macOS
  (`mutate.py --only-touched`), and the macOS Python job runs the path-policy and safe-write mutants; the release
  workflow refuses to publish while a golden change in `mcp-server/tests/golden/CHANGES.md` awaits the owner's sign-off
  (`scripts/check_signoff.py` reads each row's Approved cell only),
  and two runs for one tag no longer race. `docs/architecture.md` is a reference now; its history is in
  `docs/rewrite-notes.md`.

## 4.0.0 (2026-12-13)

The full rewrite (docs/architecture.md): the extension, the MCP server and the native host rebuilt in layers around one
contract (`contract/*.json`, generated into both sides). The tool contract is unchanged: every tool result and every
extension answer recorded on 3.5.0 (661 tool goldens, 499 extension goldens) replays identically, except the changes
below (those an agent can see are the rows of `mcp-server/tests/golden/CHANGES.md`). The removals 3.x promised for
v4.0 now say v5.0. The launch commands, `install.sh`, the host name and the run dir are as before: after updating,
reload the extension (its worker is now `src/worker.js`, its popup `popup/popup.html`) and restart the MCP server.

- The `id` alias in tab rows and the hidden tools (all but `browser_record`) are now promised to go in v5.0, not v4.0
  (the tool descriptions and README say so).
- Naming the profile (`setProfileName`) is the popup's alone: from an agent the extension refuses it with
  `setProfileName can only be called from the extension's popup: it is the user's call, not an agent's` (3.5.0 ran it).
- With no debugger (another extension's frame refuses it, or the browser has none), `browser_action key` sends key
  chords as the debugger path does: `Shift+Tab` reaches the page as Tab with Shift held (it was one odd key named
  "Shift+Tab" with no modifier), `Control+a` as `a` with Ctrl, short names (`Esc`, `Return`) as the keys they name,
  and an unmodified Enter still submits the form. As before on that path, the events are synthetic: Tab and Shift+Tab
  move no focus.
- An extension older or newer than the server: an `Unknown action` error ends with `; the extension runs <version>:
  reload it (browser_reload_extension)`. The extension now tells the host its version and wire protocol, and the
  registry entry records them (`ext_version`, `protocol`); `browser_list_profiles` shows entries as before.
- `browser_run_script` re-checks the script allowlist right after waking a frozen tab too, so a tab that moved to a host
  off the list while it woke is refused (`tab navigated to a non-allowlisted domain`), and an allowlist edit in the
  popup applies to the next run at once (the allowlist is read fresh on every run).
- Two `browser_tab` calls for one name at once no longer both open a tab: calls for a name run one at a time.
- The native host exits 0 when the browser closes its stdout (3.5.0 exited 120, its exit flush failing again); a
  message nested deeper than Python's recursion limit is logged and skipped (it killed 3.5.0's host), the frames
  behind it still delivered, and a client request nested that deep gets `bad request: not JSON`. A registry entry
  whose socket path the OS refuses (a NUL byte) is a `native host socket error`, not an exception.
- After a timeout, the liveness ping can no longer be stretched by a reply trickling in, so the recovery stays within
  its 45 s bound. A profile name with a non-ASCII letter is cleaned as the popup cleans it (the letter dropped).
- A debugger attachment another extension holds is never adopted: "already attached" is taken as ours only when a
  command goes through it (3.5.0 also adopted it when the probe timed out). `back`/`forward` without a debugger are
  bounded by the 8 s command time (3.5.0 waited without a bound). A key name like `toString` is refused as unknown
  (3.5.0 sent a broken key event).
- `browser_open_tabs` with a group: an error while grouping is reported as the grouping's failure (the opened tabs
  listed, `retryable: false`) instead of failing the whole call. The popup reads a corrupted script allowlist as
  empty, as the worker enforces it (3.5.0's popup failed to open its list).
- Error answers the extension never sends today are typed: a partial `getTabsWithMemory` failure behind
  `browser_tab_report kind=memory` prints `error` first, and a non-string `error` there or in a `browser_download`
  HTTP error shows as text.
- A tab on a host named like an object key (`__proto__`) gets its own domain stats (it wrote onto every object's
  prototype in 3.5.0); the tab event that wakes the worker now updates a named tab handle bound to that tab.
- `browser_sheets_write` runs its in-page steps as functions of `extension/page-src/server/sheets.js`, called with
  JSON arguments, instead of JavaScript built from strings: the same steps, waits, results and texts.
- Process: every check of docs/architecture.md §3.8 fails CI (120 columns, functions of at most 40 lines, complexity
  10, named numbers, `tsc --strict` over JSDoc types with pinned `typescript`/`@types/chrome`, `mypy --strict`);
  README's tool and test tables are generated (`scripts/gen/docs.py`); every invariant in docs/architecture.md needs a
  test titled with its ID; the curated mutants (`scripts/mutants.json`) must all die, weekly in CI and before a release
  is published; the live e2e lives in `scripts/e2e/`.

## 3.5.0 (2026-12-12)

- After the Mac slept, a profile whose host is still running is no longer reported as gone ("Active: []") until
  its next heartbeat: a stale registry entry with a live host process gets one quick ping. `write_out` itself refuses a
  relative path.
- A call reads the profile registry once and pings only the stale entries its `profile` could name: a profile whose
  extension hangs (host running, worker silent) no longer adds ~6s to every call on the other profiles.
- Extension fixes from the 3.4.0 re-score: `run_script`'s no-debugger fallback retries only parse errors, so a script
  never runs twice and a runtime error is reported as itself (an empty page answer is an error too); `type clear=true`
  replaces the text on the DOM fallback; `action=dialog` reports what answering changed (against the page before the
  action that raised the dialog) instead of `unknown`; a bare modifier key (`Shift`, `Ctrl`, `Cmd`, `Option`) sends its
  real DOM key, code, key code and modifier bit; a visible-tab click sends no release after its press's dialog is
  answered; `wait_for text`/`expect_text` read the text nodes of a tab that never painted; upload's `matches` counts
  open shadow roots; `clear=true` on console/network reads resets `dropped`; tracked tab history from another browser
  session carries over only to a tab still on its domain.
- `wait_for text` and `expect_text` match in smart case: case-sensitive when the text has a capital (`Saved` is no
  longer met by "Unsaved changes", and `Error` with `gone=true` ends on "0 errors found"), case ignored when it is all
  lower case; whitespace runs are ignored either way. `click text=` still ignores case. The tool descriptions say so.
- Popup: favicons come from the browser's own cache (new `favicon` permission, the extension's `_favicon` URL), so
  opening the popup requests nothing from any site or favicon service; the Disposable view uses the server's cold
  start (30 decisions) and threshold, both in `shared.js` and drift-checked.
- The dispose classifier (popup Disposable view and the server's predictions) predicts nothing until there is at least
  one 'closed' and one 'kept' decision: 'kept' comes only from `browser_record_cleanup`, and with none every tab older
  than the closed ones looked disposable.
- The server wheel (`browser-tabs-mcp` console script, pipx/`uv tool install`) ships `contract.json` beside `ipc.py`,
  which reads it there first and from the checkout's `extension/` otherwise: an installed server no longer fails at import.
- `browser_record export`: `fps` must be 0.1-50 (the schema refuses others; `fps=0` no longer means the default) and a
  NaN `fps` is an error, not a crash.
- File writes: an overwrite racing a file that appears just before the open replaces it whole (no old tail) and still
  refuses an executable one. The path guard ignores an `$XDG_*` dir set to a temp dir (`/tmp`, `$TMPDIR`) or a folder
  above one, as it ignores the home, instead of refusing every temp path.
- The extension's `getTabMetrics` action is gone (nothing called it).
- One action contract: `extension/contract.json` holds every action's `inPage`, `readOnly` and `keys`; the worker reads
  it through the generated `src/contract.js` (`node scripts/gen-contract.mjs`), `ipc.py` loads it for
  `READ_ONLY_ACTIONS`/`IN_PAGE_ACTIONS`, and the drift and contract tests no longer parse main.js for them.
  `read.js` split: target helpers in `target.js`, the upload step in `upload.js`.
- Releases: pushing the tag `v<version>` runs the release workflow, which publishes only after every check passed: the
  tag and CHANGELOG are checked, `scripts/test.sh all` runs, the unzipped extension zip is loaded in Chrome for Testing
  with the native host, a draft release gets the zip (the copy GitHub serves is compared with the tested one) and is
  published last. Steps and the evidence a release PR carries: `docs/releasing.md`. Don't publish releases by hand.
  The checks run in a job with a read-only token; only the publish job, which runs nothing but `gh`, may write.
- `scripts/compare-actions.mjs <tag>`: the browser_action comparison behind 3.4.0 (113 scenarios x 3 variants, old tree
  vs this one), checked in as a manual check.
- Tests: the smoke test now runs the real extension with the real native host (host.py from the throwaway profile's
  NativeMessagingHosts dir) and sends ping and getTabs through ipc.py; which element `click text=` picks (exact over
  partial, visible over hidden) is pinned in page.test; the socket deadline test that failed macOS CI is de-flaked;
  Chrome-test time limits are ceilings far from both the expected time and the bug's (the big-page text click is
  measured in text read); debug.test runs on the virtual clock; new tests for bm.py and install.sh; pinned: a handle's
  default match without its trailing slash, the 30s debugger idle detach, download's blob: refusal, read_network's
  up-front out_path check, the host's exact 1 MiB cap, the 10-tile limit, the 2s load settle cap.
- CI: a JS coverage floor (browserless run, page.js left out), the Python floor raised to 90% (measured 93%), the
  browserless tests also on Node 22.13 (the stated minimum).

## 3.4.0 (2026-12-12)

- Rewrite of the three modules reviewers kept marking down, with code and tests by separate agents and a cross-review; the
  tool contract, results and error texts are unchanged (113 browser_action scenarios compared against 3.3.0).

- In-page functions are written once: sources in `extension/page-src/` (entries by caller, shared helpers and
  snapshotPage's units in `lib/`), and `scripts/gen-page.mjs` generates the checked-in `extension/src/page.js` with each
  function's helpers copied in. `pageCall` (cdp.js) builds an in-page call expression. No behaviour change.
- Server internals, no behaviour change: `tools/__init__.py` split into `results`, `schemas`, `registry`, `args`, `handles`
  and `dispatch` (the package only re-exports them; tool modules import the submodules); `ext_call` replaces the
  send → `ext_error` → `fail` pair at 25 call sites; `dispatch()` checks a required `tab_id` once instead of 14 handlers.
- `browser_action` is one pipeline (`actions.js`: validate, normalize, then the change report around target, act,
  navigation, expect and the result), its steps in `input.js` (a driver per input sub-action), `target.js`, `report.js`,
  `navigation.js`, `dialog.js`, and its defaults and ranges in `limits.js`. Every argument is checked before the snapshot or
  the debugger attach: an unknown sub-action always says `unknown action: X`, and `navigate` without an http(s) url, a
  `click` with x but no y and `type` without text are refused up front (a no-debugger browser typed "undefined" before).
  Error texts and result keys (and their order) are unchanged.

## 3.3.0 (2026-12-12)

- Round 4, every finding of the v3.2.1 re-score fixed. Extension: a handle given a new url re-points, `Control+A` no
  longer adds Shift, `#fragment` changes diff as the same page, discarded tabs load first for every in-page action,
  `wait_for`/`expect_*` and upload name the real failure, debug `limit` clamps, one allowlist default, one
  `isPainting`, sub-action traits and payload `keys` declared on the registries, replies over the 64 MiB native
  message limit come back as an error. Server: `/signing-...` pages no longer offered as sign-in pages, a huge number
  stays a tool error, `read_network out_path` needs `request_id`, downloads capped at 47.9 MB (what one message
  carries), learning errors no longer read as a cold start, overwrites refuse executables and leave files 0600,
  bounded timeout path and tool-call pool, `retryable` on transport errors, sheets/grouping errors surface,
  host log without page data and size-rotated, path policy in `tools/files.py`, mypy `--strict`.
- Tests: waits in the browserless JS tests run on a virtual clock (`extension/virtual-clock.mjs`); the page.test shadow-DOM
  click flake fixed at its cause; Python timing checks use `time.monotonic()`; test sockets live in short `/tmp` dirs.
- New tests: the real extension loaded into Chrome for Testing (`scripts/test.sh smoke`), the tiled full-page
  screenshot loop, PR status via a fake `gh`, 8 more JS/Python drift pairs, a text-shrink change report.
- Lint: pinned ESLint (`scripts/lint/`), mypy with the server's real dependencies, shellcheck pinned via `uvx`.
- CI: Python on macOS and 3.14/3.15, the smoke job, a c8 JS coverage report, branch coverage (floor 82), actions pinned
  by SHA, a release workflow that attaches the extension zip. `scripts/test.sh` lists every failure at the end.
- Fixes: new files on FAT/exFAT/SMB volumes (where every file reads as executable) are written again, and a refused
  write leaves no empty file behind. `browser_open_tabs` whose grouping failed says the tabs are open (`retryable: false`,
  `opened_tab_ids`), so a retry doesn't open them twice. Capture status/stop and `wait_for` on `url_contains` alone no
  longer reload a discarded tab. `browser_tab` with a new url keeps a handle's own `match` when that already covers it.
  The cleanup report's sign-in pages again include sign-in hosts (`signin.<domain>`) and paths like `/signin.html`
  (still not `/signing-...`). A server's day-old cleanup no longer deletes a recording another running server owns.

## 3.2.1 (2026-12-11)

- back/forward on tabs only an agent has driven fall back to the page's own history (Chrome's history intervention).
  [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v3.2.1)

## 3.2.0 (2026-12-11)

- Round 3, agent usability: change reports and `expect_*` on actions, load waits, `browser_tab` handles,
  `browser_download`, `browser_tab_report`, schema-coerced arguments; 33 listed tools became 24.
  [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v3.2.0)

## 3.1.1 (2026-12-11)

- Path guard firmlink bypass, tab-tracking history on worker wake, one-shot capture timer, unknown key names.
  [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v3.1.1)

## 3.1.0 (2026-12-11)

- Quality round 2: runtime files in a private per-user dir, failed calls are MCP errors, path policy, one timeout
  budget, shape-checked results. [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v3.1.0)

## 3.0.0 (2026-12-11)

- Code-quality release: file IPC removed, ambiguous profiles refused, exact-URL duplicates, safe file writes, CI on
  every PR. [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v3.0.0)

## 2.0.4 (2026-12-11)

- Restored tabs that never loaded are loaded first, one at a time. [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v2.0.4)

## 2.0.3 (2026-12-11)

- Fake visible mode for background tabs. [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v2.0.3)

## 2.0.2 (2026-12-10)

- Click by text, big results to files, clearer timeouts. [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v2.0.2)

## 2.0.1 (2026-12-01)

- Synthetic clicks send the full mouse sequence. [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v2.0.1)

## 2.0.0 (2026-11-27)

- Background-tab automation for agents, Google Sheets writes, MCP 2.x. [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v2.0.0)

## 1.4.0 (2026-03-23)

- Multi-profile, memory, suspend and smart cleanup. [notes](https://github.com/wise-toddler/browser-manage/releases/tag/v1.4.0)
