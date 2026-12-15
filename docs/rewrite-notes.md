# Rewrite notes (WS0: contract, generators, reply boundary, harnesses, goldens)

Decisions WS0 took where the full-rewrite spec (`docs/architecture.md` once WS6 copies it) left a choice open, the
exact names the other workstreams import, and the questions left for later workstreams. BASE = v3.5.0 (067e129).

## 1. Contract files (`contract/*.json`)

Each file is a plain object keyed by name (no wrapper, no comment keys): `actions.json` (31 actions, BASE's order),
`sub_actions.json` (12), `limits.json`, `rules.json`. `node scripts/gen/contract.mjs` validates them before writing.

**Type mini-language.** As the spec (`int num str bool obj any list<T> a|b ?`) plus `null`. In a **payload** a trailing
`?` means "may be absent or null": BASE sends `null` for unset optional keys (`ref`, `selector`, `pattern`, ...). In a
**reply** it means "may be absent" only, and a field BASE can send as null says `T|null?` (getTabs `groupInfo`/`handle`,
action `url`, setViewport `viewport`, tabHandle `group`, download `disposition`, setProfileName `name`): decoders drop a
null nobody declared, as BASE's `typed_fields` does. The screenshot, download and runScript reply fields are exactly
BASE's `shapes.Shot`, `Download` and `ScriptRun` (anything else passes through untyped). `int` is a JSON integer and `num`
any finite number; neither accepts a bool (FakeExtension's jsonschema also takes `5.0` as an integer).

**actions.json** entries have exactly `source, inPage, resend, focus, budget, worstCase, payload, reply`.
- `source`: `both` for what the popup sends at BASE (`getTabs`, `getTabsWithMemory`, `closeTabs`), `popup` for
  `setProfileName` (§2.1 PF says popup-only; BASE accepted it from native too: the golden "from native (BASE accepted
  it)" records that, and `tests/golden/CHANGES.md` lists it as a deliberate change; the refusal text is WS2's to write),
  `native` for the rest. Dispatch refuses a `popup` action from native (the spec's rule) and nothing else, so `native`
  and `both` behave the same: `native` only says the popup has no use for it.
- `inPage`: `{"anyKey": [...]}` is BASE's truthiness test (`!!(p.selector || p.ref || p.text)`: `ref: 0` and `text: ""`
  don't count). The server adds the load wait for every action whose `inPage` is not `false` (BASE's upper bound).
- `resend`: BASE's `readOnly: true` became `safe`, except `readConsole`: `{"safeUnless": "clear"}`.
- `focus`: only `openTabs` (`{"whenKey": "active"}`, truthy `active`). The refusal label (`open_tabs active=true`,
  `activate`) stays in code, as at BASE.
- `reply`: `{"is": "obj" | "list<obj>" | "str" | "any", "fields": {...}}`; for `list<obj>` the fields are an item's.
  Fields not listed pass through (decoders drop only listed fields of the wrong type, as BASE's `typed_fields`).

**Budget forms** (the spec's, made exact so every BASE call site is reproduced):
- `base` ∈ DEFAULT_S, ACTION_S, SHOT_S, CDP_S (limit names).
- `plusMs` terms: `"key"` (its value, 0 when not a number); `{"key", "limit": L}` (clamped into L's min..max, L's value
  when missing: the extension's clamp; `"nonPositive": "default"` also counts a value ≤ 0 as L's value, as script.js
  clamps `timeoutMs`); `{"key", "upTo": L}` (clamped into 0..L; when missing 0, BASE's `wait`, or the value of the limit
  `"default"` names); optional `"when": {k: v}` counts the term only while `payload[k] === v` (openTabs: `waitUntil == "load"`).
- `plusS` (number), `transferIf` (a payload key, or `true` = always: download), `perItem` `{"key", "s"}` (`s` a number or
  a limit), `maxS` (a limit capping the budget before the load wait: closeTabs' 120 s).
- Effective wait = `min(base + terms + plusS + transfer + perItem [≤ maxS] + extra_s + (LOAD_WAIT_S unless inPage is
  false), MAX_TIMEOUT_S)`. `tests/fakes.contract_wait_s` and the generator's `budgetS` implement it; WS4's
  `transport/budget.budget_s` must equal them (TR3).
- `worstCase`: `{"s": [limits], "plusMs": [terms], "plusS", "slackS", "note"}`, the extension's own bounded waits after
  the load. BU1 is checked on sample payloads (each term absent, 0, −1, at its range ends, huge): budget ≥ worst case +
  load + 2 s. Stated as BASE reasons about them, not lowered to pass:
  - screenshot: 2·CDP_S + OFFSCREEN_SHOT_S + 4 = 40 s, exactly SHOT_S (ipc.py's own reasoning). This is the one BU1
    exception: `"slackS": 0` with its note (the validator accepts a slackS under 2 s only with a note).
  - action: an absent `wait` counts the extension's SETTLE_MS (`"default": "SETTLE_MS"`), while the budget keeps BASE's 0.
  - runScript: `timeoutMs` ≤ 0 counts SCRIPT_TIMEOUT_MS in the budget too (`nonPositive`), as script.js waits; no BASE
    caller sends one (tools/script.py clamps to ≥ 1000), so every recorded wait is unchanged.
  - `getTabsWithMemory` has no real bound (a whole-browser scan); its worst case is one round of attaches (see §6).

**BASE call sites against the formula** (all 638 tool goldens' calls checked): every wait matches with `extra_s = 0`,
except `tools/sheets.py _act` (`action` with `timeout=2 * ACTION_TIMEOUT_S`): BASE 80 s, formula 65.2 s, so that
call site needs `extra_s = 14.8` (= ACTION_S − ACTION_TIMEOUT_MS/1000 − STEP_SETTLE_MS/1000, STEP_SETTLE_MS being
`tools/sheets.py`'s own 200 ms constant, not a contract limit) to keep BASE's wait, or a `CHANGES.md` entry. sheets' `_js` (no `timeoutMs`: the script default) and `_read`, and wait_for's slices, need none.

**sub_actions.json** entries have exactly `input, tabLevel, navigation, reported, focus, honors, domLimits`.
`honors.cdp` = fields honoured with the debugger, `honors.dom` = without it (DOM events, chrome.scripting, chrome.tabs):
a hidden tab's mouse action and a debugger-less browser both take the DOM path, so a field's `domLimits` reason covers
both. `honors.dom: null` = the sub-action needs the debugger (reload, paint, visible, dialog), and then `domLimits` is
exactly `{"*": reason}`. Otherwise `domLimits` names exactly the cdp-only fields, and `dom ⊆ cdp`.

**limits.json** entries: `{"value", "min"?, "max"?, "doc"}`; `value`/`min`/`max` may be expressions over other limits
(`"2 * CDP_S + OFFSCREEN_SHOT_S + 4"`, `"(MAX_FROM_EXTENSION_BYTES - FIELDS_ROOM_BYTES) * 3 / 4"`), resolved by the
generator; `doc` is one line (it becomes a comment). Server-only and JS-only tunables (pool size, poll intervals, list
caps) stay constants in their modules. No BASE tool reaches MAX_TIMEOUT_S (the longest wait is download's 148 s).

**rules.json**: `browserPage {pattern, except}`, `newTabUrls`, `hogPatterns` (object, in try order), `featureKeys`,
`coldStart {decisions, minPerOutcome}`, `disposeThreshold`, `highConfidenceDecisions`, `staleHours`, `handleName
{pattern}`, `profileName {drop, maxLength}`, `scriptAllowlistDefault`, `failureFields` (every field BASE sends beside
`error`, JS and Python side), `wireProtocol` (the `protocol` identify carries, D2; also generated as `WIRE_PROTOCOL`).

## 2. Generators

- `node scripts/gen/contract.mjs [--check]` writes `extension/src/gen/contract.js`,
  `mcp-server/browser_manage/shared/contract.py`, and a copy of every `mcp-server/browser_manage/shared/*.py` in
  `native-host/bm_shared/` (one GENERATED header line, then the original unchanged; WS4's `runtime.py`/`wire.py` are
  copied as soon as they exist). `--check`: 0 current, 1 naming each stale (or orphaned) file, 2 bad contract/usage.
  Exports for tests: `loadContract`, `validateContract` (problems as strings), `parseType`, `resolveLimits`,
  `evalExpression`, `budgetS`, `termMs`, `clampNumber`, `renderJs`, `renderPy`, `payloadSchema`, `pyLiteral`,
  `hostCopy`, `outputs`, `main`, and the path constants.
- `scripts/gen/all [--check]` runs every `scripts/gen/*.mjs` (node) then `*.py` (`uv run --project mcp-server --locked`),
  passing the flag; exit status is the worst one. WS3's `page.mjs` and WS6's `docs.py` join by existing.
- Generated outputs are excluded from coverage (`mcp-server/.coveragerc` omit); ESLint, ruff and mypy pass on them.

## 3. Names other workstreams import

- JS `extension/src/gen/contract.js`: `ACTIONS`, `ACTION_NAMES`, `SUB_ACTIONS`, `SUB_ACTION_NAMES`, `LIMITS`
  (`{NAME: {value, min?, max?}}`), `RULES`, `WIRE_PROTOCOL`, and one constant per limit (`CDP_MS`, `ACTION_TIMEOUT_MS`,
  `ACTION_TIMEOUT_MS_MIN`, `ACTION_TIMEOUT_MS_MAX`, ...). All deep-frozen.
- Python `browser_manage.shared.contract` (3.9-safe): `ActionName`, `SubActionName` (Literal), `ACTIONS`,
  `SUB_ACTIONS`, `LIMITS`, `RULES`, `WIRE_PROTOCOL`, `PAYLOAD_SCHEMAS` (JSON Schema per action, additionalProperties
  false), the same flat constants (`Final`), `<Action>Payload` / `<Action>Reply` TypedDicts (a reply's optional field
  takes None only when its type says `null`), `PAYLOAD_TYPES`, `REPLY_TYPES`.
  The host imports the same from `bm_shared.contract`.
- `browser_manage.core.reply`: `ExtensionPort` (Protocol: `call(action, payload, *, profile, extra_s=0) -> Reply`,
  `profiles() -> list[ProfileInfo]`), `Ok(value)`, `ExtFailure(message, fields)` (`.wire()`), `Reply = Ok | ExtFailure`,
  `ProfileInfo` (TypedDict of a registry entry, incl. `ext_version`/`protocol`; WS4's `transport/profiles.ProfileEntry`
  should be this type, not a second one), `from_wire(value) -> Reply` (a dict with `error` is a failure; its text
  formatted as BASE's `ext_error` did).
- `mcp-server/tests/fakes.py`: `FakeExtension(replies, profile_list, clock, wait_s)` (`.script(action, *replies,
  delay_s)`, `.call`, `.profiles`, `.calls`, `.call_log`, `.unused()`), `FakeClock(time, monotonic)` (`time`,
  `monotonic`, `sleep`, `advance`, `.sleeps`), `tmp_run_dir(set_env=True)`, `contract_wait_s(action, payload,
  extra_s)`, `check_payload`, `PayloadError`, `CLOCK_TIME`, `CLOCK_MONOTONIC`. FakeExtension serves replies per action
  in order, the last one repeating; an unscripted action raises `LookupError`; a scripted raw dict becomes
  `from_wire(...)`, an `Ok`/`ExtFailure` passes as is, a callable gets the payload; `unused()` counts every scripted
  reply never served (the last one too).
- `extension/test/harness/fake-chrome.mjs`: `createFakeChrome(world)` → `.install()`, `.chrome`, `.state`, `.log`,
  `.mutatingCalls()`, `.clearLog()`, `.hold(name)`, `.release(name, n)`, `.held(name)`, `.navigate`, `.openDialog`,
  `.removeTab`, `.addTab`, `.tab(id)`, `.cdpEvent`, `.events`, `.port`; plus `flush(n)`, `DEFAULT_PAGE`, `DEFAULT_CDP`,
  `EXPRESSIONS`, `READ_ONLY_PAGE`, `MUTATING_API`, `MUTATING_CDP`, `expressionName`, `expressionArgs`, `TINY_JPEG`.
  World keys: `debugger` (`present` | `none` | `foreign`), `windows`, `tabs`, `groups`, `storage {local, session}`,
  `attached`, `otherDebugger`, `page` (answers by page-function name; `name:sub` keys), `cdp` (answers by method),
  `errors` (by API name), `onInput`, `emitOn`, `loadMs`, `historyTo`, `historyError`, `scriptingError`, `fetch`.
  Answer forms: a value, `$seq`, `$error`, `$hang`, `$throw`, `$byTab`, `$merge`, `$remote`, `$unserializable`.
- `extension/test/harness/virtual-clock.mjs`: BASE's, moved (node globals imported for the lint config).
- `extension/test/harness/golden.mjs`: `loadGoldens(action)`, `runCase(case, {modulePath, exportName})` (in a fresh
  process), `runInChild(case, {modulePath, exportName, tmpFile})`, `compare(case, got)`, `normalizeIds`, `sortedJson`,
  `BASE_MAIN`, `GOLDEN_DIR`, `CLOCK_START`, `SETTLE_MS`; CLI `node golden.mjs --run case.json [--module path] [--export
  name]`. `extension/golden.test.mjs` (js target) replays every extension golden against `BASE_MAIN`, four children at
  a time; WS7 points it at the rewrite's dispatch.
- `mcp-server/tests/golden/golden.py`: `load_cases(tool)`, `dirs_map` (with `<~TMP>`), `home_form`, `needs_home_tmp`,
  `substitute` (raises on `<~TMP>` without a home form), `normalize`, `snapshot`, `materialize`, `content_json`,
  `image_marker`, `compact`/`expand`, `compare(expect, got)` (every number compares as a float).

## 4. Goldens

**Tool goldens** (`mcp-server/tests/golden/tools/<tool>.json`, format in `golden.py`'s header): 661 cases, 39 tool
names (36 tools plus unknown-tool cases). Recorded by `tests/golden/record_base.py`: (A) each BASE Python test file
(`test_args, test_analysis, test_classifier, test_download, test_sheets, test_page_tools, test_p2_tools,
test_result_shapes, test_bm`) runs under `harvest_base.py`, whose import hooks note every top-level tool call
(`_on_call_tool`, `dispatch`, or a bare `prepare()`) and the replies its fakes gave (calls through BASE's real socket
transport are transport tests and are left out: 1); (B) every call, plus 59 explicit pipeline/profile/transport/
recording/focus/budget cases, runs again through BASE's `server._on_call_tool` with those replies scripted under
`ipc.send_to_entry` (after BASE's own 1 MiB request check), `gh` faked at analysis's subprocess (its argv recorded
as `gh_calls`), on a FakeClock (`base_runner.py`). The tests' own random temp dir names are numbered, so a re-recording
changes nothing. A call without `profile` gets `profile: "work"` (BASE's tests
leave it out; the real transport needs it); the registry holds one entry per profile name used. Files a call reads are
snapshotted and recreated under `<TMP>`; checkout files become copies under `<TMP>/root`. `calls` are port-level
(`ExtensionPort.call`), `wait_s` as BASE's `send_extension_command` computed it; `wire` (transport cases only) is the
socket-level exchange, pings and resends included; `profiles_called` names each call's profile where a case asks
several. Images compare by sha256; written files by sha256. A replay runs with `TZ=UTC`, not as root (two upload cases
need an unreadable file), and skips `<~TMP>` cases unless its `<TMP>` is under HOME. `record_base.py --verify`
replays them on BASE: 661 of 661 identical.

**Extension goldens** (`extension/test/golden/<action>.json`, format in `golden.mjs`'s header): recorded by
`extension/test/harness/record-base.mjs` running BASE's `dispatch` (`extension/src/main.js`) on FakeChrome, one child
process per case. Sets: B's 83 browser_action scenarios and 23 rebuilt from the cross-reviewer's list, each in the three
debugger variants (`timing: exact`), plus ≥3 per action, a failure case for every action that has a failure path
(`ping`, `getTabTracking` and `reloadExtension` make no chrome call that can fail into dispatch), popup-source cases and
every dispatch guard (`dispatch.json`): 499 cases (249 + 69 + 181) in 32 files. `record-base.mjs --verify` and
`extension/golden.test.mjs` replay them on BASE: 499 of 499 identical. `--only <name part>` re-records just those cases.

What the extension goldens pin: results byte for byte (key order is part of the wire value); the mutating calls in
order (`MUTATING_API`, `MUTATING_CDP`, page functions outside `READ_ONLY_PAGE`), compared with sorted argument keys,
text-click marks and UUIDs normalized; the virtual elapsed time where `timing: exact` (all browser_action cases). Their
arguments are contract where an agent can see the effect (CDP input params, tabs.update props, the page function's
name and its own arguments); BASE's normalized `q` passed whole to `domAction` is pinned too, as BASE sent it. WS1/WS3
may add to `EXPRESSIONS` and `DEFAULT_PAGE` in fake-chrome.mjs when the rewrite's raw expressions or page functions
change shape (a WS0 file: say so in the PR).

## 5. Notes for the workstreams that replay them

- Key order is part of the wire result. BASE traps: `openTabs` with nothing opened answers `{...out, error}` (error
  last); dispatch appends `loaded` after every field of an object result, errors included; the gone-tab rewrite keeps
  `error` where the handler had it (`{...out, ...gone}`). A `toWire` that always puts `error` first changes these.
- `setProfileName` from native: BASE ran it; the contract now says popup-only (§2.1). Its golden shows BASE's answer,
  and `tests/golden/CHANGES.md` lists the change.
- D11's skew hint and D12 are the only other golden changes the spec expects (`tests/golden/CHANGES.md`).
- `extension/contract.test.mjs` sits at the extension root because `scripts/test.sh` globs `extension/*.test.mjs`
  (WS6 moves it with the test layout). The §3.8 function-length gates, once on, will flag `createFakeChrome` (one
  closure) and `renderPy`: WS6 decides whether test harnesses and generators are measured.

## 6. Open questions

1. `getTabsWithMemory`'s budget (DEFAULT_S, 10 s) bounds nothing on a 150-tab profile; BU1 passes only because its
   declared worst case is one round of attaches. A per-tab budget (`perItem`) would change BASE's wait: left as BASE.
2. The DOM path of `key` sends the whole spec as `key`/`code` (`Shift+Tab` is one odd key, no modifier); `domLimits`
   can only name whole fields, so `key` stays honoured on both channels. The parity sweep (WS3) decides. Settled in
   round 5/6: page-src's `domKey` parses the chord as core/keys.js does (tests/golden/CHANGES.md's DOM-key row).
3. sheets' `_act` budget: keep BASE's 80 s with `extra_s = 14.8`, or adopt the formula's 65.2 s with an owner-approved
   `CHANGES.md` entry (WS5).
4. The extension goldens' `calls` compare only mutating calls (`fake-chrome.mjs` `MUTATING_API`, `MUTATING_CDP`, and
   page functions outside `READ_ONLY_PAGE`); reads, and their channel, are free to change.
5. Decided: waits compare numerically; reply `?` = may be absent (`T|null` where BASE sends null); BU1 states true
   worst cases, screenshot being the one documented 0 s-slack exception.

# WS1: extension L0–L2 (`src/core/**`, `src/platform/{cdp,scripting,tabs,store}.js`, `src/services/**`)

Every file starts with `// @ts-check` and passes `tsc --noEmit` (strict) with JSDoc types, ESLint with the §3.8 gates
(`max-len` 120, `max-lines-per-function` 40, `complexity` 10, `no-magic-numbers` ignoring −1…2 and 1000/1024) and
`no-restricted-properties` for each `chrome.*` namespace outside its owner. **Evidence:** all extension goldens (499
since the rebase onto `rewrite/integration`; 488 at first) are identical when BASE's features and dispatch run on these layers (BASE's `util/cdp/keys/shared/observe/visible/viewport/
dialog/target/report.js`, `waitFor`, `afterNavigation`/`followNavigation`, `ensureLoaded` and `guardedInput` replaced by
re-exports of the WS1 modules, in a scratch copy); BASE's `keys.test.mjs` and the behavioural asserts of
`shared.test.mjs` pass against `core/keys.js` and `core/classifier.js` (its source-regex block, one-line
`NEW_TAB_URLS`/`FEATURE_KEYS` literals, can't hold for values from the contract; the spec retires it for CT1/CT5).
The goldens don't reach `store.js`, `focusTab`, `runInPage` or `keys()` group writes (BASE's features call
`chrome.*` directly there): those rest on the component tests until WS2's own golden replay.

**`scripts/test.sh` (WS6's file):** the js and chrome targets also glob `extension/test/{unit,component,chrome}/
*.test.mjs` so WS1's tests run. A stopgap: WS6 owns the target layout and replaces it.

## 7. APIs (what WS2 imports)

- `core/errors.js`: `fail(message, fields?)` → Failure (frozen; its own keys are its wire keys: `error` first, then
  fields; an `error` field or a name not in `rules.failureFields` throws in tests, and in the extension is dropped with
  a `console.warn` naming it, the real error kept: E4); `setStrictFailures(on)` (strict is on under node, so every test
  and golden replay throws on a slip; a test of the extension's path turns it off); `messageOf(e)` (a thrown value's
  text: its message, else `String(e)`); `toFailure(wire)` (a wire failure with
  `error` anywhere in its key order: openTabs' `{opened, tabIds, tabs, failed, error}`); `withFields(f, fields)`;
  `isFailure`; `toWire(x)` (a Failure as a plain object with the gone rewrite applied in place, `gone: true` appended;
  anything else unchanged); `classify(err, action)` → Failure, never throws; `goneFields(message)`; `noDebugger(what,
  extra?)`, `debuggerRefusal(what, err)` (BASE texts, `unsupported` only for missing); `isDebuggerUnavailable`,
  `unavailableReason`; classes `TimeoutError` (+ `isTimeout`), `DebuggerUnavailableError(reason, message)` (`reason`:
  `'missing' | 'foreign-frame'`), `PageScriptError`; `NOT_SCRIPTABLE`, `isNotScriptable(e)`.
- `core/async.js`: `sleep`, `withTimeout(p, ms, label)`, `serialByKey()`, `serialQueue()`, `mapLimit(items, n, fn)`.
- `core/numbers.js`: `clampNumber(v, min, max, dflt)`, `clampTo(v, LIMITS.X)` (the limit's range and default).
- `core/urls.js`: `isBrowserPage`, `domainOf`, `currentUrl(tab)` (url ‖ pendingUrl ‖ ''), `targetUrl(tab)` (pendingUrl ‖
  url, as Chrome gave it). The only reader of `.pendingUrl`.
- `core/keys.js`: BASE's `keys.js` exports (`KEY_CODES`, `MODIFIER_BITS`, `IS_MAC`, `charKey`, `charEvent`,
  `selectAllEvent`, `keyEvent`).
- `core/classifier.js`: BASE's `shared.js` exports (hog list, `NEW_TAB_URLS`, `duplicateKey`, `FEATURE_KEYS`,
  `activationGaps`, `tabFeatures`, `centroid`, `distance`, `COLD_START_DECISIONS`, `MIN_PER_OUTCOME`,
  `DISPOSE_THRESHOLD`, `SCRIPT_ALLOWLIST_DEFAULT`), from `rules.json`, plus `coldStart(decisions)` and
  `disposeProbability(features, closedCentroid, keptCentroid)` (the popup's rule, one place).
- `core/allowlist.js`: `hostAllowed(host, list)`, `SCRIPT_ALLOWLIST_DEFAULT`.
- `core/diff.js`: `diffState(before, after, extras)`, `minus`, `targetChange`.
- `core/traits.js` (not in §2.1; pure helpers so dispatch and the action pipeline read traits in one place):
  `inPageCall(action, payload)` (the contract's `inPage` forms, numeric `tabId` required), `isTabLevel(subAction)`,
  `wantsFocus(action, payload)` (`focus.whenKey`, or the sub-action's `focus`), `focusBlocked(payload, ctx, what)` →
  Failure | null (BASE text; the labels `activate`, `open_tabs active=true` stay with the caller).
- `platform/cdp.js`: `withDebugger(tabId, fn(cmd), {keep, allowDialog})`, `pin/unpin(tabId, owner)`,
  `getDialog/clearDialog`, `onDebuggerEvent(fn)` / `onDetach(fn)` (both return the unsubscribe),
  `sendDebuggerCommand`, `evalValue(cmd, expr, extra)` (a page exception → `PageScriptError('page script failed: …')`),
  `pageCall(fn, ...args)`, `HAS_DEBUGGER`, `onLeftoverCleanup(expr)`, `SCREENCAST_TINY`, `ackFrame`. `cmd(method,
  params, ms = CDP_MS, label = method)`. Reconcile (C9) starts at import, as BASE's did.
- `platform/scripting.js`: `runInPage(tabId, fn, args, {ms, world})` (S1: no answer, i.e. undefined/null, rejects with
  `PageScriptError(NOT_SCRIPTABLE)`), `runInPageMaybe(...)` (BASE's `inPage`: the answer as it came, for functions
  whose "nothing" is an answer: `markByText`, `unmarkText`, `waitProbe`, `domSize`, `historyGo`, `pageEval` fallback),
  `runInFrames(tabId, fn, args, {ms})`. Default world `MAIN`, default `ms` `CDP_MS`, timeouts are `TimeoutError`
  (`executeScript timed out after Nms`).
- `platform/tabs.js`: `getTab` (null when gone), `requireTab` (Chrome's "No tab with id" rejection), `tabUrl`,
  `queryTabs`, `editTabs(fn, tries)`, `isPainting(tab)`, `waitForComplete(tabId, ms)`, `focusTab(tabId, {window =
  true})` (the only setter of `active`/`focused`; openTabs passes `window: false`), `createTab({url, windowId})`
  (background), `navigateTab`, `setAutoDiscardable`, `reloadTab`, `removeTabs`, `goHistory(tabId, ±1)`,
  `captureVisibleTab`, `getWindow`, `getWindows`, `groupTabs({tabIds, groupId?, createProperties?})`, `updateGroup`,
  `queryGroups`, `getGroup` (null when gone), `onTabEvent('created'|'updated'|'removed'|'replaced'|'activated', fn)` →
  unsubscribe. Calls BASE wrapped in `editTabs` (create, remove, group, tabGroups.update) are wrapped here.
- `platform/store.js`: `key(name, {area = 'local', fallback, validate})` → `{get, update(fn), set}`; `keys(names,
  {area, fallback: {name: v}, validate: {name: fn}})` → the same over several keys written in **one** storage write in
  `names` order (the goldens record `["decisionLog","domainStats"]` and `["tabTracking","activeTabId","trackingBoot"]`
  as single writes); `bootId()`.
- `services/loader.js`: `ensureLoaded(tabId)` → note | null; `ensureLoadedFor(action, payload)` (only when
  `inPageCall` holds: LD3).
- `services/observe.js`: `snapshot(tabId, tab, target)`, `watchTab(tabId, {report, target})` → `{seen, stop,
  changes({loading})}`, `observeAround(tabId, opts, run)`.
- `services/paint.js`: `pumpFrames(cmd, n)`, `pumpOnce`, `needsFrames`, `paintWhile(tabId, fn, {strict})`,
  `paintFor(tabId, p)` (action=paint), `settle(tabId, {budgetMs, paint})`, `waitLoaded(tabId, {timeoutMs, paint})`.
- `services/visible.js`: `setVisible(tabId, p)`, `isVisibleMode`, `visibleFrames`. `services/viewport.js`:
  `setViewport(tabId, p)` (the whole setViewport action, validation included), `getViewportOverride`.
- `services/dialog.js`: `answerDialog`, `handleDialog` (action=dialog), `raceDialog`, `dialogQuote`, `guardedInput(cmd,
  hidden, stop)` (moved from input.js: DG2 is this row's), `HIDDEN_INPUT_TIMEOUT_MS`.
- `services/targets.js`: `refSelector`, `badRef(p)` (`bad ref: <ref>` | null), `targetSelector`, `notFound`,
  `resolveTextTarget(tabId, q)` → `{q, release}` | Failure, `withTextTarget(tabId, q, fn)` (release in `finally`).
- `services/wait.js`: `waitFor(tabId, p)` (the whole waitFor action, validation included).
- `services/navigation.js`: `afterNavigation`, `followNavigation`, `actionTimeout(p)`, `stillLoading(ms)`.
- `services/report.js`: `reportAround(tabId, q, act, {nav, timeoutMs, target, actionKeys, pause})`, `expectation`,
  `expectError`, `expectFailure`, `assemble`, `NOTHING_CHANGED_WARNING`.

**For WS2:** every service failure is a `Failure` (test with `isFailure`, not `.error`), and `reportAround` treats only
a `Failure` from `act()` as an error: a plain `{error}` would be assembled as a success (DI2 then flags it). Spreading a
Failure (`{...f, x}`) gives a plain object: use `withFields`/`toFailure`. A storage `update(fn)` gets a copy: change it in
place (return nothing) or return the new value; fn must not use a handle on the same key (it would wait for itself).
What `set`/`update` write is copied when they're called, and the cache keeps that copy: changing an object after
passing it in, or the one `update` resolves, changes neither the cache nor storage.
`scriptAllowlist` must be read without `validate` (`key('scriptAllowlist', {fallback: SCRIPT_ALLOWLIST_DEFAULT})`), so
a corrupt value reaches `hostAllowed` and allows nothing (AL2); a missing one reads as the default.

## 8. WS1 decisions

1. **Page functions** are imported from BASE's generated `src/page.js` (`services/observe.js`, `paint.js`,
   `targets.js`, `wait.js`), the same names WS3's `src/gen/page.js` will export: WS1 loads and its tests run before WS3
   merges. Once `gen/page.js` exists, those four imports become `'../gen/page.js'` (one line each), before WS7 deletes
   `src/page.js`.
2. **C3:** an "already attached" tab is adopted only when the probe command resolves (the spec's rule). BASE also
   adopted it when the probe failed with anything but "not attached" (a probe timeout); reconcile (C9) detaches our
   leftovers first, so this only matters for a tab another debugger holds.
3. **Foreign frame** refusals become `DebuggerUnavailableError('foreign-frame', <Chrome's text>)` at attach;
   `isDebuggerUnavailable`/`classify` still recognise Chrome's raw text from anywhere else.
4. **S1** counts `undefined` and `null` as "no answer" (a JSON world can only script `null`; BASE's callers treated both
   alike). Callers where nothing is an answer use `runInPageMaybe`, so their BASE texts stay (`no element with text`,
   `the page could not be scripted`, wait_for's unchecked reason).
5. **Visible mode's spoof** is a function (`spoof`) run through `pageCall` instead of a template-literal string: same
   page behaviour, same expression name and arguments (goldens unchanged), and SE2 has no exception. WS3 may move
   `spoof`/`unspoof` into page-src.
6. **store.js** caches each key once read and drops the cache on every `storage.onChanged` for it (the popup writes the
   allowlist and the profile name from another context); a read or write runs in the key's queue, a group's in all its
   keys' queues. `bootId()` is read once per worker (storage.session outlives a worker restart, not a browser restart).
7. **focusTab** wraps its `tabs.update` in `editTabs` for both callers (BASE's activate didn't retry a drag error; only
   that path differs).
8. **keys.js** looks names up as own properties only (BASE accepted `toString`/`constructor` through the prototype and
   sent a broken key event); `centroid` reads features with `Number()` (BASE's `+=` could concatenate a string).
9. **Tooling** (for WS6 to wire into `scripts/lint`): typescript 6.0.3 and @types/chrome 0.3.10 (dev-only), tsconfig
   `strict`, `allowJs`, `checkJs: false` with `// @ts-check` per file, `lib: ["ES2023", "DOM"]`, `types: ["chrome"]`,
   `moduleResolution: "bundler"`; with `--checkJs` tsc also checks every imported file, so the generated `gen/contract.js`
   (`deepFreeze`'s untyped parameter) and BASE's `page.js` would need `// @ts-nocheck` or types first.
## 7. WS3: page-src, the page generator, the popup

**page-src** (shared with BASE until the swap: `scripts/gen-page.mjs` still writes `extension/src/page.js` from it and
ignores `page-src/server/`; the two outputs' bodies are byte-identical). Every page-src function now passes the §3.8
gates (≤ 40 lines, complexity ≤ 10, 120 columns); BASE's long functions became lib helpers, one file per caller area:
`lib/dom.js` (selectors, shadow-root walks, `clean`, `isRendered`, `idsText`, `clickTarget`), `lib/geometry.js`
(cropBox), `lib/input.js` (domAction: `domTarget`, `domScroll`, `missedClick`, `domClick`, `domType`, `domKey`;
selectorCenter's `deepPoint`/`topName`), `lib/pagetext.js` (pageText), `lib/snapshot.js` (read_page/find),
`lib/state.js` (pageState), `lib/text.js` (the matcher). Entry names, arguments and answers are BASE's (the BASE
Chrome suite `page.test.mjs` passes on them; goldens answer page functions by name).
- Lib order matters (a helper may use only helpers of earlier files, by file name), so find's text fallback
  (`textFallback`, which needs the matcher) lives in `lib/text.js`, and `findResult(nodes, q, tokens, line, fallback)`
  takes it as a function (`snapshotPage` passes `() => textFallback(q, tokens)`).
- **One matcher**: `textMatch(hay, needle, smartCase = false)` → `'exact' | 'partial' | null`, both sides through
  `normText` (whitespace runs collapsed, case ignored). The third argument keeps BASE's split: `wait_for`/`expect_text`
  (`waitProbe`) pass `true` (a capital in the needle makes case count: BASE's smart case), click `text=` and find's
  fallback don't (case always ignored, as BASE). The spec writes `textMatch(hay, needle)`; the extra optional argument
  is the only way to keep both BASE behaviours in one function.
- PS1 click `text=`: `textClickTarget(want)` → exact matches over partial ones, then the first shown target (not inside
  `[hidden]`/`aria-hidden`, `checkVisibility`) over hidden ones, as BASE. PS2 DOM `type` with `clear` selects first
  (`domType`). PS3 `pageEval` unchanged (synchronous parse, never re-run after a rejection).

**`scripts/gen/page.mjs`** (node:* only, deterministic; joins `scripts/gen/all` by existing). Same grammar and error
texts as `gen-page.mjs`; `page-src/server/*.js` files are entries that import with `'../lib/<x>.js'`, and a function
name must be unique across entries and server files. Exports: `ROOT`, `SRC_DIR`, `JS_OUT`
(`extension/src/gen/page.js`), `PY_OUT` (`mcp-server/browser_manage/gen/page_fns.py`), `JS_HEADER` (3 lines, as BASE's),
`PY_HEADER`, `HELPERS_BEGIN`, `HELPERS_END`, `parseFile(source, kind)`, `readSources(dir)` → `{ lib, entries, server }`,
`build(sources)` → `{ js, py, functions, serverFunctions, copies, serverCopies }`, `generate(sources)` (page.js text,
BASE's API), `generatePy(sources)`, `outputs(root)`, `main(args, root)`. CLI: no flag writes the stale outputs
(`wrote <path> (<n> functions, <m> helper copies)`), `--check` exits 1 naming each stale one
(`<path> is stale: run node scripts/gen/page.mjs`), a source error or bad usage exits 2.

**`browser_manage/gen/page_fns.py`** (generated, Python 3.9-safe, stdlib, mypy --strict and ruff clean; `gen/__init__.py`
is hand-written): `PageFnName` (Literal of the server functions), `SOURCES: dict[str, str]` (each function's source
as `String(fn)` gives it, lib helpers copied in), `js_call(name, *args) -> str` = `(<source>)(<args>)`, each argument
`json.dumps(a, separators=(",", ":"), allow_nan=False)` (ASCII-escaped), the form the extension's `pageCall` uses.
runScript evaluates it as an expression (its value is the answer on both the CDP and the page-eval path). An
argument holding a dict with a `"__proto__"` key (at any depth) raises `ValueError`: in a JS object literal that key
sets the prototype instead of making a key (no server function takes an object today).
Server functions (`page-src/server/sheets.js`, D7), BASE's snippets one for one: `sheetsFilterOn()` (the filter check),
`sheetsNameBox()` (the name box value), `sheetsDialog(accept)` (DIALOG_JS, `accept` a bool), `sheetsPaste(value)`
(PASTE_JS), `async sheetsReadCells(sheetId, gid, refs)` (the gviz read-back; `gid` null = none, URL built as BASE).
WS5 calls e.g. `ask(ctx, "runScript", {"tabId": t, "code": js_call("sheetsDialog", accept)}, ...)`.

**Popup** (`extension/popup/`, not wired until WS7's manifest swap; `preview.html/js` stay live): `popup.html` (BASE's
markup, `main.js` as its module), `api.js` (the popup's only chrome.* use: `call(action, payload)` sends BASE's
`{action, ...payload}` message and throws `ReplyError` (`.reply` = the whole failure reply) on a reply with `error`;
`profileInfo()`, `trackingData()`, `allowlist()`, `updateAllowlist(fn)`, `activateTab(tabId, windowId)`,
`faviconBase()`), `state.js` (`createState()` → the one state object; `findStale(tabs, tracking, now, hours)`,
`computeDisposable(tabs, tracking, log, now)`, `findDuplicates`, `temperature`, `hogTabs`, `viewTabs`, `viewCounts`,
`groupCount`, `setTracking`, `dropTabs`, `allowlistDomain`), `views.js` (`html` escaping tag, `SafeHtml`, `escapeHtml`,
`hostOf`, `listMessage`, `loadingMessage`, `faviconSrc`, `tabRow`, `tabList`, `countLabel`, `allowlistRows`), `main.js`
(DOM wiring; same texts, toasts and flows as BASE). BASE's popup.test assertions pass on it (run in a scratch copy).
- It imports `src/core/classifier.js` and `src/core/allowlist.js` (WS1: `coldStart`, `centroid`, `distance`-based
  `disposeProbability(features, closedC, keptC)`, `tabFeatures`, `hogReason`, `NEW_TAB_URLS`, `duplicateKey`,
  `DISPOSE_THRESHOLD`, `SCRIPT_ALLOWLIST_DEFAULT`) and `src/gen/contract.js` (`RULES.staleHours`). Those core files are
  WS1's: popup/ loads once WS1 is merged (nothing loads it before WS7).
- PU2: favicons stay BASE's (r5) browser-cache `_favicon/?pageUrl=…` URLs, not `tab.favIconUrl` as the spec's PU2 text
  says: a favIconUrl is fetched from the site with its cookies (§3.5), the `_favicon` page requests nothing.
- PU4: the spec says both "imports only core/" and "`store.key('scriptAllowlist')`" (platform/, L1). The popup keeps to
  core/: `api.updateAllowlist(fn)` is the one writer (a read-modify-write queue within the popup), with chrome.storage
  directly, as BASE's popup. A stored allowlist that isn't a list reads as empty (what the worker's `hostAllowed`
  enforces); BASE's popup threw on it.
- Lint/type: the repo ESLint config has no block for `extension/popup/`, so the files declare their globals with
  `/* global ... */` comments (WS6: add a block, drop them). popup/*.js carry `// @ts-check` and pass `tsc --strict`
  (with a `declare const chrome: any` stub until `@types/chrome` is pinned). page-src is not `@ts-check`ed: typing its
  DOM code needs casts on most lines (WS6 decides).

**Open questions (WS3)**
1. browser_sheets_write's tool goldens record BASE's `runScript` `code` strings; with D7 every sheets `code` becomes a
   `js_call(...)` expression, so those `calls` differ by construction. WS5: an owner-approved `CHANGES.md` entry, or
   a comparison that maps each BASE snippet to its function and arguments.
2. Settled by the parity sweep: the DOM channel's `key` now parses chords as core/keys.js does (`lib/input.js`
   `keyChord`: `Shift+Tab` is `key: "Tab"` with `shiftKey`), so `key` stays honoured on both channels with no
   `domLimits` entry (§6.2 above). Synthetic events move no focus, as BASE's plain Tab on that channel didn't
   (`CHANGES.md` row, owner sign-off pending).

**For WS6 CHANGELOG** (the "Unreleased" section; text ready to paste):
- With no debugger (another extension's frame refuses it, or the browser has none), `browser_action key` sends key
  chords as the debugger path does: `Shift+Tab` reaches the page as Tab with Shift held (it was one odd key named
  "Shift+Tab" with no modifier), `Control+a` as `a` with Ctrl, short names (`Esc`, `Return`) as the keys they name,
  and an unmodified Enter still submits the form. As before on that path, the events are synthetic: Tab and Shift+Tab
  move no focus.

## WS4: the wire (native host, transport, native.js)

BASE's `native-host/host.py` and `mcp-server/ipc.py` stay in place and in use until WS7. Everything below is beside them.

**Layout and names (what WS5, WS2, WS7 and the tests import).**
- `browser_manage/shared/runtime.py` (3.9-safe, copied to `native-host/bm_shared/`): `runtime_dir`, `private_dir`,
  `registry_path`, `log_path`, `profile_name` (the contract's `rules.profileName`), `safe_profile`, `entry_key`,
  `socket_name`, `socket_path(run_dir, name, fallback_root)` (pure: `/tmp/tab-manager-<uid>/` once the path is ≥ 104
  bytes), `decode_entry` (`ENTRY_TYPES`, now with `ext_version: str`, `protocol: int`), the file-name constants.
- `browser_manage/shared/wire.py` (same): `PROTOCOL` (= the contract's `WIRE_PROTOCOL`), `dumps`/`loads` (BASE's `json.dumps` bytes: the caps count
  them), `encode_frame`, `FrameReader(limit)` (`feed`, `next` → body | None, `FrameTooLong`), `encode_line`,
  `request_line`, `reply_line`, `LineReader(limit)` (`feed` → lines, newline searched in the new chunk only, `LineTooLong`).
  Shared modules import each other relatively (`from .contract import ...`), so the host copies work as `bm_shared.*`.
- `native-host/bm_host/` (3.9-safe, one class per module): `log.Log(path, max_bytes, stamp)` (`line`, `message(verb,
  action, id, size)`, `tighten`), `link.ExtensionLink(infd, out, log, limit_in, limit_out)` (`read`, `feed`, `messages()`,
  `send` → bool), `clients.ClientHub(sel, log, on_request, on_drop, pause)` (`accept`, `readable`, `writable`, `reply`,
  `drop`; `.limit`), `pending.Pending(ttl_s, now, pid)` (`add` → `s<pid>-<n>`, `pop`, `drop_client`, `expire`),
  `registry.RegistryFile(path)` (`edit`, `read`, `entries`, `put`, `remove_own(key, pid)`), `listener.Listener()`
  (`open(path)`, `close`), `host.Host(run_dir, link, log, sel, now)` (`handle`, `identify`, `forward`, `heartbeat`,
  `step(timeout)`, `run`, `cleanup`; `.fallback_root`) and `host.main()`. The entry is `native-host/host_next.py`
  (shebang, executable, imports `bm_host.host.main`); **WS7's swap is `git mv native-host/host_next.py
  native-host/host.py`** (replacing BASE's), plus the smoke test's host path.
- `browser_manage/transport/`: `budget.budget_s(action, payload, extra_s=0)` (also `term_ms`, `own_s`; every budget
  term form, `nonPositive` and `upTo`'s `default` included); `sock.request(path,
  line, budget, clock, connect=unix_connect, transfer=None)` → reply line bytes, raising `TimeoutError`, `HostClosed` or
  another `OSError`, plus `Clock` and `Conn` Protocols, `Connect`, `TIMEOUT_ERROR`; `profiles`: `ProfileEntry` (=
  `core.reply.ProfileInfo`), `read_registry(path)`, `host_running`, `active_profiles(entries, clock, alive, running)`,
  `key`, `label`, `named_by`, `match(profile, active)`, `resolve(profile, entries, clock, alive, running)` → entry or BASE's
  error text; `client.ExtensionClient(clock, run_dir=None, connect=unix_connect, server_version=None)` with `call` and
  `profiles` (the `ExtensionPort`), plus `send` (BASE's raw answer: value or `{error, ...}`), `send_to(entry, action,
  payload, wait, transfer)` (one socket round trip, `TIMED_OUT` sentinel), `alive`, `after_timeout`, `skew_hint`; module
  helpers `safe_to_resend`, `host_down`, `host_gone`, `decode_reply`.
- `extension/src/platform/native.js`: `startNative(onCall, identify)`, `postRename(name)`, `sizedReply(id, result,
  max)`, `PROTOCOL`. `onCall(action, payload, {source: 'native'})` is dispatch's signature, so worker.js wires
  `startNative(dispatch, identity)`; `identify()` → `{browser, profile, name}` is features/profile.js's (PF1; it owns the
  storage reads), and native.js adds `version` (manifest) and `protocol`. The keepalive alarm calls `startNative` again:
  a no-op while a port is open (N1), a reconnect otherwise. `setProfileName` calls `postRename`.

**Decisions where the spec left a choice (BASE kept unless said).**
1. `startNative` takes `identify` as a second argument: chrome.storage is store.js's and identity is profile.js's, so
   native.js can't build `identify` itself.
2. `Clock`: `core/clock.py` is WS5's and doesn't exist yet, so `transport/sock.py` declares the same structural
   Protocol (`monotonic`, `time`, `sleep`); `core.clock.SYSTEM`, a FakeClock, or the `time` module all satisfy it.
   transport never touches `time.*` itself. WS5 may switch the import to `core.clock.Clock`.
3. The registry's owner check (TR1) is in `profiles.read_registry`; the socket's (TR7) is an `os.stat` in
   `ExtensionClient.send_to`, before connecting, so it applies whatever `connect` is: a test with a fake `connect` must
   create a file at the entry's `sock` path. Order as BASE: resolve, sock stat, 1 MiB check (TR6), connect.
4. D11 lives in the client (the only place that has both the registry entry and the reply): `skew_hint` appends
   `; the extension runs X: reload it (browser_reload_extension)` to an `Unknown action...` failure when
   `server_version` is set and the entry's `ext_version` differs (an entry without `ext_version`, i.e. a BASE extension,
   gets no hint). It is off by default, so the goldens replay unchanged; WS5's app.py turns it on by passing the
   server's version, and records the `CHANGES.md` entry.
5. An action the contract doesn't name (only tests send one) gets BASE's default wait (`DEFAULT_S`, no load wait) and
   is never resent, as BASE treated an action outside its lists.
6. `profile_name` applies the contract's rule (`[^a-z0-9_-]` dropped, 24 chars) instead of BASE host's `isalnum()`:
   equal for every ASCII name (the popup only ever sends ASCII); a non-ASCII letter is now dropped like the popup does.
   Socket file names keep BASE's `safe_profile` (`isalnum()` else `-`, 32 chars).
7. An undecodable frame is logged and skipped; BASE handed `{}` on, which also logged "Dropped reply for unknown id
   None". A logged action or id is cut to 80 characters (H12: a client can send any string as an action).
8. A registry `sock` that `os.stat`/`connect` reject with `ValueError` (a NUL byte) is a `native host socket error`
   failure instead of an exception (TR4); BASE raised.
9. Pending's TTL and the heartbeat use wall time (`time.time`), as BASE, so a Mac's sleep counts: the first heartbeat
   after wake comes at once.
10. The registry entry gains `ext_version`/`protocol` only when identify carried them (an old extension's has neither).
    `browser_list_profiles` prints entries as they are, so on a live registry it shows the two keys too; the goldens'
    profiles have neither. WS5 decides whether to keep them in that output.
11. Cross-review fixes beyond BASE: a frame nested past Python's recursion limit is an undecodable frame (BASE's host
    died on it), and the drain goes on after any bad frame; a client line nested that deep is `bad request: not JSON`.
    Liveness pings get `transfer=0` (BASE: the 30 s default), so a trickled pong can't stretch the 45 s after-timeout
    bound. A socket file is ours when its device and inode match. A refused request's action is logged as repr (as
    BASE), and an action name is shown unquoted only when printable. `budget_s` treats an int too big for a float as
    not a number. A broken stdout exits 0 (BASE: 120, its exit flush failed again).

**Notes for the tests (WS4's test agent) and WS5.**
- Transport goldens: the 9 tool-golden cases with a `wire` script (timeouts, recovery, resend, host down/gone) replay
  exactly through `ExtensionClient.send` with a `FakeClock` and a fake `connect` whose `recv` advances the clock by the
  socket timeout before raising `TimeoutError` (texts, flags, key order, and each `send_to`'s wait and transfer).
- TR3: `budget_s` equals every golden call's `wait_s` (661 goldens, 1053 calls) except sheets' `action`, also inside
  browser_batch (80 s at BASE, 65.2 s by the formula: `extra_s = 14.8` at WS5's call site gives 80.0, §6.3; the 14.8 is
  ACTION_S − ACTION_TIMEOUT_MS/1000 − `tools/sheets.py`'s STEP_SETTLE_MS/1000, that 200 ms being sheets' own constant
  sent as `wait`, not a contract limit); and it equals `fakes.contract_wait_s` on a sweep of every budget term at
  absent, 0, −1, range ends, huge, bool and string. Equal as numbers; the formula gives a float where BASE had an int
  (runScript 50.0, openTabs 10.0), exactly as `fakes.contract_wait_s` does.
- FakeChrome's `port` is one object for every `connectNative`, so a native.js test that reconnects sees listeners pile
  up on it (each connect adds its own); count connects from the call log and fire messages knowing that.
- tools can't import transport (§1.5), yet BASE's list_profiles/search_all_tabs use `match`/`label`/`key`: they are pure
  functions over entries in `transport/profiles.py`. BASE's search_all_tabs called `send_to_entry` per profile (10 s, no
  recovery); `ExtensionPort.call(..., profile=key(p))` has the same wait but recovers after a timeout.

**Open (WS4).** None: the protocol number now comes from `rules.wireProtocol` (`WIRE_PROTOCOL`) on both sides.

## WS2: features, registry, dispatch, worker (`src/features/**`, `src/registry.js`, `src/dispatch.js`, `src/worker.js`)

BASE's `src/main.js` and its modules stay the live worker until WS7 (manifest unchanged). Every WS2 file is
`// @ts-check` and passes `tsc --noEmit` (strict) and ESLint with the §3.8 gates (120 columns, ≤ 40-line functions,
complexity ≤ 10, `no-magic-numbers`, ≤ 6 parameters) and the `chrome.*` owner rules; `test/unit/layers.test.mjs` passes.

**Evidence.** All 499 extension goldens replay through the rewrite (`BM_DISPATCH=rewrite node extension/golden.test.mjs`,
which imports `src/worker.js`): 498 identical (results, mutating calls, exact virtual timings), and the one
`CHANGES.md` row (`setProfileName` "from native") answered as the row says (refused, nothing written). The same 498
through `src/dispatch.js` alone. BASE's replay (`node extension/golden.test.mjs`) still answers 499 of 499.

**Layout and names (what the tests and WS7 import).**
- `registry.js`: `HANDLERS` (action → `(payload, ctx) => data | Failure`), `buildActions(contract, handlers)` (throws at
  import when the contract and the handlers don't name the same actions), `ACTIONS` (`{name: {...contract traits, name,
  run}}`, frozen), `isAction(name)`. Handlers that combine features are composed here (features never import each
  other): `getTabs` = `tabs.listTabs` + `handles.addHandles`; `getTabActivity`/`getStaleTabs` = `listTabs` +
  `tracking.tabActivity`/`staleTabs`; `closeTabs` gets tracking's `closing` marks as its third argument (a no-op when
  called without it), so those closes are logged as the extension's.
- `dispatch.js`: `dispatch(action, payload = {}, ctx = {source: 'native'})` → wire value, never rejects (DI1), and
  `createDispatch(actions)` (the same over a table a test gives). Order: unknown → popup-only source → browser page
  (inPage) → the action's own focus trait (openTabs, label `open_tabs active=true`) → `ensureLoadedFor` → run →
  normalise (a Failure through `toWire`, `loaded` after its fields unless the gone rewrite applied; `loaded` after an
  object result's fields) / `classify(throw)`.
- `worker.js`: `runtime.onMessage` (popup: BASE's `{action, ...payload}`, unknown actions get no reply), the
  keepalive and checkpoint alarms, `startNative(dispatch, identify)`; it re-exports `dispatch`, so the golden harness
  (which calls an export of the module it imports) replays the worker as the browser loads it.
- Features (each handler takes `(payload, ctx)`): `action/index.js` `action` (+ `RUNS`), `action/{validate,input,
  pointer,typing,result,navigation}.js`; `capture.js` `screenshot`, `setViewport`; `debug.js` `debugCapture`,
  `readConsole`, `readNetwork` (+ `reduceEvent`, `newCapture`, `isPageMessage`); `download.js` `download`;
  `handles.js` `tabHandle`, `resolveTab`, `addHandles`; `profile.js` `identify`, `setProfileName`, `browserName`,
  `profileName`; `read.js` `readPage`, `findInPage`, `getPageText`, `waitFor`; `runtime.js` `ping`, `reloadExtension`;
  `script.js` `runScript`, `getScriptInfo`; `tabs.js` `listTabs`, `getTabsWithMemory`, `closeTabs`, `openTabs`,
  `createGroup`, `addToGroup`; `tracking/reports.js` `getTabTracking`, `getDecisionLog`, `getDomainStats`,
  `recordCleanupResult`, `tabActivity`, `staleTabs`, `runCheckpoint`, `closing` (state and listeners in
  `tracking/{state,listeners}.js`); `upload.js` `uploadFiles`.

**Decisions (BASE kept unless said).**
1. Two new files outside the WS2 row: `platform/runtime.js`
   (`reloadExtensionSoon(ms)`: features may not touch `chrome.*`, and no platform module owned `chrome.runtime.reload`)
   and `services/evaluate.js` (`runScriptCapped`, the `scriptAllowlist`/`scriptLog` keys: run_script's path, which
   download's page mode shares; L2 is where a mechanism two features share lives). Changed outside the row:
   `contract/rules.json` (`scroll`, item 5) and its generated files, WS0's `extension/golden.test.mjs`
   (`BM_DISPATCH=rewrite`), and from the cross-review: `platform/store.js` (`fresh` reads, item 14),
   `dispatch.js`'s caller rule (item 14).
2. Focus (§3.6, AC4): dispatch applies an action's own trait only; the browser_action pipeline applies the sub-action
   trait (`activate`) right after validation, where BASE checked it. Dispatch can't use `wantsFocus('action', …)`: that
   would refuse an activate before its arguments were validated.
3. The popup-only refusal (CHANGES.md row 1): `setProfileName can only be called from the extension's popup: it is
   the user's call, not an agent's` (any `source: popup` action, from any caller but the popup).
4. DI2: a handler's plain object with an `error` key is logged (`console.error`, the action's name only) and answered
   as that failure; with strict failures on (node: every test and golden replay) it is answered as the violation text
   instead, so a slip shows up as a golden difference.
5. Page answers `{error, ...}` become Failures with their fields in order (`toFailure`). One BASE answer has a field
   outside `rules.failureFields`: find with a whitespace-only query answers `{url, title, scroll, error: 'query is
   empty'}` from the page. `scroll` is in `rules.failureFields` (WS2 added it), so the answer keeps BASE's
   wire. No golden reaches it.
6. Import order: `registry.js` imports the features in the order BASE's `main.js` loaded those modules, so import-time
   listeners register in BASE's order (tabs.onRemoved: tracking, debug capture, handles).
7. Storage goes through `platform/store.js` handles (`keys([...])` for BASE's multi-key writes): the same writes, keys
   and order; reads are cached, so a write after our own earlier write no longer re-reads first. `scriptAllowlist` and
   `scriptLog` are read without `validate` (AL2; a corrupt log fails the log write, logged, and the run's answer
   stands: SC3).
8. handles opens its tab itself (`createTab`, BASE's `no tab opened: <url>: <error>` text) and owns
   `joinGroupByTitle` (its only user); tabs keeps openTabs.
9. back/forward's `historyGo` fallback runs in the ISOLATED world (BASE's `executeScript` default), now bounded by
   `runInPageMaybe`'s `CDP_MS` (BASE had no bound).
10. Spec texts kept as BASE: DL2's "blob: refused in both modes" (BASE's page mode fetches blob: URLs the page made;
    only extension mode refuses them); CP1's "tiles ≤ MAX_TILES" (one call captures one tile; the server loops, so
    `MAX_TILES` is the server's). SC1 goes beyond BASE (coordinator decision): the host is re-checked after attach, as
    BASE, and again right after the frozen-tab wake, so a tab that changed host while waking gets the same refusal
    (`tab navigated to a non-allowlisted domain`); no golden changes.
11. D11's skew hint is WS4's client (decision 4 there); dispatch's `Unknown action: X` is BASE's text.
12. `platform/native.js` (WS4) failed `tsc --strict` at two `e?.message` reads of a catch variable on WS2's base; WS4
    fixed both (ba29a37). WS2's files are clean.
13. SE2's one exception: `services/evaluate.js`'s `asFunctionBody` wraps run_script's caller code in an async
    function with a template literal, as BASE did; the string is the caller's own code, no data is spliced into it.
14. Cross-review fixes (each also in BASE; tests in `features-review.test.mjs`): a tab on host `__proto__` gets its
    own domain stats instead of writing Object.prototype; the handle listeners wait for the startup read, so the
    tab event that wakes the worker moves a bound handle; one name's `tabHandle` gets run one after another (two at
    once opened two tabs); dispatch treats any caller but the popup as native (a ctx without `source` skipped the
    focus gate); the script allowlist is read from storage on every run (`key(..., { fresh: true })`), as BASE did,
    so a domain the user just removed is refused before the popup's change event arrives; the host re-check after
    the frozen-tab probe runs only when the tab was woken (BASE's call count otherwise).

**For WS7.** The swap points the manifest at `src/worker.js` (module) and `popup/popup.html`; `golden.test.mjs`'s
default target becomes `rewrite` (or BASE's main.js is deleted and `BM_DISPATCH=rewrite` is the run); the `CHANGED`
map in `golden.test.mjs` names the CHANGES.md rows the rewrite answers differently.

## WS5: the server (`browser_manage/{core,files,analysis,tools}`, `app.py`, `cli.py`)

BASE's `server.py`, `bm.py`, `ipc.py`, `analysis.py` and `tools/` stay live until WS7. **WS7's swap:** `server.py` →
`from browser_manage.app import main` (then `main()` under `__main__`), `bm.py` → `from browser_manage.cli import main`
(`main()` raises SystemExit itself, as BASE's did); drop the contract.json force-include and BASE's modules from
pyproject's `only-include`; bump the manifest to 4.0.0 (the removal promises already say v5.0).

**Layout (import direction: shared/gen ← core ← transport ← files ← analysis ← tools ← app/cli; checked: no `tools/` →
`transport/` import, no tool-area → tool-area import, only `core/clock.py` imports `time`, `ctx.ext.call` only in
`tools/context.py`, no `min(max(` and no numeric literal ≥ 100 outside module constants in `tools/`).**
- `core/clock.py`: `Clock` (Protocol: `monotonic`, `time`, `sleep`), `SystemClock`, `SYSTEM`, `local_time(fmt, s)`.
  `core/numbers.py`: `clamp(v, lo, hi, default)` (BASE's: int-truncating, OverflowError on a huge int as BASE),
  `clamp_float`, `is_number`, `MS_PER_S`, `KIB`, `MIB`. `core/results.py`: `Args`, `Content`, `Failed`, `text`, `image`,
  `text_of`, `as_json`, `fail(message, fields)`, `data_url_bytes`. `core/profiles.py`: `key`, `label`, `match` (pure,
  so tools resolve a profile argument as the transport does; `transport/profiles.py` keeps its own copy: WS4/WS7 can
  make it import these).
- `files/policy.py`: `guarded_dirs(run_dir, env)`, `path_policy_error(path, run_dir)`, `out_path_error(path, run_dir,
  overwrite)`. `files/store.py`: `write_out(path, data, run_dir, *, overwrite, own, quarantine_at)`,
  `mark_quarantined(path, now)`, `SHOT_PREFIX`, `REC_PREFIX`, `RUN_FILE_PREFIXES`, `RUN_FILE_TTL_S`,
  `RunDirFiles(run_dir=None, prefixes, clock, pid)` (`run_dir`, `pid`, `new_tmp_file`, `new_tmp_dir` (kept from
  pruning), `release`, `remove`, `prune`, `policy_error`, `out_path_error`, `write(path, data, *, overwrite, own,
  quarantine)`).
- `analysis/cleanup.py`: `categorize_tabs(tabs, prs=None)` (None: PR tabs count as open), `find_duplicates`,
  `duplicate_key`, `SIGNIN_URL_RE`, `NEW_TAB_URLS` (contract). `analysis/prs.py`: `PrStatus(runner=gh_runner, clock,
  ttl_s)` (`check(url)`, `prefetch(urls)`), `Runner = (argv) -> stdout`, `gh_runner`, `pr_slug`, `pr_argv`.
  `analysis/classifier.py`: `tab_features(tab, tracking, all_tracking, now_ms)`, `predict_dispose_probability`,
  `cold_start(closed, kept)`, `NUMERIC_FEATURES` (the contract's featureKeys first), `COLD_START_DECISIONS`,
  `MIN_PER_OUTCOME`, `HIGH_CONFIDENCE_DECISIONS`, `DISPOSE_THRESHOLD` (all from `rules.json`).
- `tools/context.py`: `ToolContext(ext, clock, files, prs=PrStatus(), recordings=Recordings())`, `ask(ctx, action,
  payload, args, *, expect=dict, extra_s=0)` → value | Failed, `ask_raw(...)` → Reply, `checked(reply, expect)`,
  `reply_fields(action, value)` (BASE's `typed_fields` over the contract's REPLY_TYPES), `profile_of`, `connected(ctx)`,
  `tab_id_error`. `action` is the generated `ActionName` Literal (CT3). `args` is the call's arguments (its profile).
- `tools/registry.py` (`tool(name, description, schema, *, hidden)`, `Entry`, `REGISTRY`, `listed`), `tools/pipeline.py`
  (`check(name, raw, invalid)` → `Checked(entry, args)` | Failed, `run_checked(call, ctx)`, `crashed(e)`, `run_tool(name,
  raw, ctx, *, invalid=SERVER_INVALID)`, `STEP_INVALID` for batch steps), `tools/args.py` (`prepare`, `coerce`,
  `unknown_tool_error`), `tools/schemas.py` (`schema`, `TAB_ID`, `TAB_IDS`, `REF_PROP`, `OBSERVE_PROPS`,
  `observe_payload`), `tools/handles.py` (`resolve_handles(args, ctx)`, `HANDLE_RE` from the contract),
  `tools/shapes.py` (`tab_list`, `tab_row`, `as_list`, `group_title`). Shared helpers that register no tool:
  `tools/shots.py` (`ShotRequest`, `screenshot(ctx, req)`, `capture`: browser_screenshot, action's screenshot=true and
  record's first frame) and `tools/recordings.py` (`Recordings`, `Recording`, `Frame`, `record_key`). Tool areas:
  `tabs`, `profiles`, `reports`, `learning`, `page`, `script`, `capture`, `record`, `download`, `actions`, `debug`,
  `sheets`, `batch`; `tools/catalog.py` imports them in BASE's order (the listing order).
- `app.py`: `App(ctx, workers, queue)` (`list_tools`, `call_tool(name, args)` → Content, `run(checked)`,
  `on_list_tools`, `on_call_tool`, `serve`, `close`, `.server`), `make_context(version)`, `server_version()`
  (installed `browser-tabs-mcp` metadata: D11's hint is on wherever the package is installed), `main()`.
  `cli.py`: `main(argv=None, ctx=None, environ=os.environ)`, `aliases(environ)` (`BROWSER_MANAGE_ALIASES="work=edge-…,
  personal=edge-…"`, commas or spaces), `resolve_profile(name, table)` (default `work`, a name the tools resolve),
  `COMMANDS`, `call(ctx, tool, args)`.

**Decisions (BASE kept unless said).**
1. Handlers are `(args, ctx) -> Content`. `ToolContext` has two fields past the spec's three (`prs`, `recordings`),
   both defaulted, so `ToolContext(ext, clock, files)` works. Shared state: RunDirFiles' kept dirs, the recordings map,
   and the PR-state cache (BASE's module dict), each behind its own lock.
2. Report functions (`tools/reports.py`) return data or Failed; `browser_tab_report` and the old hidden report tools
   serialize it. All seven kinds and their hidden tools live in `reports.py` (they share the data functions and areas
   may not import each other); `learning.py` keeps `browser_record_cleanup`. The listed order is BASE's; the hidden
   tools' registry order changed (`browser_record_cleanup` second), which only a generated hidden-tool list shows.
3. Composition through `pipeline.run_tool`: open_tabs' grouping now passes prepare + the schema check + the exception
   boundary (BASE called `dispatch`): identical for the arguments open_tabs builds; an exception inside the grouping
   is reported as the grouping's failure (tabs listed, `retryable: false`) instead of failing the whole call. A missing
   profile is left out of the composed call (None would fail the schema check; the port refuses it with BASE's text).
4. `app.App` runs `pipeline.check` on the event loop and `run_checked` on the pool, so an argument error is answered
   before a call takes a slot (BASE's order); the over-capacity refusal and the exception text are BASE's.
5. Sheets (D7): every snippet is a `page_fns.js_call` of `page-src/server/sheets.js`; each type/key step asks
   `extra_s = STEP_EXTRA_S` (`ACTION_S - ACTION_TIMEOUT_MS/1000 - STEP_SETTLE_MS/1000` = 14.8, `STEP_SETTLE_MS` being
   sheets.py's own 200 ms, not a contract limit) so its wait stays BASE's 80 s; the save wait is `ctx.clock.sleep`.
6. `browser_list_profiles` drops the registry's `ext_version`/`protocol` (WS4's additive D2 fields), so its output on a
   live registry stays BASE's.
7. A recording's key resolves the profile against `ExtensionPort.profiles()` (every connected profile; BASE pinged only
   the candidates `profile` named) and only when a recording of that tab exists (BASE resolved it on every screenshot).
8. A partial `getTabsWithMemory` failure (`{error, tabs, ...}`) is printed from `ExtFailure.wire()`, so `error` comes
   first; BASE printed the extension's own key order (BASE's extension never sends one). Likewise an HTTP-error
   download whose `error` isn't a string now shows it as text (Reply carries the message as a string).
9. X2: handlers read raw replies with `.get()` (after a type check) or through `reply_fields`; the only subscripts are
   on rows `tab_list` built and on typed screenshot fields.
10. pyproject: the wheel ships only code (`only-include`: browser_manage and BASE's modules), no tests or lockfile;
    checked by installing the built wheel in a scratch venv (both servers import, 36 tools).

**Evidence.** A scratch replay (`tmp-rw4/ws5/replay.py`, not in the repo) runs every tool golden through
`App(ctx).call_tool` with `FakeExtension` (the case's replies and profiles), `FakeClock`, `RunDirFiles(<RUN>)` and a
fake gh runner, TZ=UTC, `<TMP>` under HOME: **661 of 661 identical** (content, is_error, calls with waits, files,
profiles_called, gh_calls), 20 of them after mapping each sheets `runScript` code to (function, arguments): BASE's
snippet by its text, the new code by `js_call`'s `(<SOURCES[name]>)(<json args>)` form (CHANGES.md row). Breaking one
text or the sheets wait makes it fail. BASE's `test_protocol.py`, pointed at `browser_manage.app`, passes (real
transport, fake host), and BASE's `test_bm.py` assertions pass against `cli.main` on FakeExtension. Every tool's name,
description, schema, hidden flag and listed order equal BASE's registry except the v5.0 promise text.

**For WS5's test agent.** Coordinator request: a component test where a connected profile carries `ext_version` and
`protocol` and `browser_list_profiles` leaves them out. PV1's allowlist needs `https://github.com/` (gh's PR URL in
`analysis/prs.py`, as BASE) and `docs.google.com` (`tools/sheets.py`). The golden replay needs the sheets mapping
above (or reads the CHANGES.md row). D11 is off in tests unless `ExtensionClient(server_version=...)` is built.

## WS6: process and docs (`.github/**`, `scripts/{test.sh,lint/**,mutate.py,mutants.json,e2e/**,gen/docs.py}`, docs)

BASE's suite, files and gates stay live beside the new ones until WS7 deletes them; everything below names what WS7
drops then.

**Layout and names (what the tests, WS7 and the merger use).**
- `scripts/test.sh`: targets `lint|js|chrome|smoke|py|py39|all`, plus `list` (each test file with its target, nothing
  run). One glob per layer (`JS_TESTS`, `CHROME_TESTS`, `SMOKE_TESTS`, `PY_TESTS`, `PY39_TESTS` in-process under 3.9,
  `PY39_HOST_TESTS` with `BM_HOST_PYTHON`), and BASE's (`BASE_*`: the node tests split by `process.env.CHROME`).
  `ONLY_TESTS` / `SKIP_TESTS` name files by basename or repo path. A js test's bound is 120 s (was 60). `COVERAGE=1 js`:
  two c8 reports, the rewrite's `src/{core,platform,services,features}` + `registry/dispatch/worker.js` with the §4.6
  floor (lines 85) and BASE's `src/*.js` + `preview.js` with BASE's floor (lines 90, branches 80, functions 88); both
  leave the generated files out.
- lint: ruff (`ruff.toml`) and mypy (`mypy.ini`, now also `scripts/`), `scripts/lint/py_numbers.py`, `node --check`,
  ESLint (`scripts/lint/eslint.config.mjs`), `scripts/lint/tscheck.mjs` + `tsc -p scripts/lint/tsconfig.json`,
  shellcheck (+ `scripts/gen/all`, `scripts/e2e/e2e.sh`), `scripts/gen/all --check` (CT1, CT5),
  `scripts/lint/invariants.mjs` (CT6), `scripts/mutate.py --check`.
- `scripts/gen/docs.py` (in `scripts/gen/all`, the server's locked env): `ROOT`, `README`, `MANIFEST`, `BLOCK_RE`,
  `PROMISE_RE`, `cell(text)`, `tools_block(registry)`, `first_sentence`, `js_summary(source)`, `py_summary(source)`,
  `test_listing(root)` (runs `scripts/test.sh list`), `tests_block(listing, root)`, `render(readme, blocks)` (KeyError
  naming a block README lacks), `past_promises(texts, version)`, `main(argv, root)`. Exit 0 current/written, 1 stale
  under `--check` or a promise not after the manifest's major.minor, 2 usage or missing markers. Blocks: `tools` and
  `tests`, between `<!-- BEGIN GENERATED <name> … -->` and `<!-- END GENERATED <name> -->`.
- `scripts/lint/invariants.mjs`: `ROOT`, `DOC`, `definedIds(doc)` (bold `**ID**`), `titledIds(source)` (`[ID]`s at the
  start of a string literal, several in a row allowed), `testFiles(root)`, `untested(doc, sources)` → `{ids, missing}`.
  Exit 1 naming the missing IDs, 2 when the doc defines none. `scripts/lint/tscheck.mjs`: `unchecked(config)`.
  `scripts/lint/py_numbers.py`: `big`, `constant_lines`, `violations(path)`, `main(tools_dir)`.
- `scripts/mutants.json`: `{about, mutants: [{id, row, file, find, replace, target, tests, more?: [{file, find,
  replace}]}], removed: [{id, row, why}]}`. `scripts/mutate.py` (stdlib, 3.9+): `load`, `edits`, `problems`,
  `copy_tree`, `snapshot`, `restore`, `run_env`, `run_tests`, `regenerate`, `apply`, `mutate`, `run_all`, `main`;
  `--only ID…`, `--check`, `--keep`, `--dir`.
- `scripts/e2e/e2e.sh` + `site/`: the live32 e2e, manual and merger-only.

**Decisions (BASE kept unless said).**
1. `scripts/gen/all --check` runs in the lint target, not in js and py as §1.3 says: lint is the one CI job with node
   and uv. The generators' own tests (CT1: `contract.test.mjs`, `page_gen.test.mjs`, `test_gen_contract.py`) still check
   in js and py; `contract.test.mjs` runs `gen/all --check` in a copy, which now runs `docs.py` through uv, so the
   node-unit jobs got `setup-uv`.
2. CT6's syntax: an invariant is defined where its ID is bold in docs/architecture.md (every ID of the spec's rows and
   prose, 160); a test title is a string literal starting with `[ID]` (`check('[C3] …')`, `"""[H1] …"""`).
3. D5: `checkJs` stays off and every file under tsconfig's `include` (`src/{core,platform,services,features}`,
   `registry/dispatch/worker.js`, `popup/`) must start with `// @ts-check` (tscheck.mjs): the same as `--checkJs` over
   exactly those files, without type-checking the generated `src/gen/*.js` they import. page-src is not type-checked
   (WS3's question): its DOM code would need a cast on most lines; ESLint and the Chrome tests cover it.
4. §3.8 gates apply to the rewrite's code (`GATED` in the ESLint config, ruff on everything but generated files,
   tests and BASE's modules). `no-magic-numbers` only on `src/` (the spec's scope; popup/ and page-src/ not). Tests,
   harnesses and generators are not measured (WS0's question about `createFakeChrome` and `renderPy`). Python's literal
   check counts 1000/1024 too (the spec names no exception there; WS5 named them `MS_PER_S`, `KIB`).
5. §3.1's `scripts/lint/catches.mjs` is not built: not in WS6's brief, and "returns a Failure" isn't decidable from
   `.catch(handler)` text without types. Python has BLE001/S110 on (the existing `# noqa: BLE001` lines carry reasons).
6. README's tool table carries each tool's whole description (the registry's text, exact; first sentences read badly:
   wait_for's is "Use instead of sleep."); BASE's Backend column and Tabs/Page/Debugging sections are gone (not in the
   registry). Hidden tools are a list, not table rows: BASE's `test_contract.py` refuses hidden names in `| \`browser_`
   rows. The test table comes from `scripts/test.sh list` (one source for the layout) and each file's header.
7. README, CLAUDE.md and CONTRIBUTING.md describe the post-swap tree; README's test table lists the tree as it is, so
   it shows BASE's files until WS7 deletes them and regenerates.
8. Mutants: a row with several mutations is several entries (`M3a`/`M3b`, `M8a`/`M8b`, …); a mutant needing two edits
   uses `more` (M3a, M7). M3 on the new cdp.js: `M3a` drops the pin check in `release()` and in the idle timer (the
   timer's check alone is equivalent: `acquire()` clears the timer and `release()` starts none while pinned; listed in
   `removed`); `M3b` fires the timer 1 ms early (the `>`→`>=` of a timer-based detach). M26 is the server's
   `n >= MAX_TILES` → `n > MAX_TILES` (one tile past the cap). Each entry names the cheapest test file the seeds saw kill
   it. mutate.py unsets `ALLOW_SKIP_CHROME`, `SKIP_TESTS` and `COVERAGE` for its runs (a skipped suite would read as a
   survivor) and sets `PYTHONDONTWRITEBYTECODE`.
9. Moved `extension/contract.test.mjs` to `extension/test/unit/` (WS0 asked); dropped the popup's `/* global */`
   comments now that the ESLint config has a popup block (WS3 asked); shortened `browser_manage/shared/__init__.py`'s
   docstring to 120 columns and regenerated its host copy (WS0's file, the one E501 hit).
10. e2e: conditions are commands checked by exit status instead of eval'd strings (shellcheck clean without a
    directive); downloads go to `E2E_OUT` or a fresh temp dir (was live32/out); it exits 1 when a check failed.
11. CI keeps every job name (the python matrix keeps its 3.15 entry); `mutants` runs on the weekly schedule and
    `workflow_dispatch` only, so it is never a required check. release.yml: the checks job runs `scripts/mutate.py`
    after `test.sh all` (timeout 25 → 120 min) and the zip leaves `extension/test/` out. docs/releasing.md (outside
    WS6's row, but the process it documents changed) and the PR template say so.
12. No version bump: CHANGELOG's Unreleased says the release is 4.0.0 (D1, the owner's decision).

**Measured on this branch (rw4/ws6 on b282c63).** js: 61 files, 60 pass; `extension/test/unit/popup.test.mjs` [PV1]
fails on `analysis/prs.py`'s `https://github.com/` (WS5's note: the PV1 allowlist needs it; WS3's test). c8: the
rewrite's src/ 97.1% lines (floor 85), BASE's 96.25% (floor 90). py: 23 files pass; coverage 55% < 90 because WS5's
`browser_manage/{tools,files,analysis,core,app,cli}` are measured with none of WS5's tests in the tree yet (BASE's code
93.6%, WS4's 94%). py39: green. lint: red only on tsc (`extension/popup/api.js` 37, 46: `chrome.storage.local.get`
values typed `{}` under the real `@types/chrome`; WS3 typed them against an `any` stub) and invariants (WS5's 18 IDs
without tests yet, SE2 with no test anywhere, CT5/CT6 for WS6's test agent). chrome (5 files) and smoke (2) green.
`nice -n 15 python3 scripts/mutate.py`, one run: 29 killed (M1–M18, M27, M28, each by a test titled with the row's
invariant), 0 survived, 16 not run (M19–M26: their baselines are red because WS5's `tests/unit/test_{policy,store}.py`
and `tests/component/test_{tools,tool_goldens}.py` aren't in the tree yet; the seeds' log has them killed in WS5's
test worktree, M26 excepted: new here).

**For WS7 (the swap).** Drop the `BASE_*` globs and the `BASE_SRC` c8 report in test.sh, BASE's per-file-ignores in
ruff.toml, the ESLint blocks for `preview.js`, `extension/*.mjs`, `extension/*.test.js` and BASE's generated files,
`extension/preview.js` from lint's `node --check`, and `extension/contract.json` plus the BASE-only patterns from
release.yml's zip excludes; delete `scripts/compare-actions.mjs`, `scripts/gen-page.mjs`, `scripts/gen-contract.mjs`
and docs/releasing.md's compare-actions bullet; then `scripts/gen/all` (README's test table) and bump the manifest to
4.0.0 renaming "Unreleased". `SKIP_TESTS: capture.test.mjs` in ci.yml/release.yml matches by name, so it keeps working
if capture.test moves to `extension/test/chrome/`. The merger runs `nice -n 15 python3 scripts/mutate.py` once WS5's
tests are in (M19–M26 name them) and the live e2e from `scripts/e2e/`. Any merge that adds or renames a test file
(WS5's tests, the CT5/CT6 tests) leaves README's test table stale until `scripts/gen/all` runs: lint says so.

**WS6 cross-review fixes (coordinator).** release.yml's mutation-gate step name quoted (unquoted `: ` made the file
invalid YAML, so a tag push ran nothing); lint now runs a pinned actionlint on the workflows. The ESLint `chrome.*`
owner rule is one entry per file (ESLint keeps only the last config's options for a rule, so one config per namespace
enforced only `storage`). invariants.mjs ignores block and whole-line comments (a commented-out test titled nothing),
and both lint scripts compare real paths in their run-as-script guard (through macOS's `/var` symlink the checker ran
nothing and exited 0). `SKIP_TESTS` excuses an empty target only when it had test files. mutate.py runs the generators
once unmutated first (a generator failing for any reason counted as a kill). Not built, owner's call later: §3.1's
`scripts/lint/catches.mjs` and type-checking `page-src/` (tsc covers `src/`, `popup/` and the tests' harness only).

## WS7: the swap (4.0.0)

The manifest starts `src/worker.js` (module) and opens `popup/popup.html`, version 4.0.0 (permissions, key and ids
as before). `native-host/host.py` is WS4's entry (`git mv host_next.py host.py`; `install.sh` already named host.py).
`mcp-server/server.py` and `bm.py` are shims (`from browser_manage.app import main` / `.cli import main`, run under
`__main__`); the console script stays `server:main`; the wheel ships `browser_manage`, `server.py` and `bm.py` only
(no contract.json force-include). Removed: BASE's `ipc.py`, `analysis.py`, `tools/`, host.py, `extension/src/*.js`
but worker/dispatch/registry, BASE's generated `src/page.js` and `src/contract.js`, `extension/contract.json`,
`preview.html/js`, `scripts/{gen-page,gen-contract,compare-actions}.mjs`, and BASE's whole test suite (below). Nothing
in `browser_manage/`, `bm_host/` or the extension imported any of them (checked before deleting).

**§4.8, checked file by file.** Two read-only audits listed each BASE test's cases against the rewrite's suite and the
goldens; what had no counterpart was ported before its file was deleted (same expected values and texts, the rewrite's
harnesses, no source changed, no behaviour difference found):
- Chrome: `page.test.mjs` and `capture.test.mjs` had no port at all; both now run through `dispatch` on the bridge
  (`test/chrome/page.test.mjs`, `capture.test.mjs`, the name CI's Linux `SKIP_TESTS` matches). `chrome-bridge.mjs`
  grew, backward compatibly: several tabs (`bridgeChrome(cdp, [pageA, pageB], { active: [true, false] })`),
  `realFetch` (download's extension mode reaches the test's own servers), and a tab reads `loading` while a
  `tabs.update({url})` navigation commits (the page being left answered `complete`). Fixtures are served from
  127.0.0.1 (run_script's allowlist runs on http(s) only; BASE faked the URL).
- Component/unit: debug event formatting, handle matching (glob, recency, group, onReplaced, navigated-away, reopen),
  tracking marks and restored focus, openTabs waits, wait_for's frame pump, session pins and run_script's
  `Runtime.terminateExecution`, BASE's shared values (only the contract holds them now that contract.test's BASE
  oracle skips), key spellings, page_gen edge cases, popup renderers, waitProbe and describeUploadTarget (in node
  over a stub `document`, as BASE did: `unit/page_probe.test.mjs`).
- Server: the classifier (CL1, CL2's Python half: the fixture moved to `extension/test/unit/features.fixture.json`),
  PR status cache, the duplicate rule, recordings (lifecycle, keys: WS5 decision 7 asserted), download names, sheets
  read-back helpers, clamps sent, out_path quarantine, argument edges, the version (manifest = installed = CHANGELOG
  section), runtime dir defaults (each OS checks its own branch: CI's two runners cover both), and two write_out races
  timed by `sys.addaudithook` on the interpreter's own `open` events (BASE swapped `os.open`; the rewrite has no
  injection point there, and an audit hook replaces nothing; each check fails if its race never fired).
- Moved, not replaced: `test_protocol.py` and `test_install.py` to `tests/integration/` (server.py over stdio now runs
  browser_manage.app), `test_gen_contract.py` and `test_golden_base.py` to `tests/unit/` (their BASE-oracle checks
  SKIP: BASE is gone), the smoke test loads `src/worker.js` only and gained BASE smoke's popup-page checks (getTabs
  with groupInfo, the decision log, the popup rendering its tab count).
- Left unported (low): `test_host_ipc.py`'s every-tool-through-the-real-host run and its latency bench.

**Goldens.** `extension/golden.test.mjs` is gone: `test/component/dispatch-goldens.test.mjs` replays every extension
golden through the rewrite by default (with the CHANGES.md forms); `test_tool_goldens.py` the tool goldens. The
recorders need BASE, which this tree no longer has: they refuse to run (exit 2) and say how. Record on the last
commit that holds both BASE and the rewrite's files, checked out beside this one, then copy the goldens back:
`git worktree add ../bm-base "$(git rev-list -n 1 HEAD -- mcp-server/ipc.py)^"` (tool goldens) and the same with
`extension/src/main.js` (extension goldens).

**Gates.** test.sh has no BASE globs or BASE c8 report (one report, `EXT_SRC`, floor 85); `node --check` reads `find`'s
output line by line (SC2044 once preview.js left the list); ruff and ESLint lost BASE's blocks; release.yml's zip
leaves out `extension/test/` and `extension/page-src/` only; the PR template's compare-actions bullet became the
CHANGES.md rule. docs/architecture.md says BASE's file names are provenance now. CHANGELOG: `## 4.0.0 (2026-12-13)`,
the format release.yml's notes step reads.

**For the merger.** The live e2e (`scripts/e2e/`, with and without `WITH_BACK`), `scripts/mutate.py` on the merged
tip, loading the unpacked extension in the owner's browser (reload it, restart the MCP server), and the tag push.

## Round 6 WS-B: the Python findings of the v4.0.0 rescore (`browser_manage/**`, `native-host/**`)

Each fix has a test titled with its item (`[R6-PY-…]`, `[R6-ST-…]`, `[R6-P4]`, `[R6-REC]`) that failed on the code
before it; behaviour an agent can see has a `mcp-server/tests/golden/CHANGES.md` row (owner sign-off pending). Decisions:

1. PY-C1/E2: an `unknown` PR state is kept `UNKNOWN_TTL_S` (60 s, on the same wall clock as the other entries), so a
   cleanup report's tab loop reuses its prefetch's answer; the prefetch re-dates its unknown answers when it ends, so
   one that outlasts the TTL (more than ~48 PRs on a hung gh) isn't asked again tab by tab. The report warns
   `PR status unknown for N tab(s): ...` after any `no predictions` warning, counting only tabs with a PR number (gh is
   never asked about `/pull/new/<branch>`).
2. PY-C2: each call gets its own `ToolContext` copy (`dataclasses.replace`) with a `cancelled` Event, set when its
   task is cancelled or when `App.close()` runs at the end of the stdio session (`serve()`'s `finally`). Checked
   between `browser_batch` steps and between `browser_wait_for` slices (a 10-minute wait was the other loop of
   extension calls). The extension call in flight still ends, and interpreter exit still joins the running threads
   (concurrent.futures does): on purpose, so no handler is cut in the middle of a file write; queued calls are dropped
   (`cancel_futures=True`).
3. PY-C3 supersedes WS4 note 9: Pending's TTL runs on `time.monotonic` (the clients' deadlines do), so neither an NTP
   step nor a Mac's sleep expires a request a client still waits for. The heartbeat is due when either clock moved
   `HEARTBEAT_S` (`Host.until_heartbeat`): monotonic so a wall clock stepped back can't hold it off, wall so the first
   ping after wake still goes at once. `last_seen` stays wall time (clients compare it with theirs).
4. PY-C4: `core/profiles.no_profile(active)` is the one no-profile text (transport/profiles.resolve uses it);
   `browser_record start` without a profile, or with a blank one, answers it before anything starts.
5. PY-E1: console/network rows format odd fields as text (`_cell`: a JSON null is the column's default, `?` for a
   method) or a dash (`_size`/`_clock` need a finite number; a timestamp past the platform's range is dashes too).
6. PY-E3: a reply the host can't decode is still skipped (H3), but when its body starts `{"id": "<id>"` (the extension
   sends `{id, result}` in that order) the link yields `{id, result: {error: "reply could not be relayed: ...",
   retryable: false}}` for it, so its client is answered at once; one that decodes but can't be encoded again
   (RecursionError one level short of the limit) gets the same error from `Host.relay`.
7. PY-S1 (ambiguity, kept per the spec's wording): the code-folder rule is in `_named_error`, so it applies to reads
   (`browser_upload`) as well as writes: one policy, as before. v4.0.0 allowed both. The `*.pth` suffix rule was
   dropped after the cross-review (coordinator's call): Python runs a `.pth` only from a site folder, which the folder
   rule refuses; elsewhere it is usually a PyTorch checkpoint.
8. PY-S2: before the socket's owner check the client `lstat`s its folder: a real directory of this user with no group
   or other write bit (the host's 0700 run dir or `/tmp/tab-manager-<uid>`), else refused without connecting.
9. PY-T3: `client.TIMED_OUT` is `Sentinel.TIMED_OUT`; `send_to` returns `Any | Literal[Sentinel.TIMED_OUT]` (the
   `Any` goes with WS-D's typed replies).
10. ST-S6: `tools/catalog.py` re-exports each area (`from . import tabs as tabs`) and reads `MODULES` off its own
    globals; app.py takes `catalog.REGISTRY`; cli.py relies on importing app. `scripts/gen/docs.py` (WS-C) still has
    its own `TOOL_MODULES = catalog.MODULES`.
11. ST-E3: `tools/actions.py` builds `ACTION_SCHEMA` as a constant and raises at import when a property that would go
    into the payload isn't a key of the contract's `action` payload (`stray_props`).
12. F5/F7 race (coordinator finding, completed after the cross-review): `write_out` opens the file's folder once, from
    `/` one part of its real path at a time with `O_NOFOLLOW` (`files/policy.FOLDER_FLAGS`: search-only where the OS
    has it, so a write-only drop box still works; a part swapped for a link since the realpath is refused), runs the
    name checks (`named_error`: hidden, code folders, guarded dirs by name) on that real path and the inode walk up
    through `..` (`held_folder_error`, F4 on what is open), then opens, replaces (random temp name + rename, both
    relative to that fd) and unlinks only through it. A path ending in `/` is answered before any open, from the path as
    given, with v4.0.0's macOS texts on every OS (the open's errno differs: EEXIST on macOS, EISDIR on Linux; v4.0.0's
    tools, which check `out_path_error` first, already answered so everywhere). Upload bytes the server reads for the in-page fallback go through `RunDirFiles.read`: the whole
    policy again on the real path read (a link re-pointed after the check), the same folder open, `O_NOFOLLOW`. Left as
    is: the paths `browser_upload` sends for CDP's `DOM.setFileInputFiles` are opened by the browser by name. Risk 3
    (no change): the quarantine tag (`xattr`) is set by path after the write through the fd, so a folder swapped in that
    moment leaves the file untagged (F8) and may tag a file of the same name in the new target. Risk 4 (no change): the
    `..` walk needs search permission on every real ancestor, so a folder mounted under a parent this user can't search
    (a bind mount, a container) now fails with EACCES where v4.0.0 wrote.
13. Recordings: `Recordings.start` swaps under its lock and returns the recording it replaced; `_start` deletes that
    one's frame folder (two starts of one tab at once left the loser's folder behind, unpruned and missed by
    `discard_all`).
## Round 6 WS-A: extension JS (4.0.1)

Every rescore5 extension finding, one commit each, each bug pinned by a test titled `[R6-…]` (with its invariant ID
where one fits) that failed on the code before the fix.

**Tracking (JS-1/10, JS-2, JS-11).** The stored entries' load is `ready()` (listeners.js): started at import, tried
again after a failure on a back-off timer (1 s doubling to 60 s, not on every tab event); `state.loaded` gates
`persistTracking`, so no write follows a failed load (it replaced the whole stored history). Events meanwhile update
provisional entries, merged into the stored ones when a load succeeds (activations, focus and redirects add up; the
session count is the stored one plus the provisional one's extra sessions). A corrupt stored value (tabTracking null,
an entry that isn't an object) reads as none, so the next write repairs it. Every report that reads the entries awaits
`ready()` first, as the listeners do. A stored running focus is restored only while no activation since a failed load
set the active tab.
Decision ops kept across failing writes are capped at 2 × `DECISION_LOG_CAP` (the oldest dropped, the count logged).
Ambiguity kept as v4.0.0: `domainStats` is still never pruned (no policy says which domains' learning to drop).

**Wire and services (JS-3, JS-5, JS-6, JS-7, JS-9, JS-13, JS-RACE).** The loader refuses (retryable, nothing loaded or
run) a call whose turn in the browser-wide queue came after `LOAD_WAIT_MS`: the server's wait counts one load, so that
call was already answered as timed out (CHANGES.md row). The rule is the spec's: the queue wait alone is compared, so a
call whose turn comes just in time may still spend its own load on top (BASE's single-tab behaviour, notes and waits
unchanged). A multi-key store read asks storage for every key when any is missing. `followNavigation` waits only what
is left before its deadline (none: the input's result as it is, the head's `ready` still read from the tab). waitFor
refuses a bad ref also beside text/url_contains (CHANGES.md row). A failed identify is sent again by the next
`startNative` (the keepalive) on the open port, once. Reply sizing counts UTF-8 bytes without a copy, only when 3 bytes
per code unit could pass the cap. run_script watches the tab (tabs.onUpdated) from before the in-page host check until
the script is sent, and refuses a navigation to a host the allowlist refuses: the check and the script stay two
evaluations (one evaluation would change every runScript golden's call list), so what is left is the event's own
latency.

**Features (JS-4, JS-8, JS-12, JS-16).** Extension-mode downloads read the body as a stream and stop past
`DOWNLOAD_MAX_BYTES` (a body without a Content-Length is never held whole; CHANGES.md row for the new text). A handle
`match` is matched part by part with `indexOf` (leftmost find), linear in the URL, the same semantics as the regex it
replaces, so no star cap is needed. A DOM fallback with no answer fails as `NOT_SCRIPTABLE` (CHANGES.md row). Upload's
fallback size comes from `UPLOAD_FALLBACK_MAX`.

**Screenshot crop offset (peer report).** Root cause: a hidden tab renders no frames, so its page hears of a scroll
only at its next rendering update, and the offscreen capture (`Page.captureScreenshot` with `captureBeyondViewport`)
is that update. It also fires a resize event, and resize steps run before scroll steps: a pane that pins itself to the
bottom on resize (a chat's message list, Slack's) snaps back before it learns it was scrolled, after cropBox measured
the target. That covers the target scrolled into view by the crop (the last message clipped by the pane) and a clip
after the agent scrolled. Reproduced in headless Chrome (`test/chrome/capture.test.mjs`, a chat page in a third,
hidden tab: the crop showed the neighbour's pixels). Fix (page-src/lib/geometry.js `scrollsTold`): on the offscreen
path cropBox dispatches a scroll event on every scrollable box (and the document) before it reads the box, so the
page's scroll state matches what is on screen when the capture's resize comes. No CDP call changes (the goldens'
call lists stay identical). dpr, `scrollX/Y` and the clip arithmetic were checked and are right: Chrome 159 keeps
`innerWidth/innerHeight` through the capture.

**Structure (JS-15, JS-17, JS-18, ST-S3, ST-S5, ST-S6, ST-E1, ST-R4).** spoof/unspoof are page-src/visible.js (a
Chrome page test of their own). The two in-page one-liners (`location.hostname` on the page-eval path,
`devicePixelRatio` on captureVisibleTab) stay inline: the goldens record those executeScript calls as the unnamed
functions they are, and a page-src function has a name (`anonymous` → its name: three golden diffs). The key tables
are written once in page-src/lib/input-keys.js (`KEYS`; the file sorts before input.js, whose helpers use it);
scripts/gen/page.mjs copies it into page functions as any lib helper and writes it to src/gen/keys.js, which
core/keys.js derives its tables from. `isStrictFailures()`; dispatch's focus gate through `traits.wantsFocus`; one
`MIB` (core/numbers.js). The popup reads and writes storage through platform/store.js (key names in
core/storage-keys.js, shared with the worker; the allowlist's read-modify-write is the store's per-key queue, so the
popup's own queue is gone) and focuses through platform/tabs.js `focusTab`: no `chrome.storage/tabs/windows` left in
popup/. features/debug/{events,session,read}.js. browser_action's RUNS ∪ DRIVERS are checked against the contract's
sub-actions at import (`checkRuns`). page-src's defaults that restated contract numbers are gone (callers pass them).

## Crop follow-up (after 4.0.1's crop fix)

**Report.** app.slack.com in a hidden Edge tab, after the caller's own `scrollIntoView({block:'start'})` twice: a
mid-channel message cropped right; the last message of a DM came out shifted (its bottom edge, then empty space), a
next-to-last one (~460 px) ~130 px down (its header cut, the next message's header at the bottom); a viewport shot
looked right.

**Root cause (headless Chrome 159).** A probe logged, in a hidden tab's page, what each kind of `Page.captureScreenshot`
does: with `captureBeyondViewport: true` (Chromium re-emulates the view for it: 1x1, then back, scrollbars hidden) the
page gets a `resize` and a visualViewport `resize` event in the frame the capture renders, innerWidth/innerHeight
unchanged; with a clip alone, or no clip, none. In a hidden tab that frame is the first since the scroll, and it runs
resize steps before the scroll events and requestAnimationFrame callbacks. A list that keeps its place on resize (pinned
to the bottom, or back at the offset it last saw) from scroll state it updates a frame late (rAF-throttled, as chat and
virtual lists commonly are; 4.0.1's synthetic scroll event only helps a handler that updates at once) jumps back after
cropBox measured. Evidence: the same crop of a pinned pane's next-to-last message is right with the clip alone and wrong
with captureBeyondViewport, by the 160 px the crop's own scroll moved it (the last message's colour at the bottom: the
report's symptom); the viewport shot (also captureBeyondViewport) shows the moved list too, it only looks right. Not the
cause in either fixture: the page's deferred scroll work itself (rAF, a virtual list rendering its items anew) once no
resize runs first.

**Fix (features/capture.js `offscreenShot`).** A crop whose box lies inside the viewport (after cropBox's scroll) is
captured with its clip alone; a box past the viewport, a full-page tile and (until R3 below) a hidden tab's viewport
shot keep captureBeyondViewport. Same clip (page coordinates, scale 1), DPR, format, quality, scroll save/restore and
pause, result keys and texts; no CDP call added or removed (the golden replay is unchanged; a CHANGES.md row for what
the page sees). `[R6-SHOT2]`: capture.test tabs 4 and 5 (a pinned chat pane; a virtual list that renders its items anew
a frame after each scroll), the last and next-to-last item, scrolled in by the crop or by the agent first, by selector
and by clip: all 10 cases wrong on 4.0.1, right after; a features-capture check pins the capture params (Linux CI, where
capture.test doesn't run); the ref crop in a scrolled window now checks a pixel (the clip is in page coordinates).

**Live re-run, and settle (R6-SHOT3).** With that fix in the owner's Edge (hidden tab, real Slack) the mid-channel crop
stayed right, but the last and next-to-last messages were still shifted on the first crop, and of two identical crops
back to back the first was shifted, the second right: Slack's list settles in the first frame rendered after the scroll
(ours, or the caller's), which was the capture's own, after the measure; no resize needed. Modelled by capture.test tab
6, a pane whose row under the last message a ResizeObserver lays out (then it re-pins to the bottom) and which snaps to
the bottom a frame after a scroll that ends within 100 px of it: red on the no-flag fix (the last message's bottom edge,
then empty space; the next-to-last's header cut, the last one's at the bottom: the report's symptoms). Fix (capture.js
`settledCropArea`): on a tab that renders no frames of its own, an element crop is measured (scrolled into view), then a
frame is rendered for the page (paint.js `pumpFrameAt`: a 1x1 capture at the view's top-left, no flag) and the box
measured again without scrolling, once more if it moved (at most 2 frames; a failed re-measure keeps the box before it),
and the capture uses the last box. A clip has nothing to follow and a painting tab makes its own frames: neither gets
one. The extra cropBox call changes the "crop selector" golden's call list (CHANGES.md row; dispatch-goldens' NEW_FORM
checks it is the only difference).

**Review (R1, R3-R5).** R1: a plain hidden-tab capture once hung in Edge (bb2397a), and headless can't vouch for a
capture without the flag there, so one that doesn't answer within `CDP_MS / 2` (a frame pump's within its 3 s) is taken
again with the flag this time (paint.js `flaglessCapture`); a `console.debug` line in the worker names each capture's
path and settle frames. R3: a hidden tab's viewport shot is in view by itself and takes the same no-flag path, so it
agrees with the crops (it needs no settle: the capture's frame runs the page's work before it paints). R4: every frame
pump (after input, typing, paint, wait_for polls) is the no-flag capture too, so a pump's resize can't undo an agent's
scroll. R5: an offscreen crop takes the clip alone only at page scale 1 (`visualViewport.scale`, cropBox's `scale`).

**Second review.** B1: one slow frame (a busy page) used to turn the no-flag captures off until the browser restarted,
and all of R6-SHOT2 went wrong again; now they go off only when the capture that timed out still hasn't answered by
`OFFSCREEN_SHOT_MS` (its own timeout, in the background): a late answer proves they work. If a hung capture blocks the
debugger session in Edge, the flagged one waits behind it and that one call fails at `OFFSCREEN_SHOT_MS` (the session is
dropped); calls after the switch take the flag at once. R1: a settle frame that moves the element out of the view it was
in gets one re-measure with scrolling, then one more frame. R2: `pumpOnce`'s flagged try lets its timeout drop the
session again (cdp.js), the no-flag try's is still the fallback. R3: the page-scale test is the offscreen path's only,
so a painting tab's in-view crop stays on screen when the user is pinch-zoomed. The screenshot `worstCase` note counts
the settle and fallback waits (about 29 s with the capture, inside SHOT_S).

**Left.** The live Slack re-run with the settle fix was right on all three cases. A crop past the viewport (taller than
it; a window-level element below the fold) still takes captureBeyondViewport, so a list that keeps its place from late
scroll state can still move it there; the settle frames make its state fresh first, which helps unless the crop's own
scroll leaves it stale again. The worker log's `screenshot tab N: offscreen, clip only, k settle frame(s)` lines say
which path a live capture took.

# Design history (moved from docs/architecture.md in round 6)

architecture.md became a reference in round 6 (4.0.1): what follows is its history as it stood at 4.0.0, unchanged,
except that `quality/…` paths name files of the maintainer's working tree that were never in the repository.
Section numbers are architecture.md's (its §4.8, §5 and §6 point here).

**Basis.** BASE = v3.5.0 (067e129): v3.4.0 (snapshot `quality/design-v340`) plus the r5 branches
`quality/r5-{js,py,tests}`. BASE is the oracle for every tool result, error text, `isError` flag and extension answer this
doc calls "unchanged". File:line refs are to v3.4.0 unless marked r5. The 4.0.0 swap (§5.1) removed BASE's files: a
name like `main.js`, `ipc.py`, `preview.js` or `gen-page.mjs` here is BASE's file, for provenance, not one in this tree.
**Rules for every agent:** own worktree off BASE; never the live checkout, a live browser, browser MCP tools or mcp-call
(the merger runs the live e2e once, background tab, personal profile); heavy suites under `nice -n 15`, one at a time;
keep comments that explain *why*; 1-line docstrings; no lazy imports; one-line commit messages.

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


# Round 6 WS-C: generators, gates, test process, docs (4.0.1)

Choices WS-C made where the round-6 findings left one open; v4.0.0's behaviour is kept everywhere else.

- **The generator split** (`scripts/gen/lib/`) moved the code first, then gated it: the outputs are byte-identical
  (`gen/all --check` passed after each step), the validator's messages are unchanged, and `contract.mjs` re-exports the
  functions it exported before. `SOURCES`, the value predicates and the type mini-language share `lib/types.mjs`.
- **Gates on the generators**: ESLint's size gates cover `scripts/gen/**/*.mjs` (page.mjs already passed them); tsc
  checks `contract.mjs` and `lib/*.mjs` through `scripts/lint/tsconfig.gen.json` (node's types, pinned `@types/node`).
  `scripts/gen/page.mjs` is WS-A's file and has no `// @ts-check` yet (about 90 implicit-any errors under strict): it
  joins tsconfig.gen.json's include once it has one.
- **BUDGET_SAMPLES**: every payload the validator's BU1 check samples (extra_s 0) plus each action's empty payload with
  extra_s 2.5 and 500; a long uniform list is written `[1] * 1000`. `budget_s` must equal each row exactly (it does: the
  two formulas sum in the same order). `tests/fakes.py` has no formula of its own any more: FakeExtension records
  `budget_s`; the name `contract_wait_s` stays as an alias of it only because two WS-B tests (test_transport.py,
  test_context.py) still call it.
- **The typed boundary** (CT7) is generated, not used: WS-D binds it. Python can't type a call per action without
  overloads, and overloads must sit beside their implementation, so contract.py has Protocols with an overloaded
  `__call__` (`Ask[Ctx, Failed]`, `AskRaw[Ctx, Reply]`, `ReplyFields`), generic in the types shared/ may not import.
  Checked with mypy --strict: an `ask` implementation whose payload parameter is `Mapping[str, Any]` binds to
  `Ask[ToolContext, Failed]`, and a call with an undeclared payload key or a wrong-typed value is refused; today's
  `ask(payload: dict[str, Any])` does not bind (a TypedDict is not a `dict[str, Any]`), so WS-D changes that parameter.
  JS: tsc reads the typedefs of the unchecked contract.js, so `@param {import('../gen/contract.js').WaitForPayload} p`
  makes every read of `p` checked.
- **tools/list golden**: `tools_list.golden.json` lists every registered tool in registration order (hidden ones where
  they register) with its current description (the owner-approved v5.0 promise); docs.py takes the listed ones from
  `App.list_tools()`, so it no longer depends on `catalog.MODULES`.
- **The `~/` golden in CI**: when TMPDIR isn't under HOME (CI's /tmp, macOS's /var/folders), `scripts/test.sh` gives
  the Python tests `$HOME/bm-test.XXXXXX` (not hidden, so the path policy reads it), removed when the run ends.
- **TL1** (coordinator's finding): a target fails when one of its layer globs matches nothing; `?glob` marks an optional
  glob (none is); `scripts/test.sh list` checks nothing.
- **BASE-only checks**: test_golden_base.py's tool-coverage check went with them (test_tool_goldens.py checks every
  registered tool has goldens).
- **page-src coverage** is measured in bytes of each page function's source (comments included) from V8's block
  coverage, plus which page-src top-level functions ran. A navigation loses the document's coverage (Chrome swaps the
  renderer on a browser-initiated navigation), so it is taken before every navigation the bridge makes and every
  second; a page navigating by itself can lose up to a second of it. The bridge lives in `extension/test/chrome/`, not
  `test/harness/` as the finding said; the new helper is `test/harness/page-coverage.mjs`.
- **The PR mutation gate**: `mutate.py --only-touched BASE` diffs from where the tree forked from BASE (uncommitted and
  new files included) and runs a mutant when its file, `more` files or tests changed, its mutants.json entry is new or
  changed, a generator writing from its sources changed, or a non-test file of its target's test tree (a harness)
  changed; any change to mutate.py or test.sh runs all. CI's `mutants` job runs it on PRs into main (Linux and macOS,
  15-minute ceiling), all mutants weekly and on demand (both OSes); python-macos (3.13) runs M19*/M20*.
- **Release**: a CHANGES.md table row containing "pending" (any case) stops the release before the checks; the
  concurrency group is per tag and never cancels a run.
- **Docs**: architecture.md's §0, §4.8, §5 and §6 are above ("Design history"), with stubs left under the same numbers
  because tests and CHANGES.md cite them; `features/debug.js`'s row (and mutants M14a–c) follow WS-A's split at
  integration. The ESLint owner rule for `popup/` (WS-A's text) was not received: the coordinator applies it.
- **After the cross-review (xreview-r6-proc)**, kept as they are:
  - R3: `--only-touched` picks a mutant by its own file, tests, entry, generator and harness, not by everything its
    verdict depends on: a contract/limits.json edit that changes how a mutant's code behaves picks none. The PR job is
    advisory; the weekly run and the release run every mutant, so such a survivor still stops the release.
  - R4: when TMPDIR isn't under HOME, the Python tests' scratch dir is `$HOME/bm-test.XXXXXX`, removed by test.sh's
    EXIT trap; a run killed with SIGKILL (mutate.py's subprocess timeout) leaves it behind, to delete by hand.
  - Page coverage takes go over HTTP to one helper per Chrome (a second CDP client's coverage stop would stop it for
    every client of a page), whose url the bridge passes to a test's child processes in BM_PAGE_COVERAGE_TAKE. A take
    stops waiting for a page after 2 s, but folds the page's answer when it comes: Chrome resets the counts as it
    answers, so a dropped late answer was that page's coverage lost (why parity's DOM key cases read "never run").

# Round 6 WS-D: the typed boundary bound (4.0.1)

Types only: every tool and extension golden replays as before. Choices where the items left one open:

- **JS**: `registry.js` types its handler table as `{ [A in keyof Payloads]: (payload: Payloads[A], ctx) => unknown }`:
  a handler's payload type must accept its action's payload, and tsc fails a read of a key that type lacks. That alone
  can't tell apart two payload types that are assignable both ways (readConsole's and readNetwork's: only `tabId` is
  required), nor catch a handler typed `Record<string, any>`, so a CT7 check (extension/test/unit/contract.test.mjs)
  reads each handler's first `@param` and requires its own action's generated type (`<Action>Payload` or
  `Payloads['<action>']`, directly or through a typedef of gen/contract.js), and `@type {Handlers}` on the table. The
  wire boundary stays where it was: dispatch hands the payload as it came off the port (`Handler`'s `any`, documented)
  to that handler. Helpers several callers share take structural types derived from the contract (`services/report.js`
  `Call` is a `Pick` of the upload payload's change-report keys; `services/targets.js` `Query` a generic bound).
  `features/action/validate.js` `Query` is the payload after `normalizeAction`. Three reads keep a narrowing cast for a
  value already checked: `navigate`'s url and `type`'s text (validation), and dispatch's `payload.tabId` (`inPageCall`
  checked it is a number).
- **Python**: `ask`/`ask_raw`/`reply_fields` are the implementations bound to `Ask`/`AskRaw`/`ReplyFields`, so a payload
  built inline or as an annotated `<Action>Payload` is checked key by key. Replies are typed only half way: `ask`
  returns the extension's whole reply as it came (`dict[str, Any]`, or the `expect` type), and a typed `<Action>Reply`
  comes only through `reply_fields` (screenshot, download, run_script use it). Having `ask` filter every reply through
  `reply_fields` and return `<Action>Reply` would drop wrong-typed fields from what tools print: a behaviour change,
  not done in 4.0.1. Dynamic keys became literal-typed loops
  (`VIEWPORT_KEYS`, download's target, `EXPECT_KEYS`), the observe keys `schemas.add_observe` writing into an `Observe`
  TypedDict both payloads hold, and sheets' `_act` takes its keys as keyword arguments (same keys, same order).
  `browser_action` still passes its schema's arguments through (ST-E3 checks the keys at import): `is_action_payload`
  (a TypeGuard on the contract's keys) types it. `shots.capture` answers `ScreenshotReply | ExtFailure` (no casts).
  `ACTIONS`/`RULES` are typed by generated TypedDicts mirroring the validator's shapes (`ActionSpec`, `Budget`,
  `BudgetTerm`, `Rules`...; functional form where a key is a keyword: `is`, `except`); `highConfidenceDecisions` is an
  int (a count) though the validator only asks for a positive number.
- **page.mjs** is `// @ts-check` and in `tsconfig.gen.json` (WS-C's note): JSDoc types only; where tsc wanted a value
  it can't see is always there, the code reads it so (`body[body.length - 1]`, helpers' items from the map's entries,
  `?.`/`?? 0` on a map hit and a code point), its outputs byte-identical.
- **Mismatches found, kept as they are** (the server never sends them): an optional payload key may be `null` by the
  contract, but screenshot's `format`/`fullPage` and readConsole's `pageOnly` use destructuring defaults, which replace
  only a missing key (a null format is refused, a null fullPage answered as null, a null pageOnly reads as false).
  The tools read `tab_id` with `args.get` in four handlers (`args["tab_id"]` now, as the pipeline guarantees it).

# Round 7 WS-A: extension JS (4.0.2)

Items from quality/rescore6-js.md (J-1…J-5 as round7-spec.md names them, the rest by that file's item number, `md<n>`),
rescore6-structure.md S-4/S-5 and rescore6-tests.md T-3/T-4. Choices where an item left one open:

- **J-2** (download page mode): the script's own timeout is told apart by class (`ScriptTimeoutError`, a
  `TimeoutError` so the session is still dropped) and, since a Failure holds only its wire keys, by identity
  (`services/evaluate.js` `isScriptTimeout`), on both paths: the debugger's `script timed out ...` and the no-debugger
  `pageEval`'s own `executeScript` timeout. Any other timeout on the way (the 8 s attach, a host check) falls back to
  extension mode with what is left of the budget. run_script's own answers are unchanged.
- **J-1**: a merged entry takes its tab's domain at the load (about:blank's `''`, as a navigation there gives it);
  only a tab with no URL yet keeps the domain the events knew, else the stored one.
- **J-3** (tracking reports while the load keeps failing): `getTabTracking`, `getTabActivity`, `getStaleTabs` and
  `recordCleanupResult` first try the load themselves when the last one failed (its retry may be waiting out up to
  60 s of back-off while storage is back: cross-review risk 1), and refuse (`retryable: true`) only when that fails; `getDecisionLog`/`getDomainStats` read their own storage keys and
  answer as before; the checkpoint alarm still counts survivals from the provisional entries (it answers nobody, and
  skipping it would lose those counts too).
- **J-4/md9**: page mode reads through `page-src/lib/body.js` (`readCapped`, `textStart`), the same rule as the worker's
  reader; the page answer marks a stopped read `stopped` (not `cut`: a lib helper has that name, and the line grammar
  would copy it into pageDownload). An HTTP error's quoted text reads at most 4 bytes per quoted character. The
  reader is written twice, `src/features/download.js` `readCapped` and `page-src/lib/body.js` (page code must be
  self-contained); after the cross-review they agree on a body-less answer too (read whole), pinned by a component
  test that runs the page's on the worker's fake answer.
- **md3** (checkpoint alarm): kept in worker.js (the entry may use chrome.alarms, layers.test.mjs); made only when
  `chrome.alarms.get('checkpoint')` finds none with its period. A lookup that throws makes it again (as every start did
  before). FakeChrome has no `alarms.get`: the test (dispatch-alarms-child.mjs) gives its fake one.
- **md6**: the offscreen path (save scroll … restore) runs one at a time per tab; the on-screen path doesn't touch the
  saved slot and isn't queued. A capture that waited `OFFSCREEN_SHOT_MS` (one capture's budget) for its turn is
  refused (retryable) without touching the page (cross-review risk 2): its own capture after that wait could outlive
  the server's IPC wait (SHOT_S + LOAD_WAIT_S), whose resend would queue a third.
- **md11**: runtime messages run as the popup only when `sender.url` is under `chrome.runtime.getURL('/')` (the popup,
  also opened in a tab as the smoke test does); anything else gets no reply, like an unknown action.
- **md18**: a write caches a key only when no change to it was reported while storage took it; in Chrome (and
  FakeChrome) a write's own change event usually lands before its promise, so a write now mostly leaves the next read to
  storage. Correct over fast: no key has a hot read path.
- **S-5**: `page.mjs` refuses a shared helper named only on a line starting with `//` inside an item (helpers too),
  where a use in a multi-line template string would be missed. No page-src source had one; the generator's fixture
  comments were reworded.
- **T-4**: popup.test waits for the tracking-derived views (a numeric stale count, or the error the list or a toast
  shows) and for each view's button to be active (Hogs: its memory read in); the render wait now fails instead of being
  swallowed. parity's children wait until the worker posted identify and its chrome.* calls stopped for 150 ms.
- **Kept as they are (4.0.1's behaviour):**
  - md7 (`getTabsWithMemory`: budget `DEFAULT_S`, `resend: "safe"`): a contract change (contract/actions.json), BASE's,
    and its worst-case note documents it.
  - md14 (the popup's `{ action, ...payload }` envelope): latent only (the popup never sends `action`); changing it
    changes what every extension page sends, the smoke test's included. `action` stays unsendable from the popup.
  - md16 (`PY_SHAPES` in scripts/gen/lib/render.mjs): WS-C's generator.
  - md17 (worker-lifetime module state, tests in child processes): a `reset()` would be test-only API in production
    modules; the children work.
  - md19 (`domainStats` unpruned): pruning by recency needs a per-domain time in the stored stats, which
    `getDomainStats` answers (a reply change); not done.
  - The `worker.js` use of `chrome.runtime.onMessage`/`chrome.alarms` (§1.4's "only platform/") stays as the layers
    test allows it; page-src's unnamed literals stay (page-src is outside `no-magic-numbers`).
# Round 7 WS-C: generators, process, test infrastructure and docs (4.0.2)

Choices WS-C made where the v4.0.1 rescore's findings left one open; 4.0.1's behaviour is kept everywhere else.

- **The contract split (S-1)**: the data module keeps its name, `browser_manage/shared/contract.py` (so the host's
  imports and `shared/{runtime,wire}.py`'s `.contract` stay as they were), and the typed boundary goes to
  `browser_manage/gen/contract_types.py`: `gen/` is generated and server-only, `shared/` is what the host copies, so the
  generator's copy rule ("every `shared/*.py`") needed no exception. The old names could not stay importable from
  `shared.contract` as re-exports: the host copy can't import a server-only module, and a guarded or deferred import
  is a lazy one. So 13 `tools/` modules (and `tests/fakes.py`, two generator tests) import the TypedDicts from
  `gen.contract_types`, one import line each, split from the line that imports the data. The shapes `ACTIONS` and
  `RULES` are typed by stay in the data module (`transport/budget.py` and the host read those tables).
  `PAYLOAD_SCHEMAS` (the largest table, used only by the server's `browser_action` schema and `FakeExtension`) and
  `BUDGET_SAMPLES` (a test table) move with the types. The data module is 1,227 lines (3,091 before).
- **architecture.md as a table of short invariants (S-3)**: a module row whose invariants ran past about 250
  characters says `C1–C10 (below)`, and the invariants follow the table one a line, IDs still in bold where they are
  defined (CT6 reads them; no test title changed). CP2 kept its one ID: its three offscreen steps are a sub-list, and
  why each step exists (the scroll event for a pinned pane, the resize `captureBeyondViewport` fires, the settle frame)
  stays in "Crop follow-up" above, which the row now points to. History taken out of the reference, kept here: the
  envelope alternative D2-B was rejected because it buys nothing the dispatch invariant (DI2) doesn't and would put the
  host and every reply on the rewrite's critical path; `scripts/gen/page.mjs` is BASE's gen-page.mjs, moved, with the
  same grammar and errors; BASE's popup was 463 lines on module state; BASE's 52–65-line in-page functions were split
  into page-src lib helpers to pass §3.8.
- **Insider vocabulary (S-5)**: architecture.md now says once, in its Basis paragraph, what BASE, "(r5)", "(r6)" and
  D1–D14 are, and its §5–6 stub names every decision the code's comments cite (D4 and D8 added). "spec §" became
  "architecture.md §" in WS-C's files (the generators and their outputs, test.sh, the lint config, the harnesses,
  fakes.py, the golden harness, ci.yml). The other files that say "spec §" (extension/src, page-src, the server, the
  host and most test headers, which README's test table copies) are WS-A's and WS-B's: the coordinator runs the same
  sed over them at integration, then `scripts/gen/all` (README's table). This file keeps "the spec": its sections
  are history, written against the rewrite spec architecture.md grew out of.
- **Release provenance (T-4)**: `scripts/check_release.py` (tested by `test_release_gate.py` through an injected
  runner, so the gate is no longer untested inline shell) runs in a `provenance` job beside `checks`, and a
  `capture-macos` job runs capture.test on the runner's Chrome; `publish` needs all three. Side by side rather than
  first: a release waits for the slower of CI and the checks, not their sum, and nothing is published before both
  pass. "Successful" is the CI run's own conclusion, so a red job blocks a release until it is re-run green; the
  report-only page-coverage job can't be that job (continue-on-error, below). On main = reachable from origin/main (`git merge-base --is-ancestor`, main fetched with
  `fetch-depth: 0`); git or gh unable to answer fails closed. A commit inside a rebase-merge has no CI run of its own:
  tag the head (docs/releasing.md). The order inside `checks` (tag/CHANGELOG, sign-off, test.sh all, mutants, zip,
  smoke on the unzipped zip) and `publish` (draft, compare, publish) is unchanged.
- **Floors and page coverage (T-5)**: the floors are 4.0.1's CI measure minus 2 (Linux, the job that enforces them:
  JS lines 98.65 → 96, branches 92.34 → 90; Python 94.9 → 93), with JS branches gated for the first time. The page
  coverage helper asks every page at once (it asked one after another, each up to 2 s), a take asked for before a
  navigation waits up to 10 s for the answers (it gave up at 2 s and the test navigated, losing the page's counts),
  and the end waits for every answer still out (up to 10 s; it waited 2 s), the test's flush waiting 25 s for the
  file. A page that navigates by itself can still lose up to a second (the timer's take); a floor for page-src is
  left until CI has measured with this helper (architecture.md §4.6; D14 asked for one after a measured run, and
  every earlier measure dropped answers, so it stays report-only meanwhile).
- **Mutants as required checks (T-5)**: recommended; the owner decides. On PRs into main since the job got its matrix: 8 jobs, 7 green in
  3–6.5 minutes, one red (C2 pointed at a test Linux skips: the gate catching a real misconfiguration), no flake; the
  weekly run green. A PR that touches nothing a mutant uses runs none and passes, so the checks cost a PR little.
  ci.yml and §4.7 recommend it; adding the two contexts to main's protection is the owner's call (GitHub settings).
- **Tool goldens a CHANGES.md row names (T-5's weak oracle)**: such a case used to be let differ in any way; it now
  replays as the new form written for it in `test_tool_goldens.py` `NEW_FORM` (a check of the replay), as the
  extension side's `dispatch-goldens.test.mjs` already did. A named case without a form, a form no row names, or a
  row naming a case that doesn't exist fails the replay. No row names a tool golden case today, so nothing replays
  differently; mutant M34 keeps the harness strict.
- **Python's 40 lines (structure and process nits)**: architecture.md §3.8, CONTRIBUTING and CLAUDE.md promised
  functions of at most 40 lines, but only ESLint counted lines; ruff's PLR0915 counts 50 statements. A new
  `scripts/lint/py_sizes.py` (lint target) counts a function from its `def` to its last line, as ESLint does, over the
  server, the host and scripts/ (generated files and tests left out). The one function over, `scripts/mutate.py`
  `main` (43), lost its argument parsing to `parse()`. A new module of a workstream with a longer function fails lint
  until it is split.
- **Mutant IDs (process drift)**: round 6's P4, J6, C1 and C2 are M29–M32 (C1 and C2 named `platform/cdp.js`
  invariants too); M33a/b (the release gate) and M34 (the tool goldens' new-form rule) are WS-C's; architecture.md
  §4.7 lists every row. The mutants WS-A and WS-B name in round 7 take M35 on.
- **Docs drift (the rescore's process and structure lists)**: §1.4 says what the code does (the entry keeps
  `chrome.runtime.onMessage` and `chrome.alarms`, the popup `runtime.sendMessage`; no ESLint owner names them, since
  WS-A's round-7 work may move the checkpoint alarm), §2.3 names the untyped tool arguments as the known gap until
  v5.0, "no test reads source text" names the checks that read it on purpose, open question 2 is marked settled, and
  CLAUDE.md's roadmap ticks what ships (activations and focus time, the cached domain on close, the two handlers,
  `browser_record_cleanup`, the popup's temperature badges).
- **Review of WS-C (xreview-r7-proc)**: B1, the provenance gate counted a green `pull_request` run, which lists the
  PR head's SHA but tests `refs/pull/N/merge` with the PR's ci.yml: only push, weekly and dispatched runs (the
  commit's own tree) count now (`OWN_TREE_EVENTS`), pinned by a test and mutant M33c.
  N5: a tag pushed together with main can ask before GitHub lists main's push run; the gate now waits up to
  `APPEAR_S` (10 minutes) for a run to appear, so a commit CI never ran on fails after 10 minutes, not an hour.
  R1: the CT7 check also pins the data module's TypedDicts to the 11 shapes (and their `_<Name>Required` bases) and
  forbids `overload`, `Protocol` and `TypeVar` in it; proven on regenerated copies with an extra TypedDict and with a
  TypeVar plus `@overload` (both passed before).
  R2: test_release_gate.py reads release.yml and fails when publish doesn't need provenance, checks and capture-macos,
  or when provenance stops running both checks or capture-macos stops running capture.test (no YAML library: the
  jobs are split at their two-space keys).
  R4: CI's report-only `page-coverage` job is `continue-on-error`, so a flake there leaves the run green and can't
  block a release (test_release_gate.py checks the flag on every job it names report-only).
  Nits: §4.7 and ci.yml recommend the mutants checks as required (the owner decides) instead of saying they are;
  CP2's clip case keeps "open shadow roots included".
# Round 7 WS-B: Python (4.0.2)

The v4.0.1 rescore's Python items (quality/rescore6-python.md, P-1..P-5 and the per-axis lists; S-2, S-4, T-3, T-5's
host-wire oracle). Each behaviour change is a CHANGES.md row; where an item left a choice open:

- **P-1 (folder-mode download)**: a server-picked name with a code or script extension gets `.download` appended (as
  Safari does) rather than being refused, so the download still lands; the list is the rescore's plus the same kinds
  (`.pyo .pyw .pyd .node .pm .tool`) and, after the cross-review, the names Bun/tsx/Deno and Lua resolve by
  themselves (`.ts .tsx .mts .cts .jsx .lua`), case-folded, checked after the MIME's extension is added; names tools
  run without an extension (`Makefile`, `Rakefile`) are the limit. A download into a folder never replaces a file,
  `overwrite` or not: refused with a text naming the remedy (`out_path=<path>` and `overwrite=true`), not uniquified
  to `name (1).ext` (no silent pile of copies, and the result's path stays the one the server named); the path policy
  judges the name first, as 4.0.1 did, so a refused name's existence isn't revealed. A full `out_path` keeps 4.0.1's
  naming and `overwrite`. The two golden cases this changes have their new form in `test_tool_goldens.py` `NEW_FORM`.
- **P-2 (cancel)**: the one funnel is `tools/context._ask_raw`: once the call's flag is set it answers `cancelled: the
  call was cancelled or the session ended` (`retryable: true`) without sending. Sheets turns that into its usual
  read-back failure text (the flag isn't carried there: the client is gone anyway). The one exception (cross-review
  B1): Sheets' Escape out of the name box or a cell editor it typed into goes through `cleanup_raw`, which skips the
  flag, so a cancelled call never leaves an editor open holding a keystroke that the user's next click would commit.
- **P-4 (PR tabs)**: a PR tab is a page on github.com (or www.github.com) with `/pull/` in its path; gh is asked only
  about `/<owner>/<repo>/pull/<n>`. GitHub's own `/pull/new/<branch>` stays an open PR tab gh isn't asked about, as in
  4.0.1 (`[R6-PY-E2]` pins it), rather than becoming a `keep` tab that the duplicate rule could offer for closing.
- **S-2**: `contract/sub_actions.json` is in the tools/list order (the coordinator's call), so the enum is
  `list(SUB_ACTIONS)`; the extension goldens, tool goldens and the js target were unchanged by the reorder. The
  reverse check: every action payload key must be sent, either a schema property passed through (the tool's own
  arguments, NOT_PAYLOAD, never count) or a key the handler sets itself (`tabId`, `allowFocus`, the observe keys);
  both checks are `check_schema`, run at import and tested (mutant M40).
- **S-4**: `bm seed-kept` skips what `rules.browserPage` names (pattern and `except`, as `core/urls.js isBrowserPage`)
  plus extension pages (the rule doesn't name `chrome-extension:`).
- **Type safety 2**: `Tab`'s fields that `tab_list` doesn't check are typed `object` (a reader checks before relying
  on one) instead of dropping wrong-typed fields from the rows, which would change what the listings print for odd
  rows; `[R7-PY-T2]` checks every declared type against `tab_list`'s output for odd values, and found a bool `id`
  passing as an int (now dropped). `transport/profiles.read_registry`'s cast stays: `decode_entry` checks every
  `ProfileInfo` field's type (a bool `pid` passes `int`, and `host_running` refuses it).
- **Kept as in 4.0.1**:
  - Security 4 (`browser_upload` sends the path it checked, not `realpath`): sending the real path changes the
    payload wherever the path holds a link (macOS's `/var` → `/private/var`, so the upload goldens differ on a
    TMPDIR there) and the uploaded file's name when its last part is a link. The documented trade-off stays: the
    in-page fallback reads through the held folder.
  - Type safety 1 (per-tool argument TypedDicts) needs generated types from the input schemas: v5.0's tool cleanup.
  - Type safety 3/4 (`Sent`, `Report`): typing `Sent` as `Reply | Literal[TIMED_OUT]` means `from_wire` inside
    `_exchange` and `send_to`'s other answers (`host_down`, `host_gone`, the folder refusals, the recovery's resends)
    built as `ExtFailure`, through `after_timeout` and `skew_hint` and the transport tests that read those dicts: a
    rework of the client for a nit, not done in a fix round. `Report = JSON | Failed` with a JSON alias that still
    holds `dict[str, Any]` (the reports' rows) would admit what it admits now.
  - Type safety 5 (a mypy pass at Python 3.9): the pinned mypy 2.4.1 refuses `--python-version 3.9` ("must be 3.10 or
    higher"); the py39 target (the host's modules and tests run under 3.9) stays the guard.
- **install.sh**: the manifest's old file (or a link planted at its name) is removed, then the file is made anew
  under noclobber; not a temp file moved over it (`mv` onto a link to a folder moves into that folder). Out of scope:
  a link to a device or FIFO planted between the `rm` and the write is still written through (noclobber refuses only
  regular files and missing targets), by whoever can already write in the browser's own NativeMessagingHosts folder,
  and the manifest holds nothing secret.
- **No CHANGES row** for a call the closed pool can't take (only after the session ended: no client sees it), the
  folder-walk descriptor fix and prune's removal of an old overwrite temp file (the server's own run-dir files), and
  install.sh's manifest write (an install step, not a tool's answer).
