# browser-manage architecture (extension + MCP server + native host)

The full rewrite's design (`quality/full-rewrite-spec.md`), kept as the architecture reference and updated to the
owner's decisions (§6) and to what was built: each workstream's names, decisions and open questions are in
`docs/rewrite-notes.md`. Invariant IDs in bold (**C3**, **TR2**…) are test obligations: `scripts/lint/invariants.mjs`
(CT6, `scripts/test.sh lint`) fails while one has no test titled `[ID] …`. "As built" notes mark where the code
took a choice this design left open or worded differently.

**Basis.** BASE = v3.5.0 (067e129): v3.4.0 (snapshot `quality/design-v340`) plus the r5 branches
`quality/r5-{js,py,tests}`. BASE is the oracle for every tool result, error text, `isError` flag and extension answer this
doc calls "unchanged". File:line refs are to v3.4.0 unless marked r5. The 4.0.0 swap (§5.1) removed BASE's files: a
name like `main.js`, `ipc.py`, `preview.js` or `gen-page.mjs` here is BASE's file, for provenance, not one in this tree.
**Contract (unchanged):** the 24 listed + 12 hidden tools (`browser_smart_cleanup`, `_get_stale_tabs`, `_get_tab_activity`,
`_get_memory`, `_get_predictions`, `_get_decision_log`, `_get_domain_stats`, `_record_cleanup`, `_close_duplicates`,
`_script_info`, `_batch`, `_record`), their names, arguments, result texts/shapes/key order, error texts and `isError`;
the launch command (`uv run --directory mcp-server server.py`), `install.sh`'s host name and paths, the run dir layout.
The `id` alias and the hidden tools (all but `browser_record`) are promised to go in v5.0 (D1).
**Limits:** no new runtime dependency; server Python 3.10+; host (and what it imports) Python 3.9 (`/usr/bin/python3`);
`minimum_chrome_version` stays 103 (so no JSON module imports in the worker).
**Rules for every agent:** own worktree off BASE; never the live checkout, a live browser, browser MCP tools or mcp-call
(the merger runs the live e2e once, background tab, personal profile); heavy suites under `nice -n 15`, one at a time;
keep comments that explain *why*; 1-line docstrings; no lazy imports; one-line commit messages.

---

## 0. What went wrong, and what makes each class hard to write again

Five review rounds plateaued at 8–8.5 (code) and 7–7.5 (tests/process). The findings fall into twelve classes; each gets
a mechanism, not a rule to remember.

