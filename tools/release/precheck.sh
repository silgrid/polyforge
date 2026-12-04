#!/usr/bin/env bash
# precheck.sh (RELFLOW C): the release kit's own checks run against the product root V before the freeze (INTEG), so a
# check or smoke gone stale against the product fails there, all at once, and not as a stop-fix-resume cycle in the
# release run (dev.27: ui-check's renamed button and popover title, verify-mac's markers). Read only on V; writes only
# --work. Every check runs whatever the others did; one report, WORK/report.txt; exit 1 when any check failed.
#  1. verify-mac 静态   lib/smoke/verify-mac.py --static on the client build (--client-out, default V/client/out) and
#                       V/client/package.json; a build older than V/client/src fails as stale (run npm run build first)
#  2. 界面字面量       lib/smoke/ui-literals.py: every UI word ui-check.mjs and legacy-image-check.mjs look for is in
#                       V/client/src as a whole string or text node
#  3. 开关清单         lib/knob-audit.py inventory on V (client, workstation, site, android, ios): every test knob the
#                       product reads is registered in lib/knobs.tsv (a new one stops the release until it is audited)
#  4. 冒烟脚本         lib/smoke and lib/gates: every *.py compiles, every *.mjs passes node --check; the secret scanner's
#                       self-test (throwaway keys) passes
#  5. ui-check         only with --ui-host: lib/smoke/ui-check.mjs against a running host of V (SMOKE_KEEP_GOING=1: every
#                       failed section listed), password on stdin; the host needs the smoke's seed (session 「冒烟提问」 with
#                       its reply, /workspace/smoke-file.md, Pi installed) or those sections fail as expected; run it in the
#                       host's network namespace when the host runs in one (BRIEF: browser tests inside unshare -n)
# Usage: precheck.sh [--product-root DIR] [--client-out DIR] [--work DIR]
#                    [--ui-host ORIGIN --ui-session ID --ui-version VERSION < password]
#   --product-root  default the release config's PF_RELEASE_PRODUCT_ROOT
#   --work          default SCRATCH/sessions/<UTC>-286-precheck-<hex>
set -uo pipefail
# shellcheck source=lib/common.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/lib/common.sh"

usage() { sed -n '2,21p' "$KIT/precheck.sh" | sed 's/^# \{0,1\}//' >&2; exit 2; }
root=$V client_out='' work='' ui_host='' ui_session='' ui_version=''
while (( $# )); do
  case $1 in
    --product-root) root=${2:-}; shift 2 ;;
    --client-out) client_out=${2:-}; shift 2 ;;
    --work) work=${2:-}; shift 2 ;;
    --ui-host) ui_host=${2:-}; shift 2 ;;
    --ui-session) ui_session=${2:-}; shift 2 ;;
    --ui-version) ui_version=${2:-}; shift 2 ;;
    -h|--help) usage ;;
    *) die "未知参数：$1" ;;
  esac
done
[[ -d $root/client ]] || die "产品根没有 client/：$root"
[[ -z $ui_host || ( -n $ui_session && -n $ui_version ) ]] || die '--ui-host 要同时给 --ui-session 与 --ui-version（密码走 stdin）'
client_out=${client_out:-$root/client/out}
work=${work:-$SESSIONS/$(date -u +%Y%m%dT%H%M%SZ)-286-precheck-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')}
mkdir -p "$work" || die "建不了 $work"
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
item 2 '界面字面量（ui-check、legacy-image-check 在客户端源码里）' \
  python3 -I "$LIB/smoke/ui-literals.py" --root "$root/client/src" "$LIB/smoke/ui-check.mjs" "$LIB/smoke/legacy-image-check.mjs"
item 3 '开关清单（knob-audit inventory，lib/knobs.tsv）' python3 -I "$LIB/knob-audit.py" inventory --registry "$LIB/knobs.tsv" \
  client="$root/client" workstation="$root/workstation" site="$root/site" android="$root/android" ios="$root/ios"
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
{
  printf '# precheck %s（V=%s）\n' "$(utc)" "$root"
  printf '%s\n' "${lines[@]}"
  for f in "$work"/[0-9].log; do printf '\n## %s\n' "${f##*/}"; cat "$f"; done
} > "$report"
say "报告：$report"
(( fails == 0 )) || die "precheck：$fails 项失败（见上面 FAIL 行与 $report）"
