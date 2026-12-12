#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
OUT_DIR="${1:-$ROOT/../dist}"
VERSION="$(node -e "process.stdout.write(require('$HERE/package.json').version)" 2>/dev/null \
  || sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$HERE/package.json" | head -1)"

. "$ROOT/scripts/reproducible-pack.sh"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/package"
cp -f "$HERE/package.json" "$STAGE/package/"
cp -f "$HERE/index.js" "$STAGE/package/"
cp -f "$HERE/README.md" "$STAGE/package/" 2>/dev/null || true
cp -f "$ROOT/LICENSE" "$STAGE/package/LICENSE"

mkdir -p "$STAGE/package/vendor/tan-memory/src" "$STAGE/package/vendor/tan-memory/adapters"
cp -f "$ROOT/src/engine.js" "$STAGE/package/vendor/tan-memory/src/engine.js"
cp -f "$ROOT/src/ui.html" "$STAGE/package/vendor/tan-memory/src/ui.html"
cp -f "$ROOT/src/recall.js" "$STAGE/package/vendor/tan-memory/src/recall.js"
cp -f "$ROOT/adapters/dsh.js" "$STAGE/package/vendor/tan-memory/adapters/dsh.js"
cp -f "$ROOT/package.json" "$STAGE/package/vendor/tan-memory/package.json"

find "$STAGE" -type d -exec chmod 755 {} +
find "$STAGE" -type f -exec chmod 644 {} +

OUT="$OUT_DIR/dsh-memory-$VERSION.tgz"
EPOCH="$(repro_pack "$OUT" "$STAGE" package)"

echo "packed: $OUT"
echo "version: $VERSION"
echo "epoch: $EPOCH"
echo "members:"
tar -tzf "$OUT" | sed 's/^/  /'
echo "sha256:"
sha256sum "$OUT" | awk '{print "  " $1}'
