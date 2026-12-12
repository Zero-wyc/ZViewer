#!/usr/bin/env bash
#
# 跨境 git push 的统一封装：有进度、会超时、会重试、输出脱敏。
#
# 为什么需要它：往 GitCode 推产物是一次几十到上百 MB 的单次上传，
# 而且 zip 已经压缩过、git 做不了 delta，每次都是全量。跨境链路一旦抖动，
# 旧写法（`out=$(git push ...)` 收进变量）会同时失去三样东西：
#   1. 进度——日志里只有最后一行，看不出卡在上传还是卡在等对端；
#   2. 上限——git 默认 http.lowSpeedLimit=0，停滞时永不超时，能挂到 job 上限
#      （实测 v5.2.1 卡了 26 分半）；
#   3. 重试——一次抖动就得人工重跑整个发版。
#
# 由 publish-release-repo.sh 与 mirror-release-repo.sh 共同 source，不单独执行。
#
# 可调环境变量：
#   MIRROR_PUSH_TIMEOUT      单次 push 的硬超时秒数，默认 600
#   MIRROR_PUSH_ATTEMPTS     最多尝试次数，默认 2
#   MIRROR_PUSH_LOW_SPEED_LIMIT  低于该速率（字节/秒）视为卡住，默认 1024
#   MIRROR_PUSH_LOW_SPEED_TIME   上述低速持续多少秒后断开，默认 60

# 单次 187MB 全量上传在跨境链路上 600s 常常传不完（v5.5.0 两次都超时），
# 配合按包分推后单次只有 60MB 上下；超时仍留足余量，次数给到 3 次。
MIRROR_PUSH_TIMEOUT="${MIRROR_PUSH_TIMEOUT:-900}"
MIRROR_PUSH_ATTEMPTS="${MIRROR_PUSH_ATTEMPTS:-3}"
MIRROR_PUSH_LOW_SPEED_LIMIT="${MIRROR_PUSH_LOW_SPEED_LIMIT:-1024}"
MIRROR_PUSH_LOW_SPEED_TIME="${MIRROR_PUSH_LOW_SPEED_TIME:-60}"

# 上一次 push 的完整输出（已脱敏），失败原因从这里判断。
PUSH_LOG=''

# git 的报错里会带完整 URL（含 token），任何输出都必须先过这一层。
# -u 关掉行缓冲，否则进度行要等缓冲区满才出现，等于没有进度。
mask_url() { sed -u -E 's#https://[^@[:space:]]*@#https://***@#g'; }

# push_mirror_force <仓库目录> <推送地址> <分支> <给人看的名称> [refspec]
# 成功返回 0；所有尝试都失败返回 1，详细输出留在 PUSH_LOG。
# refspec 缺省是 HEAD:refs/heads/<分支>；分阶段推送会显式传某个提交到临时分支。
push_mirror_force() {
  local dir="$1" url="$2" branch="$3" label="$4"
  local refspec="${5:-HEAD:refs/heads/${branch}}"
  local attempt log rc

  for ((attempt = 1; attempt <= MIRROR_PUSH_ATTEMPTS; attempt++)); do
    log="$(mktemp)"
    echo "== ${label}：第 ${attempt}/${MIRROR_PUSH_ATTEMPTS} 次推送" \
      "（硬超时 ${MIRROR_PUSH_TIMEOUT}s，低于 ${MIRROR_PUSH_LOW_SPEED_LIMIT}B/s 持续 ${MIRROR_PUSH_LOW_SPEED_TIME}s 即断开）"

    # 关掉 -e：这里要自己看退出码，而不是让脚本直接退出。
    # GIT_TERMINAL_PROMPT=0：两个推送地址都已经内嵌 token，任何交互式提问都只会在
    # CI 里静默挂死，不如直接失败。
    set +e
    GIT_TERMINAL_PROMPT=0 timeout "${MIRROR_PUSH_TIMEOUT}" git -C "${dir}" \
      -c "http.lowSpeedLimit=${MIRROR_PUSH_LOW_SPEED_LIMIT}" \
      -c "http.lowSpeedTime=${MIRROR_PUSH_LOW_SPEED_TIME}" \
      -c http.postBuffer=524288000 \
      push --progress --force "${url}" "${refspec}" 2>&1 \
      | mask_url | tee "${log}"
    rc=${PIPESTATUS[0]}
    set -e

    PUSH_LOG="$(cat "${log}")"
    rm -f "${log}"

    if [ "${rc}" -eq 0 ]; then
      return 0
    fi

    # 区分「被超时/低速掐断」与「对端拒绝」，前者值得重试，后者重试也没用。
    if [ "${rc}" -eq 124 ] || printf '%s' "${PUSH_LOG}" | grep -qiE 'low speed limit|timed out|timeout'; then
      echo "::warning::${label} 第 ${attempt} 次推送超时或速率过低（退出码 ${rc}），这条链路当时传不动"
    else
      echo "::warning::${label} 第 ${attempt} 次推送失败（退出码 ${rc}）"
    fi

    if [ "${attempt}" -lt "${MIRROR_PUSH_ATTEMPTS}" ]; then
      echo "== 退避 $((attempt * 15))s 后重试"
      sleep $((attempt * 15))
    fi
  done
  return 1
}

