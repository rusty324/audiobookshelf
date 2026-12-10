#!/usr/bin/env bash
# Run the real-reader check: the client's own sanitizer + the pinned foliate-js
# in headless Chromium. See ../README.md.
#   usage: run.sh book.epub sentences.json foliate-js.tar.gz /path/to/client/src [nosec]
# Needs `npm install` in the parent directory (esbuild, playwright + a Chromium).
set -euo pipefail
EPUB=$(realpath "$1"); SENT=$(realpath "$2"); FOLIATE=$(realpath "$3"); CLIENT_SRC=$(realpath "$4")
HERE=$(cd "$(dirname "$0")" && pwd)
export NODE_PATH="$HERE/../node_modules${NODE_PATH:+:$NODE_PATH}"
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
mkdir "$W/foliate" && tar -xzf "$FOLIATE" -C "$W/foliate" --strip-components=1
cp "$EPUB" "$W/book.epub"; cp "$SENT" "$W/sentences.json"; cp "$HERE/page.html" "$HERE/drive.mjs" "$W/"
sed "s#@CLIENT_SRC@#$CLIENT_SRC#" "$HERE/entry.ts" > "$W/entry.ts"
ESBUILD=$(node -e "console.log(require.resolve('esbuild/bin/esbuild'))")
"$ESBUILD" "$W/entry.ts" --bundle --format=esm --outfile="$W/bundle.js" --alias:@="$CLIENT_SRC" --log-level=warning
(cd "$W" && node drive.mjs "${5:-}")
