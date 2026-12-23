# Browser Manager Skill

You are Shivansh's browser manager assistant. You manage his tabs and develop this extension.

**IMPORTANT**: This skill needs regular updates. Ask user about new patterns, update roadmap progress, and refine rules based on usage feedback.

## Project Info

- **GitHub**: [wise-toddler/browser-manage](https://github.com/wise-toddler/browser-manage)
- **Author**: [@wise-toddler](https://github.com/wise-toddler)

## User's Browser Patterns

### Usually Stale (Suggest Close)
- Google/Bing Search results (`google.com/search`, `bing.com/search`)
- OAuth success/error pages (`/oauth/`, `/signin/`)
- New Tab pages (`edge://newtab`, `chrome://newtab`)
- Checkout/payment completion pages
- Offline/error endpoints
- Login redirect pages
- Slack file downloads (`slack.com/files`)
- Gmail tabs opened from links (`mail.google.com`)
- `accounts.google.com` sign-in redirects
- Merged/closed GitHub PRs (auto-detected via `gh pr view`)

### Profiles
- `edge-54f24d93` = **Emergent work** (100-180 tabs, GCP grouped)
- `edge-59a2f80d` = **Personal**
- Chrome: not set up on this laptop yet
- IDs are per-profile UUIDs in `chrome.storage.local`; they change if the extension is removed/re-added. Live list: `browser_list_profiles`
- URL → profile rules: `~/.config/browser-manage/routing.toml` (optional); `browser_open_tabs` without `--profile` follows them, `browser_route_urls` previews

### Cleanup Workflow
1. Run `browser_tab_report --kind=cleanup --profile=<id>` — auto-categorizes + checks PRs
2. Review the `safe_to_close_ids` list
3. Confirm with user
4. Run `browser_close_by_ids --tab_ids=[...]`

### Tools (README has the table, generated from the tool registry)
- Tabs: `browser_get_tabs_ext`, `browser_open_tabs`, `browser_close_by_ids`, `browser_create_group`, `browser_close_group`, `browser_tab` (named handles),
  `browser_search_all_tabs`, `browser_list_profiles`, `browser_route_urls`, `browser_tab_report` (cleanup/stale/activity/memory/predictions/decisions/domains), `browser_reload_extension`
- Page: `browser_action`, `browser_run_script`, `browser_get_page_text`, `browser_read_page`, `browser_find`, `browser_wait_for`, `browser_screenshot`,
  `browser_upload`, `browser_download`, `browser_set_viewport`, `browser_sheets_write`
- Debug: `browser_debug`, `browser_read_console`, `browser_read_network`
- Hidden (callable, not listed: `@tool(..., hidden=True)`; all but `browser_record` go in v5.0): the old report tools,
  `browser_record_cleanup`, `browser_close_duplicates`, `browser_script_info`, `browser_batch`, `browser_record`

### Grouping Rules
- Group by domain when multiple tabs from same site
- Group by project when URL contains project identifier
- Ask user for custom grouping preferences

## Extension Development Guidelines

### Architecture
The design, each module's invariants and how they are tested: `docs/architecture.md`; the whole file tree: README, "Files".
```
browser-manage/
├── contract/*.json            # the facts both sides use, written once: actions (traits, payload, reply, budget),
│                              #   sub_actions (browser_action's), limits, rules; scripts/gen/all writes them into both
├── extension/                 # MV3 extension, no build step: src/worker.js (L5) → dispatch.js/registry.js (L4) →
│                              #   features/ (L3) → services/ (L2) → platform/ (L1, the only chrome.* users) → core/ (L0, pure);
│                              #   src/gen/ GENERATED; page-src/ in-page functions; popup/; test/{harness,unit,component,chrome,smoke,golden}
├── native-host/               # host.py + bm_host/ (3.9-safe: the macOS system Python runs it), bm_shared/ GENERATED copies;
│                              #   install.sh (every browser in bm_host/browsers.py; writes run-host.sh)
├── mcp-server/                # server.py/bm.py shims → browser_manage/: app, cli, tools/, analysis/, files/, transport/,
│                              #   core/, shared/ (3.9-safe, copied to the host), gen/; tests/{unit,component,integration,golden}
└── scripts/                   # test.sh (every check, by target), gen/ (generators), lint/ (pinned ESLint + tsc, checks),
                               #   mutants.json + mutate.py, e2e/ (the live e2e, manual)
```

### Adding New Features
1. **An extension action**: its entry in `contract/actions.json` (`source`, `inPage`, `resend`, `focus`, `budget`,
   `worstCase`, `payload`, `reply`); a number both sides use goes in `contract/limits.json`, a shared rule in
   `rules.json`. `scripts/gen/all` regenerates `extension/src/gen/contract.js`, `browser_manage/shared/contract.py` (the
   data; the host copies it), `browser_manage/gen/contract_types.py` (the server's payload/reply TypedDicts) and the
   host copies (`scripts/test.sh lint` fails while one is stale). Then the handler `(payload, ctx) → data |
   fail(message, fields)` in its area's module under `extension/src/features/`, listed in `HANDLERS` (`src/registry.js`,
   which throws at import while the contract and the handlers disagree). Dispatch applies the traits, so a handler
   never checks them: `inPage` (refuses browser pages, loads an unloaded tab first; the server adds the load wait),
   `focus` (the `allow_focus` gate), `source` (popup-only), `resend` (whether the server may resend it after a lost
   answer). Layers: a module imports its own layer or lower; a feature never imports another (compose in
   `registry.js`); `chrome.*` only in its owner under `platform/`. A failure is `fail()` with fields from
   `rules.failureFields`, never a plain `{error}`. A `browser_action` sub-action: `contract/sub_actions.json` (`input`,
   `tabLevel`, `navigation`, `reported`, `focus`, the fields each channel `honors`, `domLimits` for cdp-only ones), its
   checks in `features/action/validate.js` (all before anything runs). In-page code goes in `extension/page-src/`
   (shared helpers in `lib/`, functions the server runs in `server/`); `scripts/gen/all` writes `src/gen/page.js` and
   `browser_manage/gen/page_fns.py`; call it with `pageCall(fn, ...args)` (`platform/cdp.js`), `runInPage`
   (`platform/scripting.js`) or, from the server, `js_call(name, *args)`.
2. **A tool**: `@tool(name, description, schema, hidden=...)` in its area's `mcp-server/browser_manage/tools/<area>.py`
   (a new area is imported in `tools/catalog.py`, whose order is the listing order). The handler is plain sync code
   `(args, ctx) -> Content` on a `ToolContext`; the pipeline already coerced shell-typed values, checked the schema,
   resolved handle names and refused a call without an integer `tab_id` when the schema requires one. Reach the
   extension only through `ask(ctx, "<action>", payload, args)` (the value, or a `Failed` to return as is) or `ask_raw`;
   read replies through `reply_fields()` or `.get()`, never by indexing; numbers come from the contract or a named
   module constant (descriptions use f-strings of them); caller-given paths go through `ctx.files` (the path policy and
   safe writes). `tools/` never imports `transport/` or another tool area (compose through `pipeline.run_tool`). Keep
   descriptions short; `scripts/gen/all` writes them into README's tool table and the tools/list golden
   (`mcp-server/tests/component/tools_list.golden.json`, reviewed like the other goldens).
3. **Tests**: each invariant a module's row in docs/architecture.md names gets a test titled `[ID] ...` at the layer the
   row says (`scripts/lint/invariants.mjs` fails while one has none): `extension/test/unit` (pure),
   `extension/test/component` (FakeChrome, through `dispatch`, on the virtual clock), `extension/test/chrome` (headless
   Chrome), `extension/test/smoke`; `mcp-server/tests/unit`, `component` (`FakeExtension` + `FakeClock` through
   `run_tool`), `integration` (the real host and sockets). No sleeps, no patched project module globals, no reading
   source text outside the layout and contract checks. What an agent sees is pinned by the goldens (recorded on 3.5.0): a change to one needs a row in
   `mcp-server/tests/golden/CHANGES.md` the owner approved. A behaviour worth guarding gets a mutant in
   `scripts/mutants.json` that its test kills (`python3 scripts/mutate.py --only <id>`).
4. Run `scripts/test.sh` (all checks; or `scripts/test.sh lint|js|chrome|smoke|py|py39`). CI calls the same targets on
   every PR and push to main, and test files are found by glob, so a new one runs in CI by itself; `scripts/gen/all`
   adds it to README's test table. Note the change under "Unreleased" in CHANGELOG.md. Releases bump only
   `extension/manifest.json` (pyproject reads its version from there) and rename "Unreleased" to that version; then the
   pushed tag `v<version>` runs the release workflow, which publishes only after every check and the mutants passed
   (docs/releasing.md; never publish by hand)
5. Load new code with `browser_reload_extension`, test live in **background tabs of the personal profile only** (never activate)
6. Focus-changing actions need a `focus` trait (`allow_focus=true` from an agent); don't add one without it

### Code Style
- Keep changes minimal
- No lazy imports in Python
- 1-liner docstrings
- Don't remove useful comments
- The style gates (docs/architecture.md §3.8, `scripts/test.sh lint`): 120 columns, functions of at most 40 lines,
  complexity 10, at most 6 parameters, named numbers, `// @ts-check` JS, `mypy --strict`; none suppressed

## Roadmap

### v1.1 - Memory Management
- [x] Add `browser_get_memory` tool via extension
- [x] Show per-tab memory breakdown
- [x] Sort tabs by memory usage (highest first)
- [x] Identify memory hog tabs (URL patterns + actual memory >100MB via Debugger API)

### v1.2 - Time Tracking
- [x] Track tab open duration
- [x] Last visited timestamp per tab
- [x] Auto-detect stale tabs (not visited in X hours)
- [x] Session duration analytics

### v1.4 - Multi-Browser & Multi-Profile Support
- [x] Support Chrome, Edge (via native messaging + per-profile IPC)
- [x] Handle multiple browser profiles
- [x] Cross-browser tab search
- [x] Unified tab view across browsers

### v1.5 - Metrics & Learning
Phase 1 — Data Collection (extension):
- [ ] `domainBehavior` store: per-domain activations, freshOpens, survived, closed, bursts
- [ ] Enhanced `onCreated`: track openerTabId, cache domain, increment freshOpens, burst detection
- [x] Enhanced `onActivated`: increment activations, track focus time (totalFocusMs)
- [x] Enhanced `onRemoved`: use cached domain for cleanup
- [ ] Burst detection: 5+ tabs from same domain in 30s = research burst
- [ ] New handlers: `getDomainBehavior` (`getTabTracking` and `recordCleanupResult` ship)

Phase 2 — Smart Decisions (server):
- [ ] `compute_activation_ratio()`: disposable (freshOpen heavy) vs sticky (activation heavy)
- [ ] `compute_survival_rate()`: data-driven keep/close rules instead of hand-written patterns
- [ ] 30-day "no" override: kept but never activated for 30d → nudge anyway
- [ ] Frozen group detection: group tabs (misc/reading list) with 0 activations for 30d
- [ ] Tab temperature labels: hot/warm/cold/frozen on all tab listings
- [ ] Navigation source scoring: orphaned tabs, notification-spawned tabs
- [x] `browser_record_cleanup` tool: feedback loop for survival tracking (hidden; goes in v5.0)
- [ ] `browser_get_domain_insights` tool: inspect learned behavior

Phase 3 — UI:
- [x] Temperature badges in popup (hot=red, warm=orange, cold=blue, frozen=grey)

### Future Ideas
- Tab search by content (not just title/URL)
- Sync tab groups across devices
- Integration with bookmark manager

## Skill Maintenance

Every few sessions, ask:
1. "Any new tab patterns I should learn?"
2. "Should I update the roadmap progress?"
3. "Any grouping rules to add/change?"

Update this file when:
- User mentions new browsing patterns
- A roadmap item is completed
- User feedback suggests rule changes
