#!/usr/bin/env bash
# precheck.sh (RELFLOW C, RELFLOW2): the release kit's own checks run against this checkout before the freeze (INTEG),
# so a check or smoke gone stale against the product fails there, all at once, and not as a stop-fix-resume cycle in the
# release run (dev.27: ui-check's renamed button and popover title, verify-mac's markers). Reads the product tree (the
# checkout's apps/, or --product-root); writes only --work and, with --gates, the gate record. Every check runs whatever
# the others did; one report, WORK/report.txt; exit 1 when any check failed.
#  1. verify-mac 静态   lib/smoke/verify-mac.py --static on the client build (--client-out, default ROOT/client/out) and
#                       ROOT/client/package.json; a build older than ROOT/client/src fails as stale (run npm run build first)
#  2. 界面字面量       lib/smoke/ui-literals.py: every UI word ui-check.mjs looks for is in ROOT/client/src as a whole
#                       string or text node
#  3. 开关清单         lib/knob-audit.py inventory on ROOT (client, workstation, site, android, ios) and its sibling
#                       packages/ (the TS pf): every test knob the product reads is registered in lib/knobs.tsv (a new one
#                       stops the release until it is audited)
#  4. 冒烟脚本         lib/smoke and lib/gates: every *.py compiles, every *.mjs passes node --check; the secret scanner's
#                       self-test (throwaway keys) passes
#  5. ui-check         only with --ui-host: lib/smoke/ui-check.mjs against a running host of ROOT (SMOKE_KEEP_GOING=1: every
#                       failed section listed), password on stdin; the host needs the smoke's seed (session 「冒烟提问」 with
#                       its reply, /workspace/smoke-file.md, Pi installed) or those sections fail as expected; run it in the
#                       host's network namespace when the host runs in one (BRIEF: browser tests inside unshare -n)
#  6. 页面禁用字样     npm run build:web of ROOT/client into WORK/web (the checkout's dependencies: npm ci at the
#                       repository root first), then bundle-check's scan of the page JS (common.sh page_text_scan:
#                       PAGE_FORBIDDEN, 工作站 / 客户端 / randomUUID)
#  7. 迁移导出器登记   bundle-check's exporter check (common.sh exporter_registered) against the last release recorded in
#                       STATE_DIR/last-release.env: a changed export-v02.mjs must list the released one's sha in
#                       import-v02.mjs's KNOWN_EXPORTER_SHAS
#  8. 集成门禁         only with --gates (owner 12-04): the verify step's 14 checks (lib/verify-items.sh, the very same
#                       commands) on an archive of HEAD (the checkout must be clean), dependencies installed as the deps
#                       step does (common.sh snapshot_deps); a check an earlier record's result still holds for is
#                       reused (owner 12-05, verify_plan: same toolchain, 0 there, none of its inputs changed since;
#                       VERIFY_REUSE=0 runs all), the others run (test-browser beside the rest, verify_items_run); the
#                       record GATE_RECORDS/<commit>.txt (fingerprint: commit and toolchain; each check's exit code, log
#                       and where it came from) is written whatever the result; the verify step reuses it per check
# Usage: precheck.sh [--product-root DIR] [--client-out DIR] [--work DIR] [--gates]
#                    [--ui-host ORIGIN --ui-session ID --ui-version VERSION < password]
#   --product-root  default this checkout's apps/ (lib/common.sh APPS); --gates always uses this checkout's HEAD
#   --work          default SCRATCH/sessions/<UTC>-286-precheck-<hex>
set -uo pipefail
# A session Pi Web 0.1.14 started carries NODE_ENV=production: npm ci then leaves out devDependencies and the client's
# test servers run in another mode. Dropped before this script runs its first command (lib/common.sh, which every step
# sources, drops it too).
unset NODE_ENV
# Files the kit writes get the modes the gates and the released packages assume (dev.31's machine ran under 022): umask
# 022 whatever the caller's. A host shell's 077 made test fixtures, packages and build contexts 0700/0600 (verify's
# test-unit, service-test and site-test failed; the Mac ZIP, the AIHub image). What must stay private is made so
# explicitly, not by the umask: WORK 0700 (below).
umask 022
# shellcheck source=lib/common.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/lib/common.sh"

