#!/usr/bin/env bash
# long-ok: this block is the help.
# The local gate, the repository's one full verification, on the checkout it lives in (HEAD, clean). README.md: what each
# group runs. A full run writes one signed record, GATE_RECORDS/<commit>.txt and .result.
# Usage: gate.sh [--release] [--strict] [--no-reuse] [--base REV] [--out DIR] [--groups G,G...]
#   --release   also the groups marked release
#   --strict    a flaky test fails the run, and flaky results are not reused
#   --no-reuse  every group runs, whatever an earlier passing run of this host holds
#   --base REV  the change's base for diff --check (default: the merge base with origin/main, else HEAD^1)
#   --out DIR   logs and scratch (default SCRATCH/sessions/<UTC>-gate-<commit>)
#   --groups    only these groups (prep always first): a partial run, no record and no signature
set -uo pipefail
GATE=$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd -P)
# shellcheck source=../release/lib/env-settings.sh
. "$GATE/../release/lib/env-settings.sh"
# shellcheck source=../release/lib/common.sh
. "$GATE/../release/lib/common.sh"
# shellcheck source=lib/groups.sh
. "$GATE/lib/groups.sh"
# shellcheck source=lib/record.sh
. "$GATE/lib/record.sh"
# shellcheck source=lib/rerun.sh
. "$GATE/lib/rerun.sh"
trap 'gate_stop 130' INT
trap 'gate_stop 143' TERM

usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$GATE/gate.sh" >&2; exit 2; }
release=0 strict=0 reuse=1 base='' out='' only=''
while (( $# )); do
  case $1 in
    --release) release=1; shift ;;
    --strict) strict=1; shift ;;
    --no-reuse) reuse=0; shift ;;
    --base) base=${2:-}; shift 2 ;;
    --out) out=${2:-}; shift 2 ;;
    --groups) only=${2:-}; shift 2 ;;
    -h|--help) usage ;;
    *) echo "gate.sh: unknown argument $1" >&2; usage ;;
  esac
done
cd "$REPO" || exit 2
gate_plan_validate || exit 2
commit=$(git rev-parse HEAD) || exit 2
dirty=$(checkout_clean) || { echo "gate.sh: $dirty" >&2; exit 2; }
if [[ -z $base ]]; then
  base=$(git merge-base HEAD origin/main 2> /dev/null) || base=$(git rev-parse HEAD^1 2> /dev/null) || base=$commit
fi
out=${out:-$SESSIONS/$(date -u +%Y%m%dT%H%M%SZ)-gate-${commit:0:12}}
install -d -m 0700 "$out" || exit 2
out=$(cd "$out" && pwd -P)

# The gate host is a polyforge host itself: its station's settings must never reach a test.
while IFS= read -r name; do unset "$name"; done < <(compgen -e | grep -E '^(PF_STATION_.*|PF_DAEMON_SOCKET)$')
inherited_state=$out/inherited-station-state
install -d -m 0700 "$inherited_state" || exit 2
export PF_STATION_STATE=$inherited_state

mapfile -t all < <(gate_groups)
groups=()
for g in "${all[@]}"; do
  [[ $g == prep ]] && continue
  if [[ -n $only ]]; then [[ ",$only," == *",$g,"* ]] && groups+=("$g")
  elif gate_due "$g" "$release" "$base"; then groups+=("$g"); fi
