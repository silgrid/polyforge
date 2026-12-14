#!/usr/bin/env bash
# handoff: W/BUILD-INFO and W/handoff.md (Chinese): the commit, fingerprint, artifact sha256s, addresses, every step's
# result (verify: whether its checks came from a gate record), and for a release with clients the real-device list — provenance-ok: handoff is this step's own name
# result (verify: whether its checks came from a gate record), and for a release with clients the real-device list
# (apps/TESTING-real-devices.md). When every earlier step ended 0 it also records this release as the last one in the
# kit's state (STATE_DIR), which the next run starts from.
# Usage: handoff.sh [--partial]   (--partial: dev-release.sh after a failed step; the state is left alone)
# (provenance-ok: handoff.sh is this script's own name)
# The state variables are written by name (env_write).
# shellcheck disable=SC2034
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
partial=0
[[ ${1:-} != --partial ]] || partial=1

note "W/BUILD-INFO、W/handoff.md：指纹、制品 sha、地址、各步结果、真机清单"
note "前面各步都是 0 时：$STATE_DIR/last-release.env 记为 $VERSION（LAST_COMMIT = 冻结的提交），releases.tsv 追加一行（含 commit 列）"
if dry; then exit 0; fi

first() { [[ -f $1 ]] && head -n 1 "$1" || echo -; }
read -r -a plan <<< "$(plan_for "$MODE")"
complete=1
for s in "${plan[@]}"; do
  [[ $s == handoff ]] && continue
  [[ $(steps_last_rc "$W/steps.tsv" "$s") == 0 ]] || complete=0
done
(( partial == 0 )) || complete=0
fingerprint=$(first "$W/source-fingerprint.txt")
commit=$(first "$W/source-commit.txt")
subject=$( [[ $commit != - ]] && git -C "$REPO" log -1 --format=%s "$commit" 2> /dev/null || echo -)
files=$([[ -f $W/source-files.sha256 ]] && wc -l < "$W/source-files.sha256" || echo -)
changes() {   # the git diff --name-status against the last release's commit, counted by status letter
  if [[ -f $W/source-changes-vs-last.txt ]]; then
    printf '%s 个文件（%s；W/source-changes-vs-last.txt）' "$(wc -l < "$W/source-changes-vs-last.txt")" \
      "$(cut -c1 "$W/source-changes-vs-last.txt" | LC_ALL=C sort | uniq -c | awk '{ printf "%s%s %s", sep, $2, $1; sep = "，" }')"
  else echo '没有可比的提交'; fi
}
verify_from() {   # where the verify step's 14 checks came from: reused per check (reused-from.txt: name, commit, record)
  # shellcheck disable=SC2016  # literal backticks: Markdown code
  if [[ -f $L/verify/reused-from.txt ]]; then
    awk -F '\t' -v all="${#VERIFY_ITEMS[@]}" '{ n[$2]++; names[$2] = names[$2] " " $1; rec[$2] = $3; total++ }
      END { for (c in n) { printf "%s%d 项复用自 `%s`（门禁记录 `%s`：%s）", sep, n[c], substr(c, 1, 12), rec[c], substr(names[c], 2); sep = "；" }
            printf "；%d 项本次运行", all - total }' "$L/verify/reused-from.txt"
  else echo '本次运行'; fi
}
pf_sha() { [[ -f $W/pf-artifact/SHA256SUMS ]] && grep " $1\$" "$W/pf-artifact/SHA256SUMS" | cut -d ' ' -f1 || echo -; }   # pf_sha linux-amd64/pf
pf_info() { [[ -f $W/pf-artifact/BUILD-INFO ]] && sed -n "s/^$1=//p" "$W/pf-artifact/BUILD-INFO" | head -n 1 || echo -; }
mac_zip=Polyforge-$VERSION-arm64.zip
mac_dmg=Polyforge-$VERSION-arm64.dmg
linux_client=Polyforge-$VERSION-linux-amd64.tar.gz
host_tar() { printf '%s/bundle/%s/polyforge-host-%s-%s.tar\n' "$W" "$1" "$VERSION" "$1"; }   # host_tar PLATFORM
first_field() { cut -d ' ' -f1 "$1" 2> /dev/null || echo -; }

