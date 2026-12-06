#!/usr/bin/env bash
# handoff: W/BUILD-INFO and W/handoff.md (Chinese): the commit, fingerprint, artifact sha256s, addresses, every step's
# result (verify: whether its 14 checks came from the INTEG gate record), and
# for a full release the items only a Mac can verify. When every earlier step ended 0 it also records this release as
# the last one (and, full, the last full one) in the kit's state (STATE_DIR), which the next run starts from.
# Usage: handoff.sh [--partial]   (--partial: dev-release.sh after a failed step; the state is left alone)
# The state variables are written by name (env_write).
# shellcheck disable=SC2034
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
partial=0
[[ ${1:-} != --partial ]] || partial=1

note "W/BUILD-INFO、W/handoff.md：指纹、制品 sha、地址、各步结果$( builds_images "$MODE" && printf '、只能在 Mac 上验的项')"
note "前面各步都是 0 时：$STATE_DIR/last-release.env$( builds_images "$MODE" && printf '、last-full.env') 记为 $VERSION（LAST_COMMIT = 冻结的提交），releases.tsv 追加一行（含 commit 列）"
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
pf_sha() { [[ -f $W/pf-artifact/SHA256SUMS ]] && grep " $1\$" "$W/pf-artifact/SHA256SUMS" | cut -d ' ' -f1 || echo -; }   # pf_sha amd64/pf
pf_info() { [[ -f $W/pf-artifact/BUILD-INFO ]] && sed -n "s/^$1=//p" "$W/pf-artifact/BUILD-INFO" | head -n 1 || echo -; }
installer=polyforge-host-installer-v$VERSION.tar.gz
mac_zip=Polyforge-$VERSION-arm64.zip
mac_dmg=Polyforge-$VERSION-arm64.dmg
host_file=polyforge-base-$VERSION-amd64.tar.zst
mac_host_file=polyforge-base-$VERSION-arm64.tar.zst

