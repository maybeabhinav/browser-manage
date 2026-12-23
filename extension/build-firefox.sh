#!/bin/bash
# Stage the extension for the Firefox family in ../dist/firefox: the same sources, with a manifest made from
# manifest.json (one version, one list of permissions)
# Usage: ./build-firefox.sh [--xpi | --sign]
#   --xpi   also pack ../dist/tab-manager-firefox.xpi
#   --sign  sign an unlisted build through AMO (needs WEB_EXT_API_KEY and WEB_EXT_API_SECRET) into ../dist
set -euo pipefail
# With CDPATH exported, cd prints the folder it went to, into the paths read from it below
unset CDPATH
case "${1:-}" in
    --xpi | --sign | "") ;;
    *) echo "unknown option: $1 (--xpi or --sign)" >&2; exit 2 ;;
esac
SRC="$(cd "$(dirname "$0")" && pwd -P)"
DIST="$(dirname "$SRC")/dist"
OUT="$DIST/firefox"
rm -rf "$OUT"
mkdir -p "$OUT"
cp -R "$SRC/src" "$SRC/popup" "$OUT/"
python3 -I -B - "$SRC" "$OUT/manifest.json" <<'PY'
import json, os, sys
src, out = sys.argv[1:]
sys.path.insert(0, os.path.join(src, "..", "native-host"))
from bm_host.browsers import GECKO_EXTENSION_ID
with open(os.path.join(src, "manifest.json"), encoding="utf-8") as f:
    manifest = json.load(f)
del manifest["minimum_chrome_version"]
# Firefox has neither API; what needs the debugger answers unsupported there
manifest["permissions"] = [p for p in manifest["permissions"] if p not in ("debugger", "favicon")]
# No service workers for extensions there: the same entry, as an event page
manifest["background"] = {"scripts": [manifest["background"]["service_worker"]], "type": "module"}
# 140: tab groups, and Firefox's own data consent
manifest["browser_specific_settings"] = {"gecko": {
    "id": GECKO_EXTENSION_ID, "strict_min_version": "140.0",
    "data_collection_permissions": {"required": ["browsingActivity", "websiteContent"]}}}
with open(out, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")
PY
echo "Staged: $OUT"
case "${1:-}" in
    --xpi)
        rm -f "$DIST/tab-manager-firefox.xpi"
        python3 -I -c 'import shutil, sys; shutil.make_archive(sys.argv[1], "zip", sys.argv[2])' "$DIST/tab-manager-firefox" "$OUT"
        mv "$DIST/tab-manager-firefox.zip" "$DIST/tab-manager-firefox.xpi"
        echo "Packed: $DIST/tab-manager-firefox.xpi"
        ;;
    --sign)
        : "${WEB_EXT_API_KEY:?set WEB_EXT_API_KEY (addons.mozilla.org > Tools > Manage API Keys)}"
        : "${WEB_EXT_API_SECRET:?set WEB_EXT_API_SECRET}"
        npx --yes web-ext@8.3.0 sign --channel=unlisted --source-dir="$OUT" --artifacts-dir="$DIST"
        ;;
esac
