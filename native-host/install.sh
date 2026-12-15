#!/bin/bash
# Install native messaging host for Tab Manager extension

set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_NAME="com.tabmanager.host"
HOST_PATH="$SCRIPT_DIR/host.py"

# Make host executable
chmod +x "$HOST_PATH"

# Get extension ID (you need to update this after loading the extension)
if ! read -r -p "Enter the extension ID (from chrome://extensions or edge://extensions): " EXT_ID; then
    echo ""
    echo "No extension ID given (input closed)"
    exit 1
fi

# Chrome and Edge extension IDs are 32 letters a-p; anything else would also break the JSON below
if [[ ! $EXT_ID =~ ^[a-p]{32}$ ]]; then
    echo "Not an extension ID: '$EXT_ID' (expected 32 letters a-p, as shown on the extensions page)"
    exit 1
fi

# The path goes into JSON: escape backslashes and double quotes; a control character in it is refused
if [[ $HOST_PATH =~ [[:cntrl:]] ]]; then
    echo "The host path contains a control character; move the repo to a plain path: $HOST_PATH"
    exit 1
fi
HOST_PATH_JSON=${HOST_PATH//\\/\\\\}
HOST_PATH_JSON=${HOST_PATH_JSON//\"/\\\"}

# The browser starts host.py through its shebang with a minimal PATH: warn if that finds no Python 3.9+
MIN_PATH=/usr/bin:/bin:/usr/sbin:/sbin
read -r -a INTERP <<< "$(head -1 "$HOST_PATH" | sed 's/^#!//')"
if PY_VERSION=$(env -i PATH="$MIN_PATH" "${INTERP[@]}" -c 'import sys; assert sys.version_info >= (3, 9); print(sys.version.split()[0])' 2>/dev/null); then
    echo "Host interpreter: ${INTERP[*]} -> Python $PY_VERSION (with the browser's PATH $MIN_PATH)"
else
    echo "WARNING: with the browser's PATH ($MIN_PATH), '${INTERP[*]}' finds no Python 3.9 or newer, so the host won't start."
    echo "         Install one there (macOS: xcode-select --install), or put a full interpreter path on host.py's first line."
fi

# Create manifest with correct extension origin
MANIFEST=$(cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "Tab Manager Native Messaging Host",
  "path": "$HOST_PATH_JSON",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF
)

# Chrome paths
CHROME_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"

# Edge paths
EDGE_DIR="$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"

install_for_browser() {
    local dir="$1"
    local name="$2"

    if [ -d "$(dirname "$dir")" ]; then
        mkdir -p "$dir"
        # A link planted at the manifest's name must not redirect the write: remove it (never what it points to), then
        # create the file anew (noclobber: anything there again by then is refused, not followed)
        rm -f "$dir/$HOST_NAME.json"
        (set -C; echo "$MANIFEST" > "$dir/$HOST_NAME.json")
        echo "Installed for $name at: $dir/$HOST_NAME.json"
    else
        echo "Skipping $name (not installed)"
    fi
}

echo ""
echo "Installing native messaging host..."
echo ""

install_for_browser "$CHROME_DIR" "Chrome"
install_for_browser "$EDGE_DIR" "Edge"

echo ""
echo "Done! The native messaging host has been registered."
echo ""
echo "Next steps:"
echo "1. Load the extension from: $SCRIPT_DIR/../extension"
echo "2. The extension should now be able to communicate with the native host"
