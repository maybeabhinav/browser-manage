#!/bin/bash
# Usage:
#   ./install.sh                 # id computed from ../extension
#   ./install.sh <extension-id>  # id as shown on chrome://extensions (e.g. a packed/store build)
#   EXTENSION_DIR=/other/path ./install.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_NAME="com.tabmanager.host"
HOST_PATH="$SCRIPT_DIR/host.py"
# Chromium hashes the real, symlink-free path of an unpacked extension; match it exactly
EXTENSION_DIR="$(cd "${EXTENSION_DIR:-$SCRIPT_DIR/../extension}" && pwd -P)"
# A GUI-launched browser has a minimal PATH (launchd on macOS, the display manager on Linux), so the
# manifest points at a wrapper that pins the interpreter found now instead of relying on `env python3`
# The interpreter must outlive this shell: the browser starts the host with a minimal environment,
# long after any venv or toolchain shim is gone. Checked before anything is written.
PYTHON="$(python3 - <<'PY'
import re, sys
if sys.prefix != sys.base_prefix:
    sys.exit("install.sh: run it outside the virtualenv, so the host is pinned to a system python3")
if sys.version_info < (3, 8):
    sys.exit("install.sh: host.py needs Python 3.8+, found " + sys.version.split()[0])
if re.search(r"/[^/]*\d+\.\d+[^/]*/", sys.executable):
    print("install.sh: warning: " + sys.executable + " sits in a version-named directory; a toolchain upgrade can remove it", file=sys.stderr)
print(sys.executable)
PY
)"
LAUNCHER="$SCRIPT_DIR/run-host.sh"

chmod +x "$HOST_PATH"
echo "Native host interpreter: $PYTHON"

unpacked_extension_id() {
    # Chromium: id = first 32 hex chars of sha256(absolute path), mapped 0-9a-f -> a-p
    "$PYTHON" - "$1" <<'EOF'
import hashlib, sys
h = hashlib.sha256(sys.argv[1].encode()).hexdigest()[:32]
print(''.join(chr(ord('a') + int(c, 16)) for c in h))
EOF
}

EXT_ID="${1:-}"
if [ -z "$EXT_ID" ]; then
    EXT_ID="$(unpacked_extension_id "$EXTENSION_DIR")"
    echo "Extension id for unpacked $EXTENSION_DIR: $EXT_ID"
fi
if ! [[ "$EXT_ID" =~ ^[a-p]{32}$ ]]; then
    echo "Not a Chromium extension id: $EXT_ID" >&2
    exit 1
fi

install_manifest() {
    local dir="$1" label="$2" allowed_key="$3" allowed_value="$4"
    mkdir -p "$dir"
    if "$PYTHON" -c 'import json, sys; sys.exit(not json.load(open(sys.argv[1])).get("path", "").endswith("/host.py"))' "$dir/$HOST_NAME.json" 2>/dev/null; then
        echo "Replacing $label manifest that started host.py directly (with whatever python3 the browser finds); it now starts $LAUNCHER, pinned to $PYTHON"
    fi
    "$PYTHON" -c 'import json, sys; print(json.dumps({"name": sys.argv[1], "description": "Tab Manager Native Messaging Host", "path": sys.argv[2], "type": "stdio", sys.argv[3]: [sys.argv[4]]}, indent=2))' \
        "$HOST_NAME" "$LAUNCHER" "$allowed_key" "$allowed_value" > "$dir/$HOST_NAME.json"
    echo "Installed for $label: $dir/$HOST_NAME.json"
    installed=$((installed + 1))
}

# The browser list lives in one place: mcp-server/browser_dirs.py (also used for profile-name discovery)
user_data_dirs() {
    "$PYTHON" - "$SCRIPT_DIR/../mcp-server" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import browser_dirs
for browser, path in browser_dirs.known_user_data_dirs():
    print(browser + "\t" + path)
PY
}

echo
echo "Installing native messaging host..."
dirs="$(user_data_dirs)" || exit 1
# Rewritten on every run: the interpreter may have changed
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$PYTHON" "$HOST_PATH" > "$LAUNCHER"
chmod +x "$LAUNCHER"
installed=0
while IFS=$'\t' read -r browser user_data; do
    # Only browsers that exist here (their user data dir is present); never create one
    [ -d "$user_data" ] || continue
    if [ "$browser" = "*" ]; then
        echo "Skipping $user_data: name its browser in BROWSER_MANAGE_USER_DATA_DIRS (brave=$user_data) to install a host for it"
        continue
    fi
    install_manifest "$user_data/NativeMessagingHosts" "$browser" allowed_origins "chrome-extension://$EXT_ID/"
done <<< "$dirs"

gecko_dir="$("$PYTHON" -c 'import sys; sys.path.insert(0, sys.argv[1]); import browser_dirs; print(browser_dirs.gecko_native_host_dir() or "")' "$SCRIPT_DIR/../mcp-server")"
if [ -n "$gecko_dir" ]; then
    install_manifest "$gecko_dir" firefox/mullvad allowed_extensions tab-manager@browser-manage
fi

echo
if [ "$installed" -eq 0 ]; then
    echo "No supported browser found (looked for: $(cut -f2 <<< "$dirs" | tr '\n' ' '))" >&2
    exit 1
fi
echo "Done. Next:"
echo "1. Load the extension from: $EXTENSION_DIR (chrome://extensions, Developer mode, Load unpacked)"
echo "   or add --load-extension=$EXTENSION_DIR to the launch flags of Brave or Chromium to load it in every profile (Google Chrome 137+ ignores that flag)."
echo "2. Repeat the load for each profile you want to manage (the native host is shared)."
echo "   Mullvad/Firefox: run extension/build-firefox.sh, then about:debugging > This Firefox > Load Temporary Add-on > dist/firefox/manifest.json,"
echo "   and allow it in private windows (about:addons > Tab Manager > Run in Private Windows)."
echo "3. Restart the browser; browser_list_profiles then shows each profile with its display name."
