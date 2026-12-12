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
for item in package.json index.js client.js cordis.patch.yml LICENSE README.md icon.svg; do
  cp -f "$HERE/$item" "$STAGE/package/" 2>/dev/null || true
done
cp -r "$HERE/locale" "$STAGE/package/"
mkdir -p "$STAGE/package/docs"
cp -f "$HERE/docs/DETAIL.md" "$STAGE/package/docs/DETAIL.md"

mkdir -p "$STAGE/package/vendor/tan-memory/src"
cp -f "$ROOT/src/engine.js" "$STAGE/package/vendor/tan-memory/src/engine.js"
cp -f "$ROOT/src/ui.html" "$STAGE/package/vendor/tan-memory/src/ui.html"
cp -f "$ROOT/src/recall.js" "$STAGE/package/vendor/tan-memory/src/recall.js"

find "$STAGE" -type d -exec chmod 755 {} +
find "$STAGE" -type f -exec chmod 644 {} +

OUT="$OUT_DIR/tan-memory-dsh-$VERSION.tgz"
EPOCH="$(repro_pack "$OUT" "$STAGE" package)"

echo "packed: $OUT"
echo "version: $VERSION"
echo "epoch: $EPOCH"
echo "members:"
tar -tzf "$OUT" | sed 's/^/  /'
echo "sha256:"
sha256sum "$OUT" | awk '{print "  " $1}'