# ---------------------------------------------------------------- 分阶段推送
#
# 跨境链路上一次推 180MB 常常传不完（v5.5.0 就是两次 600s 超时失败的），而 git
# 不支持断点续传：超时一次就得从头再传。所以把「一个包一次提交」拆开：
#   1. stage_commit_large_files 把目录里 >1MB 的文件逐个建成提交，其余小文件
#      （latest.json / README.md）最后一个提交补上，HEAD 即完整树；
#   2. push_stages 先逐阶段把提交推到临时分支 staging，单次只传一个包，重试也
#      只补没传完的那个；
#   3. 最后把完整树推到目标分支——包对象已在远端对象库，实际只传清单几百字节；
#      远端主分支是一次原子切换，客户端不会读到「新清单 + 旧包」；
#   4. 删掉临时分支（失败只告警）。

# stage_commit_large_files <仓库目录> <标签> [commit-sha]
# 目录需已 git init 并配好 user。每行输出一个阶段提交的 SHA。
stage_commit_large_files() {
  local dir="$1" tag="$2" sha="${3:-}"
  local suffix=""
  [ -n "${sha}" ] && suffix=" (${sha:0:7})"
  local size name
  while IFS=' ' read -r size name; do
    [ -n "${name}" ] || continue
    git -C "${dir}" add -- "${name}"
    git -C "${dir}" commit -qm "release: ${tag}${suffix} · ${name}"
    git -C "${dir}" rev-parse HEAD
  done < <(find "${dir}" -maxdepth 1 -type f -size +1M -printf '%s %f\n' | sort -rn)
  git -C "${dir}" add -A
  git -C "${dir}" commit -qm "release: ${tag}${suffix}"
}

# push_stages <仓库目录> <推送地址> <目标分支> <给人看的名称> <阶段 SHA>...
push_stages() {
  local dir="$1" url="$2" branch="$3" label="$4"
  shift 4
  local staging="zviewer-release-staging" ref
  for ref in "$@"; do
    if ! push_mirror_force "${dir}" "${url}" "${branch}" \
      "${label}（${ref:0:7}）" "${ref}:refs/heads/${staging}"; then
      echo "::warning::${label} 分阶段推送在 ${ref:0:7} 处失败；远端 ${branch} 保持原样，链路恢复后重跑即可"
      return 1
    fi
  done
  if ! push_mirror_force "${dir}" "${url}" "${branch}" "${label}（完整树）"; then
    echo "::warning::${label} 主分支切换失败；远端 ${branch} 仍是旧版本，包对象已上传，重跑只需重传清单"
    return 1
  fi
  # 临时分支只是中转，删不掉不影响客户端（下次推送会覆盖它）
  GIT_TERMINAL_PROMPT=0 timeout 120 git -C "${dir}" push --quiet "${url}" \
    --delete "${staging}" >/dev/null 2>&1 \
    || echo "::warning::临时分支 ${staging} 删除失败（可忽略，下次推送会覆盖它）"
  return 0
}
