#!/usr/bin/env bash
# precheck.sh: the kit's own checks against this checkout before the freeze, so one gone stale against the product fails here
# and not in the release run. Every check runs whatever the others did; the report is WORK/report.txt. Also run by the local gate's G8.
#   1  verify-mac.py --static on the client build; a build older than ROOT/desktop/src fails as stale (npm run build first)
#   2  npm run build:web (npm ci at the repository root first), then the scan for words the page must not carry
# Usage: precheck.sh [--product-root DIR] [--client-out DIR] [--work DIR]
#   --product-root  default this checkout's apps/; --client-out  default ROOT/desktop/out
#   --work          default SCRATCH/sessions/<UTC>-286-precheck-<hex>
set -uo pipefail
# Before this script's first command: NODE_ENV=production in the caller's session makes npm ci leave out devDependencies.
unset NODE_ENV
# The repository's umask, whatever the caller's. What must stay private is made 0700 explicitly, not by the umask.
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
