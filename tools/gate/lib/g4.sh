#!/usr/bin/env bash
# g4.sh: G4, cross-implementation resume (test/g4_crossimpl_test.go, build tag g4crossimpl) between this tree and the
# release tools/gate/g4-target names, both through the release entry, in a network namespace with only lo. The
# target is built once per commit into the release data dir (gate-impl/<commit>, build-impl.sh) and reused.
set -uo pipefail
: "${GATE_OUT:?}" "${GATE_BIN:?}" "${GATE_NODE:?}"
# shellcheck source=../../release/lib/env-settings.sh
. tools/release/lib/env-settings.sh
# shellcheck source=../../release/lib/common.sh
. tools/release/lib/common.sh
target=$(head -n 1 tools/gate/g4-target)
rev=$(git rev-parse --verify "$target^{commit}") || { echo "g4.sh: no commit for $target (fetch the tags)"; exit 1; }
impl=$CH/gate-impl/$rev
if [[ $(cat "$impl/REV" 2> /dev/null) != "$rev" ]]; then
  bash tools/gate/lib/build-impl.sh "$rev" "$impl" || { echo "g4.sh: building $target failed"; exit 1; }
fi
mkdir -p "$GATE_OUT/g4-self" "$GATE_OUT/g4-other"
entry() { printf '/usr/bin/env PF_STATION_PASSWORD=%s PF_STATION_WORKSPACE=%s %s --import %s --conditions=source %s/apps/workstation/service/src.ts' \
  "$1" "$2" "$GATE_NODE" "$PWD/tools/gate/lib/station-env.mjs" "$3"; }
self=$(entry gate-station "$GATE_OUT/g4-self" "$PWD")
echo "g4.sh: self $(git rev-parse --short=12 HEAD), other $target ($rev)"
exec unshare -n sh -c 'ip link set lo up && exec "$@"' g4 env GOWORK=off XDG_CACHE_HOME="$GATE_OUT/cache" PFV1_PREBUILT_BINS="$GATE_BIN" \
  PF_UNDER_TEST="$GATE_BIN/pf" ENGINE_UNDER_TEST="ts $self" G4_SELF_PF="$GATE_BIN/pf" G4_SELF_ENGINE="$self" \
  G4_OTHER_PF="$impl/pf" G4_OTHER_ENGINE="$(entry g4-other "$GATE_OUT/g4-other" "$impl/tree")" \
  go test -tags g4crossimpl -count=1 -timeout 60m -run '^TestG4CrossImpl$' -v ./test/
