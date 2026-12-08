# Browser Tab Manager - MCP Server + Extension

Control browser tabs across Chrome and Edge profiles from terminal/CLI via MCP.

## Architecture

```
┌─────────────┐     ┌─────────────┐     ┌──────────────┐     ┌─────────────┐
│  Claude /   │────▶│ MCP Server  │────▶│ Native Host  │────▶│  Browser    │
│  LLM        │     │ (Python)    │     │ (Python)     │     │  Extension  │
└─────────────┘     └─────────────┘     └──────────────┘     └─────────────┘
                          │                                         │
                     File IPC (per-profile)                    Chrome APIs
                          ▼                                         ▼
              /tmp/tab-manager-{browser}-{profile}-*.json    tabs, groups,
              /tmp/tab-manager-registry.json                 memory, debugger
```

## Available MCP Tools

| Tool | Description | Backend |
|------|-------------|---------|
| **Tab Management** | | |
| `browser_get_tabs_ext` | Get tabs with Chrome IDs, filter by `group` / `url_contains` (supports `--profile`) | Extension |
| `browser_close_duplicates` | Close all duplicate tabs + new tab pages | Extension |
| `browser_create_group` | Create named/colored tab groups | Extension |
| `browser_close_group` | Close every tab in a named group | Extension |
| **Memory** | | |
| `browser_get_memory` | Per-tab JS heap via Debugger API + hog detection | Extension |
| **Time Tracking** | | |
| `browser_get_tab_activity` | Open duration, last visited, idle time per tab | Extension |
| `browser_get_stale_tabs` | Find tabs idle longer than threshold | Extension |
| **Multi-Profile** | | |
| `browser_list_profiles` | List all connected browser profiles with display name | Registry |
| `browser_route_urls` | Dry run: which profile `routing.toml` sends each URL to | Server |
| `browser_search_all_tabs` | Search tabs across all profiles | Extension |
| **Page automation** (background tabs, no focus) | | |
| `browser_read_page` | Role/name tree with stable `[ref=N]` | Extension |
| `browser_find` | Elements matching words, with refs | Extension |
| `browser_get_page_text` | Readable text (article/main/body) | Extension |
| `browser_action` | click/type/key/scroll/navigate/back/forward by ref, selector or x,y (keys like `Shift+Tab` use real CDP input even on hidden tabs) | Extension |
| `browser_wait_for` | Wait for selector/ref/text/URL (or gone) | Extension |
| `browser_upload` | Set files on `<input type=file>` | Extension |
| `browser_sheets_write` | Write Google Sheets cells in a background tab, verified by read-back (ok only if every cell landed) | Server |
| `browser_run_script` | JS in page context, logged: last expression, top-level `await`/`return`, promise results awaited, `timeout_ms` (8s default, 60s max), wakes sleeping tabs | Extension |
| `browser_screenshot` | Viewport, element crop (`selector`/`ref`), `clip` box, or full page in 8000px tiles; hidden tabs too | Extension |
| `browser_set_viewport` | Emulate width/height/dpr/mobile (stays until `reset=true`) | Extension |
| `browser_open_tabs` | Open URLs, optionally into a group; returns `[{tab_id, url, group_id}]` JSON | Extension |
| **Debugging** | | |
| `browser_debug` | Start/stop console + network capture (infobar shows while on); `duration_ms` = one-shot | Extension |
| `browser_read_console` / `browser_read_network` | Read captured logs / requests, response bodies; console hides extension/browser noise unless `page_only=false` | Extension |
| **Orchestration** | | |
| `browser_batch` | Run several tool calls in one round trip | Server |
| `browser_record` | Record screenshots of a tab's actions, export GIF | Server |
| `browser_reload_extension` | Reload extension code from disk | Extension |

Note: before #55 (2026-10-19), typing several refs into the Sheets name box could leave junk *named ranges* (e.g. `A1F25H25I25J25`) in sheets edited with `browser_action`; check Data > Named ranges there. `browser_sheets_write` only presses Enter once the name box holds exactly the requested ref.

Focus-changing calls (`activate`, `open_tabs active=true`) need `allow_focus=true`.

All extension-based tools take `--profile`: the name you gave the profile in the popup (e.g. `--profile=work`, set it in the field next to the profile badge) or its ID (`edge-54f24d93`). Leaving it out fails at once with the list of connected profiles.

## Setup

