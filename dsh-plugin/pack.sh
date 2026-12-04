#!/usr/bin/env bash
# 把 dsh-plugin/ 打成可安装的 tgz，并把仓库根目录的引擎装进包内（自包含）。
#
#   bash dsh-plugin/pack.sh [输出目录]
#
# 仓库里只有一份 engine.js（../src/engine.js）；vendor/ 不进版本库，
# 由本脚本在临时目录生成，避免出现需要手工同步的第二份副本。
#
# 产物可复现：同一 commit + 同一 SOURCE_DATE_EPOCH 打出来的字节相同。
# 校验方法见 scripts/reproducible-pack.sh 顶部注释。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
OUT_DIR="${1:-$ROOT/../dist}"
VERSION="$(node -e "process.stdout.write(require('$HERE/package.json').version)" 2>/dev/null \
  || sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$HERE/package.json" | head -1)"

# shellcheck source=../scripts/reproducible-pack.sh
. "$ROOT/scripts/reproducible-pack.sh"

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
# recall.js 是 engine 动态 import 的模块（memory_recall 走它）。漏掉的话
# 打包版一调 memory_recall 就抛「找不到 ./recall.js」——软链到仓库的开发态看不出来。
cp -f "$ROOT/src/recall.js" "$STAGE/package/vendor/tan-memory/src/recall.js"

# 权限必须在进 tar 之前定死：cp 会继承源文件的权限（/mnt/c 挂载下常见 0777），
# 靠 tar --mode 的 X 只能「保留已有的执行位」，清不掉。这里直接设成
# 文件 0644 / 目录 0755，跨机器构建才会得到同一个哈希。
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