{
  echo "bundle=$VERSION channel=$DIST_CHANNEL mode=$MODE"
  echo "commit=$commit"
  echo "source=W/source fingerprint=$fingerprint ($files files, W/source-files.sha256)"
  echo "pf=TS build.mjs + make dev-build (aihub) version=$(pf_info version) commit=$(pf_info commit) min-client=${MIN_CLIENT:--}"
  echo "pf=$(pf_sha linux-amd64/pf)"
  for platform in "${PLATFORMS[@]}"; do
    echo "aihub.$platform=$(pf_sha "$platform/aihub")"
    echo "bundle.$platform=$(first_field "$(host_tar "$platform").sha256")"
  done
  echo "mac=$mac_zip $(grep " $mac_zip\$" "$W/delivery/SHA256SUMS" 2> /dev/null | cut -d ' ' -f1 || echo -)"
  echo "mac.dmg=$mac_dmg $(grep " $mac_dmg\$" "$W/delivery/SHA256SUMS" 2> /dev/null | cut -d ' ' -f1 || echo -)"
  echo "linux-client=$linux_client $(first_field "$W/delivery/$linux_client.sha256")"
  echo "channel=$DIST_CHANNEL run=$(first "$W/channel/run")"
  echo "node=$(node --version)"
  echo "created=$CREATED handoff=$(utc)"
} > "$W/BUILD-INFO"

step_rows() {
  local s rc started ended log
  for s in "${plan[@]}"; do
    if [[ $s == handoff ]]; then printf '| %s | 本步 | %s | — | — |\n' "$s" "$(step_title "$s")"; continue; fi
    rc=$(steps_last_rc "$W/steps.tsv" "$s")
    if [[ -z $rc ]]; then printf '| %s | 未运行 | %s | — | — |\n' "$s" "$(step_title "$s")"; continue; fi
    IFS=$'\t' read -r _ rc started ended log < <(awk -F '\t' -v s="$s" '$1 == s { row = $0 } END { print row }' "$W/steps.tsv")
    # shellcheck disable=SC2016  # literal backticks: Markdown code
    printf '| %s | %s | %s | %s → %s | `%s` |\n' "$s" "$rc" "$(step_title "$s")" "${started#*T}" "${ended#*T}" "${log#"$L"/}"
  done
}
failed_step=''
for s in "${plan[@]}"; do
  [[ $(steps_last_rc "$W/steps.tsv" "$s") == 0 ]] || { failed_step=$s; break; }
done