# shellcheck source=lib/verify-items.sh
. "$LIB/verify-items.sh"

usage() { sed -n '2,34p' "$KIT/precheck.sh" | sed 's/^# \{0,1\}//' >&2; exit 2; }
root=$APPS client_out='' work='' ui_host='' ui_session='' ui_version='' gates=0
while (( $# )); do
  case $1 in
    --product-root) root=${2:-}; shift 2 ;;
    --client-out) client_out=${2:-}; shift 2 ;;
    --work) work=${2:-}; shift 2 ;;
    --ui-host) ui_host=${2:-}; shift 2 ;;
    --ui-session) ui_session=${2:-}; shift 2 ;;
    --ui-version) ui_version=${2:-}; shift 2 ;;
    --gates) gates=1; shift ;;
    -h|--help) usage ;;
    *) die "未知参数：$1" ;;
  esac
done
[[ -d $root/client ]] || die "产品根没有 client/：$root"
[[ -z $ui_host || ( -n $ui_session && -n $ui_version ) ]] || die '--ui-host 要同时给 --ui-session 与 --ui-version（密码走 stdin）'
client_out=${client_out:-$root/client/out}
work=${work:-$SESSIONS/$(date -u +%Y%m%dT%H%M%SZ)-286-precheck-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')}
install -d -m 0700 "$work" || die "建不了 $work"
report=$work/report.txt
fails=0
lines=()
item() {   # item N NAME CMD...: one check, its output in WORK/N.log
  local n=$1 name=$2 log=$work/$1.log
  shift 2
  if "$@" > "$log" 2>&1; then lines+=("PASS  $n $name"); else lines+=("FAIL  $n $name（$log）"); fails=$((fails + 1)); fi
  printf '%s\n' "${lines[-1]}"
}

mac_static() {
  [[ -f $client_out/main/index.js ]] || { echo "没有客户端构建 $client_out/main/index.js：先在 $root/client 跑 npm run build（或给 --client-out）"; return 1; }
  local newer
  newer=$(find "$root/client/src" -type f -newer "$client_out/main/index.js" -print -quit)
  if [[ -n $newer ]]; then
    echo "客户端构建过期：$newer 比 $client_out/main/index.js 新；先在 $root/client 跑 npm run build（或给 --client-out）"
    python3 -I "$LIB/smoke/verify-mac.py" --static "$client_out" "$root/client/package.json"
    return 1
  fi
  python3 -I "$LIB/smoke/verify-mac.py" --static "$client_out" "$root/client/package.json"
}
item 1 'verify-mac 静态（客户端构建的功能标记）' mac_static
item 2 '界面字面量（ui-check 在客户端源码里）' \
  python3 -I "$LIB/smoke/ui-literals.py" --root "$root/client/src" "$LIB/smoke/ui-check.mjs"
item 3 '开关清单（knob-audit inventory，lib/knobs.tsv）' python3 -I "$LIB/knob-audit.py" inventory --registry "$LIB/knobs.tsv" \
  client="$root/client" workstation="$root/workstation" site="$root/site" android="$root/android" ios="$root/ios" \
  packages="$(dirname -- "$root")/packages"
scripts() {
  local f bad=0
  for f in "$LIB"/smoke/*.py "$LIB"/gates/*.py; do
    python3 -I -c 'import sys; compile(open(sys.argv[1], encoding="utf8").read(), sys.argv[1], "exec")' "$f" || { echo "FAIL $f"; bad=1; }
  done
  for f in "$LIB"/smoke/*.mjs "$LIB"/gates/*.mjs; do node --check "$f" || { echo "FAIL $f"; bad=1; }; done
  python3 -I "$LIB/gates/secret-scan.py" --self-test || bad=1
  (( bad == 0 )) && echo '冒烟与门禁脚本：语法全部通过，扫描器自测通过'
}
item 4 '冒烟脚本（语法、扫描器自测）' scripts
if [[ -n $ui_host ]]; then
  password=$(cat)
  ui() {
    mkdir -p "$work/ui-check"
    SMOKE_KEEP_GOING=1 SMOKE_CLIENT_DIR="$root/client" node "$LIB/smoke/ui-check.mjs" "$ui_host" "$work/ui-check" "$ui_session" "$ui_version" <<< "$password"
  }
  item 5 "ui-check 对 $ui_host（keep-going）" ui
else
  lines+=("SKIP  5 ui-check（没给 --ui-host）")
  printf '%s\n' "${lines[-1]}"
fi
page() {
  (cd "$root/client" && npm run build:web -- --outDir "$work/web" --emptyOutDir) ||
    { echo "build:web 失败：先在仓库根 npm ci（$root/client 的依赖装在仓库根 node_modules）"; return 1; }
  page_text_scan "$work/web" && echo "页面 JS 没有 ${PAGE_FORBIDDEN[*]}"
}
item 6 '页面禁用字样（build:web 后扫页面 JS，与 bundle-check 同一扫描）' page
exporter() {
  LAST_RUN=''
  env_load "$STATE_DIR/last-release.env" || true
  exporter_registered "$root/workstation/migrate-v02" "$LAST_RUN"
}
item 7 '迁移导出器登记（与 bundle-check 同一检查，对上次发布）' exporter
gate_run() {   # the verify step's 14 checks on an archive of HEAD; writes the record whatever they return
  local g=$work/gates commit name failed=()
  commit=$(release_head) || return 1
  checkout_clean || { echo '门禁记录只为干净的提交写：先提交或清掉改动'; return 1; }
  rm -rf "$g" && mkdir -p "$g/source" "$g/verify" || return 1
  git -C "$REPO" archive --format=tar -o "$g/source.tar" "$commit" && tar -x -C "$g/source" -f "$g/source.tar" || return 1
  echo "提交 $commit（$(git -C "$REPO" log -1 --format=%s "$commit")）→ $g/source"
  snapshot_deps "$g/source" "$g/deps" || { echo "依赖安装失败（$g/deps-*.log）"; return 1; }
  VERIFY_OUT=$g/verify
  : > "$VERIFY_OUT/exit-codes.tsv"
  verify_plan "$commit" "$g/source" "$g/plan.tsv"
  verify_plan_apply "$g/plan.tsv"
  (( ${#VERIFY_TO_RUN[@]} == 0 )) || verify_items_run "$g/source" "$g" "${VERIFY_TO_RUN[@]}"
  [[ $(release_head) == "$commit" ]] || { echo "HEAD 在门禁运行中变了（$commit → $(release_head)）：不写记录"; return 1; }
  gate_fingerprint "$commit" "$g/source" > "$g/fingerprint.txt"
  gate_record_write "$GATE_RECORDS/$commit.txt" "$g/fingerprint.txt" "$VERIFY_OUT/exit-codes.tsv" "$g" || return 1
  echo "门禁记录：$GATE_RECORDS/$commit.txt"
  while IFS=$'\t' read -r name rc _; do (( rc == 0 )) || failed+=("$name=$rc"); done < "$VERIFY_OUT/exit-codes.tsv"
  (( ${#failed[@]} == 0 )) || { echo "失败：${failed[*]}（发布不会复用这份记录）"; return 1; }
  echo "14 项全 0（$(grep -c $'\treuse\t' "$g/plan.tsv") 项复用）：发布时 verify 按项复用这份记录"
}
if (( gates )); then
  item 8 '集成门禁（verify 的 14 项，记录供发布复用）' gate_run
else
  lines+=("SKIP  8 集成门禁（没给 --gates）")
  printf '%s\n' "${lines[-1]}"
fi
{
  printf '# precheck %s（产品树 %s，提交 %s）\n' "$(utc)" "$root" "$(release_head 2> /dev/null || echo '?')"
  printf '%s\n' "${lines[@]}"
  for f in "$work"/[0-9].log; do printf '\n## %s\n' "${f##*/}"; cat "$f"; done
} > "$report"
say "报告：$report"
(( fails == 0 )) || die "precheck：$fails 项失败（见上面 FAIL 行与 $report）"
