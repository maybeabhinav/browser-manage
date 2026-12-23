# browser-manage architecture (extension + MCP server + native host)

The reference for how the code is built: processes and boundaries (§1), each module's API and invariants (§2), the
rules every module follows (§3) and how all of it is tested (§4). Invariant IDs in bold (**C3**, **TR2**…) are test
obligations: `scripts/lint/invariants.mjs` (CT6, `scripts/test.sh lint`) fails while one has no test titled `[ID] …`.
How the design came about (the bug classes it answers, the workstreams that built it, the owner's decisions D1–D14) and
each workstream's notes: `docs/rewrite-notes.md`.

**Basis.** BASE = v3.5.0 (067e129, tag `v3.5.0`), the last release before the rewrite. The goldens were recorded on it,
so BASE is the oracle for every tool result, error text, `isError` flag and extension answer this doc calls "unchanged";
the tag holds its sources. A "(from …)" in a module row names the BASE file the module replaced (`main.js`, `ipc.py`,
`preview.js`, …), for provenance: those files are gone since 4.0.0. "(r5)" marks a behaviour BASE got in its last review
round (v3.5.0), "(r6)" one the rewrite added in round 6 (4.0.1). D1–D14 are the owner's decisions on the rewrite (the
table in `docs/rewrite-notes.md`, "6. Decisions for the owner"; §5–6 below lists the ones this doc cites).
**Contract (unchanged):** the 24 listed (25 with `browser_route_urls`, 4.1.0) + 12 hidden tools (`browser_smart_cleanup`, `_get_stale_tabs`, `_get_tab_activity`,
`_get_memory`, `_get_predictions`, `_get_decision_log`, `_get_domain_stats`, `_record_cleanup`, `_close_duplicates`,
`_script_info`, `_batch`, `_record`), their names, arguments, result texts/shapes/key order, error texts and `isError`;
the launch command (`uv run --directory mcp-server server.py`), `install.sh`'s host name and paths, the run dir layout
(since 4.1.0 install.sh covers more browsers and its manifest starts `run-host.sh`; one that starts `host.py` still works).
The `id` alias and the hidden tools (all but `browser_record`) are promised to go in v5.0 (D1).
**Limits:** no new runtime dependency (one since: `tomli`, on Python 3.10 only, which has no `tomllib`); server Python 3.10+; host (and what it imports) Python 3.9 (`/usr/bin/python3`);
`minimum_chrome_version` stays 103 (so no JSON module imports in the worker).

---

## 1. Architecture

### 1.1 Processes and boundaries
```
agent ──stdio MCP──▶ server (Python 3.10+) ──AF_UNIX, 1 request/connection, NDJSON──▶ host.py (3.9) ──native messaging──▶ worker (MV3)
                     tools → pipeline → ask()        transport/client.py                 relay + registry               dispatch → features
popup (human) ──chrome.runtime.sendMessage──▶ worker dispatch (same guards, ctx.source='popup')
```
**Wire protocol: unchanged framing, two additive fields** (decision D2). Socket: `{id, action, payload}\n` → `{id, result}\n`.
Native: `{id, action, payload}` → `{id, result}`; `identify` payload gains `version` (manifest) and `protocol: 1`, which the
host writes into the registry entry as `ext_version`/`protocol`. A failure is still a top-level `error` key; §3.1 makes that
unambiguous by construction.

### 1.2 Single sources of truth
| Fact | Lives in | JS consumes | Python consumes | Checked by |
|---|---|---|---|---|
| Extension actions: `source`, `inPage`, `resend`, `focus`, `budget`, payload keys/types, reply fields | `contract/actions.json` | `src/gen/contract.js` (generated) | `browser_manage/shared/contract.py` (generated data; copied to `native-host/bm_shared/`) and `browser_manage/gen/contract_types.py` (generated typed boundary, server only) | generator `--check`; contract validator (§4.3) |
| `browser_action` sub-actions: traits + honoured fields per channel | `contract/sub_actions.json` | same | same (schema enum is built from it) | same + parity sweep |
| Numbers both sides use (defaults, ranges, caps, waits, budgets) | `contract/limits.json` | same | same | validator invariants (§3.2) |
| Shared rules: browser-page URL pattern, new-tab URLs, hog patterns, feature keys, cold start + dispose threshold, stale hours, handle/profile name rules, failure field vocabulary | `contract/rules.json` | same | same | same |
| In-page functions (worker and server-side) | `extension/page-src/**` | `src/gen/page.js` | `browser_manage/gen/page_fns.py` (sources as strings, D7) | `gen --check`, ESLint, Chrome tests |
| Tool surface (names, schemas, descriptions, hidden) | Python `@tool` registry | — | — | README tables generated (`scripts/gen/docs.py --check`) |
| Run-dir layout, socket naming, framing codecs | `browser_manage/shared/{runtime,wire}.py` (3.9-safe, stdlib) | — | imported; copied verbatim to `native-host/bm_shared/` | `gen --check`; py39 target imports the copies |
| Version | `extension/manifest.json` | manifest | hatch reads it (unchanged) | release workflow |

