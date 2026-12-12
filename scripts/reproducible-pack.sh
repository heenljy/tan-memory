#!/usr/bin/env bash
# 可复现打包（两个 pack.sh 共用）。
#
# 同一个 commit、同一个 SOURCE_DATE_EPOCH，打出来的 tgz 必须字节相同——否则
# Release 资产的 sha256 没人能独立验证，"我装的和作者发的是不是同一个东西"就只能靠相信。
#
# 让 tar 变可复现需要同时钉住四件事：
#   1. 条目顺序      --sort=name
#   2. 时间戳        --mtime=@$SOURCE_DATE_EPOCH（不设就用最后一次提交时间）
#   3. 属主/权限     --owner=0 --group=0 --numeric-owner --mode=...
#   4. gzip 头       gzip -n（不写原文件名和时间戳；默认会把它们塞进头里）
#
# 用法：. "$(dirname "$0")/../scripts/reproducible-pack.sh"
#   repro_pack <OUTFILE> <STAGE_DIR> [ARCHIVE_ROOT_DIR_NAME]
#
# SOURCE_DATE_EPOCH 的来源顺序：
#   $SOURCE_DATE_EPOCH → git 最后一次提交时间 → 固定值（2026-01-01T00:00:00Z）
# 固定值是最后的兜底：没有 git 的环境（CI 解包、从 tar 重建）仍然能打出稳定结果。

repro_epoch() {
  if [ -n "${SOURCE_DATE_EPOCH:-}" ]; then
    printf '%s' "$SOURCE_DATE_EPOCH"
    return
  fi
  local t
  t="$(git -C "$(dirname "${BASH_SOURCE[0]}")" log -1 --format=%ct 2>/dev/null || true)"
  if [ -n "$t" ]; then
    printf '%s' "$t"
    return
  fi
  printf '%s' 1767225600   # 2026-01-01T00:00:00Z
}

# repro_pack <OUTFILE> <STAGE_DIR> [ROOT_NAME]
repro_pack() {
  local out="$1" stage="$2" root="${3:-package}"
  local epoch
  epoch="$(repro_epoch)"

  mkdir -p "$(dirname "$out")"
  rm -f "$out"

  # --mode 用等号而不是加号：加号只「增加」权限位，源文件的执行位会留下来，
  # 打出来的包全是 0755；等号才真正「设定」成 0644（目录靠 X 保留 0755）。
  # 这个差别会让同一份源码在不同机器的 umask 下产出不同哈希。
  tar --sort=name \
      --mtime="@$epoch" \
      --owner=0 --group=0 --numeric-owner \
      --mode='u=rwX,go=rX' \
      -cf - -C "$stage" "$root" \
    | gzip -n -9 > "$out"

  printf '%s' "$epoch"
}
