#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
OUT_DIR="${1:-$ROOT/../dist}"
VERSION="$(node -e "process.stdout.write(require('$HERE/package.json').version)" 2>/dev/null \
  || sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$HERE/package.json" | head -1)"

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

mkdir -p "$OUT_DIR"
OUT="$OUT_DIR/tan-memory-dsh-$VERSION.tgz"
tar -czf "$OUT" -C "$STAGE" package

echo "packed: $OUT"
echo "version: $VERSION"
echo "members:"
tar -tzf "$OUT" | sed 's/^/  /'
echo "sha256:"
sha256sum "$OUT" | awk '{print "  " $1}'
