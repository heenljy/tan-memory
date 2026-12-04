#!/usr/bin/env bash
# 把 android-plugin/ 打成可侧载的 dsh-memory tgz（含内嵌引擎）。
#
#   bash android-plugin/pack.sh [输出目录]
#
# 产物：<输出目录>/dsh-memory-<version>.tgz，结构为 package/...（与 DSH 侧载安装器一致）。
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
cp -f "$HERE/package.json" "$STAGE/package/"
cp -f "$HERE/index.js" "$STAGE/package/"
cp -f "$HERE/README.md" "$STAGE/package/" 2>/dev/null || true
cp -f "$ROOT/LICENSE" "$STAGE/package/LICENSE"

# 内嵌引擎（保持 src/ 布局：engine 通过 PLUGIN_DIR 找 ui.html）
mkdir -p "$STAGE/package/vendor/tan-memory/src" "$STAGE/package/vendor/tan-memory/adapters"
cp -f "$ROOT/src/engine.js" "$STAGE/package/vendor/tan-memory/src/engine.js"
cp -f "$ROOT/src/ui.html" "$STAGE/package/vendor/tan-memory/src/ui.html"
# recall.js 是 engine 动态 import 的模块（memory_recall 走它）。漏掉的话
# 打包版一调 memory_recall 就抛「找不到 ./recall.js」——开发态的平铺布局看不出来。
cp -f "$ROOT/src/recall.js" "$STAGE/package/vendor/tan-memory/src/recall.js"
cp -f "$ROOT/adapters/dsh.js" "$STAGE/package/vendor/tan-memory/adapters/dsh.js"
cp -f "$ROOT/package.json" "$STAGE/package/vendor/tan-memory/package.json"

# 权限必须在进 tar 之前定死：cp 会继承源文件的权限（/mnt/c 挂载下常见 0777），
# 靠 tar --mode 的 X 只能「保留已有的执行位」，清不掉。这里直接设成
# 文件 0644 / 目录 0755，跨机器构建才会得到同一个哈希。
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