### 1. Install Extension
1. Open `edge://extensions`, `chrome://extensions` or `brave://extensions`
2. Enable "Developer mode"
3. Click "Load unpacked" → select `extension/` folder
4. Repeat for each browser profile you want to manage

Developer mode is per profile. A profile with it off disables the unpacked extension on the next reload (`browser_reload_extension` included), and that profile drops out of `browser_list_profiles` until you turn it back on.

On Linux, `--load-extension=/path/to/browser-manage/extension` in the launch flags of Brave or Chromium (e.g. `~/.config/brave-flags.conf`) loads it in every profile at start instead. Google Chrome 137 and later ignores that flag; load unpacked there.

### 2. Install Native Host
```bash
cd native-host
./install.sh            # extension id derived from ../extension's path
./install.sh <ext-id>   # or the id chrome://extensions shows
```
This registers the native messaging host for every Chromium-family browser found on the machine (Chrome, Chromium, Brave, Brave Origin, Edge; Linux and macOS). Unpacked extensions get their id from the directory path, so the browser must load the extension from that same path. The manifest points at a generated `native-host/run-host.sh` that pins the `python3` found at install time (a browser started from the Dock or an app menu has a minimal PATH).

Re-run `install.sh` after pulling an update that touches `native-host/` (the manifest path and launcher are generated, and `host.py` no longer carries a machine-specific interpreter path).

A Brave profile registers as `brave-<id>` even though Brave's user agent says Chrome: the extension reads its brand from the UA client hints (`navigator.userAgentData.brands`) and from `navigator.brave`, both available to its service worker.

### 2b. Firefox family (Firefox, Mullvad Browser)

The same sources run in Firefox 140+ (tab groups and the built-in data consent need it) from a separate manifest (`extension/manifest.firefox.json`, gecko id `tab-manager@browser-manage`).

1. Run `extension/build-firefox.sh`. It stages the build in `dist/firefox/`.
2. Run `native-host/install.sh`. It writes the host manifest to `~/.mozilla/native-messaging-hosts/` on Linux and to `~/Library/Application Support/Mozilla/NativeMessagingHosts/` on macOS. Mullvad Browser reads the Mozilla path too.
3. Install the add-on. Pick one:
   - **Signed (release Firefox):** install the signed `.xpi` from the project's releases. The maintainer makes it once per version with `build-firefox.sh --sign`, using the AMO API credentials of the account that owns the add-on id (`WEB_EXT_API_KEY`, `WEB_EXT_API_SECRET`).
   - **Unsigned from source (Mullvad, ESR, Developer Edition, Nightly):** close the browser. Add `user_pref("xpinstall.signatures.required", false);` to the profile's `user.js`. Write a file named `tab-manager@browser-manage` into the profile's `extensions/` directory, with the absolute path of `dist/firefox/` as its only content. The browser loads the add-on from that directory on every start. After a rebuild, `browser_reload_extension` loads the new code.
   - **Temporary:** `about:debugging#/runtime/this-firefox` > **Load Temporary Add-on** > `dist/firefox/manifest.json`. The browser removes it on restart.
4. In `about:addons` > Tab Manager for LLM, set **Run in Private Windows** to Allow (Mullvad is always private). Under **Permissions and data**, allow access to all websites.

The profile registers as `firefox-<id>` or `mullvad-<id>`, with the display name `Firefox` or `Mullvad`. Firefox has no `chrome.debugger`, so tools use debugger-free paths: screenshots use `tabs.captureTab` (visible viewport, works on background tabs), input uses DOM events, and scripts run through `scripting.executeScript`. Console and network capture, viewport emulation, and per-tab memory return `unsupported`.

### 3. Configure MCP Server

The server needs Python 3.11 or later (`routing.toml` is read with `tomllib`); the native host runs on 3.8+.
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

Each browser profile generates a unique ID (stored in `chrome.storage.local`) and registers itself in `/tmp/tab-manager-registry.json`. The browser part of the id is `chrome`, `brave` or `edge`, from the extension's UA client hint brands (Brave's user agent alone says Chrome). The native host creates per-profile IPC files:

```
/tmp/tab-manager-edge-<profile-id>.sock      # one per browser profile (file IPC fallback: ...-cmd.json)
```

### Profile names

