#!/usr/bin/env bash
# gate.sh: the local gate, the repository's one full verification. It runs on the checkout it lives in (HEAD, clean):
# the groups of tools/gate/groups.tsv in their order, a group whose fingerprint an earlier passing run of this host
# already holds taken from that run's record. A full run writes one record, GATE_RECORDS/<commit>.txt (the release
# kit's format: its verify step reuses the G8 checks of it per check), and signs a result of it with the release
# signing key, GATE_RECORDS/<commit>.result (tools/gate/result.mjs). README.md says what each group runs.
# Usage: gate.sh [--release [--release-version V --commit SHA]] [--no-reuse] [--base REV] [--out DIR] [--groups G,G...]
#   --release   also the groups marked release (a result the release kit accepts must have them)
#   --release-version V --commit SHA   bind a release result to this version and the exact detached HEAD
#   --no-reuse  every group runs (and is recorded)
#   --base REV  the change's base for comment-lint, diff --check and loc-report (default: the merge base with
#               origin/main, else HEAD^1)
#   --out DIR   logs and scratch (default SCRATCH/sessions/<UTC>-gate-<commit>)
#   --groups    only these groups (prep always first): a partial run, no record and no signature
# Exit 0 when every item is 0 or an authorized not-applicable disposition.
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

usage() { sed -n '2,15p' "$GATE/gate.sh" | sed 's/^# \{0,1\}//' >&2; exit 2; }
release=0 reuse=1 base='' out='' only=''
candidate_version='' candidate_commit=''
while (( $# )); do
  case $1 in
    --release) release=1; shift ;;
    --release-version) [[ -n ${2:-} && -z $candidate_version ]] || usage; candidate_version=$2; shift 2 ;;
    --commit) [[ -n ${2:-} && -z $candidate_commit ]] || usage; candidate_commit=$2; shift 2 ;;
    --no-reuse) reuse=0; shift ;;
    --base) base=${2:-}; shift 2 ;;
    --out) out=${2:-}; shift 2 ;;
    --groups) only=${2:-}; shift 2 ;;
    -h|--help) usage ;;
    *) echo "gate.sh: unknown argument $1" >&2; usage ;;
  esac
done
cd "$REPO" || exit 2
commit=$(git rev-parse HEAD) || exit 2
dirty=$(checkout_clean) || { echo "gate.sh: $dirty" >&2; exit 2; }
if [[ -n $candidate_version || -n $candidate_commit ]]; then
  if [[ $release != 1 || ! $candidate_commit =~ ^[0-9a-f]{40}$ || $candidate_commit != "$commit" ]] ||
    ! checkout_detached >/dev/null ||
    ! node --input-type=module -e 'import { isReleaseVersion } from "./tools/gate/lib/compat-release.mjs"; process.exitCode = isReleaseVersion(process.argv[1]) ? 0 : 1' -- "$candidate_version"; then
    echo 'gate.sh: candidate requires --release, a GA/RC --release-version and --commit matching detached HEAD' >&2
    exit 2
  fi
fi
export GATE_CANDIDATE_VERSION=$candidate_version GATE_CANDIDATE_COMMIT=$candidate_commit
if [[ -z $base ]]; then
  base=$(git merge-base HEAD origin/main 2> /dev/null) || base=$(git rev-parse HEAD^1 2> /dev/null) || base=$commit
fi
out=${out:-$SESSIONS/$(date -u +%Y%m%dT%H%M%SZ)-gate-${commit:0:12}}
install -d -m 0700 "$out" || exit 2
out=$(cd "$out" && pwd -P)

# The gate host is a polyforge host itself: its station's settings (PF_STATION_*, the daemon socket) never reach a
# test. PF_STATION_STATE names an empty directory of this run instead, so a station a suite starts with the inherited
# environment writes there and not into the live state; anything found in it at the end fails the run.
while IFS= read -r name; do unset "$name"; done < <(compgen -e | grep -E '^(PF_STATION_.*|PF_DAEMON_SOCKET)$')
inherited_state=$out/inherited-station-state
install -d -m 0700 "$inherited_state" || exit 2
export PF_STATION_STATE=$inherited_state

mapfile -t all < <(gate_groups)
groups=()
for g in "${all[@]}"; do
  [[ $g == prep ]] && continue
  if [[ -n $only ]]; then [[ ",$only," == *",$g,"* ]] && groups+=("$g")
  elif [[ $(gate_group_field "$g" when) == always || $release == 1 ]]; then groups+=("$g"); fi
