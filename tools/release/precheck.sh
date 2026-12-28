#!/usr/bin/env bash
# precheck.sh (RELFLOW C, RELFLOW2): the release kit's own checks run against this checkout before the freeze (INTEG),
# so a check or smoke gone stale against the product fails there, all at once, and not as a stop-fix-resume cycle in the
# release run. Reads the product tree (the
# checkout's apps/, or --product-root); writes only --work. Every check runs whatever
# the others did; one report, WORK/report.txt; exit 1 when any check failed. The local gate's G8 runs it on an archive
# of HEAD (tools/gate/lib/g8.sh), beside the verify step's checks.
#  1. verify-mac 静态   lib/smoke/verify-mac.py --static on the client build (--client-out, default ROOT/desktop/out) and
#                       ROOT/desktop/package.json; a build older than ROOT/desktop/src fails as stale (run npm run build first)
#  2. 页面禁用字样     npm run build:web of ROOT/client into WORK/web (the checkout's dependencies: npm ci at the
#                       repository root first), then bundle-check's scan of the page JS (common.sh page_text_scan:
#                       PAGE_FORBIDDEN, 工作站 / 客户端 / randomUUID)
# Usage: precheck.sh [--product-root DIR] [--client-out DIR] [--work DIR]
#   --product-root  default this checkout's apps/ (lib/common.sh APPS)
#   --work          default SCRATCH/sessions/<UTC>-286-precheck-<hex>
set -uo pipefail
# A session Pi Web 0.1.14 started carries NODE_ENV=production: npm ci then leaves out devDependencies and the client's
# test servers run in another mode. Dropped before this script runs its first command (lib/common.sh, which every step
# sources, drops it too).
unset NODE_ENV
# Files the kit writes get the modes the gates and the released packages assume: the umask the repository declares
# (lib/env-settings.sh), whatever the caller's. What must stay private is made so explicitly, not by the umask: WORK
# 0700 (below).
# shellcheck source=lib/env-settings.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/lib/env-settings.sh"
# shellcheck source=lib/common.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/lib/common.sh"


usage() { sed -n '2,/^set -uo pipefail$/p' "$KIT/precheck.sh" | sed '$d; s/^# \{0,1\}//' >&2; exit 2; }
root=$APPS client_out='' work=''
while (( $# )); do
  case $1 in
    --product-root) root=${2:-}; shift 2 ;;
    --client-out) client_out=${2:-}; shift 2 ;;
    --work) work=${2:-}; shift 2 ;;
    -h|--help) usage ;;
    *) die "未知参数：$1" ;;
  esac
done
[[ -d $root/desktop ]] || die "产品根没有 client/：$root"
client_out=${client_out:-$root/desktop/out}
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
  [[ -f $client_out/main/index.js ]] || { echo "没有客户端构建 $client_out/main/index.js：先在 $root/desktop 跑 npm run build（或给 --client-out）"; return 1; }
  local newer
  newer=$(find "$root/desktop/src" -type f -newer "$client_out/main/index.js" -print -quit)
  if [[ -n $newer ]]; then
    echo "客户端构建过期：$newer 比 $client_out/main/index.js 新；先在 $root/desktop 跑 npm run build（或给 --client-out）"
    python3 -I "$LIB/smoke/verify-mac.py" --static "$client_out" "$root/desktop/package.json"
    return 1
  fi
  python3 -I "$LIB/smoke/verify-mac.py" --static "$client_out" "$root/desktop/package.json"
}
item 1 'verify-mac 静态（客户端构建的功能标记）' mac_static
page() {
  (cd "$root/desktop" && npm run build:web -- --outDir "$work/web" --emptyOutDir) ||
    { echo "build:web 失败：先在仓库根 npm ci（$root/desktop 的依赖装在仓库根 node_modules）"; return 1; }
  page_text_scan "$work/web" && echo "页面 JS 没有 ${PAGE_FORBIDDEN[*]}"
}
item 2 '页面禁用字样（build:web 后扫页面 JS，与 bundle-check 同一扫描）' page
{
  printf '# precheck %s（产品树 %s，提交 %s）\n' "$(utc)" "$root" "$(release_head 2> /dev/null || echo '?')"
  printf '%s\n' "${lines[@]}"
  for f in "$work"/[0-9].log; do printf '\n## %s\n' "${f##*/}"; cat "$f"; done
} > "$report"
say "报告：$report"
(( fails == 0 )) || die "precheck：$fails 项失败（见上面 FAIL 行与 $report）"
