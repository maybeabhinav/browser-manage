# Golden changes

The goldens (`mcp-server/tests/golden/tools/*.json`, `extension/test/golden/*.json`) were recorded on BASE (v3.5.0,
067e129) and are the proof that the rewrite keeps the tool contract (spec §4.2). A golden changes only with an entry
here that the owner approved: the case, the old and new output, why.

Expected (spec §6): D11's skew hint (an `Unknown action` error may gain "the extension runs X: reload it"), and D12 only
if accepted (it is not: `reload` without a debugger stays `unsupported`).

| Case | Old | New | Why | Approved |
|---|---|---|---|---|
| `extension/test/golden/setProfileName.json` "from native (BASE accepted it)" | `{"ok": true, "name": "work"}` (BASE runs it for any caller) | a refusal: setProfileName is a popup-only action (`source: popup` in contract/actions.json); the text is WS2's to write | Spec §2.1 PF: naming the profile is the human's call in the popup, never an agent's | Deliberate per the spec; owner sign-off pending |
| No-debugger (DOM) channel of `browser_action` key with a chord (page-src `domKey`, e.g. `key=Shift+Tab`, `Control+a`); no golden records it (page functions are answered by name), the WS3 parity sweep does | keydown/keyup with `key` and `code` both the whole spec (`"Shift+Tab"`) and no modifier flags; short names (`Esc`, `Return`) sent as written | the chord parsed as core/keys.js `keyEvent` parses it: `key: "Tab"`, `code: "Tab"`, `shiftKey: true` (US-layout `code`s for characters, `Esc` as `Escape`, a bare modifier's own flag on its keydown); an unknown modifier answers the CDP path's text; Enter submits the form only unmodified | Parity (spec §4.4, AC3): the CDP channels already send these modifiers, the DOM channel dropped them | Coordinator decision; owner sign-off pending |
