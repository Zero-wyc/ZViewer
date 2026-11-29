#!/usr/bin/env bash
# resolve-docker-tags.sh 的离线自测：不联网、不需要 Docker Hub / GitHub 凭据。
# 运行：bash scripts/resolve-docker-tags.test.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="${ROOT}/scripts/resolve-docker-tags.sh"
PASS=0
FAIL=0

check() {
  local name="$1" version="$2" tags="$3"
  local expect_latest="$4" expect_tags="$5" reject_tags="$6"
  local out
  out="$(VERSION="$version" RELEASES_TAGS="$tags" bash "$SCRIPT")"

  if printf '%s\n' "$out" | grep -q "^latest_tag=${expect_latest}$"; then
    PASS=$((PASS + 1))
  else
    echo "FAIL ${name}: latest_tag 期望 ${expect_latest}，得到："
    printf '%s\n' "$out"
    FAIL=$((FAIL + 1))
  fi

  local t
  for t in $expect_tags; do
    if printf '%s\n' "$out" | grep -qx "type=raw,value=${t}"; then
      PASS=$((PASS + 1))
    else
      echo "FAIL ${name}: 缺少标签 ${t}"
      FAIL=$((FAIL + 1))
    fi
  done
  for t in $reject_tags; do
    if printf '%s\n' "$out" | grep -qx "type=raw,value=${t}"; then
      echo "FAIL ${name}: 不该出现标签 ${t}"
      FAIL=$((FAIL + 1))
    else
      PASS=$((PASS + 1))
    fi
  done
}

# 新补丁版高于已发布最高版 → 推完整版本号 + latest，绝不推两段式别名。
check '新补丁版' '5.3.9' $'v5.3.8\nv5.2.6' \
  true '5.3.9 latest' '5.3 5.2'

# 旧系列补丁版：只推自己的完整版本号，不把 latest 拽回旧版本。
check '旧系列补丁版' '5.2.7' $'v5.3.8\nv5.2.6' \
  false '5.2.7' 'latest 5.2 5.3'

# 预发布不抢 latest，也不产生两段式标签。
check '预发布' '5.4.0-rc.1' $'v5.3.8' \
  false '5.4.0-rc.1' 'latest 5.4'

# 最高版旁边有预发布 tag 时不应干扰比较；本次正式版仍更新 latest。
check '忽略预发布 tag' '5.4.0' $'v5.4.0-rc.1\nv5.3.8' \
  true '5.4.0 latest' '5.4'

# 首次发布（没有已发布版本）也要带 latest。
check '首次发布' '5.0.0' '' \
  true '5.0.0 latest' '5.0'

# CI 通过 GITHUB_OUTPUT 取结果：确认确实写进去了（stdout 不算）。
OUT_FILE="$(mktemp)"
trap 'rm -f "$OUT_FILE"' EXIT
VERSION=5.3.9 RELEASES_TAGS='v5.3.8' GITHUB_OUTPUT="$OUT_FILE" bash "$SCRIPT" >/dev/null
if grep -qx 'latest_tag=true' "$OUT_FILE" && grep -qx 'type=raw,value=5.3.9' "$OUT_FILE"; then
  PASS=$((PASS + 1))
else
  echo 'FAIL GITHUB_OUTPUT: 没写入 latest_tag / docker_tags'
  cat "$OUT_FILE"
  FAIL=$((FAIL + 1))
fi

echo "resolve-docker-tags: ${PASS} passed, ${FAIL} failed"
[ "$FAIL" -eq 0 ]