**Contract file shapes** (JSON, comments here only). A type mini-language: `int num str bool obj list<T> any`, `a|b`, `?` = optional.
```jsonc
// contract/actions.json — one entry per action (31 at BASE)
"waitFor": {"source": "native",                 // native | popup | both (popup-only actions are refused from native)
  "inPage": {"anyKey": ["selector", "ref", "text"]},   // true | false | {"anyKey":[...]} | {"equals":{"mode":"start"}} | {"subAction":"notTabLevel"}
  "resend": "safe",                              // safe | unsafe | {"safeUnless": "clear"}   (replaces READ_ONLY_ACTIONS + NOT_RETRIED)
  "focus": null,                                 // null | {"whenKey": "active"}: dispatch's gate (allowFocus=true from native)
  "budget": {"base": "DEFAULT_S", "plusMs": ["timeoutMs"], "plusS": 0},   // + LOAD_WAIT_S when inPage≠false; ≤ MAX_TIMEOUT_S
  "payload": {"tabId": "int", "selector": "str?", "ref": "str|int?", "text": "str?", "urlContains": "str?", "gone": "bool?",
              "timeoutMs": "int?", "paint": "bool?"},
  "reply": {"is": "obj", "fields": {"ok": "bool?", "matched": "str?", "elapsedMs": "num?", "last": "obj?", "lastError": "str?"}}}
// contract/sub_actions.json — one entry per browser_action sub-action (12)
"type": {"input": true, "tabLevel": false, "navigation": false, "reported": true, "focus": false,
  "honors": {"cdp": ["selector", "ref", "text", "clear", "wait"], "dom": ["selector", "ref", "text", "clear", "wait"]},
  "domLimits": {}}                               // a field honoured on cdp but not dom must be listed here with the reason
// contract/limits.json
"ACTION_TIMEOUT_MS": {"value": 15000, "min": 1000, "max": 60000, "doc": "browser_action/upload timeout_ms: load + expect"}
```
Budget forms cover every BASE call site: `base` ∈ {DEFAULT_S, ACTION_S, SHOT_S, CDP_S}, `plusMs` (payload ms keys, clamped as the
extension clamps them), `plusS`, `transferIf` (a payload key: add TRANSFER_S), `perItem` (`{"key": "tabIds", "s": …}` for
closeTabs). A call site may add `extra_s` (wait_for slices, sheets' doubled action) but never pass a whole timeout.

### 1.3 Generators (dev-only, node:* or stdlib only, outputs checked in)
`scripts/gen/contract.mjs` → `extension/src/gen/contract.js`, `mcp-server/browser_manage/shared/contract.py`,
`mcp-server/browser_manage/gen/contract_types.py` and the `shared/` copies in `native-host/bm_shared/`; its parts are
in `scripts/gen/lib/`: `types.mjs` (the type mini-language and its Python, JSDoc and JSON Schema forms), `limits.mjs`
(limit expressions), `budget.mjs` (the IPC wait formula and the sample payloads), `validate.mjs` (CT2, BU1–BU5),
`render.mjs` (the modules' text). The Python side is two modules. `shared/contract.py` is the data both processes read
(names, `ACTIONS`, `SUB_ACTIONS`, `LIMITS`, `RULES`, each limit as a constant, and the shapes `ACTIONS` and `RULES` are
typed by: `ActionSpec`, `Budget`, `BudgetTerm`, `Rules`, ..., the ones the validator holds the JSON to); it is what
the host copies and imports, so it stays 3.9-safe. `gen/contract_types.py` is the server's alone (never copied): the
typed boundary (CT7: payload/reply TypedDicts, the `Ask`/`AskRaw`/`ReplyFields` overload Protocols), `PAYLOAD_SCHEMAS`
and `BUDGET_SAMPLES` (the generator's own `budgetS` on sample calls, which `transport/budget.py` must equal: TR3).
contract.js carries the JS side of the boundary: `<Action>Payload` JSDoc typedefs and `Payloads`.
`scripts/gen/page.mjs` → `extension/src/gen/page.js`, for files under `page-src/server/`
`mcp-server/browser_manage/gen/page_fns.py`, and `extension/src/gen/keys.js` (page-src/lib/input-keys.js's `KEYS`, the
key tables core/keys.js reads, so the DOM and CDP paths share one copy). A shared helper an item names only on a line
starting with `//` fails the build, naming the line: that line can't be told from a use inside a multi-line template
string, which the line grammar would miss.
`scripts/gen/docs.py` (run with uv) → README tool table, hidden-tool list and test table, between
`<!-- BEGIN GENERATED` markers, and `mcp-server/tests/component/tools_list.golden.json` (CT5).
`scripts/gen/all --check` exits 1 naming any stale file; the lint target runs it (lint is the one CI job with both node
and uv), and the generators' own tests (CT1) check their outputs in the js and py targets. Generated files start with a
GENERATED header and are excluded from style metrics; the generators themselves pass every gate (§3.8). Generated
Python is 3.9-syntax (`from __future__ import annotations`, `typing.Final`, `TypedDict`), which only `shared/contract.py`
needs (the host imports its copy).

### 1.4 Extension layers (`extension/`)
```
src/worker.js                      L5 entry: native port, runtime.onMessage, alarms; imports features so they register. Nothing else
src/dispatch.js  src/registry.js   L4 guards from traits; ACTIONS = contract ⨝ handlers (import-time completeness check)
src/features/…                     L3 one module per area; features never import each other
src/services/…                     L2 mechanisms several features share
src/platform/…                     L1 the chrome.* owners, one per namespace (L5 keeps runtime.onMessage and alarms)
src/core/…  src/gen/…              L0 pure: no chrome.*, nothing runs at import; importable by node tests and the popup
                                   (core/traits.js reads the contract's traits for dispatch and the action pipeline)
page-src/  popup/  test/{harness,unit,component,chrome,smoke,golden}/
```
Rules (enforced by `test/unit/layers.test.mjs`, which parses `import … from` lines, no deps, plus ESLint `no-restricted-properties`
per directory for `chrome.*`): a module imports only its own layer or lower; L3 → L3 forbidden; no cycles; `chrome.debugger`
only in `platform/cdp.js`, `chrome.scripting` only in `platform/scripting.js`, `chrome.tabs|windows|tabGroups` only in
`platform/tabs.js`, `chrome.storage` only in `platform/store.js`, `chrome.runtime.connectNative` only in `platform/native.js`,
`chrome.dom` only in `gen/page.js` (page-src `lib/frames.js`: it exists only in a content script's isolated world, where
`countForeignFrames`/`dropForeignFrames` run; nothing in the worker calls it);
`.pendingUrl` only in `core/urls.js`; `Runtime.evaluate` expressions only from `pageCall()` or a module constant. The
entry wires `chrome.runtime.onMessage` and `chrome.alarms` itself (a review item: no ESLint owner names them), and the
popup calls `chrome.runtime.sendMessage`/`getURL` from `popup/api.js`.

### 1.5 Server layers (`mcp-server/`)
```
server.py, bm.py                    entry shims (launch command unchanged): from browser_manage.app import main / .cli import main
browser_manage/app.py  cli.py       MCP wiring + bounded pool / the owner's CLI
browser_manage/tools/…              registry, pipeline, context, args, schemas, handles, shapes, shots, recordings, one module
                                    per tool area; catalog.py imports the areas in the listing order
browser_manage/analysis/…           cleanup categories, PR status (gh), dispose classifier
browser_manage/files/…              path policy, safe writes, run-dir files, the user's routing.toml
browser_manage/transport/…          profiles registry, socket, client (recovery/resend), budgets
browser_manage/core/…               results (Content/Failed), numbers (the one clamp), clock, reply (the port type), profiles, routing
browser_manage/shared/…  gen/…      3.9-safe runtime + wire + generated contract data (copied to the host);
                                    generated, server only: the contract's typed boundary, the in-page sources
```
Import order (AST test `tests/unit/test_layers.py`): shared/gen ← core ← transport ← files ← analysis ← tools ← app/cli; no cycles;
`tools/<area>.py` modules don't import each other (composition goes through `pipeline.run_tool`); `tools/` never imports
`transport/` (it sees `core/reply.ExtensionPort`; `app.py` wires the real `ExtensionClient`); `transport/` takes `Clock`,
the profile helpers (`core/profiles.py`) and the number checks (`core/numbers.py`) from `core/`, no copies of its own;
only `core/clock.py` touches
`time.sleep/monotonic/time`; only `transport/` opens sockets; only `files/` opens caller paths for writing.

### 1.6 Host (`native-host/`)
`host.py` (shebang entry, 3.9) + `bm_host/` (one class per module: `link`,
`clients`, `pending`, `registry`, `listener`, `log`, `host`; `browsers`, the table of where browsers live) + `bm_shared/` (generated copies).
Classes, each unit-testable under 3.9: `ExtensionLink` (frames),
`ClientHub` (socket clients, outboxes), `Pending` (ids + TTL), `RegistryFile` (locked RMW, atomic replace), `Listener`
(0600 socket, long-path fallback), `Log` (rotation, no page data), `BrowserName` (the browser's own name for the profile,
read by `profile_dir` and `leveldb`), `Host` (routing, heartbeat). `install.sh` registers the host
with every browser of `bm_host/browsers.py` found here (IN1–IN4, §2.2).

---

## 2. Modules

Invariant IDs (`C3`, `TR2`…) are test obligations: each gets at least one test whose title starts with the ID (§4.5).

### 2.1 Extension

**L0 core** (pure; unit-tested in node)
| Module (from) | API | Invariants |
|---|---|---|
| `core/errors.js` (main.js goneTab/catch, cdp.js refusal texts) | `fail(message, fields?)` → frozen branded `Failure`; `isFailure`; `toWire(x)` → `{error, ...fields}` or data; classes `TimeoutError` (and `ScriptTimeoutError`, a caller's script out of its own time), `DebuggerUnavailableError{reason: 'missing'\|'foreign-frame'}`, `PageScriptError`; `classify(err, action)` → `Failure` | E1–E4 (below) |
| `core/async.js` (util.js) | `sleep`, `withTimeout(p, ms, label)`, `serialByKey()`, `serialQueue()`, `mapLimit(items, n, fn)` | **A1** timer cleared when `p` settles. **A2** per-key FIFO; a rejection doesn't stop the next. **A3** `mapLimit` never exceeds n in flight, keeps order |
| `core/numbers.js`, `core/urls.js` (util.js, 13 url-precedence sites) | `clampNumber`; the units and number rules several modules (and the popup) share, each written once: `MIB`, `MS_PER_MINUTE`, `MS_PER_HOUR`, `TENTHS`, `HTTP_ERROR`; `isBrowserPage` (contract pattern), `domainOf`, `currentUrl(tab)` = url‖pendingUrl, `targetUrl(tab)` = pendingUrl‖url, `isGeckoPage` (pages only Firefox keeps extensions out of; dispatch asks where there is no debugger), `detectBrowser(ua, brands, brave, gecko)` | **U1** `about:blank` is not a browser page; web-store hosts are. **U2** `domainOf` strips only a leading `www.`. **PF1** browser name: the Firefox family by the name it gives itself, Brave by its brand or `navigator.brave`, Edge by its brand or `Edg/`, else chrome (Edge's and Chrome's registry keys never change) |
| `core/keys.js` (keys.js + r5) | key tables, `keyEvent`, `charEvent`, `selectAllEvent` | **K1** `Control+A` adds no Shift; **K2** bare modifiers send DOM key/code/vk and their own bit; **K3** unknown key/modifier throws the BASE text |
| `core/classifier.js` (shared.js, preview.js:128-150, analysis.py:151-195) | hog list, `tabFeatures`, `centroid`, `distance`, `coldStart(decisions)`, `disposeProbability` | **CL1** popup and server use the same cold-start rule and threshold (both from `rules.json`); **CL2** `features.fixture.json` gives equal vectors in JS and Python |
| `core/allowlist.js` (script.js:43) | `hostAllowed(host, list)` | **AL1** exact or `.`-suffix match only; **AL2** a non-list allows nothing; **AL3** `'*'` allows all |
| `core/diff.js` (observe.js diffState, minus, targetChange) | `diffState(before, after, extras)` | **DF1** multiset diff; **DF2** `#fragment`-only change = same document; **DF3** a dialog-blocked *before* diffs the after page as a new document (r5); **DF4** removed target reported |
| `core/storage-keys.js` (r6) | `STORAGE_KEYS`: the chrome.storage key names the worker and the popup share | one name per key for both sides (the worker's features and services, the popup's `api.js`) |
| `core/traits.js` (main.js IN_PAGE_WHEN, util.js focus gate) | `inPageCall(action, payload)`, `isTabLevel`, `wantsFocus`, `focusBlocked(payload, ctx, what)` | the contract's `inPage`/`focus` forms read in one place (LD3, AC4, FO1 test them) |

The invariants of the rows marked (below), one a line:

`core/errors.js`:
- **E1** `classify` never throws, for any thrown value (undefined, string, object without message)
- **E2** "No tab with id: N" → BASE's gone text + `gone: true`, thrown or returned
- **E3** refusal texts as BASE; `unsupported: true` only for `missing`
- **E4** `fields` may not contain `error` and every field name is in `rules.failureFields` (throws in tests)

**L1 platform** (tested against `test/harness/fake-chrome.mjs`)
| Module (from) | API | Invariants |
|---|---|---|
| `platform/cdp.js` (cdp.js) | `withDebugger(tabId, fn, {keep, allowDialog, onDrop})`, `pin/unpin(tabId, owner)`, `getDialog/clearDialog`, `onDebuggerEvent/onDetach`, `sendDebuggerCommand`, `evalValue`, `pageCall`, `HAS_DEBUGGER`, `onLeftoverCleanup` | C1–C11 (below) |
| `platform/scripting.js` (cdp.js inPage/inEveryFrame) | `runInPage(tabId, fn, args, {ms, world})`, `runInFrames`; `ISOLATED` (the options of a page function that only reads the page: the extension's isolated world, where the page's own globals can't change what it sees, within `CDP_MS`) | **S1** an empty injection result → `PageScriptError('page returned nothing (not scriptable)')`; **S2** bounded → `TimeoutError` |
| `platform/tabs.js` (util.js, tabs.js, handles.js, main.js chrome.tabs/windows/tabGroups) | `getTab` (null when gone), `queryTabs`, `editTabs` (drag retry), `isPainting`, `waitForComplete`, `focusTab` (the only call that sets active/focused), group ops, `captureTab`/`canCaptureTab` (Firefox only) | T1–T4 (below) |
| `platform/store.js` (handles.js, tracking.js, script.js storage code) | `key(name, {area, fallback, validate})` → `{get, update(fn), set}`; `bootId()` (storage.session) | **ST1** concurrent `update`s on one key lose nothing. **ST2** a failed write rejects `update` and leaves the cached value as it was; a write caches a key only when no change to it was reported while storage took it (another page may have written it: the next read asks storage). **ST3** a value failing `validate` reads as `fallback` |
| `platform/native.js` (main.js port code) | `startNative(onCall, identify)`, `postRename(name)`, `sizedReply(id, result, max)` | N1–N5 (below) |
| `platform/runtime.js` (main.js reloadExtension) | `browserBrand()` (detectBrowser on this context's navigator: identify's and the popup badge's one source), `reloadExtensionSoon(ms)` | the one owner of `chrome.runtime.reload` |

The invariants of the rows marked (below), one a line:

`platform/cdp.js`:
- **C1** one attachment per tab, refcounted; concurrent acquires attach once
- **C2** an attach that lands after its timeout is detached unless a newer session owns the tab
- **C3** "already attached" adopted only if a command goes through
- **C4** idle detach after `IDLE_DETACH_MS`, never with refs or pins
- **C5** pins are per owner; a stale owner's unpin is a no-op
- **C6** our own detach clears the tab's dialog
- **C7** known dialog → BASE dialog text unless `allowDialog`; a timeout with a dialog open keeps the session
- **C8** any other timeout drops the session at last release (last unpin when pinned)
- **C9** worker start: leftover cleanups then detach every attached target, before the first acquire
- **C10** no API → `DebuggerUnavailableError('missing')` from every entry; subscriptions no-op
- **C11** an attach refused by another extension's frame, for a caller that gave `onDrop`, counts other extensions'
  frames (page-src `countForeignFrames`, read-only, isolated world, closed shadow roots included, not waiting for
  frames still loading); none, a failed count or drop, or a second attach that fails for any reason →
  `DebuggerUnavailableError('foreign-frame')`; else drops them, tells every such caller of that attach which
  extensions' (`onDrop(ids)`) and attaches once more, count, drop and second attach within the first attach's `CDP_MS`
  (so no action's worst case grows, BU1); without `onDrop` (reads, waits, pins, the memory scan) nothing is counted or
  dropped; a caller with it that joins an attach under way, or comes right after a refusal that dropped nothing, still
  gets the drop

`platform/tabs.js`:
- **T1** drag errors retried ≤ ~5 s, others thrown
- **T2** painting = active ∧ window focused
- **T3** `waitForComplete` false for a gone tab
- **T4** `focusTab` is called only from dispatch-gated paths and the popup (a human's click, `api.activateTab`)
  (component sweep, §3.6)

`platform/native.js`:
- **N1** at most one port (keepalive + pending reconnect can't open two)
- **N2** backoff 2 s→30 s, reset by any message
- **N3** a reply over 64 MiB → BASE size error; non-JSON (BigInt, cycle) → BASE encode error
- **N4** a reply to a dead port is dropped with a warning
- **N5** `identify` carries browser, profile, name, `version`, `protocol`

**L2 services**
| Module (from) | API | Invariants |
|---|---|---|
| `services/loader.js` (tabs.js ensureLoaded) | `ensureLoaded(tabId)` → note or null; `ensureLoadedFor(action, payload)` | LD1–LD3 (below) |
| `services/observe.js` (observe.js snapshot/watchTab/observeAround) | `snapshot`, `watchTab`, `observeAround` | **O1** listeners removed on every path. **O2** a failed snapshot never fails the action (report says unknown) |
| `services/paint.js` (observe.js pump/paint/settle/waitLoaded) | `pumpFrames`, `pumpFrameAt`, `pumpOnce`, `flaglessCapture`, `needsFrames`, `paintWhile`, `paintFor`, `settle`, `waitLoaded` | **PT1** `paintWhile` stops only its own screencast; reuses visible mode's. **PT2** `settle` bounded by budget; 3 failed probes stop it |
| `services/visible.js`, `services/viewport.js` (same) | `setVisible`, `isVisibleMode`, `visibleFrames`; `setViewport` | **V1** the mode is recorded only after its pin; a failure after the pin undoes spoof + screencast. **V2** stop reports the real result of the unspoof. **VP1** two first `set`s pin once (serialByKey) |
| `services/dialog.js` (dialog.js) | `answerDialog`, `handleDialog`, `raceDialog`, `dialogQuote` | **DG1** an input that raises a dialog ends at once with it in the result; **DG2** a guarded input sends nothing after a dialog opened (also on visible tabs, r5) |
| `services/targets.js` (read.js refSelector/targetSelector/notFound, target.js) | `refSelector`, `targetSelector`, `notFound`, `resolveTextTarget` → `{q, release}`, `textMark(tabId)` → `{mark, release}` (a call's own text mark: click `text=`, download's `text`) | **TG1** the text mark is released on every path; **TG2** bad ref → `bad ref: <ref>` |
| `services/wait.js` (read.js waitFor) | `waitFor(tabId, p)` | **W1** one matcher with click `text=` (page-src `lib/text.js`); **W2** probe errors other than a gone tab are reported, `lastError` kept only while nothing was compared |
| `services/navigation.js` (navigation.js afterNavigation/followNavigation) | `afterNavigation`, `followNavigation` | **NV1** waits load then settle within the budget; not finishing is a warning, not an error; warnings joined with `; ` |
| `services/report.js` (report.js) | `reportAround(tabId, q, act, opts)`, `expectation`, `expectError`, `expectFailure`, `assemble` | RP1–RP3 (below) |
| `services/foreign-frames.js` | `tellingDrops(run)`, `dropWarning(ids)` | **FF1** only run_script, click/type/key/scroll, upload and screenshot may remove other extensions' frames (C11), and each that did says so in its `warning`, after its own, in a Failure too |
| `services/evaluate.js` (script.js run path) | `runScriptCapped`, the `scriptAllowlist`/`scriptLog` keys, `isScriptTimeout` (a run's answer that is its script's own timeout, DL1) | run_script's path, shared by script and download (SC1–SC4 test it through them) |

The invariants of the rows marked (below), one a line:

`services/loader.js`:
- **LD1** one tab loads at a time, browser-wide; a call whose turn comes after `LOAD_WAIT_MS` is refused (retryable,
  nothing loaded or run: the server already answered it as timed out), one whose turn comes sooner waits for its own
  load only what other tabs' loads left of it
- **LD2** only discarded/unloaded tabs reload; BASE texts
- **LD3** never runs for an action whose `inPage` evaluates false

`services/report.js`:
- **RP1** result key order as BASE (the table below)
- **RP2** an unmet expectation is an error that keeps `changed` and ends "don't repeat it blindly"
- **RP3** a nav started by an input is followed within what is left of `timeout_ms`, not behind a dialog

**L3 features** — each exports handlers `(payload, ctx) → data | Failure`; payload keys come from the contract.
| Module (from) | Handles | Invariants |
|---|---|---|
| `features/action/` (actions.js, input.js, navigation.js runs) | `action` | AC1–AC5 (below) |
| `features/action/{pointer,typing,result}.js` (actions.js drivers) | the input sub-actions' drivers: `aimPoint`/`clickAt`/`wheel` (mouse through the debugger), `aimTyping`/`aimKey`/`typeText`/`pressKey` (keys), `settled`/`domResult` (an input's answer, the DOM fallback's as one) | AC2, AC3, DG1, DG2 test them through `action` |
| `features/read.js`, `features/upload.js` (read.js) | `readPage`, `findInPage`, `getPageText`, `waitFor`, `uploadFiles` | **RD1** shadow-root matches counted where the input was found (r5); **RD2** page text paging/offset texts as BASE |
| `features/capture.js` | `screenshot` | CP1, CP2 (below) |
| `features/script.js` | `runScript`, `getScriptInfo` | SC1–SC4 (below) |
| `features/download.js` | `download` | **DL1** one budget for find + fetch; in page mode only the page script's own timeout times the download out, any other on its way (an attach, a host check) falls back to extension mode with what is left; **DL2** size cap from contract both modes, a body read only up to it and an HTTP error's text only as far as the start it quotes (page mode through page-src `lib/body.js`, the worker's reader's rule); blob: refused in extension mode only (as BASE: page mode still fetches blob: URLs the page made) |
| `features/debug/{events,session,read}.js` | `debugCapture` (session.js: start/stop/status, the pinned session), `readConsole`, `readNetwork` (read.js); events.js folds the debugger's events into a capture | **DB1** a one-shot timer stops only its own capture; one whose tab closed meanwhile says so (its capture went with the tab); **DB2** `clear` resets dropped counts; **DB3** `limit` clamps (≤0 → []) |
| `features/handles.js` | `tabHandle`, `resolveTab`, row `handle` | **HD1** boot id: ids from another browser session are re-found by URL; **HD2** default match drops a trailing slash; **HD3** re-pointing keeps a custom match that covers the new URL; **HD4** ≤ 100 handles, LRU. A name is read as an own key only (`constructor`, a valid name, is no handle until made) |
| `features/tabs.js` | listing, open/close/group, memory | **TB1** memory scan ≤ 4 attaches at once, `keep: false`, skips unloaded/discarded/browser pages, no `onDrop`; **TB2** gone ids in close are `alreadyClosed`, not an error |
| `features/tracking/{state,listeners,reports}.js` | activity, stale, decisions, domains, cleanup record, checkpoint | TK1–TK4 (below) |
| `features/profile.js` (main.js getBrowserInfo/setProfileName) | identity, `setProfileName` (popup-only) | identify's browser name from `platform/runtime.js` `browserBrand` (PF1) |
| `features/runtime.js` (main.js ping/reloadExtension) | `ping`, `reloadExtension` | the reload acks first, then reloads through `platform/runtime.js` |

The invariants of the rows marked (below), one a line:

`features/action/`:
- **AC1** every BASE validation row fires before any chrome call (the table below)
- **AC2** channel choice table unchanged (cdp / cdp hidden / dom hidden / dom unavailable; modes verbatim)
- **AC3** every field in `honors[channel]` changes the page the same way on every channel (parity sweep)
- **AC4** the focus gate comes from the sub-action trait, at BASE's point (after validation)
- **AC5** `reload` in a browser without a debugger goes through `chrome.tabs.reload` and answers as the debugger path does
  (D12, taken in 4.1.0); a tab where another extension's frame blocks the debugger stays refused

`features/capture.js`:
- **CP1** oversized captures refused before Chrome (one call captures one tile; tiles ≤ `MAX_TILES` is the server's
  loop). dpr is the browser's own, read in an isolated world (a
  page can redefine it). For a capture past the viewport (full-page tile, crop) it is taken as it is under a
  `set_viewport` override, where a dpr below 1 captures fine, and as at least 1 otherwise: a tab zoomed out to 25% or
  50% has a dpr below 1 too, and captures over the limits in CSS px timed out there
- **CP2** crop/clip/scroll restored on every path; on the offscreen path (why each step: `docs/rewrite-notes.md`,
  "Crop follow-up"):
  - before the crop is measured, a `scroll` event on each overflowing scroll ancestor of the target (across open
    shadow roots; for a clip, every overflowing box, open shadow roots included) and on the document;
  - a box inside the viewport at page scale 1 (a crop after that scroll, a hidden tab's view) is captured by its clip
    alone, without `captureBeyondViewport`; one that doesn't answer within `CDP_MS / 2` is taken with it;
  - on a tab that renders no frames, an element crop is measured again, unscrolled, after a frame is rendered for
    the page (at most 2);
  - the path runs one capture of a tab at a time (each saves the page's scroll positions in the page's one slot and
    puts them back); one that waited `OFFSCREEN_SHOT_MS` for its turn is refused, retryable, without touching the page.

`features/script.js`:
- **SC1** allowlist checked at run and again right after a frozen-tab wake
- **SC2** DOM fallback retries parse errors only, never a rejected awaited value (r5)
- **SC3** a storage failure never turns a finished run into an error
- **SC4** the log RMW is serialized

`features/tracking/{state,listeners,reports}.js`:
- **TK1** listeners registered synchronously at import, each awaits `ready`; while the load keeps failing, the reports
  that read the entries (`getTabTracking`, activity, stale, `recordCleanupResult`) try it themselves (not waiting out
  the retry's back-off) and refuse (retryable) only when that fails too
- **TK2** nothing loaded from storage overwrites events recorded before load; an entry merged at the load takes its
  tab's domain then (a tab with no URL yet keeps the domain the events knew, else the stored one)
- **TK3** entries from another boot carry over only to a tab still on their domain (r5)
- **TK4** decision log capped (contract)

**AC1's validation table** (BASE's `validateAction`, first match wins, "given" = `!= null`; texts verbatim):

| # | Condition | Error |
|---|---|---|
| 1 | `typeof tabId !== 'number'` | `tabId (number) required` |
| 2 | action not a sub-action of `contract/sub_actions.json` | `unknown action: <action>` |
| 3 | x, then y, given and not a number in 0..MAX_COORD (NaN, '5', -1, 1e9) | `<k> must be a number of CSS px in 0..100000` |
| 4 | deltaX, then deltaY, given and not in ±MAX_COORD (Infinity, 1e7) | `<k> must be a number of px within ±100000` |
| 5 | wait given and not in 0..MAX_WAIT_MS | `wait must be 0..30000 ms` |
| 6 | key: no key / the key or chord unknown | `key needs key (e.g. Enter, Tab, Escape, ArrowDown, Shift+Tab, Meta+a)` / `unknown key "Escp"`, `unknown modifier "Ctl"` |
| 7 | ref given and not a ref | `bad ref: <ref>` |
| 8 | navigate, url not `^https?://` | `navigate needs an http(s) url` |
| 9 | click, no selector/ref, x not given, text not a non-blank string | `click needs a target: selector, ref, text or x/y` |
| 10 | click, no selector/ref, x given, y not given | `click needs x,y, selector or ref` |
| 11 | type, `typeof text !== 'string'` | `type needs text` |

**RP1's key order** of a successful reported action (JSON order is what agents read):

| actionKeys | Keys in order |
|---|---|
| true (`action`) | `ok`, `action`, `tab_id`, `url` (the tab's pendingUrl ‖ url ‖ the result's url; null without a tab), `title`, `ready` (the result's, else the tab's status), then the result's own keys minus ok/url in their order, then `painted` (when known; in place if the result had it), `tabClosed: true` (tab gone), `changed`, `expect` |
| false (`uploadFiles`) | `ok`, the result's keys minus ok/url, then the same tail |

A click whose mode starts `dom-fallback` and whose `changed.nothing` is true gets the nothing-changed `warning` (in place
of the synthetic-events one). An unmet expectation answers `{ error, changed?, expect: { met: false, last }, url, title }`
(RP2).

**L4/L5**: `registry.js` builds `ACTIONS` from `CONTRACT.actions` and the handler map; at import it throws if either side has a
name the other lacks (smoke and unit tests catch it at worker start). `dispatch(action, payload, ctx)` → wire value; order is
BASE's: unknown → `Unknown action: X` (BASE's text; D11's skew hint is added by the server's `transport/client.py`) · `source` check · browser-page refusal (inPage) · focus gate
(`focus` trait) · `ensureLoaded` (inPage) · `run` · normalise (`Failure` → `toWire`, gone rewrite, `loaded` note on object
results) / `classify(throw)`. **DI1** never rejects. **DI2** a success with a top-level `error` key is a contract violation: treated as a
failure and logged; tests fail on it. `worker.js` wires `startNative(dispatch, identify)`, `runtime.onMessage` (popup, same dispatch), alarms
(keepalive reconnect; checkpoint with `.catch`). `runtime.onMessage` runs only messages from the extension's own pages
(`sender.url` under `runtime.getURL('/')`: the popup, also opened in a tab); any other sender gets no reply, like an
unknown action. The checkpoint alarm is created only when there is none with its period (creating it again restarts
the period, so a worker restarted more often would never reach one).

**page-src**: entries by caller (`capture.js`, `input.js`, `observe.js`, `read.js`, `script.js`, `upload.js`,
`visible.js`: fake visible mode's `spoof`/`unspoof`; `frames.js`: the debugger attach's `countForeignFrames`/
`dropForeignFrames`), shared helpers in `lib/` (`dom.js`, `frames.js`, `snapshot.js`, `state.js`,
`input.js`, `input-keys.js`: `KEYS`, the keyboard tables, also written to `src/gen/keys.js` for core/keys.js; `text.js`:
`normText`, `textMatch(hay, needle, smartCase)`, the one matcher for click `text=`, `wait_for`/`expect_text` (smart
case) and the find fallback; `geometry.js`: cropBox's element and clip boxes, its in-view test, the scroll events of CP2;
`pagetext.js`: get_page_text's tidy text, main-content pick and paging; `body.js`: `readCapped`, `textStart`, download's
page fetch reading a body only up to the cap, by the rule of the worker's reader in `features/download.js`, written
twice since page code is self-contained), `server/sheets.js` (D7). **PS1** click `text=` prefers exact
over partial and visible over hidden; **PS2** DOM `type clear=true` selects first; **PS3** `pageEval` evaluates synchronously to detect
parse errors and never re-runs after a rejection.

**popup/** (preview.html/js): `popup.html`, `api.js` (sendMessage; a failure reply throws;
`call(action, payload)` takes the action's generated payload type), `state.js` (one state object), `views.js` (pure
renderers through an escaping `html` tag), `main.js`. Imports `core/` and, for storage and focus, their owners:
`platform/store.js` (key names from `core/storage-keys.js`) and `platform/tabs.js` `focusTab` (T4); no `chrome.storage`,
`chrome.tabs` or `chrome.windows` of its own. **PU1** every interpolated
string escaped; **PU2** no network requests (favicons come from the browser's own cache, `_favicon/?pageUrl=…`; a
`favIconUrl` would be fetched from the site); **PU3** classifier from `core/classifier.js`; **PU4** the allowlist is
written only here (`api.updateAllowlist`, through the store's per-key read-modify-write queue), never by a
native-reachable action.

### 2.2 Host (`native-host/host.py` + `bm_host/`, 3.9)
| Class | Responsibility | Invariants |
|---|---|---|
| `ExtensionLink` | stdin frames in (buffer partials), stdout frames out | H1–H5 (below) |
| `ClientHub` | accept, per-client buffer, non-blocking outbox | **H6** a line > 2 MiB without newline drops the client; **H7** a bad line gets `bad request: …` and the client stays; **H8** a slow reader never blocks the loop |
| `Pending` | our ids → (client, client id, sent at) | **H9** TTL > `MAX_TIMEOUT_S` (contract invariant), on the monotonic clock (a Mac's sleep or an NTP step never expires a request a client still waits for); the heartbeat is due when either clock moved `HEARTBEAT_S`; late replies logged and dropped |
| `RegistryFile` | flock RMW, temp + `os.replace`, decode entries | **H10** only this pid's entry is removed at exit; a non-dict entry is skipped (r5); writes `ext_version`/`protocol` |
| `Listener` | 0600 socket in the private run dir; `/tmp/tab-manager-<uid>` when the path passes 104 bytes | **H11** unlink only a socket whose inode is ours; fallback dir owner-checked |
| `Log` | one line per message: action, id, size; 5 MB rotation by inode | **H12** no payload or result bytes ever logged |
| `BrowserName` | the profile's folder (found once) and its name in the browser's menu (`Local State`, parsed again when its mtime changes), on a daemon thread that wakes the loop | **H13** `identify` registers at once and the loop never waits for a lookup; a search that found nothing is repeated on later heartbeats, less and less often |
| `profile_dir`, `leveldb` | the folder whose storage of our extension (id from the host's argv) holds this `profileId`; one key's newest value in a LevelDB folder | **H14** opens only `Local State` and our own extension's storage folders; any bytes give a value or None, never an exception, in bounded time and memory; a damaged or oversized file, or two folders with the id: no name (a torn last log record is the log's end; a file gone since the listing: list again) |
| `NamesFile` | `tab-manager-names.json`, under the registry's lock: the names of every profile registered in the last 30 days | **H15** names outlive their host; one entry per profile: a re-added extension's new id replaces the old (same folder; without one, as in Firefox, same browser and popup name); a new host starts from the remembered browser name |

The invariants of the rows marked (below), one a line:

`ExtensionLink`:
- **H1** a partial frame waits for the rest
- **H2** a length > 64 MiB exits 1 (corrupt stream)
- **H3** an undecodable frame is logged and skipped, frames behind it still drain; a reply that can't be relayed
  (undecodable with its id still readable, or decoded and not encodable again) answers its client at once with `reply
  could not be relayed: …`, `retryable: false`
- **H4** an outgoing message > 1 MiB is refused per request with BASE's text
- **H5** EPIPE exits 0

`install.sh` (tested on a copy with a throwaway HOME) and `extension/build-firefox.sh`:
- **IN1** a manifest for every browser of `bm_host/browsers.py` whose user data dir exists, none created for another; the
  id is the unpacked folder's unless one is given, and a given one that isn't an id writes nothing
- **IN2** files are made anew, never through a planted link; the path is JSON-escaped in the manifest and shell-quoted in
  `run-host.sh`, and one with a control character is refused
- **IN3** `run-host.sh` pins the Python found, which must be 3.9+ and no virtualenv's; once it is gone, `/usr/bin/python3`
  or PATH's `python3` stands in, if 3.9+
- **IN4** replacing a manifest that started `host.py` directly, or had another id, is said; a second run changes nothing
- **IN5** the Firefox manifest is made from `extension/manifest.json` (one version number)

`bm_shared/runtime.py` (`runtime_dir`, `private_dir`, socket path rule) and `bm_shared/wire.py` (frame and line codecs) are shared with
the server (§1.2). Host `main()`: umask 077, private run dir or exit 1 with stderr, log tightened to 0600.

### 2.3 Server (`mcp-server/browser_manage/`)
| Module (from) | API | Invariants |
|---|---|---|
| `core/results.py` (tools/results.py) | `Content`, `Failed`, `text`, `as_json`, `fail(message, fields)` | **R1** `fail` puts `Error: …` first, then non-`error` fields as one JSON line (BASE); **R2** every text block goes through `text`, which makes a lone UTF-16 surrogate U+FFFD (the MCP writer can't encode one, and its error ends the server) |
| `core/numbers.py` | `clamp(v, lo, hi, default)` — the only clamp (7 inline copies in BASE); `clamp_float`; `is_finite` (a finite int or float, no bool: a TypeGuard) | layout test: no `min(max(` in `tools/` |
| `core/clock.py` | `Clock` protocol (`monotonic`, `time`, `sleep`), `SYSTEM` | only module importing `time` for those |
| `core/profiles.py` | `key`, `label`, `could_name`, `match(profile, active, known)`, `is_whole` (a name, key or id, not a part of one), `no_profile(active)` (the one no-profile text) | `transport/profiles.py` and the tools use them, no copies. **NM1** the first that fits: popup name, exact key, the browser's name (profiles without a popup name), `browser/name`, a part of the key; names are looked up among the known profiles, online or not: an offline winner is not found, never the runner-up; a folder name is no name |
| `core/routing.py` | `parse_routing(data) → Routing(default, guidance, rules)`; `route_url(url, routing) → Route(target, rule, uncertain)` | **RT1** a rule is compared with the URL as the browser requests it (host, port, path), so no spelling hides or fakes a host; a host without a certain reading matches no rule and is marked `uncertain`. It is the URL as given: a redirect or a short link is routed by its first host. **RT2** a rule set that isn't exactly usable is a ValueError naming the rule, never half applied |
| `core/reply.py` (new) | `ExtensionPort` Protocol (`call(action, payload, *, profile, extra_s) → Reply`, `profiles() → list[ProfileInfo]`, `named(profile)`), `Ok`, `ExtFailure(message, fields)`, `Reply` | the one boundary type: `ExtensionClient` and `FakeExtension` both implement it |
| `transport/profiles.py` (ipc.py) | `ProfileEntry` TypedDict, `active_profiles(clock)`, `named`, `resolve` | **TR1** owner-checked registry; wrong-typed or stale entries skipped; no default profile; ambiguous refused (BASE texts) |
| `transport/sock.py` (ipc._send_to_socket) | `request(path, line, budget, clock, connect=socket factory)` | **TR2** one deadline per call; while bytes flow each gap ≤ `REPLY_IDLE_S`, total ≤ cap; newline searched only in new chunks |
| `transport/budget.py` | `budget_s(action, payload, extra_s=0)` from the contract formula | **TR3** equals BASE's per-site timeouts for every golden call (call log comparison) |
| `transport/client.py` (ipc.send_extension_command, _after_timeout) | `ExtensionClient.call(action, payload, *, profile, extra_s) → Reply` (`Ok(value)` \| `ExtFailure(message, fields)`); `skew_hint` (D11) | TR4–TR7 (below) |
| `tools/context.py` | `ToolContext(ext: ExtensionPort, clock, files: RunDirFiles, prs, recordings, cancelled)` (the last three defaulted; `cancelled`: the call's own Event, AP2); `ask(ctx, action, payload, args, *, expect=dict, extra_s=0) → T \| Failed`; `ask_raw(...) → Reply`; `reply_fields(action, value)` → generated TypedDict (wrong-typed fields dropped; output paths use the raw value); the three typed per action (below) | **X1** every extension call in `tools/` goes through `ask`/`ask_raw` (layout test); **X2** handlers never index a raw reply |
| `tools/registry.py`, `tools/pipeline.py` (registry.py, dispatch.py, server.py:68-87, batch.py:17-29) | `@tool(name, description, schema, *, hidden)` (`needs_tab` from `required`); `run_tool(name, raw_args, ctx) → Content` | **PL1** one pipeline for server, batch and composition: unknown tool (did-you-mean) → unknown args → coerce → jsonschema → handles → `needs_tab` → handler → exception boundary (`Error: Type: msg`, traceback to stderr). **PL2** order and texts as BASE; **NM2** the profile argument is resolved once per tool call, to its key |
| `tools/args.py`, `schemas.py`, `handles.py` (same) | `prepare/coerce`; shared props; `resolve_handles` (via `ask`) | **AR1** BASE coercion table (strings for numbers, `1,2,3` lists, >4300 digits stays a string) |
| `tools/{tabs,profiles,reports,learning,page,script,capture,record,download,actions,debug,sheets,batch}.py` (+ `shots.py`, `recordings.py`: helpers that register no tool) | handlers `(args, ctx) → Content` (sync; D4) | per tool: goldens (§4.2). Report functions return data; only the `@tool` wrapper serializes. `search_all_tabs` names profiles that failed (r5) |
| `files/policy.py` (tools/files.py) | `path_policy_error`, `out_path_error`, `guarded_dirs` | F1–F4 (below) |
| `files/store.py` (files.py write_out, capture.py prune, record.py dirs) | `write_out(path, data, overwrite, own)`, `RunDirFiles(prefixes)` (`new_tmp_file`, prune by age and owner) | F5–F9 (below) |
| `files/routing.py` | `RoutingFile(folder).load() → Routing \| None`, `RoutingError`; `config_dir()` | **RT3** None only without a file, or with one that says nothing; it and its folder must be this user's (or root's) with no group or other write bit, a regular file of at most `MAX_BYTES`; read afresh per call |
| `tools/routing.py` (no tool), `open_tabs`, `route_urls` | `load(ctx)`, `resolve(targets, ctx)` | **RT4** a routed call opens nothing unless every target names exactly one connected profile, whole; one batch per profile; a failure after tabs opened lists them, `retryable: false`; the dry run resolves the same way. **RT5** without a routing.toml, or with `profile`, `browser_open_tabs` is unchanged |
| `analysis/{cleanup,prs,classifier}.py` (analysis.py) | categories, `pr_status` (gh argv, injectable runner), classifier from `core` rules | **AN1** grouped tabs kept; **AN2** sign-in matched by segment (not `/signing`) |
| `app.py`, `cli.py` (server.py, bm.py) | MCP list/call, pool `TOOL_WORKERS`+`TOOL_QUEUE`; CLI with aliases from `BROWSER_MANAGE_ALIASES` | AP1, AP2, RT6 (below) |

The invariants of the rows marked (below), one a line:

`transport/client.py`:
- **TR4** never raises for OS/socket errors; flags `retryable`/`extension_alive` as BASE
- **TR5** after a timeout: ping, ≤ `RECOVER_WAIT_S`, resend only `resend: safe` (not `clear=true`) within
  `AFTER_TIMEOUT_S`
- **TR6** request > 1 MiB refused before connecting
- **TR7** socket owner checked, and before it the socket's folder (`lstat`): a real directory of this user with no group
  or other write bit, else refused without connecting

`files/policy.py`:
- **F1** hidden parts, and code folders: a part named `site-packages`, `dist-packages`, `node_modules` or `__pycache__`
  (any case; a `.pth` file elsewhere is allowed), for reads and writes alike
- **F2** ~/Library case-folded, `$XDG_*` incl. RUNTIME, the run dir
- **F3** given path and realpath
- **F4** inode of every existing ancestor (firmlinks), checked again for a write on the folder it holds open (the `..`
  walk from that fd)

`files/store.py`:
- **F5** no symlink: the file's folder is opened from `/` one part at a time with `O_NOFOLLOW` (a part swapped for a
  link is refused), the name checks (F1, F2) and F4 run again on what is open, and the file is opened through that
  folder, `O_NOFOLLOW|O_NONBLOCK`, `O_EXCL` unless overwrite; the bytes an upload's in-page fallback sends are read the
  same way (the whole policy again on the real path read)
- **F6** refuse non-regular, hard-linked, pre-existing executable (not new files: FAT)
- **F7** 0600; overwrite via a random temp name + rename, both through the folder held open; a created file never stays
  behind on failure, and only a file this call created is removed (a failed first open leaves the old one)
- **F8** quarantine xattr on darwin
- **F9** prune never deletes another live server's recording; it removes an overwrite's temp file a crash left in the
  run dir (`.tab-manager-<hex>.tmp`) once older than the TTL

`app.py`, `cli.py`:
- **RT6** the server has instructions only when there is a routing.toml; the user's `guidance` follows as the user's,
  cut at `GUIDANCE_MAX`
- **AP1** over capacity → BASE retryable refusal
- **AP2** a cancelled call returns its slot and sets its own cancel flag (`ToolContext.cancelled`: `browser_batch` runs
  no further step, `browser_wait_for` sends no further slice; the extension call in flight still ends); `close()` at the
  stdio session's end sets every running call's flag and drops the queued calls. Once the flag is set, `ask`/`ask_raw`
  answer a retryable `cancelled` without sending, so every handler that makes several extension calls stops at its next
  one; Sheets' Escape out of an edit the call opened (also in place of an Enter the cancel stopped) goes through
  `cleanup_raw`, which is sent all the same

`tools/context.py` binds `ask`, `ask_raw` and `reply_fields` through the generated `Ask[ToolContext, Failed]`,
`AskRaw[ToolContext, Reply]` and `ReplyFields` (CT7), so mypy holds each payload to its action's `<Action>Payload`.
The one untyped hop left is the tool arguments: `Args = dict[str, Any]` (`core/results.py`), read with `args.get` and
mapped from snake_case to the payload's camelCase by each handler; a typed schema per tool waits for the v5.0 tool
cleanup.

Data helpers live once: `data:` URL parsing (`core/results.py:data_url_bytes`, partition not split), file names
(`download.py`, bidi + 255-byte rule, r5; into a folder, a server's name with a code or script extension gets
`.download` appended, the path policy is checked before whether the name exists, and a file there is never replaced,
`overwrite` or not). Descriptions keep BASE text; numbers in them are f-strings of contract
constants.

---

## 3. Cross-cutting

### 3.1 Error and result model, end to end
```
page fn: value | throws ──▶ platform: TimeoutError | DebuggerUnavailableError | PageScriptError | chrome errors
feature handler: data | fail(msg, fields) | throws ──▶ dispatch: Failure → {error, ...fields}; throw → classify(); success+`error` → violation
native.js sizedReply (64 MiB) ──▶ host relays; adds only "bad request"/"request too large" ──▶ transport: Ok | ExtFailure (socket/timeout → flags)
tool: ask() → value | Failed(fail(...)) ──▶ pipeline: exception → Failed("Error: T: msg") ──▶ app: is_error = isinstance(Failed)
```
Rules: (1) a JS handler signals failure only with `fail()`; a top-level `error` key in a success is caught at runtime (DI2),
and the component sweep runs every golden through dispatch, so a hand-built `{error}` fails a test; (2) every `catch` rethrows,
returns a `Failure`, or carries a `// swallow: <why>` comment (a review item: no lint script checks it; Python: ruff
`BLE001`/`S110` plus `contextlib.suppress` only with named exceptions); (3) a result that
is partial (some profiles, some tabs) is a success with an `errors` field naming what failed, or a failure when nothing worked;
(4) failure field names come from `rules.failureFields` (`retryable`, `extension_alive`, `gone`, `unsupported`, `browserPage`,
`frozen`, `changed`, `expect`, `url`, `title`, `opened_tab_ids`, …): adding one is a contract edit.

### 3.2 Timeout budget (all values in `limits.json`; the validator asserts the inequalities)
| Layer | Wait | Value |
|---|---|---|
| extension | one CDP command / attach / page script `CDP_MS`; snapshot `SNAPSHOT_MS`; settle ≤ `SETTLE_MAX_MS`; load per unloaded tab `LOAD_WAIT_MS` | 8000 / 1500 / 2000 / 20000 |
| extension | `timeout_ms` of action/upload (load + expect) | 15000 (1000–60000) |
| extension | waitFor per call `WAIT_MAX_MS`; script `SCRIPT_TIMEOUT_MS` (max); offscreen shot | 60000; 20000 (60000); 20000 |
| server | IPC wait = `budget_s(action, payload)` + `LOAD_WAIT_S` if `inPage`≠false, ≤ `MAX_TIMEOUT_S` | ≤ 150 s |
| server | after a timeout: ping `PING_TIMEOUT_S`, recover ≤ `RECOVER_WAIT_S`, resend reads ≤ `RESEND_MAX_S`, all within `AFTER_TIMEOUT_S` | 3 / 30 / 30 / 45 s |
| server | reply still arriving: gap ≤ `REPLY_IDLE_S`, total extra ≤ `REPLY_TRANSFER_S` | 5 / 30 s |
| server | `wait_for` up to `WAIT_TOTAL_MAX_MS` in slices of `WAIT_SLICE_MS` | 600000 / 50000 |
| host | pending TTL | 180 s |
Invariants: **BU1** every action's budget ≥ its extension worst case (declared in `actions.json` as `worstCase`, e.g. screenshot =
2·CDP + OFFSCREEN + 4) + 2 s; **BU2** `PENDING_TTL_S > MAX_TIMEOUT_S`; **BU3** a wait_for slice's IPC wait (`WAIT_SLICE_MS`/1000 + `CDP_S` + 2 +
`LOAD_WAIT_S`) ≤ `MAX_TIMEOUT_S` and `WAIT_SLICE_MS ≤ WAIT_MAX_MS`; **BU4** `ceil(DOWNLOAD_MAX/3)·4 + 64 KiB ≤ MAX_FROM_EXTENSION`; **BU5** `ceil(UPLOAD_FALLBACK_MAX/3)·4 + 64 KiB ≤
MAX_TO_EXTENSION`; **BU6** a timeout's error text names the budget actually used (`got no answer within Ns`).

### 3.3 Concurrency and serialization
Extension: debugger sessions refcounted with owned pins (C1–C8); one `serialByKey` per stateful mode keyed by tab (visible,
viewport, debug capture, handles) — a mode is recorded only after the awaited step it depends on; one `store.key` queue per
storage key; the unloaded-tab load queue is browser-wide (LD1); the memory scan is `mapLimit(4)`; all listeners are registered
synchronously at import and await `ready` (MV3 delivers wake events before async init). Server: each call on a pool thread,
handlers sync; shared state only in `RunDirFiles` and the recordings map (one `threading.Lock`); the transport opens one connection
per request. Host: one thread, `selectors`, never blocks on a client. Tests: interleavings on FakeChrome by controlling when each
fake promise resolves (`fake.hold(method)` / `fake.release(method)`).
`tabHandle` calls are serialized per handle name (two finds of one name can't both open a tab); the script
allowlist is read fresh from storage on every run (`store.key` option `fresh`), never from a cached copy, since the popup
writes it from another context.

### 3.4 Security
Run dir 0700 and owner-checked (both sides); socket 0600; registry and socket owner-checked by the client; files written 0600,
atomic, never through symlinks, never over executables, quarantined on macOS; the path policy (F1–F4) for every caller-given
path, read or write. In-page code only from page-src via `pageCall`/`js_call` (JSON-encoded arguments; no string-built JS
anywhere: the sheets snippets become page-src functions, D7). Script allowlist: popup-only writes; corrupt = allow nothing.
Native messaging caps (1 MiB to the extension, 64 MiB from it) refused before sending on both sides. `install.sh` validates the
extension id, escapes the host path and follows no planted link (IN1, IN2). `gh` is called with an argv list. Contract test **SE1**: no native-reachable action writes
`scriptAllowlist`; **SE2**: no `Runtime.evaluate`/`executeScript` argument built from a template literal outside `pageCall`.
SE2 has one exception: run_script's caller code is wrapped in an async function with a template literal, as BASE
did (`services/evaluate.js` `asFunctionBody`); the string is the caller's own code, no data is spliced into it.

### 3.5 Privacy
No data leaves the machine except what the caller asks for (navigations, downloads, scripts) and `gh` PR lookups when
`check_prs=true`. Test **PV1** scans `extension/{src,page-src,popup}` and `mcp-server/browser_manage` for URL literals against an
allowlist (docs links in comments, `chrome://`/`edge://` patterns, `docs.google.com` paths used on the open tab); **PV2** the popup
makes no request (fake `fetch`/`Image` in popup tests); **PV3** logs (worker console, host log, server stderr) carry action names, ids,
sizes and errors, never payloads, page text or results (log helpers accept an allowlist of fields).

### 3.6 Focus
Focus changes happen only in `platform/tabs.focusTab`. Traits: `openTabs.focus = {whenKey: "active"}`, sub-action `activate.focus
= true`. Dispatch (actions) and the action pipeline (sub-actions, after validation, as BASE) apply `focusBlocked` from the trait:
native calls need `allowFocus === true`; popup calls are a human (fail closed: dispatch treats any caller whose
`ctx.source` isn't `popup` as native). **FO1** a sweep over every action and sub-action from `native`
without `allowFocus` records zero `tabs.update({active})`/`windows.update({focused})` calls except refused ones. Visible mode
and focus emulation never change the user's focused tab (**FO2**).

### 3.7 Load-safety (the owner's browser has 100–180 tabs)
Never attach to unloaded/discarded tabs in bulk; one load at a time (LD1); `inPage` predicates keep reads of extension state
(capture status/stop, `url_contains`) from waking tabs (LD3); memory scans 4 at a time, detach after; capture size/tile caps
and viewport bounds before any CDP call; `MAX_COORD`/`MAX_WAIT_MS` before input; the server pool bounded and refusing past
capacity. Tests: Chrome only headless, throwaway profiles; heavy targets under `nice -n 15`, one at a time.

### 3.8 Style gates (fail CI)
Line length 120 (ruff E501 on; ESLint `max-len`; tool descriptions wrapped by implicit concatenation); function length ≤ 40
lines and complexity ≤ 10 (ESLint `max-lines-per-function`, `complexity`; `scripts/lint/py_sizes.py` for Python's lines,
ruff `C901`, `PLR0913` ≤ 6 args, `PLR0915`), page-src sources included; ESLint `no-magic-numbers` (ignore −1…2 and the
unit factors 1000/1024) in `src/` and a Python AST check for literals ≥ 100 in `tools/` outside constants; mypy
`--strict`; JS `// @ts-check` + `tsc --noEmit --checkJs` with JSDoc types (D5); generated files excluded from all metrics.
`scripts/test.sh lint` runs them: ESLint in `scripts/lint/eslint.config.mjs` (the gates on `src/{core,platform,services,
features}/`, `src/{registry,dispatch,worker}.js`, `popup/`, `page-src/` and the generators `scripts/gen/**/*.mjs`;
`no-magic-numbers` and the `chrome.*` owners on the `src/` part); tsc strict with pinned `typescript`, `@types/chrome`
and `@types/node` (`scripts/lint/package.json`) through `scripts/lint/tsconfig.json` on `src/` and `popup/` and
`tsconfig.gen.json` on the generators (`contract.mjs`, `page.mjs`) and `scripts/gen/lib/`, where every file opts in with
`// @ts-check`
(`scripts/lint/tscheck.mjs` fails one that doesn't, so the generated `src/gen/*.js` they import stay unchecked); page-src
is linted and run in Chrome, not type-checked; ruff (`ruff.toml`: E501 at 120, C901 10, PLR0913 6, PLR0915, BLE001,
S110) and mypy `--strict` (`mypy.ini`) on `browser_manage/`, `native-host/` and `scripts/`; `scripts/lint/py_numbers.py`
for the literals and `scripts/lint/py_sizes.py` for the 40 lines (def to last line, as ESLint counts; ruff's PLR0915
counts statements). Tests and harnesses are not measured by the size gates. A catch's reason (§3.1) is a review item; on
the Python side BLE001/S110 check it.

---

## 4. Testing

### 4.1 Layers and harnesses
| Layer | Where | Harness | Runs in |
|---|---|---|---|
| unit | `extension/test/unit/*.test.mjs`, `mcp-server/tests/unit/` | none (pure modules); FakeClock | `js`, `py` |
| component (extension) | `extension/test/component/` | `test/harness/fake-chrome.mjs`: stateful tabs/windows/groups/storage/scripting/debugger, CDP answers scripted per method, page functions answered by `func.name`, `hold/release` for interleavings, call log; `virtual-clock.mjs` (kept) | `js` |
| component (server) | `mcp-server/tests/component/` | `tests/fakes.py`: `FakeExtension` (per-action scripted replies; validates every payload against the contract schema with `additionalProperties: false`; records `(action, payload, wait_s)`), `FakeClock`, `tmp_run_dir` | `py` |
| integration | `mcp-server/tests/integration/` | host.py as a subprocess with a fake extension on its stdio + the real transport; `server.py` over stdio | `py`, `py39` (host) |
| real browser | `extension/test/chrome/` | headless Chrome; `chrome-bridge.mjs` runs worker modules with `chrome.debugger` bridged to the real CDP; fixture pages; under `PAGE_COVERAGE=1` page-src's coverage in the pages (`test/harness/page-coverage.mjs`) | `chrome` |
| smoke | `extension/test/smoke/extension.smoke.mjs` | Chrome for Testing + the unpacked extension (or `EXT_DIR` = the release zip) + real host.py + `transport.client`: ping, getTabs and a page action (`action` click, `getPageText`) on a 127.0.0.1 fixture | `smoke` |
| Firefox smoke | `extension/test/firefox/firefox.smoke.mjs` | the runner image's Firefox and geckodriver + the packed add-on + the host install.sh registers | CI job `firefox-smoke` only (not required, `continue-on-error`) |
| live e2e | `scripts/e2e/` (`e2e.sh` + `site/`) | the owner's personal profile, background tab, manual | once per release (docs/releasing.md) |

`scripts/test.sh` runs each layer by glob; py39 runs `tests/unit/test_{host,shared}*.py` in-process under 3.9 and
`tests/integration/test_host*.py` with the host under 3.9; the Python tests' scratch dir is under HOME (the tool golden
written `~/…` replays only from there). **TL1** running a target fails when one of its layer
globs matches no file (a moved or renamed test dir can't drop a layer silently), unless the glob is written `?glob`
(optional); `scripts/test.sh list` prints what there is.

No test patches a project module global (a stdlib function patched in one scoped test, as `os.fstat` in test_store, is
restored after it); no test of behaviour reads source text (the layout and contract checks read it on purpose:
`test_layers.py`'s AST, `layers.test.mjs`'s import lines, CT6's titles, CT7's handler annotations); no test sleeps or
compares wall-clock time except integration and Chrome tests, whose bounds are ceilings ≥ 3× the expected time and
far from the failure mode (r5 pattern).

### 4.2 Golden (differential) acceptance — the proof the contract is unchanged
Recorded once on BASE, checked in, replayed by the new code: (a) **tool goldens** `mcp-server/tests/golden/tools/*.json`:
`{tool, args, replies: [{action, reply}], clock}` → `{content: [text | image-marker], is_error, calls: [(action, payload, wait_s)]}`
(`wait_s` = the effective IPC wait, after the load wait and the cap: BASE is recorded by patching `ipc.send_to_entry`);
sources: every row of BASE's Python tests, the odd-results set (`test_result_shapes` ODD × every tool), timeout/recovery paths on
FakeClock. (b) **extension goldens** `extension/test/golden/*.json`: `{action, payload, ctx, world}` → `{wire result (JSON with key
order), mutating chrome calls in order}`; sources: the 83 `browser_action` scenarios of the v3.4.0 pipeline rewrite and 30 more from its cross-review ×
{debugger, none, foreign frame},
≥ 3 per action (happy, failure, odd input), every BASE dispatch guard. Comparison: byte-equal results and
texts; equal mutating call sequences (tabs.update/create/remove/reload, debugger attach/detach/Input.*, scripting); reads and
virtual elapsed time compared only where a scenario says `timing: exact`. A golden changes only with an owner-approved entry in
`tests/golden/CHANGES.md` (the release workflow refuses to publish while a row there still says pending), and a case a
row names replays as the new form written for it (`NEW_FORM` in `dispatch-goldens.test.mjs` and
`test_tool_goldens.py`), never as anything else.

### 4.3 Contract tests
**CT1** generated files are current (`gen/all --check`). **CT2** validator: BU1–BU6, every action has a budget and reply spec, every
sub-action has all traits and `honors`, `domLimits` lists every cdp-only field. **CT3** registry completeness both ways (JS import-time
check; Python: every action Python can send is in the contract — enforced by `ask`'s argument type `ActionName = Literal[...]`
generated). **CT4** payload keys: FakeExtension rejects unknown keys (server side); the JS component sweep runs every golden payload
through a `Proxy` that records key reads and asserts reads ⊆ declared keys (extension side). **CT5** README tables and
`mcp-server/tests/component/tools_list.golden.json` (every registered tool as tools/list shows it; test_app.py compares
the app with it) equal `gen/docs.py` output; removal promises in descriptions/README name a version > manifest (both
`scripts/gen/docs.py --check`). **CT6** every invariant ID in this doc (bold where it is defined) appears in a test title, i.e. at the start of a
string literal, `'[ID] …'` / `"""[ID] …` (`scripts/lint/invariants.mjs`). **CT7** the typed boundary is generated: `src/gen/contract.js` has a
JSDoc `<Action>Payload` typedef per action (a property per payload key, an optional one also `null`) and `Payloads`
(action name → payload type), and `gen/contract_types.py` the Protocols `Ask` and `AskRaw` (an `@overload` per action
taking its `<Action>Payload` TypedDict) and `ReplyFields` (one per action whose reply has fields, answering its
`<Action>Reply`); handlers annotate their payload with them, `tools/context.py` binds `ask`/`ask_raw`/`reply_fields`.
The Python boundary is the server's alone: `shared/contract.py`, which the host copies, defines none of its names
and no TypedDict but the shapes of `ACTIONS` and `RULES` (no overload, Protocol or TypeVar).

### 4.4 Real-browser parity sweep (fallback paths that diverge: bug class 2)
For each input sub-action and each field in `honors`, a fixture page exposes the effect (value, clicked element, scroll
position, key log). The sweep runs the action on three channels — cdp visible (`visible` mode), cdp hidden, dom (debugger
absent via the bridge) — and asserts the same effect, or the `domLimits` reason. (Visible mode streams frames but never
focuses the tab, so the sweep stays background-only.) Plus PS1–PS3 fixtures ("Save" vs "Save draft",
hidden + visible duplicates, `fetch().json()` on an HTML page that must run once).

### 4.5 How to write a module's tests from this doc alone
1. Take one module row; for each invariant ID write one test titled `[ID] <behaviour>` at the layer the row's harness names.
2. Use only the APIs in that row, the harnesses in §4.1 and the contract (import constants from the generated modules; never
   restate a number). 3. Behaviour that agents see is covered by goldens — add a golden only for new paths, recorded on BASE when
   BASE has the path. 4. Run the module's mutants (§4.7) and confirm each dies. 5. Never: sleep, real sockets outside integration,
   module-global patches, source parsing, a test that passes with the code deleted (each new test is run once against a stub
   that returns nothing, and must fail).

### 4.6 Floors
Each floor is the measure minus 2 points (raise it with the measure): Python coverage with branches ≥ 93
(`mcp-server/.coveragerc` `fail_under`; 4.0.1 measured 95); JS c8 lines ≥ 96 and branches ≥ 90 on `src/` minus `gen/`
(`COVERAGE=1 scripts/test.sh js`; 4.0.1 measured 98.6 and 92.3). page-src runs inside the Chrome tests' pages, where
node's coverage can't see it: `PAGE_COVERAGE=1 scripts/test.sh chrome` (CI job `page-coverage`, not required and
`continue-on-error`, so it never fails a CI run) reports
V8's precise coverage there (`extension/test/harness/page-coverage.mjs`, started by `chrome-bridge.mjs`): the bytes of
each page function's source that ran, and the page-src functions that never ran. A take asks every page at once,
before each navigation the bridge makes, every second and at the end, and folds every answer, a late one too (a page
answers late while it loads), so the measure loses only what a page that navigates by itself ran in its last second.
Report only: D14's page-src floor (the measure minus 2) waits for CI's first measures with this helper, since every
earlier one dropped late answers.

### 4.7 Mutation targets (curated list `scripts/mutants.json`; `scripts/mutate.py` applies each, runs the named target, expects a failure)
Each entry names its file, the exact text and its replacement, and the `scripts/test.sh` target with the test files
that must fail (`ONLY_TESTS`); several mutations of one row are entries `M3a`, `M3b`…. `scripts/mutate.py` copies the
tracked tree to a throwaway dir, runs each named target there once unmutated (a red baseline is reported, never counted
as a kill), then each mutant, and exits 1 on a survivor. CI's `mutants` job (Linux and macOS: a kill can depend on the
OS) runs, on a PR into main, the mutants the PR touches (`--only-touched <base>`: their file or tests, their entry, a
generator or harness they use; all of them when `mutate.py` or `test.sh` changed), and all of them weekly; its two
checks, `mutants (ubuntu-24.04)` and `mutants (macos-15)`, are recommended as required checks on main, and the owner
decides (in 4.0.1's round, 7 of 8 PR runs passed in 3–6.5 minutes and the red one was a real misconfiguration). The `python-macos` job runs the policy and store
mutants (M19, M20) on every push; the release workflow runs every mutant before anything is published (D10).
| ID | Mutation | ID | Mutation |
|---|---|---|---|
| M1 | allowlist `'.'+d` → `d` | M15 | script: storage failure after run → error |
| M2 | allowlist non-list → allow | M16 | transport resends an `unsafe` action / `clear=true` |
| M3 | cdp idle timer ignores pins; `IDLE_DETACH_MS` comparison `>`→`>=` | M17 | transport: transfer cap or idle extension removed |
| M4 | cdp detach keeps the dialog | M18 | host 1 MiB cap `>`→`>=`; frame limit ×4; registry drops another pid's entry |
| M5 | cdp adopts "already attached" without the probe | M19 | policy: hidden check, ~/Library casefold, inode walk, `XDG_RUNTIME_DIR` |
| M6 | dispatch skips the focus gate | M20 | store: exec check on a new file; non-atomic overwrite; `O_NOFOLLOW` dropped; a write into a held folder not refused (M20d) |
| M7 | dispatch loads for a predicate-false action | M21 | sheets retries aborted cells; `fullmatch`→`match` |
| M8 | text click: partial over exact; visible-first dropped | M22 | search_all_tabs drops a failed profile |
| M9 | DOM `type` ignores `clear` | M23 | open_tabs grouping failure `retryable: true` |
| M10 | `pageEval` retries any SyntaxError | M24 | cleanup: grouped tabs not kept; `/signing` matched |
| M11 | dialog-blocked before → `unknown` | M25 | read_network `out_path` pre-check skipped |
| M12 | `assemble` key order swapped | M26 | tiles `>`→`>=` at `MAX_TILES` |
| M13 | handle default match keeps `/`; repoint drops covering match | M27 | budget omits the load wait for inPage |
| M14 | one-shot stop ends a newer capture; `clear` keeps dropped | M28 | keys: `Control+A` adds Shift |
| M29 | profiles: an exact key no longer beats a key holding it | M32 | page: a readonly input counts as editable |
| M30 | closeTabs: a partly failed close unmarks every tab | M33 | release gate: a commit off main, a failed CI run or a pull_request run passes |
| M31 | page: an element in an open dialog no longer preferred | M34 | tool goldens: a CHANGES.md-named case may differ in any way |
| M35 | download into a folder: a server's code extension kept (M35a); the check for an existing file dropped (M35b) | M38 | policy: `__pycache__` is no code folder |
| M36 | context: a cancelled call's next extension call is still sent | M39 | args: a shell's `'1'` no longer coerces to true |
| M37 | prs: a PR URL on any host makes a PR tab | M40 | actions: the import-time guard lets through a payload key no schema property sends |
| M41 | cdp: foreign frames dropped with none counted; the leave to drop lost by a joining caller, kept past its attach, or its slot freed late | M43 | cdp: a failed second attach escapes as its raw error |
| M42 | cdp: the count and drop, the second attach, or all of them get a `CDP_MS` of their own; the count waits for every frame to load | M44 | tabs: the memory scan drops other extensions' frames (M44a), a call that removed them doesn't say so (M44b), download's page mode removes them (M44c), a tiled full page drops its tiles' warnings (M44d), a screenshot fallback that throws loses the warning (M44e), the warning lists every id (M44f) |
| M45 | results: a lone surrogate reaches the MCP writer | M46 | store: a failed first open removes the old file |
| M47 | sheets: a cancel before Enter leaves the editor open | M48 | download: a charset that only raises UnicodeError ends the download |
| M49 | registry: a huge `last_seen` (M49a) or pid (M49b) raises on every call | M49c | client: a reply nested past json's limit raises RecursionError |
| R7J1 | tracking: an activation during a failed load empties the tab's stored domain | R7M6 | capture: two offscreen captures of a tab interleave their scroll save |
| R7J2 | download: any timed-out text ends a page-mode download | R7M9 | download: an HTTP error body is read whole to quote it |
| R7J3 | tracking: reports answer from partial state while the load fails | R7M10 | debug: a one-shot whose tab closed answers superseded |
| R7J5 | handles: a name reads Object.prototype members | R7M11 | worker: any sender's runtime message runs as the popup |
| R7M3 | worker: every start re-creates the checkpoint alarm | R7M18 | store: a write caches over a change made meanwhile |
| R7S5 | page.mjs: a helper named only on a `//` line passes silently | R7T3 | page: a modified Enter submits the form on the DOM path |
| M50 | sign-off: any Approved cell that isn't empty or pending passes | M51 | release.yml: the golden sign-off step (M51a) or the mutation gate (M51b) checks nothing |
| M52 | tracking: a report's load after an outage leaves the old retry armed (M52a), or two reports at once each merge the history (M52b) | M53 | mutate.py: a survivor is reported KILLED |
| M60 | capture: the size limits' dpr read in the page's own world | M61 | capture: a zoomed-out tab's dpr below 1 lets a full-page tile past the limits in CSS px |
| M62 | download: a redirect off the allowlist gives its body back | M63 | page: a web component's own shadow content on top counts as covering it |
| M64 | viewport: a failed first set leaves its override on a tab another capture holds | M65 | page: a climb reads `parentElement` off the element, where a form's field of that name shadows it |
| M66 | viewport: the cleanup of a set the user cancelled keeps the debugger attached | M67 | capture: a zoomed-out tab's crop past the viewport counts its dpr below 1 |
| M68 | capture: a `set_viewport` dpr below 1 counts as 1 | M69 | page: a child slotted into a component's button counts as covering it |
| M70 | page: a text target's climb reads `parentElement` off the element, where a form's field of that name shadows it | M71 | page: a real click measures its point while a smooth page still scrolls |
| M72 | page: a crop measures its box while a smooth pane still scrolls | M73 | page: a capture's scroll restore follows the page's smooth scrolling |
| M74 | page: the DOM click or scroll follows the page's smooth scrolling | M75 | page: a capture saves no scroll position inside a shadow root |
| M76 | viewport: a failed clear leaves touch emulation on | M77 | install.sh: a planted link at a file's name is written through |
| M78 | install.sh: a virtualenv's Python is pinned | M79 | install.sh: an id that isn't one is taken |
| M80 | install.sh: the path goes into the launcher unquoted | M81 | urls: Brave registers as chrome |
| M82 | action: a reload without a debugger ignores `hard` | M83 | capture: `tabs.captureTab` is never used |
| M84 | dispatch: Firefox's add-on store counts as a page extensions may read | M85 | leveldb: a damaged file is skipped, so a value it replaced comes back |
| M86 | leveldb: a Snappy block may grow past the length it claims | M87 | profile_dir: a `Local State` key that is a path leads out of the user data dir |
| M88 | profile_dir: two folders with one id: the first is taken | M89 | host: a new host forgets the remembered browser name |
| M90 | profiles: an offline winner's name goes to the runner-up | M91 | profiles: twins are told apart by who is online |
| M92 | pipeline: the profile is resolved again for each extension call | M93 | routing: a backslash is text, not the slash a browser reads (M93); Python's old IDNA codec reads hosts (M93b); an uncertain letter is read anyway (M93c); a short IPv4 address stays as written (M93d) |
| M94 | routing: a prefix also matches a longer host (M94a), a host rule a look-alike without the dot (M94b), a prefix ending in the host's slash misses the bare address (M94c) | M95 | routing: a part of a profile id is enough for a target |
| M96 | routing: a routing.toml others can write is used (M96); an empty one counts as rules (M96b) | M97 | open_tabs: a routed call opens the resolved targets although another names no profile |
| M98 | app: the guidance goes out uncapped | M99 | open_tabs: a routed failure after tabs opened keeps `retryable: true` |

`scripts/mutants.json` holds each row's entries (`M3a`, `M3b`…: several mutations of one row) and the mutants removed as
equivalent, with the reason. A new mutant takes the next free number (M100); IDs never reuse an invariant's (C1, C2…).
Round 7's extension mutants are named after the rescore item each guards (`R7J1` for J-1, `R7M6` for md6, …).
A mutant that survives blocks the merge; an equivalent mutant is removed from the list with a one-line reason.

### 4.8 BASE's suite
Where each of BASE's tests went (kept, re-homed as unit/component tests, or replaced by CT1–CT6): `docs/rewrite-notes.md`,
"Design history".

---

## 5. Migration, and 6. Decisions for the owner
History: the build-beside-and-swap plan, the workstreams, their merge gates, the cross-review checklist and the owner's
decisions D1–D14 are in `docs/rewrite-notes.md`, "Design history". The decisions this doc and the code's comments cite:
D1 (version 4.0.0), D2 (wire: unchanged framing plus `version`/`protocol` in identify), D4 (the server as the
`browser_manage` package: sync handlers on an injected `ToolContext`), D5 (JSDoc types checked by tsc), D7 (Sheets'
snippets as page-src functions), D8 (`bm.py` kept as `cli.py`, aliases from `BROWSER_MANAGE_ALIASES`), D10 (the
mutation gate), D11 (the skew hint), D12 (`reload` without a debugger: `chrome.tabs.reload`, taken in 4.1.0 where the browser has none), D14 (the coverage floors).