done
if [[ -n $only ]]; then
  for g in ${only//,/ }; do [[ " ${all[*]} " == *" $g "* ]] || { echo "gate.sh: no group $g in groups.tsv" >&2; exit 2; }; done
fi

release_browsers=$PLAYWRIGHT_BROWSERS_PATH
unset PLAYWRIGHT_BROWSERS_PATH
GATE_NODE=$(node -e 'process.stdout.write(process.execPath)')
export GATE_NODE GATE_BASE=$base GATE_OUT=$out GATE_STRICT=$strict GATE_BIN=$out/bin GATE_REPO=$REPO
# the real node first: a version manager's shim finds no configuration under a test's throwaway HOME
PATH="$(dirname -- "$GATE_NODE"):$PATH"
export PATH
mkdir -p "$GATE_BIN"
codes=$out/codes.tsv grouplines=$out/groups.tsv
: > "$codes"; : > "$grouplines"
rm -rf -- "$out/flaky.tsv" "$out"/e2e-*.lane*.out "$out/results"; mkdir -p "$out/results"
say "门禁 ${commit:0:12}（基准 ${base:0:12}）：prep ${groups[*]}；日志 $out"

GATE_SELECTED[prep]=1
gate_run_job gate_run_group prep
GATE_DONE[prep]=1
fp_tools=$(PLAYWRIGHT_BROWSERS_PATH=$release_browsers gate_fingerprint "$commit" "$REPO" | grep -v '^commit	')
export GATE_RECORDS GATE_REUSE=$reuse GATE_TOOLS=$fp_tools
if (( ! reuse )); then export VERIFY_REUSE=0; fi
for g in "${groups[@]}"; do
  GATE_SELECTED[$g]=1
  policy=$(gate_group_field "$g" reuse)
  fp=$(gate_group_fingerprint "$g" "$fp_tools")
  GATE_GROUP_FP[$g]=$fp
  if [[ $reuse == 1 && $policy != never ]] && from=$(gate_reuse_find "$g" "$fp" "$strict"); then
    GATE_REUSE_FROM[$g]=$from
    gate_reuse_stage "$g" "$from"
    say "$g 复用自 $(basename "$from" .txt | cut -c1-12)（指纹相同）"
  fi
done
gate_run_plan
gate_merge_results
gate_run_job gate_rerun_failed "$commit"
gate_group_lines_write >> "$grouplines"

if [[ $(git rev-parse HEAD) != "$commit" ]] || ! checkout_clean > /dev/null; then
  echo "gate.sh: HEAD or the tree changed during the run: no record" >&2
  exit 1
fi
if [[ -n $(find "$inherited_state" -mindepth 1 -print -quit) ]]; then
  echo "gate.sh: a test wrote the station state it inherited ($inherited_state: $(find "$inherited_state" -mindepth 1 | head -n 5 | tr '\n' ' ')): no record" >&2
  exit 1
fi
failed=$(awk -F '\t' '$2 != 0 { printf "%s=%s ", $1, $2 }' "$codes")
if [[ -z $only ]]; then
  rec=$GATE_RECORDS/$commit.txt
  { printf 'commit\t%s\n' "$commit"; printf '%s\n' "$fp_tools"; } > "$out/fingerprint.txt"
  gate_record_write "$rec" "$out/fingerprint.txt" "$codes" "$grouplines" "$out" "$release" || exit 1
  gate_sign "$rec" "$GATE_RECORDS/$commit.result" || { echo "gate.sh: signing failed" >&2; exit 1; }
  say "记录 $rec；签名结果 $GATE_RECORDS/$commit.result"
fi
gate_reused_flaky() {
  local item g src
  while IFS= read -r item; do
    [[ -n $item ]] || continue
    if [[ -f $out/flaky.tsv ]] && awk -F '\t' -v it="$item" '$1 == it { found = 1 } END { exit !found }' "$out/flaky.tsv"; then
      continue
    fi
    g=${item%%.*}
    src=''
    if [[ -n ${GATE_REUSE_FROM[$g]:-} ]]; then
      src=$(basename "${GATE_REUSE_FROM[$g]}" .txt | cut -c1-12)
    elif [[ $item == G8.test-browser && -f $out/G8.verify.log ]]; then
      src=$(sed -n 's/.*其余取自 \([0-9a-f]\{1,\}\).*/\1/p' "$out/G8.verify.log" | head -n 1)
    fi
    say "偶发，复用自 ${src:-以前记录}：$item"
  done < <(awk -F '\t' '$4 == "flaky" { print $1 }' "$codes")
}

gate_cleanup() {
  rm -rf -- "${out:?}"/g8/{source,desktop,precheck} "${out:?}"/e2e-*.shards "${out:?}"/{cache,bin,rerun-results}
  if [[ -f $out/flaky.tsv ]]; then
    if [[ -d $out/g8/verify ]]; then
      find "$out/g8/verify" -mindepth 1 -maxdepth 2 -type d \
        \( -name '*-vite' -o -name '*-vite-cache' -o -name '*-vite-[0-9]*' -o -name '.vite' \) \
        -prune -exec rm -rf -- {} +
    fi
  else
    rm -rf -- "$out/g8/verify/test-results" "$out/g8/verify/.vite"
  fi
}

[[ ! -f $out/flaky.tsv ]] || say "偶发 $(wc -l < "$out/flaky.tsv") 条：$out/flaky.tsv"
gate_reused_flaky
if [[ -n $failed ]]; then say "门禁 ${commit:0:12}：失败 $failed"; exit 1; fi
flaky=$(awk -F '\t' '$4 == "flaky" { printf "%s ", $1 }' "$codes")
if (( strict )) && [[ -n $flaky ]]; then say "门禁 ${commit:0:12}：--strict 不收偶发 $flaky"; exit 1; fi
gate_cleanup
if [[ -n $flaky ]]; then
  say "门禁 ${commit:0:12}：通过，其中偶发 ${flaky% }（$(wc -l < "$codes") 项）"
else
  say "门禁 ${commit:0:12}：全部 0（$(wc -l < "$codes") 项）"
fi
