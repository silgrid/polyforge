#!/bin/sh
# g2c-mixed.sh — G2-C for C5 (polyforge#286 dev.29; TS-SPLIT plan §0.6, §4):
# a pf that runs the execution-plane verbs (submit, answer, pause, resume,
# wrap, override, params, ops, task) on the TS pf and every other verb (step,
# watch, file, config, …, and the Go engine's own `pf daemon`/`pf aihub`) on
# the Go pf, so the black-box suite (test/, engine_host_test.go) judges C5's
# CLI face against a Go engine and a Go AIHub before the other verb lanes
# land. Test-only; T0's engine host replaces it.
#
#   cp g2c-mixed.sh D/pf-mixed   # D also holds pf-ts (scripts/build.mjs) and pf-go (the Go pf)
#   PF_UNDER_TEST=D/pf-mixed ENGINE_UNDER_TEST="D/pf-go daemon" AIHUB_UNDER_TEST="D/pf-go aihub" \
#     FAKEPI_BIN=<fakepi> GOWORK=off go test -count=1 -run '<tests>' ./test/
#
# The binaries are found beside the script's real path (the harness symlinks
# PF_UNDER_TEST into its bin dir, and a step's or a hermetic run's
# environment carries no variable of ours); PF_G2C_TS / PF_G2C_GO override
# them; node is D/node when present (a hermetic run's PATH may lack it), else
# PATH's. Every TS run is logged to D/ts-calls.log (PF_G2C_LOG overrides).
here=$(dirname "$(readlink -f "$0")")
verb=
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    --profile|--config|--socket|--user|--server|--api-key|-profile|-config|-socket|-user|-server|-api-key) skip=1 ;;
    -*) ;;
    *) verb=$a; break ;;
  esac
done
case "$verb" in
  submit|answer|pause|resume|wrap|override|params|ops|task)
    printf 'ts %s\n' "$*" >>"${PF_G2C_LOG:-$here/ts-calls.log}"
    node=$here/node
    [ -x "$node" ] || node=$(command -v node) || node=/usr/bin/node
    exec "$node" "${PF_G2C_TS:-$here/pf-ts}" "$@" ;;
  *) exec "${PF_G2C_GO:-$here/pf-go}" "$@" ;;
esac
