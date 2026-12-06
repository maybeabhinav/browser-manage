#!/bin/bash
# Usage: ./build-firefox.sh [--xpi | --sign]
#   --xpi   also pack ../dist/tab-manager-firefox.xpi
#   --sign  sign an unlisted build through AMO (needs WEB_EXT_API_KEY and WEB_EXT_API_SECRET) into ../dist
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd -P)"
DIST="$SRC/../dist"
OUT="$DIST/firefox"
rm -rf "$OUT"
mkdir -p "$OUT"
cp -r "$SRC/src" "$SRC/preview.html" "$SRC/preview.js" "$OUT/"
cp "$SRC/manifest.firefox.json" "$OUT/manifest.json"
echo "Staged: $OUT"
case "${1:-}" in
    --xpi)
        rm -f "$DIST/tab-manager-firefox.xpi"
        python3 -c 'import shutil, sys; shutil.make_archive(sys.argv[1], "zip", sys.argv[2])' "$DIST/tab-manager-firefox" "$OUT"
        mv "$DIST/tab-manager-firefox.zip" "$DIST/tab-manager-firefox.xpi"
        echo "Packed: $DIST/tab-manager-firefox.xpi"
        ;;
    --sign)
        : "${WEB_EXT_API_KEY:?set WEB_EXT_API_KEY (addons.mozilla.org > Tools > Manage API Keys)}"
        : "${WEB_EXT_API_SECRET:?set WEB_EXT_API_SECRET}"
        npx --yes web-ext@8.3.0 sign --channel=unlisted --source-dir="$OUT" --artifacts-dir="$DIST"
        ;;
    "") ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
esac