| # | Bug class (evidence) | Mechanism in this design |
|---|---|---|
| 1 | JS↔Python drift: limits, traits, payload keys, timeouts, classifier constants, READ_ONLY/IN_PAGE/NOT_RETRIED lists; kept in step by 43 regex reads that freeze source layout (rescore4-structure §1) | `contract/*.json` is the only place these facts live; a generator writes JS and Python constants from it; no test reads source text (§1.2) |
| 2 | Fallback paths diverge: DOM `type` ignores `clear`, `pageEval` runs a script twice, upload counts light DOM only, three text matchers (rescore4-js B1/B2, #10, #13) | Channels are declared per sub-action with the fields each honours; a real-Chrome parity sweep drives every field on every channel; one in-page matcher (§2.1, §4.4) |
| 3 | Lifecycle races: pin/unpin, check-then-pin, startup storage overwrite, duplicate ports, one-shot timer ending a newer capture (review-js #1–#24, rescore2-js B1/B2) | One owner module per `chrome.*` namespace; per-key serialization primitives; `store.js` with serialized read-modify-write and a ready gate; interleaving tests on a stateful fake (§2.1, §3.3) |
| 4 | Error idioms: 3 Python idioms + 20 raw sends, silent partial results, false success, swallowed catches (rescore4-python B2, rescore4-structure §1) | A branded `Failure` and one `classify()` boundary in JS; one `ask()` in Python; a partial result carries `errors`; a lint check for catch blocks (§3.1) |
| 5 | Unvalidated boundary data: casts to TypedDicts, `IndexError` on `data:`, wrong-typed registry entries (rescore4-python B3, Types 1–2) | Reply decoders generated from the contract; registry entries decoded once; `data:` URLs parsed in one helper (§2.3) |
| 6 | Stale texts: "until v3.3" at 3.4.0, CLAUDE.md counts, roadmap (rescore4 B5, Readability 1) | README tool/test tables generated from the registry and the test tree; removal promises checked against the version (§2.3, §4.3) |
| 7 | Seams that tests can't reach: transport bound per module, a hand-listed module set in the odd-results sweep (Extensibility 1) | `ToolContext` injected into every handler; every sweep iterates `REGISTRY` or the contract, never a list (§2.3) |
| 8 | Wall-clock tests and flakes (test_page_tools.py:455 flaked CI; real-time race in debug.test) | Virtual clock in JS (kept), an injected `Clock` in Python; a layout test bans `time.sleep`/`monotonic` outside `core/clock.py` and test harnesses (§4.1) |
| 9 | Unpinned behaviour: text-click choice, idle detach, 1 MiB boundary survived mutation (rescore4-tests §3) | A checked-in curated mutant list that must all die, in CI weekly and on release (§4.7) |
| 10 | Process: half of CI advisory, admin bypass, 2-minute merges with no review, release published before checks, red intermediate tips (rescore4-tests P1–P6, xreview-rewrite R1) | Integration branch, one green squashed commit per workstream, review summary posted on the PR, all jobs required, draft-then-publish releases (§5) |
| 11 | Path/file edges: firmlink bypass, `$XDG_RUNTIME_DIR`, FAT exec bit, non-atomic overwrite, quarantine (rescore2-py B1, rescore4-py Sec 1–3) | `files/policy.py` + `files/store.py` keep BASE's rules as named, individually tested properties (§2.3) |
| 12 | Focus/load gates opt-in per handler; status reads reloading discarded tabs (rescore4-structure Ext 3, xreview-r4 R1) | `focus` and `inPage` are contract traits that dispatch applies; handlers can't skip them (§3.6, §3.7) |

**Kept from BASE (praised), stated explicitly:** one module owns `chrome.debugger` (generalised: every `chrome.*` namespace
has one owner); in-page code written once in `page-src/` and generated into `page.js` (extended to the server's in-page
snippets); trait-declared registries (traits move into the contract, handlers stay in code); the path policy and safe writes;
the virtual clock; the real-extension smoke test with the real host (r5); `browser_action` as one pipeline; refcounted
debugger sessions with owned pins; serial loading of unloaded tabs. **Replaced with a better design:** regex drift tests →
generated contract; module-global transport patching → injected context; async handlers run on threads → plain sync
handlers; the hand-copied `runtime_dir` in host.py/ipc.py → one 3.9-safe source copied by the generator; report functions that
return Content and are parsed back → functions that return data; capture.py owning record.py's files → `files/store.py`.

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
unambiguous by construction. Justification for not going further: the envelope alternative (D2-B) buys nothing the dispatch
invariant doesn't, and would put the host and every reply on the critical path of the rewrite.

### 1.2 Single sources of truth
| Fact | Lives in | JS consumes | Python consumes | Checked by |
|---|---|---|---|---|
| Extension actions: `source`, `inPage`, `resend`, `focus`, `budget`, payload keys/types, reply fields | `contract/actions.json` | `src/gen/contract.js` (generated) | `browser_manage/shared/contract.py` (generated; copied to `native-host/bm_shared/`) | generator `--check`; contract validator (§4.3) |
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
`scripts/gen/contract.mjs` → `extension/src/gen/contract.js`, `mcp-server/browser_manage/shared/contract.py`, its copy and the
`shared/` copies in `native-host/bm_shared/`. `scripts/gen/page.mjs` (BASE's gen-page.mjs, moved; same grammar and errors) →
`extension/src/gen/page.js` and, for files under `page-src/server/`, `mcp-server/browser_manage/gen/page_fns.py`.
`scripts/gen/docs.py` (run with uv) → README tool table, hidden-tool list and test table, between `<!-- BEGIN GENERATED`
markers. `scripts/gen/all --check` exits 1 naming any stale file. As built: the lint target runs it (lint is the one CI
job with both node and uv); the generators' own tests (CT1) check their outputs in the js and py targets.
Generated files start with a GENERATED header and are excluded from
style metrics. Generated Python is 3.9-syntax (`from __future__ import annotations`, `typing.Final`, `TypedDict`).

### 1.4 Extension layers (`extension/`)
```
src/worker.js                      L5 entry: native port, runtime.onMessage, alarms; imports features so they register. Nothing else
src/dispatch.js  src/registry.js   L4 guards from traits; ACTIONS = contract ⨝ handlers (import-time completeness check)
src/features/…                     L3 one module per area; features never import each other
src/services/…                     L2 mechanisms several features share
src/platform/…                     L1 the only modules that touch chrome.* — one owner per namespace
src/core/…  src/gen/…              L0 pure: no chrome.*, nothing runs at import; importable by node tests and the popup
                                   (as built: core/traits.js reads the contract's traits for dispatch and the action pipeline)
page-src/  popup/  test/{harness,unit,component,chrome,smoke,golden}/
```
Rules (enforced by `test/unit/layers.test.mjs`, which parses `import … from` lines, no deps, plus ESLint `no-restricted-properties`
per directory for `chrome.*`): a module imports only its own layer or lower; L3 → L3 forbidden; no cycles; `chrome.debugger`
only in `platform/cdp.js`, `chrome.scripting` only in `platform/scripting.js`, `chrome.tabs|windows|tabGroups` only in
`platform/tabs.js`, `chrome.storage` only in `platform/store.js`, `chrome.runtime.connectNative` only in `platform/native.js`;
`.pendingUrl` only in `core/urls.js`; `Runtime.evaluate` expressions only from `pageCall()` or a module constant.

### 1.5 Server layers (`mcp-server/`)
```
server.py, bm.py                    entry shims (launch command unchanged): from browser_manage.app import main / .cli import main
browser_manage/app.py  cli.py       MCP wiring + bounded pool / the owner's CLI
browser_manage/tools/…              registry, pipeline, context, args, schemas, handles, shapes, shots, recordings, one module
                                    per tool area; catalog.py imports the areas in the listing order
browser_manage/analysis/…           cleanup categories, PR status (gh), dispose classifier
browser_manage/files/…              path policy, safe writes, run-dir files
browser_manage/transport/…          profiles registry, socket, client (recovery/resend), budgets
browser_manage/core/…               results (Content/Failed), numbers (the one clamp), clock, reply (the port type), profiles
browser_manage/shared/…  gen/…      3.9-safe runtime + wire + generated contract; generated in-page sources
```
Import order (AST test `tests/unit/test_layers.py`): shared/gen ← core ← transport ← files ← analysis ← tools ← app/cli; no cycles;
`tools/<area>.py` modules don't import each other (composition goes through `pipeline.run_tool`); `tools/` never imports
`transport/` (it sees `core/reply.ExtensionPort`; `app.py` wires the real `ExtensionClient`); only `core/clock.py` touches
`time.sleep/monotonic/time`; only `transport/` opens sockets; only `files/` opens caller paths for writing.

### 1.6 Host (`native-host/`)
`host.py` (shebang entry, 3.9) + `bm_host/` (one class per module: `link`,
`clients`, `pending`, `registry`, `listener`, `log`, `host`) + `bm_shared/` (generated copies).
Classes, each unit-testable under 3.9: `ExtensionLink` (frames),
`ClientHub` (socket clients, outboxes), `Pending` (ids + TTL), `RegistryFile` (locked RMW, atomic replace), `Listener`
(0600 socket, long-path fallback), `Log` (rotation, no page data), `Host` (routing, heartbeat). `install.sh` unchanged in behaviour.

---

## 2. Modules

Invariant IDs (`C3`, `TR2`…) are test obligations: each gets at least one test whose title starts with the ID (§4.5).

### 2.1 Extension

**L0 core** (pure; unit-tested in node)
| Module (from) | API | Invariants |
|---|---|---|
| `core/errors.js` (main.js goneTab/catch, cdp.js refusal texts) | `fail(message, fields?)` → frozen branded `Failure`; `isFailure`; `toWire(x)` → `{error, ...fields}` or data; classes `TimeoutError`, `DebuggerUnavailableError{reason: 'missing'\|'foreign-frame'}`, `PageScriptError`; `classify(err, action)` → `Failure` | **E1** `classify` never throws, for any thrown value (undefined, string, object without message). **E2** "No tab with id: N" → BASE's gone text + `gone: true`, thrown or returned. **E3** refusal texts as BASE; `unsupported: true` only for `missing`. **E4** `fields` may not contain `error` and every field name is in `rules.failureFields` (throws in tests) |
| `core/async.js` (util.js) | `sleep`, `withTimeout(p, ms, label)`, `serialByKey()`, `serialQueue()`, `mapLimit(items, n, fn)` | **A1** timer cleared when `p` settles. **A2** per-key FIFO; a rejection doesn't stop the next. **A3** `mapLimit` never exceeds n in flight, keeps order |
| `core/numbers.js`, `core/urls.js` (util.js, 13 url-precedence sites) | `clampNumber`; `isBrowserPage` (contract pattern), `domainOf`, `currentUrl(tab)` = url‖pendingUrl, `targetUrl(tab)` = pendingUrl‖url | **U1** `about:blank` is not a browser page; web-store hosts are. **U2** `domainOf` strips only a leading `www.` |
| `core/keys.js` (keys.js + r5) | key tables, `keyEvent`, `charEvent`, `selectAllEvent` | **K1** `Control+A` adds no Shift; **K2** bare modifiers send DOM key/code/vk and their own bit; **K3** unknown key/modifier throws the BASE text |
| `core/classifier.js` (shared.js, preview.js:128-150, analysis.py:151-195) | hog list, `tabFeatures`, `centroid`, `distance`, `coldStart(decisions)`, `disposeProbability` | **CL1** popup and server use the same cold-start rule and threshold (both from `rules.json`); **CL2** `features.fixture.json` gives equal vectors in JS and Python |
| `core/allowlist.js` (script.js:43) | `hostAllowed(host, list)` | **AL1** exact or `.`-suffix match only; **AL2** a non-list allows nothing; **AL3** `'*'` allows all |
| `core/diff.js` (observe.js diffState, minus, targetChange) | `diffState(before, after, extras)` | **DF1** multiset diff; **DF2** `#fragment`-only change = same document; **DF3** a dialog-blocked *before* diffs the after page as a new document (r5); **DF4** removed target reported |
| `core/traits.js` (as built; main.js IN_PAGE_WHEN, util.js focus gate) | `inPageCall(action, payload)`, `isTabLevel`, `wantsFocus`, `focusBlocked(payload, ctx, what)` | the contract's `inPage`/`focus` forms read in one place (LD3, AC4, FO1 test them) |

**L1 platform** (tested against `test/harness/fake-chrome.mjs`)
| Module (from) | API | Invariants |
|---|---|---|
| `platform/cdp.js` (cdp.js) | `withDebugger(tabId, fn, {keep, allowDialog})`, `pin/unpin(tabId, owner)`, `getDialog/clearDialog`, `onDebuggerEvent/onDetach`, `sendDebuggerCommand`, `evalValue`, `pageCall`, `HAS_DEBUGGER`, `onLeftoverCleanup` | **C1** one attachment per tab, refcounted; concurrent acquires attach once. **C2** an attach that lands after its timeout is detached unless a newer session owns the tab. **C3** "already attached" adopted only if a command goes through. **C4** idle detach after `IDLE_DETACH_MS`, never with refs or pins. **C5** pins are per owner; a stale owner's unpin is a no-op. **C6** our own detach clears the tab's dialog. **C7** known dialog → BASE dialog text unless `allowDialog`; a timeout with a dialog open keeps the session. **C8** any other timeout drops the session at last release (last unpin when pinned). **C9** worker start: leftover cleanups then detach every attached target, before the first acquire. **C10** no API → `DebuggerUnavailableError('missing')` from every entry; subscriptions no-op |
| `platform/scripting.js` (cdp.js inPage/inEveryFrame) | `runInPage(tabId, fn, args, {ms, world})`, `runInFrames` | **S1** an empty injection result → `PageScriptError('page returned nothing (not scriptable)')`; **S2** bounded → `TimeoutError` |
| `platform/tabs.js` (util.js, tabs.js, handles.js, main.js chrome.tabs/windows/tabGroups) | `getTab` (null when gone), `queryTabs`, `editTabs` (drag retry), `isPainting`, `waitForComplete`, `focusTab` (the only call that sets active/focused), group ops | **T1** drag errors retried ≤ ~5 s, others thrown. **T2** painting = active ∧ window focused. **T3** `waitForComplete` false for a gone tab. **T4** `focusTab` is called only from dispatch-gated paths (component sweep, §3.6) |
| `platform/store.js` (handles.js, tracking.js, script.js storage code) | `key(name, {area, fallback, validate})` → `{get, update(fn), set}`; `bootId()` (storage.session) | **ST1** concurrent `update`s on one key lose nothing. **ST2** a failed write rejects `update` and leaves the cached value as it was. **ST3** a value failing `validate` reads as `fallback` |
| `platform/native.js` (main.js port code) | `startNative(onCall, identify)`, `postRename(name)`, `sizedReply(id, result, max)` | **N1** at most one port (keepalive + pending reconnect can't open two). **N2** backoff 2 s→30 s, reset by any message. **N3** a reply over 64 MiB → BASE size error; non-JSON (BigInt, cycle) → BASE encode error. **N4** a reply to a dead port is dropped with a warning. **N5** `identify` carries browser, profile, name, `version`, `protocol` |
| `platform/runtime.js` (as built; main.js reloadExtension) | `reloadExtensionSoon(ms)` | the one owner of `chrome.runtime.reload` |

**L2 services**
| Module (from) | API | Invariants |
|---|---|---|
| `services/loader.js` (tabs.js ensureLoaded) | `ensureLoaded(tabId)` → note or null; `ensureLoadedFor(action, payload)` | **LD1** one tab loads at a time, browser-wide. **LD2** only discarded/unloaded tabs reload; BASE texts. **LD3** never runs for an action whose `inPage` evaluates false |
| `services/observe.js` (observe.js snapshot/watchTab/observeAround) | `snapshot`, `watchTab`, `observeAround` | **O1** listeners removed on every path. **O2** a failed snapshot never fails the action (report says unknown) |
| `services/paint.js` (observe.js pump/paint/settle/waitLoaded) | `pumpFrames`, `pumpOnce`, `needsFrames`, `paintWhile`, `paintFor`, `settle`, `waitLoaded` | **PT1** `paintWhile` stops only its own screencast; reuses visible mode's. **PT2** `settle` bounded by budget; 3 failed probes stop it |
| `services/visible.js`, `services/viewport.js` (same) | `setVisible`, `isVisibleMode`, `visibleFrames`; `setViewport` | **V1** the mode is recorded only after its pin; a failure after the pin undoes spoof + screencast. **V2** stop reports the real result of the unspoof. **VP1** two first `set`s pin once (serialByKey) |
| `services/dialog.js` (dialog.js) | `answerDialog`, `handleDialog`, `raceDialog`, `dialogQuote` | **DG1** an input that raises a dialog ends at once with it in the result; **DG2** a guarded input sends nothing after a dialog opened (also on visible tabs, r5) |
| `services/targets.js` (read.js refSelector/targetSelector/notFound, target.js) | `refSelector`, `targetSelector`, `notFound`, `resolveTextTarget` → `{q, release}` | **TG1** the text mark is released on every path; **TG2** bad ref → `bad ref: <ref>` |
| `services/wait.js` (read.js waitFor) | `waitFor(tabId, p)` | **W1** one matcher with click `text=` (page-src `lib/text.js`); **W2** probe errors other than a gone tab are reported, `lastError` kept only while nothing was compared |
| `services/navigation.js` (navigation.js afterNavigation/followNavigation) | `afterNavigation`, `followNavigation` | **NV1** waits load then settle within the budget; not finishing is a warning, not an error; warnings joined with `; ` |
| `services/report.js` (report.js) | `reportAround(tabId, q, act, opts)`, `expectation`, `expectError`, `expectFailure`, `assemble` | **RP1** result key order as BASE (`quality/rewrite-spec.md` §2.3); **RP2** an unmet expectation is an error that keeps `changed` and ends "don't repeat it blindly"; **RP3** a nav started by an input is followed within what is left of `timeout_ms`, not behind a dialog |
| `services/evaluate.js` (as built; script.js run path) | `runScriptCapped`, the `scriptAllowlist`/`scriptLog` keys | run_script's path, shared by script and download (SC1–SC4 test it through them) |

**L3 features** — each exports handlers `(payload, ctx) → data | Failure`; payload keys come from the contract.
| Module (from) | Handles | Invariants |
|---|---|---|
| `features/action/` (actions.js, input.js, navigation.js runs) | `action` | **AC1** every BASE validation row fires before any chrome call (table in `quality/rewrite-spec.md` §2.3). **AC2** channel choice table unchanged (cdp / cdp hidden / dom hidden / dom unavailable; modes verbatim). **AC3** every field in `honors[channel]` changes the page the same way on every channel (parity sweep). **AC4** the focus gate comes from the sub-action trait, at BASE's point (after validation). **AC5** `reload` without a debugger stays `unsupported` (D12) |
| `features/read.js`, `features/upload.js` (read.js) | `readPage`, `findInPage`, `getPageText`, `waitFor`, `uploadFiles` | **RD1** shadow-root matches counted where the input was found (r5); **RD2** page text paging/offset texts as BASE |
| `features/capture.js` | `screenshot` | **CP1** oversized captures refused before Chrome (as built: one call captures one tile; tiles ≤ `MAX_TILES` is the server's loop); **CP2** crop/clip/scroll restored on every path |
| `features/script.js` | `runScript`, `getScriptInfo` | **SC1** allowlist checked at run and again right after a frozen-tab wake; **SC2** DOM fallback retries parse errors only, never a rejected awaited value (r5); **SC3** a storage failure never turns a finished run into an error; **SC4** the log RMW is serialized |
| `features/download.js` | `download` | **DL1** one budget for find + fetch; **DL2** size cap from contract both modes; blob: refused in extension mode only (as built, BASE kept: page mode still fetches blob: URLs the page made) |
| `features/debug.js` | `debugCapture`, `readConsole`, `readNetwork` | **DB1** a one-shot timer stops only its own capture; **DB2** `clear` resets dropped counts; **DB3** `limit` clamps (≤0 → []) |
| `features/handles.js` | `tabHandle`, `resolveTab`, row `handle` | **HD1** boot id: ids from another browser session are re-found by URL; **HD2** default match drops a trailing slash; **HD3** re-pointing keeps a custom match that covers the new URL; **HD4** ≤ 100 handles, LRU |
| `features/tabs.js` | listing, open/close/group, memory | **TB1** memory scan ≤ 4 attaches at once, `keep: false`, skips unloaded/discarded/browser pages; **TB2** gone ids in close are `alreadyClosed`, not an error |
| `features/tracking/{state,listeners,reports}.js` | activity, stale, decisions, domains, cleanup record, checkpoint | **TK1** listeners registered synchronously at import, each awaits `ready`; **TK2** nothing loaded from storage overwrites events recorded before load; **TK3** entries from another boot carry over only to a tab still on their domain (r5); **TK4** decision log capped (contract) |
| `features/profile.js` (main.js getBrowserInfo/setProfileName) | identity, `setProfileName` (popup-only) | **PF1** browser name from a UA-token table (Edg/ → edge, else chrome) |

**L4/L5**: `registry.js` builds `ACTIONS` from `CONTRACT.actions` and the handler map; at import it throws if either side has a
name the other lacks (smoke and unit tests catch it at worker start). `dispatch(action, payload, ctx)` → wire value; order is
BASE's: unknown → `Unknown action: X` (BASE's text; D11's skew hint is added by the server's `transport/client.py`) · `source` check · browser-page refusal (inPage) · focus gate
(`focus` trait) · `ensureLoaded` (inPage) · `run` · normalise (`Failure` → `toWire`, gone rewrite, `loaded` note on object
results) / `classify(throw)`. **DI1** never rejects. **DI2** a success with a top-level `error` key is a contract violation: treated as a
failure and logged; tests fail on it. `worker.js` wires `startNative(dispatch, identify)`, `runtime.onMessage` (popup, same dispatch), alarms
(keepalive reconnect; checkpoint with `.catch`).

**page-src** (kept): `lib/dom.js`, `lib/snapshot.js`, new `lib/text.js` (`normText`, `textMatch(hay, needle, smartCase)` — the one matcher for
click `text=`, `wait_for`/`expect_text` (smart case), find fallback), entries by caller, `server/sheets.js` (D7). **PS1** click `text=` prefers exact
over partial and visible over hidden; **PS2** DOM `type clear=true` selects first; **PS3** `pageEval` evaluates synchronously to detect
parse errors and never re-runs after a rejection.

**popup/** (preview.html/js, 463 lines on module state): `popup.html`, `api.js` (sendMessage; a failure reply throws), `state.js` (one state
object), `views.js` (pure renderers through an escaping `html` tag), `main.js`. Imports only `core/`. **PU1** every interpolated
string escaped; **PU2** no network requests (as built: favicons from the browser's own cache, `_favicon/?pageUrl=…`; a `favIconUrl` is
fetched from the site); **PU3** classifier from `core/classifier.js`; **PU4** the
allowlist is written only here (as built: `api.updateAllowlist`, chrome.storage in one read-modify-write queue, since
the popup imports only core/), never by a native-reachable action.

### 2.2 Host (`native-host/host.py` + `bm_host/`, 3.9)
| Class | Responsibility | Invariants |
|---|---|---|
| `ExtensionLink` | stdin frames in (buffer partials), stdout frames out | **H1** a partial frame waits for the rest; **H2** a length > 64 MiB exits 1 (corrupt stream); **H3** an undecodable frame is logged and skipped, frames behind it still drain; **H4** an outgoing message > 1 MiB is refused per request with BASE's text; **H5** EPIPE exits 0 |
| `ClientHub` | accept, per-client buffer, non-blocking outbox | **H6** a line > 2 MiB without newline drops the client; **H7** a bad line gets `bad request: …` and the client stays; **H8** a slow reader never blocks the loop |
| `Pending` | our ids → (client, client id, sent at) | **H9** TTL > `MAX_TIMEOUT_S` (contract invariant); late replies logged and dropped |
| `RegistryFile` | flock RMW, temp + `os.replace`, decode entries | **H10** only this pid's entry is removed at exit; a non-dict entry is skipped (r5); writes `ext_version`/`protocol` |
| `Listener` | 0600 socket in the private run dir; `/tmp/tab-manager-<uid>` when the path passes 104 bytes | **H11** unlink only a socket whose inode is ours; fallback dir owner-checked |
| `Log` | one line per message: action, id, size; 5 MB rotation by inode | **H12** no payload or result bytes ever logged |
`bm_shared/runtime.py` (`runtime_dir`, `private_dir`, socket path rule) and `bm_shared/wire.py` (frame and line codecs) are shared with
the server (§1.2). Host `main()`: umask 077, private run dir or exit 1 with stderr, log tightened to 0600.

### 2.3 Server (`mcp-server/browser_manage/`)
| Module (from) | API | Invariants |
|---|---|---|
| `core/results.py` (tools/results.py) | `Content`, `Failed`, `text`, `as_json`, `fail(message, fields)` | **R1** `fail` puts `Error: …` first, then non-`error` fields as one JSON line (BASE) |
| `core/numbers.py` | `clamp(v, lo, hi, default)` — the only clamp (7 inline copies in BASE) | layout test: no `min(max(` in `tools/` |
| `core/clock.py` | `Clock` protocol (`monotonic`, `time`, `sleep`), `SYSTEM` | only module importing `time` for those |
| `core/reply.py` (new; WS0) | `ExtensionPort` Protocol (`call(action, payload, *, profile, extra_s) → Reply`, `profiles() → list[ProfileInfo]`), `Ok`, `ExtFailure(message, fields)`, `Reply` | the one boundary type: `ExtensionClient` and `FakeExtension` both implement it |
| `transport/profiles.py` (ipc.py) | `ProfileEntry` TypedDict, `active_profiles(clock)`, `match`, `resolve`, `label` | **TR1** owner-checked registry; wrong-typed or stale entries skipped; no default profile; ambiguous refused (BASE texts) |
| `transport/sock.py` (ipc._send_to_socket) | `request(path, line, budget, clock, connect=socket factory)` | **TR2** one deadline per call; while bytes flow each gap ≤ `REPLY_IDLE_S`, total ≤ cap; newline searched only in new chunks |
| `transport/budget.py` | `budget_s(action, payload, extra_s=0)` from the contract formula | **TR3** equals BASE's per-site timeouts for every golden call (call log comparison) |
| `transport/client.py` (ipc.send_extension_command, _after_timeout) | `ExtensionClient.call(action, payload, *, profile, extra_s) → Reply` (`Ok(value)` \| `ExtFailure(message, fields)`); `skew_hint` (D11) | **TR4** never raises for OS/socket errors; flags `retryable`/`extension_alive` as BASE. **TR5** after a timeout: ping, ≤ `RECOVER_WAIT_S`, resend only `resend: safe` (not `clear=true`) within `AFTER_TIMEOUT_S`. **TR6** request > 1 MiB refused before connecting. **TR7** socket owner checked |
| `tools/context.py` | `ToolContext(ext: ExtensionPort, clock, files: RunDirFiles, prs, recordings)` (the last two defaulted); `ask(ctx, action, payload, args, *, expect=dict, extra_s=0) → T \| Failed`; `ask_raw(...) → Reply`; `reply_fields(action, value)` → generated TypedDict (wrong-typed fields dropped; output paths use the raw value) | **X1** every extension call in `tools/` goes through `ask`/`ask_raw` (layout test); **X2** handlers never index a raw reply |
| `tools/registry.py`, `tools/pipeline.py` (registry.py, dispatch.py, server.py:68-87, batch.py:17-29) | `@tool(name, description, schema, *, hidden)` (`needs_tab` from `required`); `run_tool(name, raw_args, ctx) → Content` | **PL1** one pipeline for server, batch and composition: unknown tool (did-you-mean) → unknown args → coerce → jsonschema → handles → `needs_tab` → handler → exception boundary (`Error: Type: msg`, traceback to stderr). **PL2** order and texts as BASE |
| `tools/args.py`, `schemas.py`, `handles.py` (same) | `prepare/coerce`; shared props; `resolve_handles` (via `ask`) | **AR1** BASE coercion table (strings for numbers, `1,2,3` lists, >4300 digits stays a string) |
| `tools/{tabs,profiles,reports,learning,page,script,capture,record,download,actions,debug,sheets,batch}.py` (+ `shots.py`, `recordings.py`: helpers that register no tool) | handlers `(args, ctx) → Content` (sync; D4) | per tool: goldens (§4.2). Report functions return data; only the `@tool` wrapper serializes. `search_all_tabs` names profiles that failed (r5) |
| `files/policy.py` (tools/files.py) | `path_policy_error`, `out_path_error`, `guarded_dirs` | **F1** hidden parts; **F2** ~/Library case-folded, `$XDG_*` incl. RUNTIME, the run dir; **F3** given path and realpath; **F4** inode of every existing ancestor (firmlinks) |
| `files/store.py` (files.py write_out, capture.py prune, record.py dirs) | `write_out(path, data, overwrite, own)`, `RunDirFiles(prefixes)` (`new_tmp_file`, prune by age and owner) | **F5** no symlink, `O_NOFOLLOW\|O_NONBLOCK`, `O_EXCL` unless overwrite; **F6** refuse non-regular, hard-linked, pre-existing executable (not new files: FAT); **F7** 0600; overwrite via temp + rename; a created file never stays behind on failure; **F8** quarantine xattr on darwin; **F9** prune never deletes another live server's recording |
| `analysis/{cleanup,prs,classifier}.py` (analysis.py) | categories, `pr_status` (gh argv, injectable runner), classifier from `core` rules | **AN1** grouped tabs kept; **AN2** sign-in matched by segment (not `/signing`) |
| `app.py`, `cli.py` (server.py, bm.py) | MCP list/call, pool `TOOL_WORKERS`+`TOOL_QUEUE`; CLI with aliases from `BROWSER_MANAGE_ALIASES` | **AP1** over capacity → BASE retryable refusal; **AP2** a cancelled call returns its slot |
Data helpers live once: `data:` URL parsing (`core/results.py:data_url_bytes`, partition not split), file names (`download.py`,
bidi + 255-byte rule, r5). Descriptions keep BASE text; numbers in them are f-strings of contract constants.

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
returns a `Failure`, or carries a `// swallow: <why>` comment (lint script
`scripts/lint/catches.mjs`; Python: ruff `BLE001`/`S110` plus `contextlib.suppress` only with named exceptions); (3) a result that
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
As built: `tabHandle` calls are serialized per handle name (two finds of one name can't both open a tab); the script
allowlist is read fresh from storage on every run (`store.key` option `fresh`), never from a cached copy, since the popup
writes it from another context.

### 3.4 Security
Run dir 0700 and owner-checked (both sides); socket 0600; registry and socket owner-checked by the client; files written 0600,
atomic, never through symlinks, never over executables, quarantined on macOS; the path policy (F1–F4) for every caller-given
path, read or write. In-page code only from page-src via `pageCall`/`js_call` (JSON-encoded arguments; no string-built JS
anywhere: the sheets snippets become page-src functions, D7). Script allowlist: popup-only writes; corrupt = allow nothing.
Native messaging caps (1 MiB to the extension, 64 MiB from it) refused before sending on both sides. `install.sh` validates the
extension id and escapes the host path. `gh` is called with an argv list. Contract test **SE1**: no native-reachable action writes
`scriptAllowlist`; **SE2**: no `Runtime.evaluate`/`executeScript` argument built from a template literal outside `pageCall`.
As built, SE2 has one exception: run_script's caller code is wrapped in an async function with a template literal, as BASE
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
native calls need `allowFocus === true`; popup calls are a human (as built, fail closed: dispatch treats any caller
whose `ctx.source` isn't `popup` as native). **FO1** a sweep over every action and sub-action from `native`
without `allowFocus` records zero `tabs.update({active})`/`windows.update({focused})` calls except refused ones. Visible mode
and focus emulation never change the user's focused tab (**FO2**).

### 3.7 Load-safety (the owner's browser has 100–180 tabs)
Never attach to unloaded/discarded tabs in bulk; one load at a time (LD1); `inPage` predicates keep reads of extension state
(capture status/stop, `url_contains`) from waking tabs (LD3); memory scans 4 at a time, detach after; capture size/tile caps
and viewport bounds before any CDP call; `MAX_COORD`/`MAX_WAIT_MS` before input; the server pool bounded and refusing past
capacity. Tests: Chrome only headless, throwaway profiles; heavy targets under `nice -n 15`, one at a time.

### 3.8 Style gates (fail CI)
Line length 120 (ruff E501 on; ESLint `max-len`; tool descriptions wrapped by implicit concatenation); function length ≤ 40
lines and complexity ≤ 10 (ESLint `max-lines-per-function`, `complexity`; ruff `C901`, `PLR0913` ≤ 6 args, `PLR0915`), page-src
sources included (BASE's 52–65-line in-page functions split into lib helpers); ESLint `no-magic-numbers` (ignore −1…2 and the
unit factors 1000/1024) in `src/` and a Python AST check for literals ≥ 100 in `tools/` outside constants; mypy
`--strict`; JS `// @ts-check` + `tsc --noEmit --checkJs` with JSDoc types (D5); generated files excluded from all metrics.
As built (`scripts/test.sh lint`): ESLint in `scripts/lint/eslint.config.mjs` (the gates on `src/{core,platform,services,
features}/`, `src/{registry,dispatch,worker}.js`, `popup/`, `page-src/`; `no-magic-numbers` and the `chrome.*` owners on
the `src/` part); tsc strict with pinned `typescript` and `@types/chrome` (`scripts/lint/{package.json,tsconfig.json}`) on
`src/` and `popup/`, where every file opts in with `// @ts-check` (`scripts/lint/tscheck.mjs` fails one that doesn't, so
the generated `src/gen/*.js` they import stay unchecked); page-src is linted and run in Chrome, not type-checked; ruff
(`ruff.toml`: E501 at 120, C901 10, PLR0913 6, PLR0915, BLE001, S110) and mypy `--strict` (`mypy.ini`) on
`browser_manage/`, `native-host/` and `scripts/`; `scripts/lint/py_numbers.py` for the literals. Tests, harnesses and
BASE's files until the swap are not measured by the size gates. §3.1's `scripts/lint/catches.mjs` is not built (see
`docs/rewrite-notes.md`, WS6): a catch's reason is a review item (§5.4), BLE001/S110 on the Python side.

---

## 4. Testing

### 4.1 Layers and harnesses
| Layer | Where | Harness | Runs in |
|---|---|---|---|
| unit | `extension/test/unit/*.test.mjs`, `mcp-server/tests/unit/` | none (pure modules); FakeClock | `js`, `py` |
| component (extension) | `extension/test/component/` | `test/harness/fake-chrome.mjs`: stateful tabs/windows/groups/storage/scripting/debugger, CDP answers scripted per method, page functions answered by `func.name` (seed: `quality/tmp-rw/b/diff/diff.mjs`), `hold/release` for interleavings, call log; `virtual-clock.mjs` (kept) | `js` |
| component (server) | `mcp-server/tests/component/` | `tests/fakes.py`: `FakeExtension` (per-action scripted replies; validates every payload against the contract schema with `additionalProperties: false`; records `(action, payload, wait_s)`), `FakeClock`, `tmp_run_dir` | `py` |
| integration | `mcp-server/tests/integration/` | host.py as a subprocess with a fake extension on its stdio + the real transport; `server.py` over stdio | `py`, `py39` (host) |
| real browser | `extension/test/chrome/` | headless Chrome; `chrome-bridge.mjs` runs worker modules with `chrome.debugger` bridged to the real CDP; fixture pages | `chrome` |
| smoke | `extension/test/smoke/extension.smoke.mjs` | Chrome for Testing + the unpacked extension (or `EXT_DIR` = the release zip) + real host.py + `transport.client` (r5) | `smoke` |
| live e2e | `scripts/e2e/` (`e2e.sh` + `site/`) | the owner's personal profile, background tab, manual | merger only |

As built (`scripts/test.sh`): BASE's suite (`extension/*.test.*`, `extension/*.smoke.mjs`, `mcp-server/tests/test_*.py`)
runs beside these layers until the swap deletes it. py39 runs `tests/unit/test_{host,shared}*.py` in-process under 3.9
and `tests/integration/test_host*.py` with the host under 3.9.

No test patches a module global; no test reads source text; no test sleeps or compares wall-clock time except integration and
Chrome tests, whose bounds are ceilings ≥ 3× the expected time and far from the failure mode (r5 pattern).

### 4.2 Golden (differential) acceptance — the proof the contract is unchanged
Recorded once on BASE by WS0, checked in, replayed by the new code: (a) **tool goldens** `mcp-server/tests/golden/tools/*.json`:
`{tool, args, replies: [{action, reply}], clock}` → `{content: [text | image-marker], is_error, calls: [(action, payload, wait_s)]}`
(`wait_s` = the effective IPC wait, after the load wait and the cap: BASE is recorded by patching `ipc.send_to_entry`);
sources: every row of BASE's Python tests, the odd-results set (`test_result_shapes` ODD × every tool), timeout/recovery paths on
FakeClock. (b) **extension goldens** `extension/test/golden/*.json`: `{action, payload, ctx, world}` → `{wire result (JSON with key
order), mutating chrome calls in order}`; sources: B's 83 `browser_action` scenarios (`quality/tmp-rw/b/diff/diff.mjs`) and the
cross-reviewer's 30 (listed in `xreview-rewrite.md`, "Behaviour checks"; their files are gone) × {debugger, none, foreign frame},
≥ 3 per action (happy, failure, odd input), every BASE dispatch guard. Comparison: byte-equal results and
texts; equal mutating call sequences (tabs.update/create/remove/reload, debugger attach/detach/Input.*, scripting); reads and
virtual elapsed time compared only where a scenario says `timing: exact`. A golden changes only with an owner-approved entry in
`tests/golden/CHANGES.md` (expected: none, except D11's skew hint and D12 if accepted).

### 4.3 Contract tests
**CT1** generated files are current (`gen/all --check`). **CT2** validator: BU1–BU6, every action has a budget and reply spec, every
sub-action has all traits and `honors`, `domLimits` lists every cdp-only field. **CT3** registry completeness both ways (JS import-time
check; Python: every action Python can send is in the contract — enforced by `ask`'s argument type `ActionName = Literal[...]`
generated). **CT4** payload keys: FakeExtension rejects unknown keys (server side); the JS component sweep runs every golden payload
through a `Proxy` that records key reads and asserts reads ⊆ declared keys (extension side). **CT5** README tables equal
`gen/docs.py` output; removal promises in descriptions/README name a version > manifest (both `scripts/gen/docs.py
--check`). **CT6** every invariant ID in this doc (bold where it is defined) appears in a test title, i.e. at the start of a
string literal, `'[ID] …'` / `"""[ID] …` (`scripts/lint/invariants.mjs`).

### 4.4 Real-browser parity sweep (kills class 2)
For each input sub-action and each field in `honors`, a fixture page exposes the effect (value, clicked element, scroll
position, key log). The sweep runs the action on three channels — cdp visible (`visible` mode), cdp hidden, dom (debugger
absent via the bridge) — and asserts the same effect, or the `domLimits` reason. (Visible mode streams frames but never
focuses the tab, so the sweep stays background-only.) Plus PS1–PS3 fixtures ("Save" vs "Save draft",
hidden + visible duplicates, `fetch().json()` on an HTML page that must run once).

### 4.5 How a test agent writes tests from this spec alone
1. Take one module row; for each invariant ID write one test titled `[ID] <behaviour>` at the layer the row's harness names.
2. Use only the APIs in that row, the harnesses in §4.1 and the contract (import constants from the generated modules; never
   restate a number). 3. Behaviour that agents see is covered by goldens — add a golden only for new paths, recorded on BASE when
   BASE has the path. 4. Run the module's mutants (§4.7) and confirm each dies. 5. Never: sleep, real sockets outside integration,
   module-global patches, source parsing, a test that passes with the code deleted (each new test is run once against a stub
   that returns nothing, and must fail).

### 4.6 Floors
Python branch coverage ≥ 90 (BASE 87, floor 82; `mcp-server/.coveragerc`); JS c8 lines ≥ 85 on `src/` minus `gen/`
(`COVERAGE=1 scripts/test.sh js`; BASE's modules keep their own report and floor until the swap); page-src measured in Chrome tests via
`Profiler.takePreciseCoverage` (report only, floor decided after the first measurement).

### 4.7 Mutation targets (curated list `scripts/mutants.json`; `scripts/mutate.py` applies each, runs the named target, expects a failure)
As built: each entry names its file, the exact text and its replacement, and the `scripts/test.sh` target with the test
files that must fail (`ONLY_TESTS`); several mutations of one row are entries `M3a`, `M3b`…. `scripts/mutate.py` copies
the tracked tree to a throwaway dir, runs each named target there once unmutated (a red baseline is reported, never
counted as a kill), then each mutant, and exits 1 on a survivor. CI runs it weekly (`mutants` job, not required) and the
release workflow's checks job runs it before anything is published (D10).
| ID | Mutation | ID | Mutation |
|---|---|---|---|
| M1 | allowlist `'.'+d` → `d` | M15 | script: storage failure after run → error |
| M2 | allowlist non-list → allow | M16 | transport resends an `unsafe` action / `clear=true` |
| M3 | cdp idle timer ignores pins; `IDLE_DETACH_MS` comparison `>`→`>=` | M17 | transport: transfer cap or idle extension removed |
| M4 | cdp detach keeps the dialog | M18 | host 1 MiB cap `>`→`>=`; frame limit ×4; registry drops another pid's entry |
| M5 | cdp adopts "already attached" without the probe | M19 | policy: hidden check, ~/Library casefold, inode walk, `XDG_RUNTIME_DIR` |
| M6 | dispatch skips the focus gate | M20 | store: exec check on a new file; non-atomic overwrite; `O_NOFOLLOW` dropped |
| M7 | dispatch loads for a predicate-false action | M21 | sheets retries aborted cells; `fullmatch`→`match` |
| M8 | text click: partial over exact; visible-first dropped | M22 | search_all_tabs drops a failed profile |
| M9 | DOM `type` ignores `clear` | M23 | open_tabs grouping failure `retryable: true` |
| M10 | `pageEval` retries any SyntaxError | M24 | cleanup: grouped tabs not kept; `/signing` matched |
| M11 | dialog-blocked before → `unknown` | M25 | read_network `out_path` pre-check skipped |
| M12 | `assemble` key order swapped | M26 | tiles `>`→`>=` at `MAX_TILES` |
| M13 | handle default match keeps `/`; repoint drops covering match | M27 | budget omits the load wait for inPage |
| M14 | one-shot stop ends a newer capture; `clear` keeps dropped | M28 | keys: `Control+A` adds Shift |
A mutant that survives blocks the workstream's merge; an equivalent mutant is removed from the list with a one-line reason.

### 4.8 Disposition of BASE's suite (the acceptance contract)
| BASE test | Kind | Fate |
|---|---|---|
| `test_protocol.py`, `extension.smoke.mjs`, `page.test.mjs`, `page_gen.test.mjs`, `e2e.sh` | black-box (stdio, real extension, page functions by name, generator API, live) | kept; paths updated (`gen/page.js`, `test/chrome/`); smoke gains `EXT_DIR` for the zip; page_gen gains the `server/` output |
| `capture.test.mjs` | worker modules on a CDP bridge | same assertions, driven through `dispatch` on the bridge (`test/chrome/capture.test.mjs`) |
| `keys.test.mjs`, `shared.test.mjs`, `features.fixture.json` | pure units | kept, imports → `core/keys.js`, `core/classifier.js`; shared.test's source regex → CT1/CT5 |
| `test_args.py`, `test_analysis.py`, `test_classifier.py`, `test_download.py`, `test_sheets.py`, `test_page_tools.py`, `test_p2_tools.py`, `test_result_shapes.py` | patch module transports | every assertion ported to `FakeExtension` + `run_tool`; outputs become tool goldens; `_landed`/`_first_cell` → unit tests of `tools/sheets` helpers |
| `test_host_ipc.py` | host subprocess + ipc internals | host half kept as integration; ipc half → `transport` component tests on FakeClock + one real-socket integration |
| `test_host_frames.py` | host internals | → unit tests of `ExtensionLink`/`ClientHub`/`RegistryFile`/`Log` under 3.9 |
| `test_extension_drift.py`, `test_contract.py`, `registry.test.mjs` (Python enum regex), `host_allowed.test.js` (source eval) | source parsing | deleted; replaced by CT1–CT6 and `core/allowlist` unit tests; registry/focus/unloaded-tab cases → dispatch component tests |
| `test_tools_layout.py` | layering | rewritten for §1.5 (`tests/unit/test_layers.py`) |
| `actions.test.mjs`, `cdp.test.mjs`, `debug.test.mjs`, `download.test.mjs`, `handles.test.mjs`, `observe.test.mjs`, `read.test.mjs`, `script.test.mjs`, `tabs.test.mjs`, `tracking.test.mjs`, `popup.test.mjs` | import internals with ad-hoc stubs | each assertion re-homed: pure parts → unit; the rest → component tests via `dispatch` + FakeChrome (cdp: `platform/cdp.js`'s API, whose surface is stable); every scenario also recorded as an extension golden |

---

## 5. Migration

### 5.1 Strategy: build beside, swap once (D3)
New code lands in new paths (`extension/src/{core,platform,services,features,gen}/`, `src/worker.js`, `src/dispatch.js`,
`src/registry.js`, `popup/`, `extension/test/`, `mcp-server/browser_manage/`, `native-host/bm_shared/`) while BASE's files keep
running and keep their tests green. page-src is shared: BASE's `gen-page.mjs` keeps writing `src/page.js` (it ignores
`page-src/server/`) and the new generator writes `src/gen/page.js`, both checked, until the swap deletes the old pair. Every merge into
the integration branch `rewrite/integration` is green because the live code didn't change; goldens prove the new stacks equal BASE
before anything points at them. The **swap** (WS7) is one small commit: manifest → `src/worker.js` and `popup/popup.html`,
`server.py`/`bm.py` → shims, host.py → the new host, delete BASE files and the replaced tests, README regenerated. Done in
4.0.0 (a few commits rather than one; `docs/rewrite-notes.md`, WS7).

### 5.2 Workstreams (code agent + separate test agent; disjoint files)
| WS | Code agent owns | Test agent owns | Needs |
|---|---|---|---|
| WS0 contract + harness | `contract/**`, `scripts/gen/{contract.mjs,all}`, generated contract files, `browser_manage/core/reply.py`, `extension/test/harness/**`, `mcp-server/tests/{fakes.py,golden/**}`, golden recorders (run on BASE) | generator tests, validator CT2, recorder self-test (BASE replays its own goldens) | — |
| WS1 extension L0–L2 | `src/core/**`, `src/platform/{cdp,scripting,tabs,store}.js`, `src/services/**` | `test/unit/{core,layers}*`, `test/component/{platform,services}*` | WS0 |
| WS2 extension features | `src/features/**`, `src/registry.js`, `src/dispatch.js`, `src/worker.js` | `test/component/{features,dispatch}*`, extension goldens replay | WS1, WS3, WS4 (codes against §2.1 APIs from day one; rebases) |
| WS3 page-src + popup | `page-src/**` (incl. `lib/text.js`, `server/sheets.js`), `scripts/gen/page.mjs`, `src/gen/page.js`, `gen/page_fns.py`, `popup/**` | `test/chrome/**` incl. parity sweep, `test/unit/popup*`, `page_gen` tests | WS0 |
| WS4 wire | `native-host/**`, `browser_manage/shared/{runtime,wire}.py`, `browser_manage/transport/**`, `src/platform/native.js` | `tests/{unit,integration}/` host + transport, py39, smoke with real host | WS0 |
| WS5 server | `browser_manage/{core,tools,files,analysis}/**`, `app.py`, `cli.py`, pyproject build section | `tests/{unit,component}/` tools/files/analysis, tool goldens replay, CT3–CT4 | WS3 (`page_fns.py`), WS4 (`ExtensionClient`); codes against `core/reply.py` from day one |
| WS6 process + docs | `.github/**`, `scripts/test.sh`, `scripts/lint/**`, `scripts/mutate.py`, `scripts/mutants.json`, `scripts/e2e/**`, `scripts/gen/docs.py`, README/CLAUDE.md/CONTRIBUTING/CHANGELOG, `docs/architecture.md` (this doc) | CT5, CT6, a CI dry run on the integration branch | all |
| WS7 swap | merger: manifest, shims, deletions | merger: `test.sh all`, mutants, smoke on the zip, live e2e (with and without `WITH_BACK`) | all |

### 5.3 Merge order and gates
Every workstream starts once WS0 has merged (all code against this doc's APIs); merges go WS0 → {WS1, WS3, WS4} → {WS2, WS5}
→ WS6 → WS7. Each workstream is one PR into `rewrite/integration`, squash-merged
(code and tests together: no red tip ever, unlike R1), body = what changed + golden/mutant evidence. Gate per merge:
`scripts/test.sh all` green in a clean worktree, goldens for the workstream's surface green, its mutants dead, cross-review
(§5.4) posted on the PR. The integration branch reaches `main` by rebase-merge (≈ 8 commits, each green: bisectable by
workstream).

### 5.4 Cross-review checklist (an independent agent per workstream; reads code + this doc, not the author's summary)
- [ ] Diff touches only the workstream's owned files (`git diff --stat`); no runtime dependency added; host imports stay 3.9.
- [ ] `gen/all --check` clean; layers test green; no cycles; `chrome.*` owners respected; failures only through `fail()` (DI2 sweep green).
- [ ] Every invariant ID of the workstream's rows has a `[ID]` test that fails when the code is stubbed out.
- [ ] Goldens: zero diffs, or each listed in `CHANGES.md` with the owner's approval.
- [ ] Mutants for the workstream all die; equivalents justified.
- [ ] Style gates (§3.8) green with no new suppression; every `catch`/`except` has a reason.
- [ ] Error texts: a literal extraction of BASE's strings for the replaced files is all present (script from tmp-rw/b/diff/literals.mjs).
- [ ] Timeouts: the call log shows BASE's budgets (TR3); no wall-clock assertion added.
- [ ] Security/privacy/focus/load checks of §3.4–3.7 that touch the workstream re-run; no URL literal outside the PV1 allowlist.
- [ ] CHANGELOG bullet; README/docs regenerated, not hand-edited.

### 5.5 Release plan
1. WS7 merged on `rewrite/integration`; merger runs `test.sh all`, `mutate.py`, smoke against the built zip, the live e2e.
2. PR `rewrite/integration` → `main` with the cross-review summaries and e2e log as a PR comment; all 14 CI jobs required,
   `enforce_admins` on (D9). 3. Release workflow changed to: tag push → checks (incl. smoke on the unzipped asset) → create the
   GitHub release as a draft with the zip → publish as the last step. 4. Version **4.0.0** (D1, the owner's decision): the tool contract is
   identical and the wire change is additive (an old extension still works with the new host and server; it only lacks
   `ext_version`); the major marks the rewrite, and the removals it used to promise (the `id` alias, the hidden tools) now
   say v5.0. 5. Rollback = reload BASE's tag (host and server are files on disk; the
   extension reload picks the matching host).

---

## 6. Decisions for the owner
All decided: the recommendation stands for every row but D1, where the owner chose 4.0.0.

| # | Decision | Recommendation (decision) |
|---|---|---|
| D1 | Version of the rewrite: next minor (3.6.0) vs 4.0.0 | Recommended 3.6.0 (identical tool contract, additive wire). **Decided: 4.0.0**, the external tool contract unchanged; the "removals in v4.0" promises (the `id` alias, the hidden tools) say v5.0 |
| D2 | Wire: (A) unchanged framing + `version`/`protocol` in identify, vs (B) a v2 envelope `{ok, result \| error}` with kinds and version negotiation | **A.** DI2 gives B's unambiguity inside the extension; B adds host translation code on the 3.9 critical path for no external gain |
| D3 | Build beside + one swap vs replacing modules in place | **Build beside.** Every intermediate tip stays green and the goldens compare old and new side by side; in-place repeats R1 |
| D4 | Python: package `browser_manage/`, sync handlers, `ToolContext` injection (tests stop patching module globals) | **Yes.** Fixes Extensibility 1, the transport idioms and the async-on-threads oddity in one move |
| D5 | JS types: `// @ts-check` + JSDoc + `tsc --checkJs` (dev-only: pinned `typescript`, `@types/chrome` in `scripts/lint/`) | **Yes.** Gives the JS side the type axis Python has with mypy, without a build step |
| D6 | Generated files checked in (contract JS/Py, host copies, page.js, page_fns.py, README tables) | **Yes** (as page.js today): the unpacked extension and `uv run` need no build |
| D7 | Sheets' JS snippets move to `page-src/server/sheets.js`, generated into Python and called with JSON-encoded args | **Yes.** Removes `%`/f-string-built JS; ESLint and Chrome tests then cover it. Same allowlist behaviour (still runScript) |
| D8 | `bm.py`: kept as a tested `cli.py` with aliases from `BROWSER_MANAGE_ALIASES`, or deleted | **Keep and test** one run per command on FakeExtension; no hard-coded profile ids |
| D9 | GitHub settings (owner-only): require all 14 jobs, `enforce_admins`, draft-then-publish releases, review summary comment before merge | **Yes**; it is most of the process score (P1–P3) |
| D10 | Mutation gate: curated list must all die, weekly CI + release | **Yes**; cheap (≈ 10 min, `nice`) and it is what found the text-click survivors |
| D11 | Skew hint: when the registry's `ext_version` ≠ the server's version, append "the extension runs X: reload it (browser_reload_extension)" to `Unknown action` errors only | **Yes**; the only new text, and only in a state that today gives a bare "Unknown action" |
| D12 | `reload` without a debugger: fall back to `chrome.tabs.reload` (today: `unsupported`) | **Not in the rewrite** (it changes a result); queue for 3.7 |
| D13 | Popup rewrite in scope (463 lines on module state, a classifier copy) | **Yes**, as part of WS3; smallest risk, removes the last drift pair |
| D14 | Coverage floors: Python 90 branch, JS 85 lines | **Yes**; page-src floor after one measured run |