{
  echo "# $VERSION 开发版发布 handoff（$MODE）"
  echo
  if (( complete )); then
    echo "结论：全部步骤通过。冒烟（发布前、本地频道）通过后，$VERSION 已发布到分发频道 $DIST_CHANNEL（$DL_ORIGIN，主页 $SITE_ORIGIN），Docker 已回到基线，secret-scan 为 0。"
  else
    published="分发频道：$( [[ $(steps_last_rc "$W/steps.tsv" publish-vm) == 0 ]] && echo 已发布 || echo '未发布（VM 与镜像目录没动）')"
    echo "结论：**未完成**，失败或停在 \`${failed_step:-?}\`（$published）。修好后续跑：\`$KIT/dev-release.sh $MODE --version $VERSION --resume ${failed_step:-<step>}\`"
  fi
  echo
  echo "- W = \`$W\`"
  echo "- L = \`$L\`（日志，scratch/raw 保留 3 天）"
  echo "- 提交 \`$commit\`（$subject）：发布 worktree 的 HEAD，整仓 git archive 成快照 \`W/source\`，指纹 \`$fingerprint\`，$files 个文件"
  echo "- 相对上次发布 ${LAST_VERSION:-（无）}（提交 ${LAST_COMMIT:-未记录}）：$(changes)"
  echo "- pf：从同一提交构建（TS pf 一份 \`$(pf_sha linux-amd64/pf)\`；AIHub 每平台 make dev-build）；version $(pf_info version)，commit $(pf_info commit)；主机 minClient ${MIN_CLIENT:--}；频道 $DIST_CHANNEL，PUBLISHED $PUBLISHED"
  echo
  echo "## 制品与地址"
  echo
  echo "| 制品 | 地址 | sha256 |"
  echo "|---|---|---|"
  ch=$DL_ORIGIN/channels/$DIST_CHANNEL
  if stages_kind "$MODE" native-host; then
    for platform in "${PLATFORMS[@]}"; do
      echo "| 主机 Bundle $platform | \`$ch/bundle/$platform/$VERSION/polyforge-host-$VERSION-$platform.tar\`（信封 \`$ch/bundle/$platform/manifest.json\`） | \`$(first_field "$(host_tar "$platform").sha256")\` |"
    done
  fi
  if stages_kind "$MODE" aihub; then   # the shared AIHub's channel files (aihub step)
    for arch in "${ARCHES[@]}"; do
      hub_file=polyforge-aihub-$VERSION-$arch.tar.zst
      echo "| 共享 AIHub 镜像 $arch（设置里的「升级…」下载到 AIHub 的服务器） | \`$ch/aihub/$arch/$hub_file\`（镜像 \`$(jq -r .imageId "$W/aihub/${hub_file%.tar.zst}.json" 2> /dev/null || echo -)\`） | \`$(cut -d ' ' -f1 "$W/aihub/$hub_file.sha256" 2> /dev/null || echo -)\` |"
    done
    hub_kit=polyforge-aihub-deploy-$VERSION.tar.gz
    echo "| 共享 AIHub 部署包 | \`$ch/aihub/{amd64,arm64}/$hub_kit\`（两个系列同一份字节） | \`$(cut -d ' ' -f1 "$W/aihub/$hub_kit.sha256" 2> /dev/null || echo -)\` |"
  fi
  if stages_kind "$MODE" mac; then
    echo "| Mac 包 | \`$ch/mac/$mac_zip\`（W/delivery：UPGRADE.md、SHA256SUMS） | \`$(grep " $mac_zip\$" "$W/delivery/SHA256SUMS" 2> /dev/null | cut -d ' ' -f1 || echo -)\` |"
    echo "| Mac DMG（同一个应用，主页浏览器下载） | \`$ch/mac/$mac_dmg\`（固定地址 \`$ch/mac/latest.dmg\`） | \`$(grep " $mac_dmg\$" "$W/delivery/SHA256SUMS" 2> /dev/null | cut -d ' ' -f1 || echo -)\` |"
  fi
  if stages_kind "$MODE" linux-client; then
    echo "| Linux 客户端 | \`$ch/linux-client/linux-amd64/$linux_client\`（固定地址 \`$ch/linux-client/linux-amd64/latest\`） | \`$(first_field "$W/delivery/$linux_client.sha256")\` |"
  fi
  echo
  echo "## 各步结果（W/steps.tsv，日志相对 L）"
  echo
  echo "| 步骤 | 退出码 | 内容 | 时间（UTC） | 日志 |"
  echo "|---|---|---|---|---|"
  step_rows
  if [[ -f $L/verify/exit-codes.tsv ]]; then   # a name's last line counts (--resume verify --only appends)
    echo
    echo "核心验证（L/verify/exit-codes.tsv，${#VERIFY_ITEMS[@]} 项：$(verify_from)）：$(awk -F '\t' '!($1 in rc) { order[++n] = $1 } { rc[$1] = $2 }
      END { for (i = 1; i <= n; i++) printf "%s %s；", order[i], rc[order[i]] }' "$L/verify/exit-codes.tsv")"
  fi
  if [[ -f $W/gates/report.txt ]]; then   # the security gates (gates step)
    echo
    echo "安全门（W/gates/report.txt）："
    grep -E '^(PASS|FAIL|SKIP)  门' "$W/gates/report.txt" | sed 's/^/- /'
    grep -h '^summary:' "$W/gates/gate1-scan.log" 2> /dev/null | sed 's/^/- 门 1 扫描：/'
  fi
  if [[ -f $W/images-added.txt ]]; then
    echo
    echo "Docker：容器、卷、网络与基线比对见 docker-restore 日志；新增镜像 $(wc -l < "$W/images-added.txt") 个（W/images-added.txt）。"
  fi
  if [[ $MODE != host ]] || [[ -f $W/notes/real-devices.md ]]; then
    echo
    echo "## 真机清单（不在门禁里）"
    echo
    echo "按 \`apps/TESTING-real-devices.md\` 在 Mac 本机主机、Linux 客户端（AppArmor）和 WSL2 上各走一遍；没有设备的项写明待 owner 实测，不拿 Linux 夹具代替。"
    if [[ -f $W/notes/real-devices.md ]]; then
      echo
      echo "本版本另需（W/notes/real-devices.md）："
      echo
      cat "$W/notes/real-devices.md"
    fi
  fi
  echo
  echo "## 文件"
  echo
  echo "- 构建信息 \`W/BUILD-INFO\`；步骤表 \`W/steps.tsv\`；运行上下文 \`W/release.env\`"
  echo "- 发布提交 \`W/source-commit.txt\`，快照 \`W/source.tar\`（git archive）与清单 \`W/source-files.sha256\`，相对上次 \`W/source-changes-vs-last.txt\`"
  echo "- Docker 基线 \`W/baseline-*.txt\`，收尾 \`W/final-*.txt\`"
} > "$W/handoff.md"
say "handoff：$W/handoff.md（$( (( complete )) && echo 完成 || echo 未完成)）"

(( complete )) || exit 0
install -d -m 0700 "$STATE_DIR"
LAST_VERSION=$VERSION LAST_MODE=$MODE LAST_RUN=$W LAST_COMMIT=$commit LAST_CHANNEL=$DIST_CHANNEL
env_write "$STATE_DIR/.last-release.env.tmp" LAST_VERSION LAST_MODE LAST_RUN LAST_COMMIT LAST_CHANNEL
mv -T "$STATE_DIR/.last-release.env.tmp" "$STATE_DIR/last-release.env"
# version, mode, time, W, fingerprint, commit (the sixth column from dev.29: earlier releases shipped no commit)
printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$VERSION" "$MODE" "$(utc)" "$W" "$fingerprint" "$commit" >> "$STATE_DIR/releases.tsv"
say "发布状态已更新：$STATE_DIR（下一次从 $VERSION 起）"