done
if [[ -n $only ]]; then
  for g in ${only//,/ }; do [[ " ${all[*]} " == *" $g "* ]] || { echo "gate.sh: no group $g in groups.tsv" >&2; exit 2; }; done
fi

# The record's toolchain lines are the release's (common.sh points PLAYWRIGHT_BROWSERS_PATH at the release's browsers,
# as its verify step does, so verify reuses G8's checks); the items outside G8 (which sets it again) run with the
# host's own browsers, as a developer's run of the same suites does.
release_browsers=$PLAYWRIGHT_BROWSERS_PATH
unset PLAYWRIGHT_BROWSERS_PATH
GATE_NODE=$(node -e 'process.stdout.write(process.execPath)')
export GATE_NODE GATE_BASE=$base GATE_OUT=$out GATE_BIN=$out/bin GATE_REPO=$REPO
# the real node first: a version manager's shim finds no configuration under a test's throwaway HOME
PATH="$(dirname -- "$GATE_NODE"):$PATH"
export PATH
mkdir -p "$GATE_BIN"
codes=$out/codes.tsv grouplines=$out/groups.tsv
: > "$codes"; : > "$grouplines"
say "门禁 ${commit:0:12}（基准 ${base:0:12}）：prep ${groups[*]}；日志 $out"

gate_run_group prep
fp_tools=$(PLAYWRIGHT_BROWSERS_PATH=$release_browsers gate_fingerprint "$commit" "$REPO" | grep -v '^commit	')
for g in "${groups[@]}"; do
  policy=$(gate_group_field "$g" reuse)
  fp=$(gate_group_fingerprint "$g" "$fp_tools")
  if [[ $reuse == 1 && $policy != never ]] && from=$(gate_reuse_find "$g" "$fp"); then
    gate_reuse_apply "$g" "$from"
    printf '%s\t%s\t%s\n' "$g" "$fp" "$from" >> "$grouplines"
    say "$g 复用自 $(basename "$from" .txt | cut -c1-12)（指纹相同）"
  else
    gate_run_group "$g"
    printf '%s\t%s\trun\n' "$g" "$fp" >> "$grouplines"
  fi
done

if [[ $(git rev-parse HEAD) != "$commit" ]] || ! checkout_clean > /dev/null; then
  echo "gate.sh: HEAD or the tree changed during the run: no record" >&2
  exit 1
fi
if [[ -n $(find "$inherited_state" -mindepth 1 -print -quit) ]]; then
  echo "gate.sh: a test wrote the station state it inherited ($inherited_state: $(find "$inherited_state" -mindepth 1 | head -n 5 | tr '\n' ' ')): no record" >&2
  exit 1
fi
failed=$(awk -F '\t' '$2 != "0" && !($1 == "G5.compat" && $2 == "na:0.3.0-rc.5" && $4 == "run") { printf "%s=%s ", $1, $2 }' "$codes")
na=$(awk -F '\t' '$2 ~ /^na:/ { print $1 "=" $2 }' "$codes")
if [[ -n $na ]] && ! "$GATE_NODE" "$GATE/lib/compat-release.mjs" "$candidate_version" "$candidate_commit" >/dev/null; then
  echo 'gate.sh: COMPAT N/A release context is no longer valid: no record' >&2
  exit 1
fi
if [[ -z $only ]]; then
  rec=$GATE_RECORDS/$commit.txt
  { printf 'commit\t%s\n' "$commit"; printf '%s\n' "$fp_tools"; } > "$out/fingerprint.txt"
  gate_record_write "$rec" "$out/fingerprint.txt" "$codes" "$grouplines" "$out" "$release" "$candidate_version" || exit 1
  gate_sign "$rec" "$GATE_RECORDS/$commit.result" || { echo "gate.sh: signing failed" >&2; exit 1; }
  say "记录 $rec；签名结果 $GATE_RECORDS/$commit.result"
fi
if [[ -n $failed ]]; then say "门禁 ${commit:0:12}：失败 $failed"; exit 1; fi
if [[ -n $na ]]; then say "门禁 ${commit:0:12}：无失败；不适用：$na"
else say "门禁 ${commit:0:12}：全部 0（$(wc -l < "$codes") 项）"; fi
