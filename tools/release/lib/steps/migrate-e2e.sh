#!/usr/bin/env bash
# migrate-e2e (bundle, image, full; MIG-E): the v0.2 → v0.3 migration end to end on this release's own inputs, before
# anything is published (MIG-BRIEF acceptance ①–④; owner ruling 10: the gate's sample databases are v0.2.4 workstations
# only, the built-in and the external mode one each). The snapshot's workstation/migrate-v02/e2e/run.sh with this
# release's pf artifact (W/pf-artifact/amd64: pf, workflows, skills) and page (W/web); it packs its own copy of the
# Bundle with the snapshot's package.mjs and an ephemeral key (booted by the e2e, never staged), builds the fake step
# harness of the BUILD-INFO commit (the frozen one) from this checkout (REPO) and the v0.2.4 workstation image from tag v0.2.4 (PFXmige-v024:local,
# removed by docker-restore). Phases kit, local (v0.2.4 built-in AIHub), external (v0.2.4 against a team AIHub: common.sh's
# MIGE_TEAM_HUB_IMAGE, checked here and in preflight),
# v03 (v0.3 → v0.3): each v0.3 host's 「数据迁移」 pulls the package over SSH (this machine's sshd, started inside the
# phase's namespace, as the old machine; the v0.2.4 container's package through its docker) and imports it. Docker
# names start with PFXmige- (run.sh removes them; docker-restore otherwise); the v0.3 hosts run in their own
# network/mount/pid namespaces. Report W/migrate-e2e/report.txt: any FAIL stops the release; KNOWN lines (defects
# outside the migration that the run works around) are listed for the handoff. Then the snapshot's
# migrate-v02/e2e/migx/run.sh: the transfer itself between two container "machines" against the snapshot's station
# (resume after kill -9 and a 15 s drop, cancel, refused key, IPv6, the same-machine direct write on Docker in Docker
# and its named-volume fallback); its images, containers, network and volume are named PFXmigx- (docker-restore
# removes the images). Log L/migx-e2e.log. Last migx/browser.sh: this release's page (W/web) in Chromium against the
# snapshot's station, the four steps (log L/migx-browser.log, evidence W/migx-browser).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

e2e=$P/workstation/migrate-v02/e2e/run.sh
migx=$P/workstation/migrate-v02/e2e/migx/run.sh
browser=$P/workstation/migrate-v02/e2e/migx/browser.sh
commit=$(dryval '<commit>' sed -n 's/^commit=//p' "$W/pf-artifact/BUILD-INFO")
note "MIGE_PREFIX=${PFX}mige- $e2e --g-repo $REPO --g-ref <BUILD-INFO commit> --pf-artifact W/pf-artifact/amd64 --web W/web --work W/migrate-e2e --team-hub-image $MIGE_TEAM_HUB_IMAGE （外部模式的团队 AIHub，ID $MIGE_TEAM_HUB_IMAGE_ID）"
note "$migx --prefix ${PFX}migx-（两台容器「机器」之间的传输，对快照的 station）"
note "$browser --web W/web --output W/migx-browser（面板四步，Chromium 对快照的 station）"
check '快照里有迁移端到端脚本（workstation/migrate-v02/e2e/run.sh）' test -f "$e2e"
check '快照里有两台机器的传输 e2e（workstation/migrate-v02/e2e/migx/run.sh）' test -f "$migx"
check '快照里有面板的浏览器 e2e（workstation/migrate-v02/e2e/migx/browser.sh）' test -f "$browser"
check 'pf 制品的 BUILD-INFO 记了 commit' test -n "$commit"
check '页面已构建（W/web/index.html）' test -s "$W/web/index.html"
check "外部模式的团队 AIHub 镜像 $MIGE_TEAM_HUB_IMAGE 在本机且 ID 是钉值" mige_hub_image_ok
if dry; then exit 0; fi
run rm -rf "$W/migrate-e2e"
failed=()
if run_to "$L/migrate-e2e.log" flock "$HEAVY_LOCK" env MIGE_PREFIX="${PFX}mige-" bash "$e2e" --g-repo "$REPO" --g-ref "$commit" \
     --pf-artifact "$W/pf-artifact/amd64" --web "$W/web" --work "$W/migrate-e2e" --team-hub-image "$MIGE_TEAM_HUB_IMAGE"; then
  say "迁移端到端：$(grep -c '^PASS' "$W/migrate-e2e/report.txt") 项通过，已知缺陷 $(grep -c '^KNOWN' "$W/migrate-e2e/report.txt" || true) 项（W/migrate-e2e/report.txt）"
  grep '^KNOWN' "$W/migrate-e2e/report.txt" || true
else
  grep '^FAIL' "$W/migrate-e2e/report.txt" >&2 || true
  failed+=("$L/migrate-e2e.log、W/migrate-e2e/report.txt")
fi
# Every test runs (none skipped) or the run fails.
if run_to "$L/migx-e2e.log" flock "$HEAVY_LOCK" bash "$migx" --prefix "${PFX}migx-" && grep -qx 'ℹ skipped 0' "$L/migx-e2e.log"; then
  say "两台机器的传输 e2e：$(sed -n 's/^ℹ pass //p' "$L/migx-e2e.log") 项通过（L/migx-e2e.log）"
else
  grep -E '^[[:space:]]*✖' "$L/migx-e2e.log" >&2 || true
  failed+=("$L/migx-e2e.log")
fi
if run_to "$L/migx-browser.log" flock "$HEAVY_LOCK" bash "$browser" --web "$W/web" --output "$W/migx-browser"; then
  say '数据迁移面板的浏览器 e2e：四步走通（L/migx-browser.log）'
else
  failed+=("$L/migx-browser.log、W/migx-browser")
fi
((${#failed[@]} == 0)) || die "迁移端到端有失败项（见 ${failed[*]}）"
