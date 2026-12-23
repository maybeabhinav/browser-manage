#!/bin/bash
# Register the native messaging host with every browser found here (bm_host/browsers.py lists where they live)
# Usage:
#   ./install.sh                 # id computed from ../extension
#   ./install.sh <extension-id>  # id as shown on chrome://extensions (e.g. a packed/store build)
#   EXTENSION_DIR=/other/path ./install.sh

set -euo pipefail
# With CDPATH exported, cd prints the folder it went to, into the paths read from it below
unset CDPATH

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_NAME="com.tabmanager.host"
HOST_PATH="$SCRIPT_DIR/host.py"
# A GUI-launched browser has a minimal PATH (launchd on macOS, the display manager on Linux), so the manifest points at
# a launcher that pins the interpreter found now instead of relying on `env python3`
LAUNCHER="$SCRIPT_DIR/run-host.sh"
# Chromium hashes the real, symlink-free path of an unpacked extension; match it exactly
EXTENSION_DIR="$(cd "${EXTENSION_DIR:-$SCRIPT_DIR/../extension}" && pwd -P)"

# A control character in the path is refused: it would go into the manifest and the launcher
if [[ $SCRIPT_DIR =~ [[:cntrl:]] ]]; then
    echo "The host path contains a control character; move the repo to a plain path: $SCRIPT_DIR" >&2
    exit 1
fi

# The interpreter must outlive this shell: the browser starts the host with a minimal environment, long after any venv or
# toolchain shim is gone. Checked before anything is written. (-I: the folder this runs from can't stand in for a module)
PYTHON="$(python3 -I - <<'PY'
import sys
if sys.prefix != sys.base_prefix:
    sys.exit("install.sh: run it outside the virtualenv, so the host is pinned to a system python3")
if sys.version_info < (3, 9):
    sys.exit("install.sh: host.py needs Python 3.9+, found " + sys.version.split()[0])
print(sys.executable)
PY
)"

unpacked_extension_id() {
    # Chromium: id = first 32 hex chars of sha256(absolute path), mapped 0-9a-f -> a-p
    "$PYTHON" -I - "$1" <<'PY'
import hashlib, os, sys
h = hashlib.sha256(os.fsencode(sys.argv[1])).hexdigest()[:32]
print(''.join(chr(ord('a') + int(c, 16)) for c in h))
PY
}

EXT_ID="${1:-}"
if [ -z "$EXT_ID" ]; then
    EXT_ID="$(unpacked_extension_id "$EXTENSION_DIR")"
    echo "Extension id for unpacked $EXTENSION_DIR: $EXT_ID"
fi
# Chromium extension ids are 32 letters a-p
if [[ ! $EXT_ID =~ ^[a-p]{32}$ ]]; then
    echo "Not an extension ID: '$EXT_ID' (expected 32 letters a-p, as shown on the extensions page)" >&2
    exit 1
fi

# browsers EXPR: print what the Python lines in EXPR do with the browser table (the one list of browsers)
browsers() {
    "$PYTHON" -I -B -c "import sys; sys.path.insert(0, sys.argv[1])
from bm_host import browsers
$1" "$SCRIPT_DIR"
}
dirs="$(browsers 'for browser, path in browsers.known_user_data_dirs(): print(browser + "\t" + path)')"
gecko_dir="$(browsers 'print(browsers.gecko_native_host_dir() or "")')"
gecko_id="$(browsers 'print(browsers.GECKO_EXTENSION_ID)')"

# write_new FILE: stdin as a new FILE. A link planted at its name must not redirect the write: remove it (never what it
# points to), then create the file anew (noclobber: anything there again by then is refused, not followed)
write_new() {
    rm -f "$1" && (set -C; cat > "$1")
}

