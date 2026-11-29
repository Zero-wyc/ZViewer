#!/usr/bin/env bash
#
# 清理 Docker Hub 上历史遗留的两段式版本标签（5.3、5.2、4.8 ...）。
#
# 这些标签是旧 CI 里 `type=raw,value=${MAJOR_MINOR}` 推上去的，永久留在仓库里，
# 看着像正式版本号，实际指向该系列的最后一个补丁版。现在的 CI 已停止产出它们。
#
# 只删严格匹配 `^[0-9]+\.[0-9]+$` 的标签：latest、dev、5.3.8 一律不动。
# 默认 dry-run 只列清单；确认后加 --apply 才真正删除（删掉不可恢复）。
#
# 用法：
#   DOCKER_USERNAME=xxx DOCKER_PASSWORD=xxx bash scripts/cleanup-docker-legacy-tags.sh
#   DOCKER_USERNAME=xxx DOCKER_PASSWORD=xxx bash scripts/cleanup-docker-legacy-tags.sh --apply
#
# DOCKER_PASSWORD 用 Docker Hub Access Token（需要 Repositories: Read/Write/Delete）。
# DOCKER_REPO 可选，默认 ${DOCKER_USERNAME}/zviewer。
# 标签删除走 Docker Hub API，不在 CI 里自动执行——这是不可逆的外部操作。

set -euo pipefail

APPLY=0
if [ "${1:-}" = '--apply' ]; then
  APPLY=1
elif [ -n "${1:-}" ]; then
  echo "用法：$0 [--apply]" >&2
  exit 2
fi

USERNAME="${DOCKER_USERNAME:?缺少 DOCKER_USERNAME}"
PASSWORD="${DOCKER_PASSWORD:?缺少 DOCKER_PASSWORD}"
REPO="${DOCKER_REPO:-${USERNAME}/zviewer}"

for cmd in curl jq; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "缺少命令：$cmd" >&2; exit 1; }
done

echo "== 登录 Docker Hub（${USERNAME}）"
TOKEN="$(curl -fsS --max-time 30 -X POST \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"${USERNAME}\",\"password\":\"${PASSWORD}\"}" \
  'https://hub.docker.com/v2/users/login/' | jq -r '.token // empty')"
[ -n "$TOKEN" ] || { echo "登录失败：没有拿到 token（检查账号与 Access Token 权限）" >&2; exit 1; }

LIST="$(mktemp)"
trap 'rm -f "$LIST"' EXIT

url="https://hub.docker.com/v2/repositories/${REPO}/tags?page_size=100"
while [ -n "$url" ]; do
  page="$(curl -fsS --max-time 40 -H "Authorization: Bearer ${TOKEN}" "$url")"
  printf '%s\n' "$page" | jq -r '.results[].name' \
    | grep -E '^[0-9]+\.[0-9]+$' >> "$LIST" || true
  url="$(printf '%s\n' "$page" | jq -r '.next // empty')"
done

count="$(wc -l < "$LIST" | tr -d ' ')"
if [ "$count" = '0' ]; then
  echo "== ${REPO} 没有两段式标签，无需清理"
  exit 0
fi

echo "== ${REPO} 找到 ${count} 个两段式标签："
cat "$LIST"

if [ "$APPLY" != '1' ]; then
  echo "== dry-run：没有删除任何东西。确认清单后加 --apply 执行删除。"
  exit 0
fi

echo "== 开始删除（不可恢复）"
failed=0
while IFS= read -r tag; do
  [ -n "$tag" ] || continue
  code="$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -X DELETE \
    -H "Authorization: Bearer ${TOKEN}" \
    "https://hub.docker.com/v2/repositories/${REPO}/tags/${tag}/" || true)"
  case "$code" in
    2*) echo "  删除 ${tag}  ✓" ;;
    *)  echo "  删除 ${tag}  失败（HTTP ${code:-无响应}）"; failed=$((failed + 1)) ;;
  esac
done < "$LIST"

if [ "$failed" -gt 0 ]; then
  echo "== ${failed} 个标签删除失败，请检查 token 权限后重试" >&2
  exit 1
fi
echo "== 清理完成"
