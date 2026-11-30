#!/bin/bash
set -euo pipefail
umask 077

bootstrap=/opt/polyforge/bootstrap/bundle.mjs
if [[ ${0##*/} == pf ]]; then
  exec node --disable-warning=ExperimentalWarning "$bootstrap" run-pf "$@"
fi

state=${PF_STATION_STATE:-/var/lib/polyforge/station}
components=$state/components
mkdir -p "$components"
# Keep this lock for the lifetime of the bootstrap. A second container using
# the same state volume must never repair or start another set of components.
exec 9>>"$components/supervisor.lock"
flock --nonblock 9

# HOME (image ENV and passwd entry) is on the state volume. Volumes created
# before it moved there do not have it yet.
install -d -m 0700 "$HOME"

# Transition code: move the harness configuration from the former custom
# directories (PI_CODING_AGENT_DIR, CLAUDE_CONFIG_DIR) to their default
# locations once, only while the default location does not exist yet.
# Claude Code keeps its main state file in CLAUDE_CONFIG_DIR when that is set
# and at ~/.claude.json otherwise, so the file leaves the directory: taken
# from the old directory before that moves, or from ~/.claude where an
# earlier boot moved the directory without it. Each step is one rename on the
# state volume, so a boot interrupted between steps finishes on the next one.
# A source that is a symbolic link, or is read through one, stays in place and
# is logged: moved, it would keep pointing into another tree.
# Delete after the first formal v0.3.0 tag is released.
#
# adopt -d|-f FROM TO [DIR]: move the directory or regular file FROM to TO;
# DIR is the directory FROM is read from when that is not the state volume.
adopt() {
  local type=$1 from=$2 to=$3 link
  [[ (-e $from || -L $from) && ! -e $to && ! -L $to ]] || return 0
  for link in "$from" "${@:4}"; do
    if [[ -L $link ]]; then
      printf 'boot-station: left %s in place: %s is a symbolic link\n' "$from" "$link" >&2
      return 0
    fi
  done
  test "$type" "$from" || return 0
  install -d -m 0700 "${to%/*}"
  mv -T -- "$from" "$to"
}
adopt -d "$state/pi" "$HOME/.pi/agent"
adopt -f "$HOME/.claude/.claude.json" "$HOME/.claude.json" "$HOME/.claude"
adopt -f "$state/claude/.claude.json" "$HOME/.claude.json" "$state/claude"
adopt -d "$state/claude" "$HOME/.claude"

exec node "$bootstrap" supervise
