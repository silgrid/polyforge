#!/usr/bin/env bash
# quick.sh BASE: the local gate's quick items (groups.tsv, Q) that BASE..HEAD reaches by the table's paths rows. Each one runs; a
# red one fails the whole. quick.sh --list PATH... prints what a change to PATH... would run.
set -uo pipefail
GATE=$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd -P)
# shellcheck source=lib/groups.sh
. "$GATE/lib/groups.sh"
cd "$GATE/../.." || exit 2
gate_plan_validate || exit 2
if [[ ${1:-} == --list ]]; then gate_quick_items "${@:2}"; exit; fi
export GATE_BASE=${1:?usage: quick.sh BASE}
changed=$(git -c core.quotePath=false diff --name-only --no-renames "$GATE_BASE" HEAD) || exit 2
mapfile -t paths <<< "$changed"
red=()
while IFS=$'\t' read -r name cmd; do
  echo "== $name: $cmd"
  sh -c "$cmd" < /dev/null || red+=("$name")
done < <(gate_quick_items "${paths[@]}")
(( ! ${#red[@]} )) || { echo "quick.sh: failed: ${red[*]}" >&2; exit 1; }
