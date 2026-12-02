#!/usr/bin/env bash
# 把 dsh-plugin/ 打成可安装的 tgz，并把仓库根目录的引擎装进包内（自包含）。
#
#   bash dsh-plugin/pack.sh [输出目录]
#
# 仓库里只有一份 engine.js（../src/engine.js）；vendor/ 不进版本库，
# 由本脚本在临时目录生成，避免出现需要手工同步的第二份副本。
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
cp -r "$HERE/docs" "$STAGE/package/"

# 引擎：从仓库唯一的那份复制进来，保持 engine.js 与 ui.html 同级
mkdir -p "$STAGE/package/vendor/tan-memory/src"
cp -f "$ROOT/src/engine.js" "$STAGE/package/vendor/tan-memory/src/engine.js"
cp -f "$ROOT/src/ui.html" "$STAGE/package/vendor/tan-memory/src/ui.html"

mkdir -p "$OUT_DIR"
OUT="$OUT_DIR/tan-memory-dsh-$VERSION.tgz"
tar -czf "$OUT" -C "$STAGE" package

echo "packed: $OUT"
echo "version: $VERSION"
echo "members:"
tar -tzf "$OUT" | sed 's/^/  /'
echo "sha256:"
sha256sum "$OUT" | awk '{print "  " $1}'