# Says what an existing manifest did differently: started host.py directly, or let another extension id in
note_replaced() {
    "$PYTHON" -I - "$1" "$2" "$3" <<'PY' 2>/dev/null || true
import json, sys
file, label, allowed = sys.argv[1:]
with open(file, encoding="utf-8") as f:
    old = json.load(f)
if old.get("path", "").endswith("/host.py"):
    print(f"Replacing the {label} manifest that started host.py directly; it now starts it through run-host.sh")
others = [o for o in old.get("allowed_origins", []) if o != allowed]
if others:
    print(f"NOTE: the {label} manifest was for {', '.join(others)}, now {allowed}. If the browser's extensions page shows "
          "the old id, run install.sh <that id>")
PY
}

installed=0
failed=0
# A browser whose manifest can't be written is reported and counted; the others are still installed
install_manifest() {
    local dir="$1" label="$2" allowed_key="$3" allowed_value="$4" file="$1/$HOST_NAME.json"
    note_replaced "$file" "$label" "$allowed_value"
    # json.dumps escapes the path
    if mkdir -p "$dir" && "$PYTHON" -I -c 'import json, sys
print(json.dumps({"name": sys.argv[1], "description": "Tab Manager Native Messaging Host", "path": sys.argv[2],
                  "type": "stdio", sys.argv[3]: [sys.argv[4]]}, indent=2))' \
        "$HOST_NAME" "$LAUNCHER" "$allowed_key" "$allowed_value" | write_new "$file"; then
        echo "Installed for $label: $file"
        installed=$((installed + 1))
    else
        echo "Could not install for $label: $file" >&2
        failed=$((failed + 1))
    fi
}

echo
echo "Installing native messaging host (interpreter: $PYTHON)..."
chmod +x "$HOST_PATH"
# Rewritten on every run: the interpreter may have changed
"$PYTHON" -I - "$PYTHON" "$HOST_PATH" <<'PY' | write_new "$LAUNCHER"
import shlex, sys
python, host = map(shlex.quote, sys.argv[1:])
print(f"""#!/bin/sh
# Written by install.sh: starts the host with the Python found then, or, once that one is gone (a toolchain upgrade),
# with another that is new enough
for python in {python} /usr/bin/python3 "$(command -v python3)"; do
    [ -x "$python" ] || continue
    "$python" -I -c "import sys; sys.exit(sys.version_info < (3, 9))" </dev/null 2>/dev/null || continue
    exec "$python" {host} "$@"
done
echo "run-host.sh: no Python 3.9 or newer found: run install.sh again" >&2
exit 1""")
PY
chmod +x "$LAUNCHER"

while IFS=$'\t' read -r browser user_data; do
    # Only browsers that exist here (their user data dir is present); never create one
    [ -d "$user_data" ] || continue
    if [ "$browser" = "*" ]; then
        echo "Skipping $user_data: name its browser in BROWSER_MANAGE_USER_DATA_DIRS (brave=$user_data) to install a host for it"
        continue
    fi
    install_manifest "$user_data/NativeMessagingHosts" "$browser" allowed_origins "chrome-extension://$EXT_ID/"
done <<< "$dirs"
if [ -n "$gecko_dir" ]; then
    install_manifest "$gecko_dir" firefox/mullvad allowed_extensions "$gecko_id"
fi

echo
if [ $((installed + failed)) -eq 0 ]; then
    echo "No supported browser found (looked for: $(cut -f2 <<< "$dirs" | tr '\n' ' '))" >&2
    exit 1
fi
if [ "$failed" -gt 0 ]; then
    echo "$failed not installed (above): make those folders writable, then run install.sh again" >&2
    exit 1
fi
echo "Done. Next:"
echo "1. Load the extension from: $EXTENSION_DIR (chrome://extensions, Developer mode, Load unpacked)"
echo "   or add --load-extension=$EXTENSION_DIR to the launch flags of Brave or Chromium to load it in every profile"
echo "   (Google Chrome 137+ ignores that flag)."
echo "2. Repeat the load for each profile you want to manage (the native host is shared)."
if [ -n "$gecko_dir" ]; then
    echo "   Firefox/Mullvad: run extension/build-firefox.sh, then about:debugging > This Firefox > Load Temporary Add-on >"
    echo "   dist/firefox/manifest.json, and allow it in private windows (about:addons > Tab Manager for LLM)."
fi
echo "3. Restart the browser; browser_list_profiles then shows each profile."
