#!/usr/bin/env bash
# migrate-e2e (bundle, image, full; MIG-E): the v0.2 → v0.3 migration end to end on this release's own inputs, before
# anything is published (MIG-BRIEF acceptance ①–④; owner ruling 10: the gate's sample databases are v0.2.4 workstations
# only, the built-in and the external mode one each). The snapshot's workstation/migrate-v02/e2e/run.sh with this
# release's pf artifact (W/pf-artifact/amd64: pf, workflows, skills) and page (W/web); it packs its own copy of the
# Bundle with the snapshot's package.mjs and an ephemeral key (booted by the e2e, never staged), builds the fake step
# harness of the BUILD-INFO commit (the frozen one) from this checkout (REPO) and the v0.2.4 workstation image from tag v0.2.4 (PFXmige-v024:local,
# removed by docker-restore). Phases kit, local (v0.2.4 built-in AIHub), external (v0.2.4 against a team AIHub),
# v03 (v0.3 → v0.3). Docker names start with PFXmige- (run.sh removes them; docker-restore otherwise); the v0.3 hosts
# run in their own network/mount/pid namespaces. Report W/migrate-e2e/report.txt: any FAIL stops the release; KNOWN
# lines (defects outside the migration that the run works around) are listed for the handoff.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

e2e=$P/workstation/migrate-v02/e2e/run.sh
commit=$(dryval '<commit>' sed -n 's/^commit=//p' "$W/pf-artifact/BUILD-INFO")
note "MIGE_PREFIX=${PFX}mige- $e2e --g-repo $REPO --g-ref <BUILD-INFO commit> --pf-artifact W/pf-artifact/amd64 --web W/web --work W/migrate-e2e"
check '快照里有迁移端到端脚本（workstation/migrate-v02/e2e/run.sh）' test -f "$e2e"
check 'pf 制品的 BUILD-INFO 记了 commit' test -n "$commit"
check '页面已构建（W/web/index.html）' test -s "$W/web/index.html"
if dry; then exit 0; fi
run rm -rf "$W/migrate-e2e"
if run_to "$L/migrate-e2e.log" flock "$HEAVY_LOCK" env MIGE_PREFIX="${PFX}mige-" bash "$e2e" --g-repo "$REPO" --g-ref "$commit" \
     --pf-artifact "$W/pf-artifact/amd64" --web "$W/web" --work "$W/migrate-e2e"; then
  say "迁移端到端：$(grep -c '^PASS' "$W/migrate-e2e/report.txt") 项通过，已知缺陷 $(grep -c '^KNOWN' "$W/migrate-e2e/report.txt" || true) 项（W/migrate-e2e/report.txt）"
  grep '^KNOWN' "$W/migrate-e2e/report.txt" || true
else
  grep '^FAIL' "$W/migrate-e2e/report.txt" >&2 || true
  die "迁移端到端有失败项（见 $L/migrate-e2e.log、W/migrate-e2e/report.txt）"
fi
