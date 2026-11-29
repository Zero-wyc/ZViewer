#!/usr/bin/env bash
#
# 算出本次发版该推哪些 Docker 标签。
#
# 规则（不要再在 build.yml 里散着写）：
#   - 永远推完整版本号：5.3.8、5.4.0-rc.1；
#   - 只推 5.3 / 5.2 这种「主.次」别名是历史遗留：它们永久留在 Docker Hub 上，
#     看起来像正式版本号，pull 到的却是该系列的最后一个补丁版，容易误解；
#   - latest 只在「本次是正式版，且版本号不低于已发布的最高正式版」时推。
#     预发布（5.4.0-rc.1）绝不抢 latest；
#   - 「已发布的最高正式版」取 GitHub Releases（排除 prerelease/draft），
#     而不是 git tag：失败构建可能留下空壳 tag，不该影响 latest。
#     GitHub 查不到时才回退到远端 tag。
#
# 用法：
#   VERSION=5.3.9 bash scripts/resolve-docker-tags.sh
# 输出（同时写 stdout 与 GITHUB_OUTPUT）：
#   docker_tags<<EOF ... EOF
#   latest_tag=true|false
#   highest_version=<已发布的最高正式版，可能为空>
#
# 本地自测可用 RELEASES_TAGS（换行分隔的 tag 列表）覆盖 GitHub 查询，
# 这样不需要联网或 token。见 resolve-docker-tags.test.sh。

set -euo pipefail

VERSION="${VERSION:?缺少 VERSION（如 5.3.9）}"
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-.+)?$ ]]; then
  echo "::error::版本号必须是三段数字（可带 -rc.1 后缀）：${VERSION}" >&2
  exit 1
fi

STABLE=true
if [[ "$VERSION" == *-* ]]; then
  STABLE=false
fi

# 已正式发布的 tag。RELEASES_TAGS 仅供测试覆盖；CI 里走 GitHub API。
if [ -n "${RELEASES_TAGS+x}" ]; then
  raw_tags="$RELEASES_TAGS"
elif [ -z "${GITHUB_REPOSITORY:-}" ]; then
  echo "::error::缺少 GITHUB_REPOSITORY，无法查询已发布版本" >&2
  exit 1
elif ! raw_tags="$(gh api "repos/${GITHUB_REPOSITORY}/releases" --paginate \
  --jq '.[] | select(.prerelease == false and .draft == false) | .tag_name' 2>/dev/null)"; then
  echo "::warning::GitHub Releases 查询失败，回退用 git tag 判定 latest"
  raw_tags="$(git ls-remote --tags origin 'refs/tags/v*' 2>/dev/null \
    | sed 's#.*refs/tags/v##' || true)"
fi

# 严格三段数字：两段式（5.3）与预发布（5.4.0-rc.1）都不参与最高版本比较。
highest="$(printf '%s\n' "$raw_tags" \
  | sed 's/^v//' \
  | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' \
  | sort -V \
  | tail -1 || true)"

LATEST=false
if [ "$STABLE" = true ]; then
  if [ -z "$highest" ] ||
    [ "$(printf '%s\n%s\n' "$VERSION" "$highest" | sort -V | tail -1)" = "$VERSION" ]; then
    LATEST=true
  elif [ -n "$highest" ]; then
    echo "::warning::${VERSION} 低于已发布的最高正式版 ${highest}，本次不更新 :latest（只推 ${VERSION}）"
  fi
fi

BLOCK="docker_tags<<EOF
type=raw,value=${VERSION}"
if [ "$LATEST" = true ]; then
  BLOCK="${BLOCK}
type=raw,value=latest"
fi
BLOCK="${BLOCK}
EOF"

printf '%s\nlatest_tag=%s\nhighest_version=%s\n' "$BLOCK" "$LATEST" "$highest"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf '%s\nlatest_tag=%s\nhighest_version=%s\n' "$BLOCK" "$LATEST" "$highest" >> "$GITHUB_OUTPUT"
fi
