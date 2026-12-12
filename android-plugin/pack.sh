#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
OUT_DIR="${1:-$ROOT/../dist}"
VERSION="$(node -e "process.stdout.write(require('$HERE/package.json').version)" 2>/dev/null \
  || sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$HERE/package.json" | head -1)"

. "$ROOT/scripts/reproducible-pack.sh"


ALLOWED_TOP="package.json index.js README.md pack.sh"
ALLOWED_DOCS=""
check_whitelist() {
  local bad=()
  while IFS= read -r -d '' f; do
    local n; n="$(basename "$f")"
    case " $ALLOWED_TOP " in *" $n "*) ;; *) bad+=("$n") ;; esac
  done < <(find "$HERE" -maxdepth 1 -mindepth 1 -print0)
  local docs_bad=()
  if [ -d "$HERE/docs" ]; then
    while IFS= read -r -d '' f; do
      local n; n="$(basename "$f")"
      case " $ALLOWED_DOCS " in *" $n "*) ;; *) docs_bad+=("$n") ;; esac
    done < <(find "$HERE/docs" -maxdepth 1 -mindepth 1 -print0)
  fi
  if [ "${#bad[@]}" -gt 0 ] || [ "${#docs_bad[@]}" -gt 0 ]; then
    echo "!! 插件目录里有名单外的文件：" >&2
    [ "${#bad[@]}" -gt 0 ] && printf '     顶层: %s\n' "${bad[*]}" >&2
    [ "${#docs_bad[@]}" -gt 0 ] && printf '     docs/: %s\n' "${docs_bad[*]}" >&2
    echo "   该进包 → 加进 ALLOWED_TOP / ALLOWED_DOCS；不该进包 → 移出目录。" >&2
    exit 1
  fi
  echo "whitelist: ok (${#bad[@]} unexpected top-level, ${#docs_bad[@]} unexpected docs)"
}
check_whitelist

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/package"
cp -f "$HERE/package.json" "$STAGE/package/"
cp -f "$HERE/index.js" "$STAGE/package/"
cp -f "$HERE/README.md" "$STAGE/package/" 2>/dev/null || true
cp -f "$ROOT/LICENSE" "$STAGE/package/LICENSE"

mkdir -p "$STAGE/package/vendor/tan-memory/src" "$STAGE/package/vendor/tan-memory/adapters"
cp -f "$ROOT"/src/*.js "$ROOT/src/ui.html" "$STAGE/package/vendor/tan-memory/src/"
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