{
  echo "bundle=$VERSION channel=$DIST_CHANNEL mode=$MODE"
  echo "commit=$commit"
  echo "source=W/source fingerprint=$fingerprint ($files files, W/source-files.sha256)"
  echo "pf=TS build.mjs + make dev-build (aihub) version=$(pf_info version) commit=$(pf_info commit)"
  echo "pf=$(pf_sha amd64/pf)"
  for arch in "${ARCHES[@]}"; do echo "aihub.$arch=$(pf_sha "$arch/aihub")"; done
  for arch in "${ARCHES[@]}"; do
    echo "bundle.$arch.envelope=$(sha256sum "$W/bundle/$arch/manifest-$VERSION.json" 2> /dev/null | cut -d ' ' -f1 || echo -)"
  done
  if builds_images "$MODE"; then
    for arch in "${ARCHES[@]}"; do
      echo "base.$arch=$(jq -r '.manifestDigest + " " + .imageId' "$(base_dir "$arch")/base.json" 2> /dev/null || echo -)"
      echo "image.$arch=$(host_tag "$arch") $(first "$W/image-$arch/image-id.txt")"
    done
    echo "host.amd64=$host_file $(first "$W/host/$host_file.sha256")"
    echo "host.arm64=$mac_host_file $(first "$W/host/$mac_host_file.sha256")"
    echo "caddy=$(jq -r '.file + " " + .sha256' "$W/caddy/caddy.json" 2> /dev/null || echo -)"
    echo "installer=$installer $(cut -d ' ' -f1 "$W/installer/$installer.sha256" 2> /dev/null || echo -)"
    echo "mac=$mac_zip $(grep " $mac_zip\$" "$W/delivery/SHA256SUMS" 2> /dev/null | cut -d ' ' -f1 || echo -)"
    echo "mac.dmg=$mac_dmg $(grep " $mac_dmg\$" "$W/delivery/SHA256SUMS" 2> /dev/null | cut -d ' ' -f1 || echo -)"
    echo "mac-base=$(jq -c . "$W/mac-base.json" 2> /dev/null || echo -)"
  fi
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
    echo "结论：全部步骤通过。冒烟（发布前、本地频道）通过后，$VERSION 已发布到分发频道 $DIST_CHANNEL（$DL_ORIGIN，主页 $SITE_ORIGIN）；老服务器未动（/bundle/dev $DEV_FROZEN、/bundle/$CHANNEL $DEV2_FROZEN，preflight 断言），Docker 已回到基线，secret-scan 为 0。"
  else
    published="分发频道：$( [[ $(steps_last_rc "$W/steps.tsv" publish-vm) == 0 ]] && echo 已发布 || echo '未发布（VM 与镜像目录没动）')"
    echo "结论：**未完成**，失败或停在 \`${failed_step:-?}\`（$published）。修好后续跑：\`$KIT/dev-release.sh $MODE --version $VERSION --resume ${failed_step:-<step>}\`"
  fi
  echo
  echo "- W = \`$W\`"
  echo "- L = \`$L\`（日志，scratch/raw 保留 3 天）"
  echo "- 提交 \`$commit\`（$subject）：发布 worktree 的 HEAD，整仓 git archive 成快照 \`W/source\`，指纹 \`$fingerprint\`，$files 个文件"
  echo "- 相对上次发布 ${LAST_VERSION:-（无）}（提交 ${LAST_COMMIT:-未记录}）：$(changes)"
  echo "- pf：从同一提交构建（TS pf 一份 \`$(pf_sha amd64/pf)\`；AIHub 每架构 make dev-build：arm64 \`$(pf_sha arm64/aihub)\`，amd64 \`$(pf_sha amd64/aihub)\`）；version $(pf_info version)，commit $(pf_info commit)"
  echo "- 冒烟起点：上次 full ${FULL_VERSION:-?} 的镜像 ${FULL_IMAGE_amd64:-?}$( builds_images "$MODE" && printf '、%s' "${FULL_IMAGE_arm64:-?}")；频道 $DIST_CHANNEL，PUBLISHED $PUBLISHED"
  echo
  echo "## 制品与地址"
  echo
  echo "| 制品 | 地址 | sha256 |"
  echo "|---|---|---|"
  ch=$DL_ORIGIN/channels/$DIST_CHANNEL
  for arch in "${ARCHES[@]}"; do
    echo "| Bundle 信封 $arch | \`$ch/bundle/$arch/manifest-$VERSION.json\`（组件在 blobs/sha256/） | \`$(sha256sum "$W/bundle/$arch/manifest-$VERSION.json" 2> /dev/null | cut -d ' ' -f1 || echo -)\` |"
  done
  echo "| /bundle/dev、/bundle/$CHANNEL | 未动，应为 $DEV_FROZEN、$DEV2_FROZEN（preflight 断言） | — |"
  if stages_kind "$MODE" aihub; then   # the shared AIHub's channel files (aihub step; polyforge#302)
    for arch in "${ARCHES[@]}"; do
      hub_file=polyforge-aihub-$VERSION-$arch.tar.zst
      echo "| 共享 AIHub 镜像 $arch（设置里的「升级…」下载到 AIHub 的服务器） | \`$ch/aihub/$arch/$hub_file\`（镜像 \`$(jq -r .imageId "$W/aihub/${hub_file%.tar.zst}.json" 2> /dev/null || echo -)\`） | \`$(cut -d ' ' -f1 "$W/aihub/$hub_file.sha256" 2> /dev/null || echo -)\` |"
    done
    hub_kit=polyforge-aihub-deploy-$VERSION.tar.gz
    echo "| 共享 AIHub 部署包 | \`$ch/aihub/{amd64,arm64}/$hub_kit\`（两个系列同一份字节） | \`$(cut -d ' ' -f1 "$W/aihub/$hub_kit.sha256" 2> /dev/null || echo -)\` |"
  fi
  if builds_images "$MODE"; then
    for arch in "${ARCHES[@]}"; do
      echo "| 主机镜像 $arch | \`$(host_tag "$arch")\`（FROM B \`$(jq -r .manifestDigest "$(base_dir "$arch")/base.json" 2> /dev/null || echo -)\`） | \`$(first "$W/image-$arch/image-id.txt")\` |"
    done
    echo "| Linux 主机镜像 | \`$ch/base/amd64/$host_file\` | \`$(cut -d ' ' -f1 "$W/host/$host_file.sha256" 2> /dev/null || echo -)\` |"
    echo "| Mac 主机镜像（应用首次启动与「升级镜像」下载） | \`$ch/base/arm64/$mac_host_file\` | \`$(cut -d ' ' -f1 "$W/host/$mac_host_file.sha256" 2> /dev/null || echo -)\` |"
    echo "| Caddy | \`$ch/deps/amd64/$(jq -r .file "$W/caddy/caddy.json" 2> /dev/null || echo -)\` | \`$(jq -r .sha256 "$W/caddy/caddy.json" 2> /dev/null || echo -)\` |"
    echo "| 安装包 | \`$ch/installer/$installer\` | \`$(cut -d ' ' -f1 "$W/installer/$installer.sha256" 2> /dev/null || echo -)\` |"
  fi
  if stages_kind "$MODE" mac; then
    echo "| Mac 包（不带镜像；配对 arm64 base $(jq -r '"\(.version) \(.imageId[7:19]) L\(.level) stage0 \(.stage0)"' "$W/mac-base.json" 2> /dev/null || echo -)） | \`$ch/mac/$mac_zip\`（W/delivery：UPGRADE.md、SHA256SUMS） | \`$(grep " $mac_zip\$" "$W/delivery/SHA256SUMS" 2> /dev/null | cut -d ' ' -f1 || echo -)\` |"
    echo "| Mac DMG（同一个应用，主页浏览器下载） | \`$ch/mac/$mac_dmg\`（固定地址 \`$ch/mac/latest.dmg\`） | \`$(grep " $mac_dmg\$" "$W/delivery/SHA256SUMS" 2> /dev/null | cut -d ' ' -f1 || echo -)\` |"
  fi
  echo
  echo "## 各步结果（W/steps.tsv，日志相对 L）"
  echo
  echo "| 步骤 | 退出码 | 内容 | 时间（UTC） | 日志 |"
  echo "|---|---|---|---|---|"
  step_rows
  if [[ -f $L/verify/exit-codes.tsv ]]; then   # a name's last line counts (--resume verify --only appends)
    echo
    echo "核心验证（L/verify/exit-codes.tsv，14 项：$(verify_from)）：$(awk -F '\t' '!($1 in rc) { order[++n] = $1 } { rc[$1] = $2 }
      END { for (i = 1; i <= n; i++) printf "%s %s；", order[i], rc[order[i]] }' "$L/verify/exit-codes.tsv")"
  fi
  if [[ -f $W/gates/report.txt ]]; then   # the six security gates (gates step, RELFLOW A)
    echo
    echo "安全门（W/gates/report.txt）："
    grep -E '^(PASS|FAIL|SKIP)  门' "$W/gates/report.txt" | sed 's/^/- /'
    grep -h '^summary:' "$W/gates/gate1-scan.log" 2> /dev/null | sed 's/^/- 门 1 扫描：/'
  fi
  if [[ -f $W/images-added.txt ]]; then
    echo
    echo "Docker：容器、卷、网络与基线比对见 docker-restore 日志；新增镜像 $(wc -l < "$W/images-added.txt") 个（W/images-added.txt）。$BUNDLE_HTTP 未改动、未重启。"
  fi
  if builds_images "$MODE"; then
    echo
    echo "## 只能在 Mac 上验收"
    echo
    echo "1. **安装**：\`curl -fsSL $SITE_ORIGIN/install-mac.sh | sh\`（在 ${FULL_VERSION:-上一版} 应用上）；首启（空卷）从分发频道下载并验签最新 Bundle（需联网；断网时启动失败提示「首次启动需要联网」），设置 → 主机显示 \`$VERSION\`，会话、凭据、工作空间、内置 AIHub 数据都在；\`host-image.json\` 的 current/previous 正确。"
    echo "2. **第二次启动不再 load**（日志计时 < 5 s）；\`docker --context kiri exec polyforge-kiri-workstation /opt/polyforge/node/bin/node /opt/polyforge/bootstrap/bundle.mjs status\` 为 running/ready。"
    echo "3. **菜单「检查更新…」**：已是最新版本 $VERSION；断网时给出无法检查的提示。"
    echo "4. **新建 Docker 主机**：安装命令指向 \`$DL_ORIGIN/channels/$DIST_CHANNEL/installer/$installer\`，带 sha256sum -c、没有 --version。"
    echo "5. **Landlock / 受限模式、arm64 断电矩阵**：QEMU 下验不了，真 Mac 上用一次文件工具；退出应用（红色按钮、⌘W、⌘Q）时「正在保存本机现场…」，90 s 内完全退出。"
    echo "6. **回退**：降级回 ${FULL_VERSION:-上一版} 应用前先离线 revert（UPGRADE.md 的命令）；本机已演练 dev.25 卷被接管 → 离线 revert → dev.25 镜像启动（L/drill-*.log、L/smoke-local-revert.log）。"
    if [[ -f $W/notes/mac-only.md ]]; then
      echo
      echo "本版本另需（W/notes/mac-only.md）："
      echo
      cat "$W/notes/mac-only.md"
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
mkdir -p "$STATE_DIR"
LAST_VERSION=$VERSION LAST_MODE=$MODE LAST_RUN=$W LAST_COMMIT=$commit
env_write "$STATE_DIR/.last-release.env.tmp" LAST_VERSION LAST_MODE LAST_RUN LAST_COMMIT
mv -T "$STATE_DIR/.last-release.env.tmp" "$STATE_DIR/last-release.env"
if builds_images "$MODE"; then
  FULL_VERSION=$VERSION FULL_RUN=$W FULL_INSTALLER=$installer
  for arch in "${ARCHES[@]}"; do
    printf -v "FULL_IMAGE_$arch" '%s' "$(host_tag "$arch")"
    printf -v "FULL_IMAGE_ID_$arch" '%s' "$(cut -d ' ' -f1 "$W/image-$arch/image-id.txt")"
  done
  env_write "$STATE_DIR/.last-full.env.tmp" FULL_VERSION FULL_RUN FULL_IMAGE_arm64 FULL_IMAGE_ID_arm64 FULL_IMAGE_amd64 \
    FULL_IMAGE_ID_amd64 FULL_INSTALLER
  mv -T "$STATE_DIR/.last-full.env.tmp" "$STATE_DIR/last-full.env"
fi
# version, mode, time, W, fingerprint, commit (the sixth column from dev.29: earlier releases shipped no commit)
printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$VERSION" "$MODE" "$(utc)" "$W" "$fingerprint" "$commit" >> "$STATE_DIR/releases.tsv"
say "发布状态已更新：$STATE_DIR（下一次从 $VERSION 起）"