`browser_list_profiles` adds the display name the browser shows for each profile (`Work`, `Personal`, or the account name of a signed-in profile that kept its default local name). Each native host finds its own profile once, when the extension connects: it reads the extension's `profileId` from its own extension storage in each profile with a small built-in LevelDB reader (Snappy tables and logs; the record with the highest sequence number wins, so a copied profile is not confused with the original), then takes the name from the browser's `Local State` and writes both into the registry. It re-reads `Local State` on each heartbeat when the file has changed, so a rename shows up without a restart. The server only reads the registry. It never reads other extensions' storage. A name set in the extension popup overrides it. It scans the usual user data dirs for Chrome, Chromium, Brave, Brave Origin and Edge on Linux (`$XDG_CONFIG_HOME` honoured) and macOS. `BROWSER_MANAGE_USER_DATA_DIRS` (`os.pathsep`-separated `browser=path` entries) replaces the list for discovery and for `install.sh`; a bare path counts for every browser. Firefox-family browsers are named after the browser (`Firefox`, `Mullvad`). The `profile` argument of every tool accepts the id, a part of it, the display name, `browser/name` (`edge/Work`, for a name two browsers share), or the profile directory name (`Default`, `Work`).

A tool called without `profile` returns an error that lists the active profiles. `bm.py` resolves its profile argument through the same rules (it used to carry its own table): `bm status work` needs a profile named Work. A `profile` that matches several entries (Chrome and Edge both with a profile named `Personal`, say) is an error that lists the candidates; use `browser/name` or the id then.

### URL routing: which profile opens what

`browser_open_tabs` without `profile` consults `~/.config/browser-manage/routing.toml` (`$BROWSER_MANAGE_CONFIG_DIR` or `$XDG_CONFIG_HOME` override the dir) and opens each URL in the profile its first matching rule names, else in `default`. Without the file, and without `profile`, it returns an error that lists the active profiles. `browser_route_urls` shows the decision without opening anything.

```toml
default = "chrome/Personal"       # profile name, browser/name or id

guidance = """
- chrome/Personal: sites that need my personal logins.
- edge/Work: sites that need the work login.
- Firefox: public research that needs no login.
"""                               # optional; added to the server instructions every MCP client reads

[[rules]]
host = "github.com"               # the host and its subdomains
target = "Work"

[[rules]]
host = "*.corp.example"           # subdomains only; one of host / prefix / pattern per rule
target = "Work"

[[rules]]
prefix = "https://mail.example.com/u/1/"
target = "Work"

[[rules]]
pattern = "https://*.notion.site/*"   # shell-style globs: the host part on the host, the path part on the path (query and fragment ignored)
target = "Personal"
```

## Memory Hog Detection

Tabs are flagged as memory hogs via two methods:
- **URL patterns**: Known heavy sites (GCP Logs, BigQuery, Figma, IDEs, monitoring tools)
- **Actual memory**: Tabs using >100MB JS heap (measured via Chrome Debugger API)

## Files

```
browser-manage/
├── extension/                 # Edge/Chrome extension (MV3, module service worker)
│   ├── manifest.json
│   ├── src/main.js            # native port + the single action registry (native + popup)
│   ├── src/cdp.js             # shared debugger sessions (refcounted, idle detach, pin)
│   ├── src/page.js            # self-contained in-page functions (serialized into tabs)
│   ├── src/{actions,capture,script,tabs,tracking,util}.js
│   ├── preview.html/js        # popup
│   └── *.test.js / *.test.mjs # node tests, no deps
├── native-host/
│   ├── host.py                # native messaging <-> Unix socket (/tmp/tab-manager-<profile>.sock)
│   ├── profile_dir.py         # the host's profile directory and display name (Local State + extension storage)
│   └── browser_dirs.py        # where each browser keeps its profiles (shared with install.sh)
└── mcp-server/
    ├── server.py              # thin: lists/dispatches from the tool registry
    ├── ipc.py                 # profile registry + socket transport (file IPC fallback)
    ├── profiles_meta.py       # profile lookup over the registry, URL routing
    ├── tools/                 # @tool modules: tabs, profiles, learning, script, capture, actions
    ├── analysis.py            # cleanup categories, PR status, dispose classifier
    └── tests/test_host_ipc.py
```

## Debug

```bash
# Check native host logs
tail -f /tmp/tab-manager-host.log

# Check active profiles
cat /tmp/tab-manager-registry.json | python3 -m json.tool

# Test a specific profile (tool output is already JSON: pipe it straight to jq / python3 -m json.tool;
# mcp-call's -o flag is only for --servers / --tools / --search)
mcp-call browser-manage browser_get_tabs_ext --profile=work | python3 -m json.tool
```

## License

MIT
