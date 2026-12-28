#!/bin/sh
# Deploys one released version onto the shared AIHub's server. Hosts are out of scope: their AIHub and pf ship in the Bundle.
# long-ok: an operator works from this text: usage, exit codes, environment and the hard constraints in one place.
# What each step does: the plan --dry-run prints, and docs/reference/release.md.
#
# Usage:
#   .polyforge/deploy.sh <version> --confirm <version> [--dry-run] [--force] [--confirm-prune <backup>[,<backup>...]]
#   .polyforge/deploy.sh --preflight
#   ./deploy.sh <version> --on-server --package <dir> (--dry-run | --confirm <version> [--confirm-prune ...])
#     --confirm        must equal <version>; deliberately no prompt and no --yes.
#     --confirm-prune  every backup dir this run may delete; a plan that prunes one it does not name is refused.
#     --dry-run        steps 0-1 really run (read-only on the server), steps 2-8 are printed; no lock is taken.
#     --force          redeploy the running version, or downgrade. Refused even so: a changed shipped deploy/sql dir, and a
#                      downgrade whose target lacks a deploy/sql dir of the running version (no rollback SQL runs for it).
#     --preflight      read-only check of this machine and the server; the release workflow runs it before it releases.
#     --on-server      server mode: runs on the AIHub's own server from a deploy package of the distribution channel; no
#                      deploy configuration, ssh, GitHub or git; upgrades only.
#
# Exit codes (the last stdout line is machine-readable on 0, 10 and 11):
#   0   deployed.            deployed=<version> previous=<old>
#   1   refused, or failed BEFORE the swap: nothing on the running service changed
#   2   usage error, a required variable missing included
#   3   deploy lock held by another deploy: nothing changed
#   10  failed AFTER the swap and ROLLED BACK.   deployed=ROLLED_BACK previous=<old> attempted=<version>
#   11  the rollback failed too: production state is uncertain, act by hand.   deployed=UNKNOWN previous=<old> attempted=<version>
#
# Hard constraints:
#   - the server never holds GitHub credentials and never builds: this machine pulls the image, verifies it and ships it;
#   - only the switch window (old container stops, upgrade SQL, new container starts) interrupts the service; nothing else
#     may be added to it;
#   - a failure from the window on rolls back by itself, the rollback SQL first: the old binary must never see the
#     post-upgrade schema. Restoring data stays manual, as it needs a stop;
#   - both modes hold one lock, <compose dir>/.deploy.lock, from step 2 to the exit; it is checked before every long step;
#   - a failed deploy is run again with the same version, never by releasing the commit a second time;
#   - a running version with a pre-release suffix and no tag here is another fork's line: refused, handled by hand.
#
# Several targets: PF_CELL_TARGETS carries one "<profile>\t<server>\t<deploy configuration file>" line per serving Cell. Each
# target prints
#     target: <profile> status=<status> exit=<code> server=<server>
# (deployed | already_deployed | ok | rolled_back | rollback_failed | not_changed | not_attempted) and the LAST line is
#     targets: <profile>=<status> ...
# The exit code is the failed target's own.
#
# Environment, required - no defaults, the deployment's topology is not in this repo. Set in the environment, which wins, or in
# the untracked ~/.config/polyforge/deploy.env (a step process names its Cell's own file in PF_DEPLOY_ENV):
#   AIHUB_HOST=root@<aihub-host>                      (ssh target of the server)
#   AIHUB_DATA=/<path>/aihub                          (aihub data dir on the server)
#   COMPOSE_FILE=/<path>/aihub-app/docker-compose.yml (on the server)
#   COMPOSE_PROJECT=<compose-project>
#   DEPLOY_LOCK_FILE=/<path>/aihub-app/.deploy.lock   (on the server, beside COMPOSE_FILE)
# Environment (defaults):
#   AIHUB_CONTAINER=aihub   BACKUP_ROOT=/data/polyforge-backups (local)
#   GH_REPO=silgrid/polyforge   GHCR_IMAGE=ghcr.io/silgrid/polyforge-aihub   AIHUB_PORT=8080   WAIT_SECS=60
#   DEPLOY_REMOTE_IS=<owner>/<repo> (none; states the repo of an origin that is not a github.com URL)
#   AIHUB_SERVICE=aihub   LOCK_WAIT_SECS=20
#   BACKUP_KEEP=3 (verified backups kept on each side; all = never prune; server mode reads <compose dir>/.deploy.keep)
#   DRAIN_SECS=15 (stop_grace_period; must exceed aihub's own 10s drain)   MAX_DOWNTIME_SECS=20 (warns; > DRAIN_SECS)
#   UP_WAIT_SECS=120 (fails; covers aihub's one-time memory content migration at its first start)
#   AIHUB_DOMAIN= (none: no HTTPS front)   AIHUB_PLAIN_PORT=open (or local; read only with a domain)
set -eu

USAGE="usage: .polyforge/deploy.sh <version> --confirm <version> [--dry-run] [--force]
                            [--confirm-prune <backup>[,<backup>...]]
       .polyforge/deploy.sh --preflight
       ./deploy.sh <version> --on-server --package <dir> (--dry-run | --confirm <version> [--confirm-prune ...])"
TAG=""
DRY=""
PREFLIGHT=""
FORCE=""
CONFIRM=""
CONFIRM_SET=""
CONFIRM_PRUNE=""; CONFIRM_PRUNE_SET=""   # the backup dirs the operator lets this run delete (see "Backup retention")
ON_SERVER=""; PKG=""   # server mode (see "Server mode"): --on-server, and the unpacked deploy package --package <dir>
# The only directory names retention ever considers.
BACKUP_NAME_RE='^aihub-backup-[A-Za-z0-9._+-]+-[0-9]{8}T[0-9]{6}Z$'
# for the per-target subprocesses: the loop below shifts the arguments away
_mt_argv="$*"
while [ $# -gt 0 ]; do
  a="$1"; shift
  case "$a" in
    --dry-run) DRY=1 ;;
    --preflight) PREFLIGHT=1 ;;
    --on-server) ON_SERVER=1 ;;
    --package)
      if [ $# -lt 1 ]; then echo "deploy: $a needs a value (the unpacked deploy package)" >&2; echo "$USAGE" >&2; exit 2; fi
      PKG="$1"; shift ;;
    --package=*) PKG="${a#--package=}" ;;
    --force) FORCE=1 ;;
    --confirm)
      if [ $# -lt 1 ]; then echo "deploy: --confirm needs a value (the version again)" >&2; echo "$USAGE" >&2; exit 2; fi
      CONFIRM="$1"; CONFIRM_SET=1; shift ;;
    --confirm=*) CONFIRM="${a#--confirm=}"; CONFIRM_SET=1 ;;
    --confirm-prune)
      if [ $# -lt 1 ]; then echo "deploy: $a needs a value" >&2; echo "$USAGE" >&2; exit 2; fi
      CONFIRM_PRUNE="$1"; CONFIRM_PRUNE_SET=1; shift ;;
    --confirm-prune=*) CONFIRM_PRUNE="${a#--confirm-prune=}"; CONFIRM_PRUNE_SET=1 ;;
    --yes|-y) echo "deploy: --yes is not allowed - confirm with --confirm <version>" >&2; exit 2 ;;
    -*) echo "deploy: unknown flag $a (use --confirm <version>, --dry-run, --force, --confirm-prune <backups>, --on-server --package <dir>)" >&2; exit 2 ;;
    *)
      if [ -n "$TAG" ]; then echo "deploy: more than one version given" >&2; exit 2; fi
      TAG="$a" ;;
  esac
done
if [ -n "$ON_SERVER$PKG" ]; then
  [ -n "$PKG" ] || { echo "deploy: --on-server needs --package <dir> (the unpacked deploy package)" >&2; echo "$USAGE" >&2; exit 2; }
  [ -n "$ON_SERVER" ] || { echo "deploy: --package needs --on-server (a deploy package is deployed on the AIHub's server itself)" >&2; echo "$USAGE" >&2; exit 2; }
  [ -z "$FORCE$PREFLIGHT" ] || { echo "deploy: --on-server only upgrades: no --force, no --preflight (redeploy or downgrade from the command line)" >&2; exit 2; }
  [ -d "$PKG" ] || { echo "deploy: --package $PKG is not a directory" >&2; exit 2; }
  PKG="$(cd "$PKG" && pwd -P)"
  case "$PKG" in
    *[!A-Za-z0-9._/+@:,%=-]*) echo "deploy: --package must be a plain path (letters, digits, . _ / + - @ : , % =), got $PKG" >&2; exit 2 ;;
  esac
fi
if [ -n "$PREFLIGHT" ]; then
  if [ -n "$TAG$CONFIRM_SET$DRY$FORCE$CONFIRM_PRUNE_SET" ]; then echo "deploy: --preflight takes no version and no other flag" >&2; echo "$USAGE" >&2; exit 2; fi
elif [ -z "$TAG" ]; then
  echo "$USAGE" >&2
  exit 2
fi
if [ -n "$CONFIRM_PRUNE_SET" ]; then
  for _cp in $(printf '%s' "$CONFIRM_PRUNE" | tr ',' ' '); do
    printf '%s\n' "$_cp" | grep -Eq "$BACKUP_NAME_RE" \
      || { echo "deploy: --confirm-prune: \"$_cp\" is not a backup directory name (aihub-backup-<version>-<YYYYMMDDTHHMMSSZ>)" >&2; exit 2; }
  done
fi
if [ -z "$PREFLIGHT" ]; then
case "$TAG" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "deploy: tag must look like v<major>.<minor>.<patch> (got \"$TAG\")" >&2; exit 2 ;;
esac
case "$TAG" in
  *[!A-Za-z0-9._-]*) echo "deploy: tag has unexpected characters (got \"$TAG\")" >&2; exit 2 ;;
esac
fi
# A deploy happens because a person typed the version twice. Checked before ANY network work.
if [ -n "$CONFIRM_SET" ] && [ "$CONFIRM" != "$TAG" ]; then
  echo "deploy: REFUSED - --confirm \"$CONFIRM\" does not equal the version \"$TAG\". Nothing was touched." >&2
  echo "$USAGE" >&2
  exit 1
fi
if [ -z "$DRY" ] && [ -z "$CONFIRM_SET" ] && [ -z "$PREFLIGHT" ]; then
  echo "deploy: REFUSED - a real deploy needs --confirm $TAG (no prompt, no --yes). Nothing was touched." >&2
  echo "$USAGE" >&2
  exit 1
fi

# The refusal when the merged AIHUB_HOST is not the work item's Cell server; empty when it is.
_tc_mismatch() {
  if _tc_differs "$AIHUB_HOST" "$PF_CELL_SERVER"; then
    printf "the deploy target %s (AIHUB_HOST %s) is not this work item's Cell server %s (PF_CELL_SERVER %s)" \
      "$_tc_resolved" "$AIHUB_HOST" "$_tc_cell" "$PF_CELL_SERVER"
  fi
}
# Succeeds when the host does NOT name that server; leaves both sides in _tc_resolved and _tc_cell. An ssh alias is resolved
# locally: ssh -G reads the configuration, never the network.
_tc_differs() {
  _tc_host="${1#*@}"
  _tc_resolved="$(ssh -G "$_tc_host" 2>/dev/null | sed -n 's/^hostname //p' | head -n 1)"
  [ -n "$_tc_resolved" ] || _tc_resolved="$_tc_host"
  _tc_cell="$(printf '%s' "$2" | sed -n 's#^[a-zA-Z][a-zA-Z0-9+.-]*://\([^:/@]*\).*#\1#p' | tr '[:upper:]' '[:lower:]')"
  [ "$(printf '%s' "$_tc_resolved" | tr '[:upper:]' '[:lower:]')" != "$_tc_cell" ]
}

# Several targets: each is one clean subprocess of this script (PF_DEPLOY_ONE=1) that reads only its own Cell's configuration,
# so one target's values never reach another's. A Cell without a deploy configuration file is a client only, not a target;
# with fewer than two targets this block does nothing.
if [ -n "${PF_CELL_TARGETS:-}" ] && [ -z "${PF_DEPLOY_ONE:-}" ] && [ -z "$PKG" ]; then
  _mt_rows=""
  while IFS='	' read -r _mt_p _mt_s _mt_e; do
    [ -n "$_mt_p" ] || continue
    [ -f "$_mt_e" ] || continue
    _mt_rows="$_mt_rows$_mt_p $_mt_s $_mt_e
"
  done <<EOF
$PF_CELL_TARGETS
EOF
  _mt_n="$(printf '%s' "$_mt_rows" | grep -c . || true)"
  if [ "$_mt_n" -ge 2 ]; then
    printf 'deploy: targets (%s): %s\n' "$_mt_n" "$(printf '%s' "$_mt_rows" | awk '{printf "%s ", $1}')"
    # Every check here runs before any network work, --dry-run and --preflight included. The subshell keeps a target's
    # configuration out of this process; the environment wins over the file, as in the run below.
    _mt_host() { _mt_var "$1" AIHUB_HOST; }
    _mt_var() {
      ( _mt_snap="$(export -p)"
        # shellcheck source=/dev/null # an operator-owned deploy configuration
        [ -f "$1" ] && { set -a; . "$1"; set +a; eval "$_mt_snap"; }
        eval "printf '%s' \"\${$2:-}\"" )
    }
    _mt_mine=""
    while read -r _mt_p _mt_s _mt_e; do
      [ -n "$_mt_p" ] || continue
      [ "$_mt_p" = "${PF_CELL:-}" ] && _mt_mine=1
    done <<MTROWS
$_mt_rows
MTROWS
    if [ -z "$_mt_mine" ]; then
      echo "deploy: REFUSED - the work item's Cell ${PF_CELL:-<none stated>} is not among this machine's deploy targets ($(printf '%s' "$_mt_rows" | awk '{printf "%s ", $1}')); a release work item never deploys targets its Cell does not own. Nothing was touched." >&2
      exit 1
    fi
    while read -r _mt_p _mt_s _mt_e; do
      [ -n "$_mt_p" ] || continue
      _mt_h="$(_mt_host "$_mt_e")"
      if [ -z "$_mt_h" ]; then
        echo "deploy: REFUSED - target $_mt_p: its deploy configuration $_mt_e sets no AIHUB_HOST (nor does the environment), so it does not point at its own Cell $_mt_p's server $_mt_s (PF_CELL_TARGETS row $_mt_p). Nothing was touched." >&2
        exit 1
      fi
      if _tc_differs "$_mt_h" "$_mt_s"; then
        echo "deploy: REFUSED - target $_mt_p: its deploy configuration $_mt_e points at $_tc_resolved (AIHUB_HOST $_mt_h), not at its own Cell $_mt_p's server $_tc_cell (PF_CELL_TARGETS row $_mt_p: $_mt_s). Nothing was touched." >&2
        exit 1
      fi
    done <<MTROWS
$_mt_rows
MTROWS
    # two targets sharing a BACKUP_ROOT would mix - and prune - each other's backups
    _mt_roots=""
    while read -r _mt_p _mt_s _mt_e; do
      [ -n "$_mt_p" ] || continue
      _mt_b="$(_mt_var "$_mt_e" BACKUP_ROOT)"
      _mt_roots="$_mt_roots${_mt_b:-/data/polyforge-backups} $_mt_p
"
    done <<MTROWS
$_mt_rows
MTROWS
    _mt_dup="$(printf '%s' "$_mt_roots" | awk 'NF { n[$1]++; t[$1] = t[$1] " " $2 } END { for (r in n) if (n[r] > 1) print r ":" t[r] }' | head -n 1)"
    if [ -n "$_mt_dup" ]; then
      echo "deploy: REFUSED - the targets${_mt_dup#*:} share one BACKUP_ROOT (${_mt_dup%%:*}); every target needs its own backup directory. Nothing was touched." >&2
      exit 1
    fi
    # The work item's own Cell first, the rest by name. The first failure stops the walk, and a target that already
    # succeeded is never rolled back. A status follows from the exit code and the machine-readable last line.
    _mt_order="$(printf '%s' "$_mt_rows" | awk -v me="${PF_CELL:-}" '$1 == me')
$(printf '%s' "$_mt_rows" | awk -v me="${PF_CELL:-}" 'NF && $1 != me' | sort -k1,1)"
    _mt_tmp="$(mktemp -d "${TMPDIR:-/tmp}/pf-deploy-targets.XXXXXX")"
    trap 'rm -rf "$_mt_tmp"' EXIT
    _mt_rc=0
    _mt_sum=""
    while read -r _mt_p _mt_s _mt_e; do
      [ -n "$_mt_p" ] || continue
      if [ "$_mt_rc" -ne 0 ]; then
        _mt_st=not_attempted
        echo "target: $_mt_p status=$_mt_st server=$_mt_s"
        _mt_sum="$_mt_sum $_mt_p=$_mt_st"
        continue
      fi
      echo "deploy: ---- target $_mt_p ($_mt_s, $_mt_e) ----"
      # shellcheck disable=SC2086 # the original arguments, split on purpose
      { env PF_DEPLOY_ONE=1 PF_CELL="$_mt_p" PF_CELL_SERVER="$_mt_s" PF_DEPLOY_ENV="$_mt_e" sh "$0" $_mt_argv </dev/null \
          && echo 0 >"$_mt_tmp/rc" || echo "$?" >"$_mt_tmp/rc"; } | tee "$_mt_tmp/out"
      _mt_one="$(cat "$_mt_tmp/rc")"
      _mt_last="$(tail -n 1 "$_mt_tmp/out")"
      case "$_mt_one:$_mt_last" in
        0:deployed=*) _mt_st=deployed ;;
        0:already_deployed=*) _mt_st=already_deployed ;;
        0:*) _mt_st=ok ;;
        10:*) _mt_st=rolled_back ;;
        11:*) _mt_st=rollback_failed ;;
        *) _mt_st=not_changed ;;
      esac
      [ "$_mt_one" -eq 0 ] || _mt_rc="$_mt_one"
      echo "target: $_mt_p status=$_mt_st exit=$_mt_one server=$_mt_s"
      _mt_sum="$_mt_sum $_mt_p=$_mt_st"
    done <<EOF
$_mt_order
EOF
    echo "targets:$_mt_sum"
    exit "$_mt_rc"
  fi
fi

# PF_DEPLOY_ENV must exist when it is set: a Cell never falls back to another Cell's configuration.
DEPLOY_ENV="${HOME:-}/.config/polyforge/deploy.env"
if [ -n "$PKG" ]; then
  # server mode: the running aihub container states the configuration
  AIHUB_CONTAINER="${AIHUB_CONTAINER:-aihub}"
  # shellcheck disable=SC2016
  _pcfg='import json, os, sys
c = json.load(sys.stdin)[0]
l = (c.get("Config") or {}).get("Labels") or {}
def stop(m):
    print(m)
    sys.exit(3)
proj, svc = l.get("com.docker.compose.project", ""), l.get("com.docker.compose.service", "")
if not proj or not svc:
    stop("it was not started by docker compose (no com.docker.compose.project / service labels)")
files = [f for f in l.get("com.docker.compose.project.config_files", "").split(",") if f]
if len(files) != 1:
    stop("its compose project has %d config files (%s); deploy.sh edits exactly one" % (len(files), ",".join(files)))
f = files[0]
if not os.path.isabs(f):
    f = os.path.join(l.get("com.docker.compose.project.working_dir", ""), f)
mounts = [m for m in c.get("Mounts") or [] if m.get("Destination") == "/data"]
if len(mounts) != 1 or not mounts[0].get("Source"):
    stop("it mounts no /data")
if mounts[0].get("Type") != "bind":
    stop("it mounts /data from a %s, not a bind mount: the backups go beside the data directory, and the directory of a volume goes with the volume" % mounts[0].get("Type"))
data = [mounts[0]["Source"]]
ports = ((c.get("NetworkSettings") or {}).get("Ports") or {}).get("8080/tcp") or []
hp = [p.get("HostPort") for p in ports if p.get("HostPort") and p.get("HostIp", "") in ("", "0.0.0.0", "127.0.0.1", "::")]
if not hp:
    stop("it publishes no host port for 8080/tcp on 127.0.0.1 (the switch window polls http://127.0.0.1:<port>/)")
print("\n".join([proj, f, svc, data[0], hp[0]]))'
  _pout="$(docker inspect "$AIHUB_CONTAINER" 2>/dev/null | python3 -I -c "$_pcfg" 2>/dev/null)" || {
    printf '\ndeploy: FAILED at step 0: container %s on this server: %s - nothing was touched\n' "$AIHUB_CONTAINER" "${_pout:-docker inspect failed (no such container here?)}" >&2
    exit 1
  }
  COMPOSE_PROJECT="$(printf '%s\n' "$_pout" | sed -n 1p)"
  COMPOSE_FILE="$(printf '%s\n' "$_pout" | sed -n 2p)"
  AIHUB_SERVICE="$(printf '%s\n' "$_pout" | sed -n 3p)"
  AIHUB_DATA="$(printf '%s\n' "$_pout" | sed -n 4p)"
  AIHUB_PORT="$(printf '%s\n' "$_pout" | sed -n 5p)"
  _val=""
  for _v in COMPOSE_FILE COMPOSE_PROJECT AIHUB_SERVICE AIHUB_DATA; do
    eval "_val=\$$_v"
    case "$_val" in
      ''|*[!A-Za-z0-9._/+@:,%=-]*)
        printf '\ndeploy: FAILED at step 0: container %s on this server: its %s (%s) is not a plain path or name (letters, digits, . _ / + - @ : , %% =) - nothing was touched\n' "$AIHUB_CONTAINER" "$_v" "$_val" >&2
        exit 1 ;;
    esac
  done
  DEPLOY_LOCK_FILE="$(dirname "$COMPOSE_FILE")/.deploy.lock"
  AIHUB_HOST="$(hostname 2>/dev/null || echo localhost)"
  # server mode has no deploy.env to hold BACKUP_KEEP
  KEEP_FILE="$(dirname "$COMPOSE_FILE")/.deploy.keep"
  BACKUP_KEEP=""
  [ ! -f "$KEEP_FILE" ] || BACKUP_KEEP="$(head -n 1 "$KEEP_FILE" | tr -d ' \r')"
elif [ -n "${PF_DEPLOY_ENV:-}" ]; then
  if [ ! -f "$PF_DEPLOY_ENV" ]; then
    echo "deploy: REFUSED - PF_DEPLOY_ENV names $PF_DEPLOY_ENV, which does not exist - this Cell's deploy configuration is missing; nothing was touched." >&2
    exit 1
  fi
  DEPLOY_ENV="$PF_DEPLOY_ENV"
fi
if [ -z "$PKG" ] && [ -n "${HOME:-}" ] && [ -f "$DEPLOY_ENV" ]; then
  ENV_SNAPSHOT="$(export -p)"
  set -a
  # shellcheck source=/dev/null # an operator-owned deploy configuration
  . "$DEPLOY_ENV"
  set +a
  eval "$ENV_SNAPSHOT"   # the environment wins over the file
fi
GH_REPO="${GH_REPO:-silgrid/polyforge}"

# Skipped, and said so, without the Cell facts: a person runs the script by hand.
target_check() {
  if [ -z "${PF_CELL_SERVER:-}" ]; then
    echo "target check: skipped (no Cell stated)"
    return 0
  fi
  _tc_refusal="$(_tc_mismatch)"
  if [ -n "$_tc_refusal" ]; then
    echo "deploy: REFUSED - $_tc_refusal; nothing was touched." >&2
    exit 1
  fi
}

# The release must be the one of the repository this checkout's tags come from: an ambient GH_REPO (an operator env file kept
# for another channel) must not fetch another repository's release of the same tag. An origin that cannot be read as a
# github.com URL refuses unless DEPLOY_REMOTE_IS states the repository.
REPO_CHECK=""
_dlc() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
_ddir="$(dirname "$0")"
_durls=$({ git -C "$_ddir" config --get-all remote.origin.url; git -C "$_ddir" config --get-all remote.origin.pushurl; } 2>/dev/null || true)
_dunread=""
for _u in $_durls; do
  _r=$(printf '%s\n' "$_u" | sed 's#/*$##; s#\.git$##' | sed -n 's#^.*github\.com[:/]\([^/][^/]*/[^/][^/]*\)$#\1#p')
  if [ -z "$_r" ]; then _dunread="$_dunread $_u"; continue; fi
  if [ "$(_dlc "$_r")" != "$(_dlc "$GH_REPO")" ]; then
    REPO_CHECK="this checkout's origin is $_r ($_u) but GH_REPO is $GH_REPO: a deploy downloads the release of the repository its tags come from - unset GH_REPO or set it to $_r"
    break
  fi
done
if [ -z "$REPO_CHECK" ]; then
  [ -n "$_durls" ] || _dunread=" <no origin configured>"
  if [ -n "$_dunread" ] && [ -z "${DEPLOY_REMOTE_IS:-}" ]; then
    REPO_CHECK="cannot tell which GitHub repo this checkout's origin is ($_dunread ) - set DEPLOY_REMOTE_IS=<owner>/<repo> to state it (it must equal GH_REPO, $GH_REPO)"
  elif [ -n "$_dunread" ] && [ "$(_dlc "$DEPLOY_REMOTE_IS")" != "$(_dlc "$GH_REPO")" ]; then
    REPO_CHECK="this checkout's origin is $DEPLOY_REMOTE_IS (DEPLOY_REMOTE_IS) but GH_REPO is $GH_REPO"
  fi
fi
[ -z "$PKG" ] || REPO_CHECK=""   # server mode: no checkout, nothing is downloaded from GitHub
if [ -n "$REPO_CHECK" ] && [ -z "$PREFLIGHT" ]; then
  echo "deploy: REFUSED - $REPO_CHECK. Nothing was touched." >&2
  exit 1
fi

if [ -n "$PREFLIGHT" ]; then
  PF_PROBLEMS=""
  pf_problem() { PF_PROBLEMS="$PF_PROBLEMS
  - $*"; }
  [ -z "$REPO_CHECK" ] || pf_problem "$REPO_CHECK"
  pf_tools() {
    _miss=""
    for _c in "$@"; do command -v "$_c" >/dev/null 2>&1 || _miss="$_miss $_c"; done
    [ -z "$_miss" ] || pf_problem "local tool(s) not on PATH:$_miss"
  }
  _vars=""
  for v in AIHUB_HOST AIHUB_DATA COMPOSE_FILE COMPOSE_PROJECT DEPLOY_LOCK_FILE; do
    eval "[ -n \"\${$v:-}\" ]" || _vars="$_vars $v"
  done
  [ -z "$_vars" ] || pf_problem "required variable(s) unset:$_vars - set them in the environment or in $DEPLOY_ENV (see this script's header)"
  if [ -n "${COMPOSE_FILE:-}" ] && [ -n "${DEPLOY_LOCK_FILE:-}" ] && [ "$DEPLOY_LOCK_FILE" != "$(dirname "$COMPOSE_FILE")/.deploy.lock" ]; then
    pf_problem "DEPLOY_LOCK_FILE must be $(dirname "$COMPOSE_FILE")/.deploy.lock (got $DEPLOY_LOCK_FILE): the Mac app's upgrade (deploy.sh --on-server) locks that file"
  fi
  # before the ssh probe below reaches the network
  if [ -z "${PF_CELL_SERVER:-}" ]; then
    echo "target check: skipped (no Cell stated)"
  elif [ -n "${AIHUB_HOST:-}" ] && [ -n "$(_tc_mismatch)" ]; then
    pf_problem "$(_tc_mismatch)"
  fi
  pf_tools gh docker ssh scp rsync python3 sha256sum
  if command -v gh >/dev/null 2>&1 && ! gh auth status >/dev/null 2>&1; then
    pf_problem "gh is not logged in (gh auth status) - the deploy downloads the release assets of $GH_REPO with it"
  fi
  if [ -n "${AIHUB_HOST:-}" ]; then
    pf_ssh() { ssh -o BatchMode=yes -o ConnectTimeout=10 "$AIHUB_HOST" "$@"; }
    if ! _e=$(pf_ssh true 2>&1); then
      pf_problem "ssh to $AIHUB_HOST failed (BatchMode): $(printf '%s' "$_e" | tail -n 1) - the deploy needs non-interactive ssh: load the key into ssh-agent or name it in ~/.ssh/config for this host"
    else
      _cont="${AIHUB_CONTAINER:-aihub}"
      # shellcheck disable=SC2016
      _m="$(pf_ssh 'for c in docker python3 rsync flock curl; do command -v "$c" >/dev/null 2>&1 || printf "%s " "$c"; done' 2>/dev/null || true)"
      [ -z "$_m" ] || pf_problem "required tool(s) missing on $AIHUB_HOST: $_m"
      pf_ssh docker compose version >/dev/null 2>&1 || pf_problem "docker compose (v2 plugin) is not available on $AIHUB_HOST"
      _st="$(pf_ssh docker inspect -f '{{.State.Status}}' "$_cont" 2>/dev/null || true)"
      [ "$_st" = running ] || pf_problem "container $_cont on $AIHUB_HOST is ${_st:-absent}, not running"
    fi
  fi
  if [ -n "$PF_PROBLEMS" ]; then
    echo "deploy: preflight FAILED (read-only check; nothing was touched) - fix these before releasing:$PF_PROBLEMS" >&2
    exit 1
  fi
  echo "deploy: preflight OK${AIHUB_HOST:+ (target $AIHUB_HOST)}"
  exit 0
fi

MISSING=""
for v in AIHUB_HOST AIHUB_DATA COMPOSE_FILE COMPOSE_PROJECT DEPLOY_LOCK_FILE; do
  eval "[ -n \"\${$v:-}\" ]" || MISSING="$MISSING $v"
done
if [ -n "$MISSING" ]; then
  echo "deploy: missing required variable(s):$MISSING - set them in the environment or in $DEPLOY_ENV (see this script's header). Nothing was touched." >&2
  exit 2
fi
if [ "$DEPLOY_LOCK_FILE" != "$(dirname "$COMPOSE_FILE")/.deploy.lock" ]; then
  echo "deploy: DEPLOY_LOCK_FILE must be $(dirname "$COMPOSE_FILE")/.deploy.lock (got $DEPLOY_LOCK_FILE): the Mac app's upgrade (deploy.sh --on-server) locks that file, and one lock keeps the two from running at once. Nothing was touched." >&2
  exit 2
fi
case "${BACKUP_KEEP:-3}" in
  all) ;;
  ''|*[!0-9]*|0*) echo "deploy: BACKUP_KEEP must be all or a whole number of 1 or more (got \"${BACKUP_KEEP:-}\"${KEEP_FILE:+ from $KEEP_FILE, the server mode .deploy.keep}). Nothing was touched." >&2; exit 2 ;;
esac
AIHUB_DOMAIN="${AIHUB_DOMAIN:-}"
if [ -n "$AIHUB_DOMAIN" ]; then
  if [ -n "$PKG" ]; then
    echo "deploy: AIHUB_DOMAIN is set, but server mode (--on-server) does not manage the HTTPS front - deploy from the command line. Nothing was touched." >&2
    exit 2
  fi
  if ! printf '%s\n' "$AIHUB_DOMAIN" | grep -Eqx '([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]'; then
    echo "deploy: AIHUB_DOMAIN must be a lower-case host name such as aihub.example.com - no scheme, port or path (got \"$AIHUB_DOMAIN\"). Nothing was touched." >&2
    exit 2
  fi
  AIHUB_PLAIN_PORT="${AIHUB_PLAIN_PORT:-open}"
  case "$AIHUB_PLAIN_PORT" in
    open|local) ;;
    *) echo "deploy: AIHUB_PLAIN_PORT must be open or local (got \"$AIHUB_PLAIN_PORT\"). Nothing was touched." >&2; exit 2 ;;
  esac
fi
# before any network work below
target_check
AIHUB_CONTAINER="${AIHUB_CONTAINER:-aihub}"
BACKUP_ROOT="${BACKUP_ROOT:-/data/polyforge-backups}"
AIHUB_PORT="${AIHUB_PORT:-8080}"
WAIT_SECS="${WAIT_SECS:-60}"
POLL_SECS="${POLL_SECS:-2}"
DRAIN_SECS="${DRAIN_SECS:-15}"
MAX_DOWNTIME_SECS="${MAX_DOWNTIME_SECS:-20}"
UP_WAIT_SECS="${UP_WAIT_SECS:-120}"
LOCK_WAIT_SECS="${LOCK_WAIT_SECS:-20}"
AIHUB_SERVICE="${AIHUB_SERVICE:-aihub}"
IMAGE_REPO="${IMAGE_REPO:-polyforge/aihub}"
GHCR_IMAGE="${GHCR_IMAGE:-ghcr.io/silgrid/polyforge-aihub}"
# Compose names the pinned Caddy by a local tag: a loaded image keeps no registry digest, so the pinned reference itself
# would make compose pull.
HTTPS_SERVICE=aihub-https
CADDY_IMAGE=docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
CADDY_LOCAL=polyforge/aihub-https:caddy-2.10.2-alpine
HTTPS_DIR="$(dirname "$COMPOSE_FILE")"
PROBE_PATH=/.well-known/polyforge-deploy-probe
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRV_ROOT="$(dirname "$AIHUB_DATA")"   # where the server-side backups/binaries live
# Remote commands carry these paths unquoted through ssh's re-joined command line.
case "$AIHUB_DATA$BACKUP_ROOT" in
  *[!A-Za-z0-9._/+@:,%=-]*) echo "deploy: AIHUB_DATA ($AIHUB_DATA) and BACKUP_ROOT ($BACKUP_ROOT) must be plain paths (letters, digits, . _ / + - @ : , % =)" >&2; exit 2 ;;
esac
KEY_TABLES="work_items memories projects users api_keys machines"
ASSET_DIGEST="aihub-image.digest"
TS="$(date -u +%Y%m%dT%H%M%SZ)"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/pf-deploy.XXXXXX")"
SWAPPED=""   # the switch window was entered (the service is interrupted)
ROLLING=""   # the automatic rollback is running
FINISHED=""  # the deploy completed and verified
LOCK_PID=""
STEP="0"
OLDVER=""; OLDIMG=""; NEWIMG=""; COMPOSE_BAK=""; BIN_SAVED=""; SRV_BACKUP=""; LOCAL_BACKUP=""
NEW_LOCAL_ID=""; OLD_LOCAL_ID=""; OLD_HAS_GHCR=""
RUNIMG_ID=""; REUSE_PLAN=""       # the running container's image ID ({{.Image}}) and the reuse plan text, set at step 0 when it verifies as $OLDVER
GOT=""                       # probe_ctr / probe_img result
PROBE_RAW=""                 # what each probe attempt printed (probe_ctr / probe_img reset it per call)
SQL_TREE=""       # the target tree's deploy/sql dirs after the running version (step 0), ascending, space-separated
# The same regex as retiredVersionRe (internal/aihub/migrate.go) and sql_frozen (tools/release/lib/aihub-build.sh).
RETIRED_SQL_RE='^v2\.([4-9]|1[0-9]|20)\.(0|[1-9][0-9]*)$'
SQLVERS=""        # release tags in (OLDVER, TAG] carrying deploy/sql/<tag>/, ascending
SQLTODO=""        # the subset whose probe reports not-yet-applied (applied in the window)
APPLIED_VERS=""   # versions whose upgrade.sql was applied THIS run (rollback.sql targets)
SQLSRV=""         # server-side staging dir of the SQL files (filled before the window)
DELTA_VERS=""     # the subset of SQLVERS that ships an expected_deltas declaration

# rssh in server mode: ssh joins its arguments into one shell command line, and sh -c does the same.
# ON / ONQ: how the printed manual commands reach the server (ONQ before a quoted command line).
if [ -n "$PKG" ]; then
  rssh() { sh -c "$*"; }
  srv_put() { cp "$1" "$2"; }
  ON=""; ONQ="sh -c"
else
  rssh() { ssh -o BatchMode=yes -o ConnectTimeout=10 "$AIHUB_HOST" "$@"; }
  srv_put() { scp -o BatchMode=yes "$1" "$AIHUB_HOST:$2"; }
  ON="ssh $AIHUB_HOST "; ONQ="ssh $AIHUB_HOST"
fi
# With an argument it restores the compose file before it dies.
check_lock() {
  if [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; then
    if [ -n "${1:-}" ]; then
      rssh "cp -p '$COMPOSE_BAK' '$COMPOSE_FILE'" || echo "deploy: COULD NOT restore $COMPOSE_BAK -> $COMPOSE_FILE, do it by hand" >&2
    fi
    die "deploy lock session died (ssh to $AIHUB_HOST dropped): refusing to continue without the lock"
  fi
}
dk() { rssh docker "$@"; }
step() { STEP="$1"; printf '\n== step %s: %s ==\n' "$1" "$2"; }
note() { printf '   %s\n' "$*"; }

# Closing the fifo ends the remote cat, and flock drops the lock. Waiting (at most 5 s) for the session to end by itself means
# the lock is free when this returns, so a deploy started right after this one does not find it held. The kill is for a
# session that does not end (a partition).
release_lock() {
  if [ -n "$LOCK_PID" ]; then
    exec 7>&-
    rw=0
    while kill -0 "$LOCK_PID" 2>/dev/null && [ "$rw" -lt 50 ]; do
      sleep 0.1; rw=$((rw + 1))
    done
    kill "$LOCK_PID" 2>/dev/null || true
    wait "$LOCK_PID" 2>/dev/null || true
    LOCK_PID=""
  fi
}
cleanup() { release_lock; rm -rf "$WORK"; }
# on_exit: any unexpected exit (set -e, signal) after the swap still rolls back.
on_exit() {
  rc=$?
  if [ -n "$SWAPPED" ] && [ -z "$FINISHED" ] && [ -z "$ROLLING" ]; then
    echo "deploy: unexpected exit (status $rc) after the switch window began - rolling back" >&2
    # auto_rollback always exits: the subshell lets the cleanup below still run, and its exit code (10 or 11) is reported
    reason="unexpected exit, status $rc"
    rc=0
    ( auto_rollback "$reason" ) || rc=$?
  fi
  cleanup
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# The lock lives as long as the remote cat has an open stdin: when this script or its ssh dies, the kernel drops the flock and
# no pid file is left. On a network partition it can outlive this script for a while: it blocks others, never lets two run.
take_lock() {
  mkfifo "$WORK/lock.in" || die "mkfifo failed"
  exec 7<>"$WORK/lock.in"   # we hold the write side: EOF for the remote cat only when we die
  : >"$WORK/lock.out"
  # fd 7 is closed for the lock child: only THIS script may keep the pipe open
  lock_cmd="flock -n '$DEPLOY_LOCK_FILE' sh -c 'echo LOCKED; exec cat'; rc=\$?; [ \$rc -eq 1 ] && echo LOCK-BUSY; exit \$rc"
  if [ -n "$PKG" ]; then
    sh -c "$lock_cmd" <"$WORK/lock.in" >"$WORK/lock.out" 2>&1 7>&- &
  else
    ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 "$AIHUB_HOST" \
      "$lock_cmd" <"$WORK/lock.in" >"$WORK/lock.out" 2>&1 7>&- &
  fi
  LOCK_PID=$!
  lw=0
  while :; do
    grep -q '^LOCKED' "$WORK/lock.out" && return 0
    if ! kill -0 "$LOCK_PID" 2>/dev/null; then
      grep -q '^LOCKED' "$WORK/lock.out" && return 0
      break
    fi
    if [ "$lw" -ge $((LOCK_WAIT_SECS * 5)) ]; then break; fi
    sleep 0.2; lw=$((lw + 1))
  done
  if grep -q '^LOCK-BUSY' "$WORK/lock.out"; then
    release_lock
    printf '\ndeploy: LOCK HELD - another deploy holds %s on %s. Nothing was changed.\n' "$DEPLOY_LOCK_FILE" "$AIHUB_HOST" >&2
    exit 3
  fi
  out="$(head -3 "$WORK/lock.out" | tr '\n' ' ')"
  release_lock
  die "could not take the deploy lock $DEPLOY_LOCK_FILE on $AIHUB_HOST (flock missing? no answer in ${LOCK_WAIT_SECS}s?): $out"
}

rollback_text() {
  cat <<EOF
  # point the aihub service back at the rollback image $OLDIMG (prepared in step 2:
  # the old GHCR image or the reused running image) and recreate it
  # (seconds of downtime):
  $ONQ "sed -i 's|image: $NEWIMG|image: $OLDIMG|' $COMPOSE_FILE"
  ${ON}docker compose -f $COMPOSE_FILE -p $COMPOSE_PROJECT up -d --no-deps $AIHUB_SERVICE
  ${ON}docker exec $AIHUB_CONTAINER /aihub -version   # must print $OLDVER
  # (the pre-deploy compose file is kept as $COMPOSE_BAK, but its image/build keys
  #  point at the stale v1.0.0 image - do NOT use it to roll back the binary)
  # the schema: if upgrade SQL was applied this run, deploy.sh already ran the
  # rollback.sql of every applied version (descending, one transaction each)
  # BEFORE recreating the old image - the old binary must never see the
  # post-upgrade schema; if THAT step failed, run the same files by hand,
  # newest version first, before starting the old version (see the lines
  # printed after this block when they apply)
  # OPTIONAL, ONLY if the data is damaged (this needs a STOP = real downtime; the backup's
  # aihub.db is the consistent snapshot):
  $ONQ "docker stop $AIHUB_CONTAINER && mv $AIHUB_DATA $AIHUB_DATA.failed-$TS && cp -a $SRV_BACKUP $AIHUB_DATA && docker start $AIHUB_CONTAINER"
EOF
  if [ -n "$APPLIED_VERS" ]; then
    desc="$(printf '%s\n' "$APPLIED_VERS" | awk 'NF {a[++n] = $0} END {for (i = n; i >= 1; i--) print a[i]}')"
    for v in $desc; do
      if [ -n "$SQLSRV" ]; then
        echo "  # rollback SQL of $v (if it did not run yet), newest first, ONE transaction against $AIHUB_DATA/aihub.db: staged at $AIHUB_HOST:$SQLSRV/$v-rollback.sql"
      else
        echo "  # rollback SQL of $v (if it did not run yet), newest first, ONE transaction against $AIHUB_DATA/aihub.db: git show $v:deploy/sql/$v/rollback.sql"
      fi
    done
  fi
}

rollback_failed_report() {
  cat >&2 <<EOT

#############################################################################
#  ROLLBACK FAILED - production state is UNCERTAIN.  ACT BY HAND, NOW.      #
#############################################################################
The deploy of $TAG failed after the swap AND the automatic rollback to $OLDVER failed.
Manual rollback commands (check each result):
EOT
  rollback_text >&2
  echo "deployed=UNKNOWN previous=$OLDVER attempted=$TAG"
}

die() {
  printf '\ndeploy: FAILED at step %s: %s\n' "$STEP" "$*" >&2
  if [ -n "$ROLLING" ]; then
    rollback_failed_report
    exit 11
  fi
  if [ -z "$SWAPPED" ]; then
    echo "deploy: the service was never interrupted (never stopped, never recreated); backups and images already made are left in place." >&2
    exit 1
  fi
  auto_rollback "$*"
}

# Never returns: exit 10 = rolled back, 11 = rollback failed (die handles that).
auto_rollback() {
  ROLLING=1; STEP="auto-rollback"
  if [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; then
    echo "deploy: WARNING: the deploy lock session died - another deploy may be running; rolling back anyway" >&2
  fi
  {
    echo
    echo "deploy: !!! the deploy FAILED in the switch window: $1"
    echo "deploy: !!! AUTOMATIC ROLLBACK to $OLDVER ($OLDIMG) starting"
  } >&2
  # first: the old binary must never see the post-upgrade schema
  sql_rollback_phase
  rssh "sed -i 's|image: $NEWIMG|image: $OLDIMG|' '$COMPOSE_FILE'" || die "rollback: could not point $COMPOSE_FILE back at $OLDIMG"
  swap_up || die "rollback: docker compose up of $OLDIMG failed or no HTTP answer within ${UP_WAIT_SECS}s (\"$down\")"
  img_now="$(dk inspect -f '{{.Config.Image}}' "$AIHUB_CONTAINER" 2>/dev/null || true)"
  [ "$img_now" = "$OLDIMG" ] || die "rollback: container image is \"$img_now\", expected $OLDIMG"
  wait_version "$OLDVER" || die "rollback: after ${WAIT_SECS}s container running=$LAST_RUN, version=\"$LAST_VER\" (wanted $OLDVER)"
  sql_unstage
  {
    echo
    echo "#############################################################################"
    echo "#  ROLLED BACK: the deploy of $TAG failed; production runs $OLDVER again."
    echo "#############################################################################"
    echo "reason: $1"
    echo "verified: container image $OLDIMG, version $OLDVER answers, HTTP up (${down}s)"
    if [ -n "$APPLIED_VERS" ]; then
      # shellcheck disable=SC2086 # a version list, split on purpose
      echo "schema: rolled back by the rollback.sql of $(printf '%s ' $APPLIED_VERS)(applied this run, descending order)"
    else
      echo "schema: untouched by the rollback (no upgrade SQL was applied this run)"
    fi
    if [ -n "$PKG" ]; then
      echo "data: untouched by the rollback; the backup is at $SRV_BACKUP on this server."
    else
      echo "data: untouched by the rollback; backups at $AIHUB_HOST:$SRV_BACKUP and $LOCAL_BACKUP."
    fi
    echo "only if the DATA is damaged (needs a STOP = real downtime), by hand:"
    echo "  $ONQ \"docker stop $AIHUB_CONTAINER && mv $AIHUB_DATA $AIHUB_DATA.failed-$TS && cp -a $SRV_BACKUP $AIHUB_DATA && docker start $AIHUB_CONTAINER\""
  } >&2
  echo "deployed=ROLLED_BACK previous=$OLDVER attempted=$TAG"
  exit 10
}

# vord(a, b) -> -1 / 0 / 1: the product's release order (packages/contract/src/release-order.mjs), ported because the server has
# awk but no node; needs LC_ALL=C. Per core: pre-releases (X-dev.N included) < X-dev.YYYYMMDD.N < X.dev.M < stable, and
# X-rc.N.dev.M just below its anchor. TestDeployVordFollowsTheReleaseOrder keeps it on conformance/tables/release-versions.json.
VORD_AWK='function vnum(x, y) {
      x = x ""; y = y ""; sub(/^0+/, "", x); sub(/^0+/, "", y)
      if (length(x) != length(y)) return (length(x) < length(y)) ? -1 : 1
      return (x < y) ? -1 : (x > y)
    }
    function vid(x, y,  xn, yn) {
      xn = x ~ /^[0-9]+$/; yn = y ~ /^[0-9]+$/
      if (xn && yn) return vnum(x, y)
      if (xn) return -1
      if (yn) return 1
      return ((x "") < (y "")) ? -1 : ((x "") > (y ""))
    }
    function vanchor(v) {
      VDEV = ""
      if (v ~ /^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?\.dev\.[0-9]+$/) {
        VDEV = v; sub(/.*\.dev\./, "", VDEV); sub(/\.dev\.[0-9]+$/, "", v)
      }
      return v
    }
    function vord(a, b,  i, x, y, pa, pb, na, nb, da, db, ra, rb, ea, eb, r) {
      sub(/^v/, "", a); sub(/\+.*/, "", a); sub(/^v/, "", b); sub(/\+.*/, "", b)
      a = vanchor(a); da = VDEV; b = vanchor(b); db = VDEV
      pa = ""; i = index(a, "-"); if (i) { pa = substr(a, i + 1); a = substr(a, 1, i - 1) }
      pb = ""; i = index(b, "-"); if (i) { pb = substr(b, i + 1); b = substr(b, 1, i - 1) }
      split(a, x, "."); split(b, y, ".")
      for (i = 1; i <= 3; i++) { r = vnum(x[i], y[i]); if (r) return r }
      ra = (pa == "") ? ((da != "") ? 2 : 3) : (pa ~ /^dev\.[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]\.[1-9][0-9]*$/) ? 1 : 0
      rb = (pb == "") ? ((db != "") ? 2 : 3) : (pb ~ /^dev\.[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]\.[1-9][0-9]*$/) ? 1 : 0
      if (ra != rb) return (ra < rb) ? -1 : 1
      if (ra == 2) return vnum(da, db)
      if (ra == 3) return 0
      na = split(pa, x, "."); nb = split(pb, y, ".")
      for (i = 1; i <= na && i <= nb; i++) {
        r = vid(x[i], y[i]); if (r) return r
        ea = (i == na && da != ""); eb = (i == nb && db != "")
        if (ea != eb) return ea ? -1 : 1
        if (ea) { r = vnum(da, db); if (r) return r }
      }
      return (na < nb) ? -1 : (na > nb)
    }'

vcmp() {
  LC_ALL=C awk -v a="$1" -v b="$2" "$VORD_AWK"'
  BEGIN { print vord(a, b) }'
}

# Upgrade SQL: a deploy/sql/<version>/ dir per release that changes the schema; no dir, no SQL step.

# A redeploy of the running version considers the target itself; its probe makes that a no-op.
sql_candidate_versions() {
  {
    if [ "$OLDVER" = "$TAG" ]; then printf '%s\n' "$TAG"; else sql_tags_between "$OLDVER" "$TAG"; fi
    # shellcheck disable=SC2086 # a version list, split on purpose
    [ -z "$SQL_TREE" ] || printf '%s\n' $SQL_TREE
  } | vsort_uniq
}

vsort_uniq() {
  LC_ALL=C awk "$VORD_AWK"'
    $0 != "" && !seen[$0]++ { t[++n] = $0 }
    END {
      for (i = 2; i <= n; i++) {
        k = t[i]
        for (j = i - 1; j >= 1 && vord(t[j], k) > 0; j--) t[j + 1] = t[j]
        t[j + 1] = k
      }
      for (i = 1; i <= n; i++) print t[i]
    }'
}

is_retired_sql() { printf '%s\n' "$1" | grep -Eq "$RETIRED_SQL_RE"; }

# Sets TREE_DIRS: the deploy/sql versions in rev's tree, the schema a binary built from rev embeds. A git failure (a missing
# object of a partial clone) refuses: an empty list would read as "no schema" and let a downgrade through. Never call it inside
# $(...): its die must stop the deploy.
tree_dirs() {
  TREE_DIRS=""
  if [ -n "$PKG" ]; then
    # the sealed package is the target's tree; one that cannot be listed refuses, never reads as "none"
    [ -d "$PKG/sql" ] || die "the package $PKG has no sql/ - refusing (nothing was changed)"
    _lst=$(cd "$PKG/sql" && ls) || die "cannot list the package's sql/ - refusing (nothing was changed)"
    TREE_DIRS=$(for _d in $_lst; do [ ! -f "$PKG/sql/$_d/upgrade.sql" ] || printf '%s\n' "$_d"; done \
      | sed -n '/^v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*$/p')
    return 0
  fi
  _ent=$(git -C "$SCRIPT_DIR" ls-tree --full-tree "$1" deploy/sql) \
    || die "cannot list deploy/sql of $1 (git ls-tree failed - a missing object?) - refusing (nothing was changed)"
  [ -n "$_ent" ] || return 0
  _lst=$(git -C "$SCRIPT_DIR" ls-tree -r --full-tree --name-only "$1:deploy/sql") \
    || die "cannot list deploy/sql of $1 (git ls-tree failed - a missing object?) - refusing (nothing was changed)"
  TREE_DIRS=$(printf '%s\n' "$_lst" | sed -n 's|^\(v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)/upgrade\.sql$|\1|p')
}

in_list() {
  case " $(printf '%s' "$2" | tr '\n' ' ') " in *" $1 "*) return 0 ;; *) return 1 ;; esac
}

# The LOCAL release tags in (lo, hi], ascending.
sql_tags_between() {
  [ -z "$PKG" ] || return 0   # server mode: no tags; the package's tree (SQL_TREE) is every candidate
  git -C "$SCRIPT_DIR" tag -l 'v*' | LC_ALL=C awk -v old="$1" -v new="$2" "$VORD_AWK"'
    $0 ~ /^v[0-9]+\.[0-9]+\.[0-9]+/ && vord($0, old) > 0 && vord($0, new) <= 0 { t[++n] = $0 }
    END {
      for (i = 2; i <= n; i++) {
        k = t[i]
        for (j = i - 1; j >= 1 && vord(t[j], k) > 0; j--) t[j + 1] = t[j]
        t[j + 1] = k
      }
      for (i = 1; i <= n; i++) print t[i]
    }'
}

# Returns 1 when the version has no such file: it changes no schema.
sql_fetch() {
  sv="$1"; sf="$2"; dst="$3"
  if [ -n "$PKG" ]; then   # server mode: the package's sql/<version>/
    if [ -s "$PKG/sql/$sv/$sf" ]; then cp "$PKG/sql/$sv/$sf" "$dst"; return 0; fi
    rm -f "$dst"
    return 1
  fi
  # only from the target tag's tree: step 0's frozen check made it equal to every earlier tree that carried it
  if in_list "$sv" "$SQL_TREE"; then
    if git -C "$SCRIPT_DIR" show "$TAG:deploy/sql/$sv/$sf" >"$dst" 2>/dev/null && [ -s "$dst" ]; then return 0; fi
    rm -f "$dst"
    return 1
  fi
  if git -C "$SCRIPT_DIR" show "$sv:deploy/sql/$sv/$sf" >"$dst" 2>/dev/null && [ -s "$dst" ]; then
    return 0
  fi
  if [ -s "$SCRIPT_DIR/../deploy/sql/$sv/$sf" ]; then
    note "NOTE: deploy/sql/$sv/$sf is not in tag $sv - taken from the WORKING TREE ($SCRIPT_DIR/../deploy/sql/$sv/$sf)"
    cp "$SCRIPT_DIR/../deploy/sql/$sv/$sf" "$dst"
    return 0
  fi
  rm -f "$dst"
  return 1
}

# SQLite 3.35 is the first with ALTER TABLE ... DROP COLUMN.
sql_version_gate() {
  ver="$(printf 'import sqlite3\nprint(sqlite3.sqlite_version)\n' | rssh python3 - 2>/dev/null || true)"
  n="$(printf '%s\n' "$ver" | awk '{split($1, a, "."); print a[1] * 1000000 + a[2] * 1000 + a[3] + 0}')"
  [ "$n" -ge 3035000 ] || die "the python3 on $AIHUB_HOST links SQLite \"$ver\" - 3.35 or newer is required (DROP COLUMN) for the upgrade SQL; refusing BEFORE the window (nothing was changed)"
  note "server python3 sqlite3: $ver (>= 3.35: DROP COLUMN supported)"
}

# One script = ONE transaction: a failed script applies nothing. python3's sqlite3, as the server need not have the sqlite3 CLI.
# shellcheck disable=SC2016
PYRUNSQL='
import sqlite3, sys
db, path = sys.argv[1], sys.argv[2]
sql = open(path).read()
stmts, buf = [], ""
for line in sql.splitlines(True):
    buf += line
    if sqlite3.complete_statement(buf):
        if buf.strip():
            stmts.append(buf)
        buf = ""
if buf.strip():
    sys.exit("incomplete final SQL statement in " + path)
if not stmts:
    sys.exit("no SQL statements in " + path)
conn = sqlite3.connect(db, timeout=30, isolation_level=None)
try:
    conn.execute("BEGIN IMMEDIATE")
    for s in stmts:
        conn.execute(s)
    conn.commit()
except Exception as e:
    try:
        conn.execute("ROLLBACK")
    except Exception:
        pass
    print("SQL-FAILED:", e)
    sys.exit(1)
print("SQL-OK %d statements" % len(stmts))
'

# probe.sql's FINAL statement answers one value: 0 = already applied, nonzero = apply it. Read-only: the service still runs.
# shellcheck disable=SC2016
PYPROBE='
import sqlite3, sys
db, path = sys.argv[1], sys.argv[2]
sql = open(path).read()
stmts, buf = [], ""
for line in sql.splitlines(True):
    buf += line
    if sqlite3.complete_statement(buf):
        if buf.strip():
            stmts.append(buf)
        buf = ""
if buf.strip():
    sys.exit("incomplete final SQL statement in " + path)
if not stmts:
    sys.exit("no SQL statements in " + path)
conn = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=30)
val = None
for s in stmts:
    val = conn.execute(s).fetchone()
if not val or val[0] is None:
    sys.exit("probe returned no value: " + path)
print("PROBE", val[0])
'

# Only while the container is stopped: inside the window, or in the rollback.
run_sql() {
  printf '%s\n' "$PYRUNSQL" | rssh python3 - "$AIHUB_DATA/aihub.db" "$1"
}

# A dry-run stages nothing on the server (strictly read-only), so the probes run only at deploy time.
sql_plan() {
  for v in $(sql_candidate_versions); do
    if sql_fetch "$v" upgrade.sql "$WORK/sql-$v-upgrade.sql"; then
      sql_fetch "$v" rollback.sql "$WORK/sql-$v-rollback.sql" \
        || die "deploy/sql/$v/ has upgrade.sql but no rollback.sql - incomplete SQL dir, refusing (nothing was changed)"
      sql_fetch "$v" probe.sql "$WORK/sql-$v-probe.sql" \
        || die "deploy/sql/$v/ has upgrade.sql but no probe.sql - incomplete SQL dir, refusing (nothing was changed)"
      if sql_fetch "$v" expected_deltas "$WORK/sql-$v-deltas"; then
        expected_deltas_sum "$WORK/deltas-check-$v" "$WORK/sql-$v-deltas" \
          || die "deploy/sql/$v/expected_deltas is malformed (one 'table: signed-delta' per line; blank lines and # comments ignored) - refusing (nothing was changed)"
        if [ -s "$WORK/deltas-check-$v" ]; then
          DELTA_VERS="$DELTA_VERS$v
"
        fi
      fi
      SQLVERS="$SQLVERS$v
"
    fi
  done
  if [ -n "$DELTA_VERS" ]; then
    for v in $DELTA_VERS; do awk '{print $1}' "$WORK/deltas-check-$v"; done \
      | sort -u >"$WORK/delta.tables"
  fi
  [ -n "$SQLVERS" ] || { note "upgrade SQL: none (no deploy/sql dir in ($OLDVER, $TAG] nor after $OLDVER in $TAG's tree) - the window is exactly today's"; return 0; }
  sql_version_gate
  if [ -n "$DRY" ]; then
    # shellcheck disable=SC2086 # a version list, split on purpose
    note "upgrade SQL candidates (dry-run - the probes run at deploy time): $(printf '%s ' $SQLVERS)"
    return 0
  fi
  SQLSRV="$SRV_ROOT/aihub-sql-$TS"
  rssh "mkdir -p '$SQLSRV'" || die "cannot create the SQL staging dir $SQLSRV on $AIHUB_HOST"
  for v in $SQLVERS; do
    for f in upgrade rollback probe; do
      srv_put "$WORK/sql-$v-$f.sql" "$SQLSRV/$v-$f.sql" >"$WORK/scpsql-$v-$f.log" 2>&1 \
        || die "copying deploy/sql/$v/$f.sql to $AIHUB_HOST failed: $(tail -2 "$WORK/scpsql-$v-$f.log")"
    done
  done
  for v in $SQLVERS; do
    out="$(sql_probe "$v")" \
      || die "probe of deploy/sql/$v/probe.sql failed: $out"
    case "$out" in
      "PROBE 0")
        note "upgrade SQL $v: already applied (probe) - skipped" ;;
      "PROBE "[1-9]*)
        note "upgrade SQL $v: not yet applied (probe: $(printf '%s' "$out" | sed 's/^PROBE //')) - runs in the window"
        SQLTODO="$SQLTODO$v
" ;;
      *)
        die "probe of deploy/sql/$v/probe.sql answered \"$out\" - refusing (nothing was changed)" ;;
    esac
  done
}

sql_probe() {
  printf '%s\n' "$PYPROBE" | rssh python3 - "$AIHUB_DATA/aihub.db" "$SQLSRV/$1-probe.sql" 2>&1
}

sql_unstage() {
  [ -n "$SQLSRV" ] || return 0
  rssh "rm -rf '$SQLSRV'" || note "WARNING: could not remove the SQL staging dir $AIHUB_HOST:$SQLSRV"
  SQLSRV=""
}

# A failed script applied nothing of its own; versions applied earlier in this run are rolled back by their rollback.sql.
apply_upgrade_sql() {
  for v in $SQLTODO; do
    note "upgrade SQL: applying deploy/sql/$v/upgrade.sql (one transaction)"
    if ! run_sql "$SQLSRV/$v-upgrade.sql" >"$WORK/sql-$v.log" 2>&1 || ! grep -q '^SQL-OK' "$WORK/sql-$v.log"; then
      # the commit may have landed before the connection dropped: the probe says whether rollback.sql must run
      if [ "$(sql_probe "$v")" = "PROBE 0" ]; then
        APPLIED_VERS="$APPLIED_VERS$v
"
        die "upgrade SQL of $v reported failure but the probe says it IS applied (connection lost after the commit?) - its rollback.sql runs: $(tail -3 "$WORK/sql-$v.log")"
      fi
      die "upgrade SQL of $v failed (its transaction rolled back, nothing of it applied): $(tail -3 "$WORK/sql-$v.log")"
    fi
    APPLIED_VERS="$APPLIED_VERS$v
"
    note "upgrade SQL of $v applied: $(tail -1 "$WORK/sql-$v.log")"
  done
}

# Runs before the old image is recreated: the old binary must never see the post-upgrade schema.
sql_rollback_phase() {
  [ -n "$APPLIED_VERS" ] || return 0
  desc="$(printf '%s\n' "$APPLIED_VERS" | awk '{a[NR] = $0} END {for (i = NR; i >= 1; i--) print a[i]}')"
  for v in $desc; do
    note "rollback SQL: applying deploy/sql/$v/rollback.sql (one transaction)"
    if ! run_sql "$SQLSRV/$v-rollback.sql" >"$WORK/rbsql-$v.log" 2>&1; then
      die "rollback SQL of $v failed: $(tail -3 "$WORK/rbsql-$v.log")"
    fi
    grep -q '^SQL-OK' "$WORK/rbsql-$v.log" || die "rollback SQL of $v did not confirm: $(tail -3 "$WORK/rbsql-$v.log")"
  done
}

# copy: a stopped db with a leftover -wal cannot be opened read-only in place, so a copy is.
# Prints "integrity <result>", "count <table> <n>" per table and "memcontent <n>": memories rows without content ("none" when
# the db predates memories.content).
PYCHK='
import os, shutil, sqlite3, sys, tempfile
db, mode = sys.argv[1], sys.argv[2]
tmp = None
if mode == "copy":
    tmp = tempfile.mkdtemp(prefix="pf-chk-")
    for suf in ("", "-wal", "-shm"):
        if os.path.exists(db + suf):
            shutil.copy2(db + suf, os.path.join(tmp, "aihub.db" + suf))
    uri = "file:" + os.path.join(tmp, "aihub.db")
else:
    uri = "file:" + db + "?mode=ro"
try:
    c = sqlite3.connect(uri, uri=True, timeout=30)
    try:
        rows = c.execute("pragma integrity_check").fetchall()
    except sqlite3.DatabaseError as e:
        print("integrity", "ERROR: %s" % e)
        sys.exit(0)
    print("integrity", ";".join(str(r[0]) for r in rows)[:300])
    names = [r[0] for r in c.execute(
        "select name from sqlite_master where type=\"table\" order by name")]
    for n in names:
        if n.startswith("sqlite_") or n.startswith("memory_fts"):
            continue
        print("count", n, c.execute("select count(*) from \"%s\"" % n.replace("\"", "")).fetchone()[0])
    if "content" in [r[1] for r in c.execute("pragma table_info(memories)")]:
        print("memcontent", c.execute("select count(*) from memories where content is null").fetchone()[0])
    else:
        print("memcontent none")
finally:
    if tmp:
        shutil.rmtree(tmp, ignore_errors=True)
'
dbprobe_remote() { printf '%s\n' "$PYCHK" | rssh python3 - "$1" "$2"; }
dbprobe_local() { printf '%s\n' "$PYCHK" | python3 -I - "$1" "$2"; }

# Counts ONLY the declared tables: the service is stopped, so no full copy and no integrity check here. The names arrive as
# argv because the server cannot read $WORK. A missing table is left out: the caller tells "absent before" from "gone after".
# shellcheck disable=SC2016
PYDELTA='
import sqlite3, sys
db, want = sys.argv[1], sys.argv[2:]
c = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=30)
names = {r[0] for r in c.execute(
    "select name from sqlite_master where type=\"table\"")}
for t in want:
    if t not in names:
        continue
    print("count", t, c.execute("select count(*) from \"%s\"" % t.replace("\"", "")).fetchone()[0])
'
# expected_deltas_sum validated the table names, so they are safe as argv.
delta_counts_to() {
  # shellcheck disable=SC2046  # validated names, one per line, no blanks
  printf '%s\n' "$PYDELTA" | rssh python3 - "$1" $(cat "$2") >"$3.raw" 2>"$3.err" \
    || die "read-only count of the declared tables on $1 failed: $(cat "$3.err")"
  sed -n 's/^count //p' "$3.raw" >"$3"
}

# Requires integrity ok and every key table; leaves "table n" lines in <out>.
probe_to() {
  where="$1"; db="$2"; mode="$3"; out="$4"
  if ! "dbprobe_$where" "$db" "$mode" >"$out.raw" 2>"$out.err"; then
    die "sqlite probe of $where:$db failed: $(cat "$out.err")"
  fi
  integ="$(sed -n 's/^integrity //p' "$out.raw")"
  if [ "$integ" != "ok" ]; then
    die "pragma integrity_check on $where:$db is \"$integ\" (must be \"ok\") - refusing to deploy over a damaged database"
  fi
  sed -n 's/^count //p' "$out.raw" >"$out"
  for t in $KEY_TABLES; do
    grep -q "^$t " "$out" || die "key table $t missing in $where:$db"
  done
}

counts_cmp() {
  awk -v mode="$3" '
    NR == FNR { e[$1] = $2; next }
    { a[$1] = $2 }
    END {
      bad = 0
      for (t in e) {
        if (!(t in a)) { printf "   table %s missing (was %s)\n", t, e[t]; bad = 1; continue }
        if (mode == "eq" && a[t] != e[t]) { printf "   table %s: %s != %s\n", t, a[t], e[t]; bad = 1 }
        if (mode == "ge" && a[t] + 0 < e[t] + 0) { printf "   table %s LOST rows: %s < %s\n", t, a[t], e[t]; bad = 1 }
        if (mode == "ge" && a[t] + 0 > e[t] + 0) { printf "   note: table %s grew %s -> %s (live service wrote)\n", t, e[t], a[t] }
      }
      exit bad
    }' "$1" "$2"
}

# An expected_deltas line is "table: signed-delta"; blank lines and # comments are ignored.
expected_deltas_sum() {
  ed_out="$1"; shift
  [ "$#" -gt 0 ] || { : >"$ed_out"; return 0; }
  awk '
    { line = $0
      sub(/#.*$/, "", line)
      gsub(/^[ \t\r]+/, "", line); gsub(/[ \t\r]+$/, "", line) }
    line == "" { next }
    line !~ /^[A-Za-z_][A-Za-z0-9_]*[ \t]*:[ \t]*[+-]?[0-9]+$/ {
      printf "   %s:%d: malformed expected_deltas line: %s\n", FILENAME, FNR, $0 > "/dev/stderr"
      bad = 1; next }
    { split(line, p, ":"); t = p[1]; gsub(/[ \t]/, "", t); sum[t] += p[2] + 0 }
    END { if (bad) exit 1; for (t in sum) print t, sum[t] }
  ' "$@" >"$ed_out"
}

counts_deltas() {
  awk '
    FILENAME == ARGV[1] { p[$1] = $2; next }
    FILENAME == ARGV[2] { a[$1] = $2; next }
    { t = $1; want = $2 + 0
      if (!(t in p)) { printf "   table %s is declared but absent before the upgrade SQL\n", t; bad = 1; next }
      if (!(t in a)) { printf "   table %s is declared but GONE after the upgrade SQL\n", t; bad = 1; next }
      got = a[t] - p[t]
      if (got != want) { printf "   table %s: delta %d != declared %d\n", t, got, want; bad = 1 }
      else printf "   table %s: declared delta %+d matched\n", t, want
    }
    END { exit bad }' "$1" "$2" "$3"
}

show_counts() { sed 's/^\(.*\) \([0-9]*\)$/   \1 = \2/' "$1"; }

# -version prints the version as its last word
lastw() { awk 'NF{v=$NF} END{print v}'; }

# The one judge of whether a -version probe read a version at all.
tagshape() { case "$1" in v[0-9]*.[0-9]*.[0-9]*) return 0 ;; esac; return 1; }

# Sets GOT only when the last word printed is a release tag (a usage error is not a version); PROBE_RAW keeps what was printed.
probe_read() {
  pro="$("$@" 2>/dev/null || true)"
  PROBE_RAW="${PROBE_RAW:+$PROBE_RAW; }$* -> \"$(printf '%s' "$pro" | tr '\n' ' ')\""
  prw="$(printf '%s\n' "$pro" | lastw)"
  tagshape "$prw" || return 1
  GOT="$prw"
}

# Always returns 0: an empty GOT is the failure.
probe_ctr() {
  GOT=""; PROBE_RAW=""
  probe_read dk exec "$AIHUB_CONTAINER" /aihub -version || true
}

# probe_img <docker|dk> <image>: docker = this machine, dk = the server.
probe_img() {
  GOT=""; PROBE_RAW=""
  probe_read "$1" run --rm --entrypoint /aihub "$2" -version || true
}

wait_version() { # wait_version <want>  -> 0 when running and version==want
  want="$1"; waited=0; got=""
  while :; do
    run="$(dk inspect -f '{{.State.Running}}' "$AIHUB_CONTAINER" 2>/dev/null || true)"
    if [ "$run" = "true" ]; then
      probe_ctr; got="$GOT"
      if [ "$got" = "$want" ]; then return 0; fi
    fi
    if [ "$waited" -ge "$WAIT_SECS" ]; then
      LAST_RUN="$run"; LAST_VER="$got"; return 1
    fi
    sleep "$POLL_SECS"; waited=$((waited + POLL_SECS))
  done
}

ghcr_login() {
  if grep -q '"ghcr.io"' "${DOCKER_CONFIG:-$HOME/.docker}/config.json" 2>/dev/null; then return 0; fi
  gh auth token | docker login ghcr.io -u "$(gh api user -q .login)" --password-stdin >"$WORK/login.log" 2>&1 \
    || die "docker login ghcr.io failed (gh auth status?): $(tail -3 "$WORK/login.log")"
}

fetch_release() {
  ft="$1"; fd="$2"; need="$3"
  mkdir -p "$fd"
  gh release download "$ft" -R "$GH_REPO" -D "$fd" -p "$ASSET_DIGEST" -p SHA256SUMS >"$WORK/gh.log" 2>&1 \
    || die "gh release download $ft failed: $(cat "$WORK/gh.log")"
  [ -s "$fd/SHA256SUMS" ] || die "release $ft has no asset SHA256SUMS"
  if [ "$need" = 1 ] && [ ! -s "$fd/$ASSET_DIGEST" ]; then
    die "release $ft has no asset $ASSET_DIGEST - it was not published with a GHCR image; nothing to deploy"
  fi
  # SHA256SUMS may cover assets the deployer does not consume
  if [ -s "$fd/$ASSET_DIGEST" ]; then
    grep -E "[[:space:]]$ASSET_DIGEST\$" "$fd/SHA256SUMS" >"$fd/SHA256SUMS.deploy" \
      || die "release $ft: $ASSET_DIGEST is not covered by SHA256SUMS"
    (cd "$fd" && sha256sum -c SHA256SUMS.deploy) >"$WORK/sha.log" 2>&1 || die "sha256sum -c of release $ft failed: $(cat "$WORK/sha.log")"
  fi
}

pull_verified() {
  pt="$1"; pd="$2"; pv="$3"
  pref="$GHCR_IMAGE:$pt"
  want="$(head -1 "$pd/$ASSET_DIGEST" | tr -d ' \r')"
  # release.sh writes the bare digest, without the image name
  printf '%s\n' "$want" | grep -Eq '^sha256:[0-9a-f]{64}$' || die "$ASSET_DIGEST of $pt is not sha256:<64 hex> (got \"$want\")"
  wantref="$GHCR_IMAGE@$want"
  docker pull "$pref" >"$WORK/pull.log" 2>&1 || die "docker pull $pref failed: $(tail -3 "$WORK/pull.log")"
  if ! docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$pref" 2>/dev/null | grep -qxF "$wantref"; then
    die "pulled $pref has repo digests [$(docker image inspect -f '{{.RepoDigests}}' "$pref" 2>/dev/null)] but the release says $wantref - refusing (nothing on the server was touched)"
  fi
  probe_img docker "$pref"
  [ "$GOT" = "$pv" ] || die "image $pref: -version prints \"$GOT\", expected $pv (nothing on the server was touched); probe output: $PROBE_RAW"
  PULLED_ID="$(docker image inspect -f '{{.Id}}' "$pref")"
  # the docker save tar is written under $WORK
  isz="$(docker image inspect -f '{{.Size}}' "$pref" 2>/dev/null || true)"
  case "$isz" in ''|*[!0-9]*) die "could not read the size of $pref (got \"$isz\")" ;; esac
  tfree="$(df -Pk "$WORK" | awk 'NR==2{print $4}')"
  case "$tfree" in ''|*[!0-9]*) die "could not read the free space of $WORK" ;; esac
  need_kb=$((isz / 1024 + isz / 10240 + 1))
  [ "$tfree" -ge "$need_kb" ] || die "not enough free space in $WORK for the docker save tar of $pref: ${tfree} KiB free, need ~${need_kb} KiB (set TMPDIR to a bigger disk)"
  note "pulled $pref: digest $want verified; -version = $pv; image $PULLED_ID"
}

ship_image() {
  st="$1"; sid="$2"; simg="$3"
  sref="$GHCR_IMAGE:$st"
  docker save -o "$WORK/image-$st.tar" "$sref" || die "docker save $sref failed"
  rssh docker load <"$WORK/image-$st.tar" >"$WORK/load.log" 2>&1 || die "docker load on $AIHUB_HOST failed: $(tail -3 "$WORK/load.log")"
  rm -f "$WORK/image-$st.tar"
  sgot="$(dk image inspect -f '{{.Id}}' "$sref" 2>/dev/null || true)"
  [ "$sgot" = "$sid" ] || die "image ID on the server is \"$sgot\", expected $sid (service untouched)"
  dk tag "$sref" "$simg" || die "docker tag $sref $simg failed on the server"
  dk rmi "$sref" >/dev/null 2>&1 || true   # drop the ghcr name: compose only ever sees local polyforge/aihub tags
  dk run --rm --entrypoint git "$simg" --version >/dev/null 2>&1 || die "image $simg: git --version does not work"
  dk run --rm --entrypoint curl "$simg" --version >/dev/null 2>&1 || die "image $simg: curl --version does not work"
  note "image $simg shipped; server image ID == $sid; git and curl work"
}

# Both identities are bound to the archive before anything is loaded, because Docker names a loaded image by either: the config
# digest (the classic image store) or the manifest digest (the containerd store, the default of a new Docker 29). The Mac app
# writes package.json from the signed channel envelope. PKG_TAGS: the archive's own names, dropped after the load.
# shellcheck disable=SC2016
PYPKG='import json, sys
idx = json.load(open(sys.argv[1])); man = json.load(open(sys.argv[2])); want = sys.argv[3]; digest = sys.argv[4]
if len(idx.get("manifests") or []) != 1:
    print("index.json does not name one image"); sys.exit(1)
if idx["manifests"][0].get("digest") != digest:
    print("index.json names manifest %s, not %s (package.json manifestDigest)" % (idx["manifests"][0].get("digest"), digest)); sys.exit(1)
if len(man) != 1 or man[0].get("Config") != "blobs/sha256/" + want.split(":", 1)[1]:
    print("the archive is not image %s (its manifest.json config: %s)" % (want, ",".join(str(m.get("Config")) for m in man))); sys.exit(1)
try:
    blob = json.load(open(sys.argv[5]))
except OSError:
    print("the archive has no manifest blob %s" % digest); sys.exit(1)
cfg = (blob.get("config") or {}).get("digest")
if cfg != want:
    print("manifest %s has config %s, not %s (package.json imageId): the two identities name different images" % (digest, cfg, want)); sys.exit(1)
print(" ".join(man[0].get("RepoTags") or []))'
pkg_check() {
  [ -s "$PKG/package.json" ] || die "the package $PKG has no package.json - refusing (nothing was changed)"
  pj="$(python3 -I -c 'import json, sys
p = json.load(open(sys.argv[1]))
print("\n".join(str(p.get(k, "")) for k in ("version", "arch", "imageId", "archive", "manifestDigest")))' "$PKG/package.json" 2>&1)" \
    || die "package.json of $PKG is not JSON: $pj"
  pver="$(printf '%s\n' "$pj" | sed -n 1p)"; parch="$(printf '%s\n' "$pj" | sed -n 2p)"
  PKG_ID="$(printf '%s\n' "$pj" | sed -n 3p)"; parc="$(printf '%s\n' "$pj" | sed -n 4p)"; PKG_DIGEST="$(printf '%s\n' "$pj" | sed -n 5p)"
  [ "v$pver" = "$TAG" ] || die "package.json says version $pver, but this deploy is of $TAG - refusing (nothing was changed)"
  case "$(uname -m)" in x86_64|amd64) sarch=amd64 ;; aarch64|arm64) sarch=arm64 ;; *) sarch="$(uname -m)" ;; esac
  [ "$parch" = "$sarch" ] || die "package.json says arch $parch, this server is $sarch - refusing (nothing was changed)"
  printf '%s\n' "$PKG_ID" | grep -Eq '^sha256:[0-9a-f]{64}$' || die "package.json's imageId \"$PKG_ID\" is not sha256:<64 hex> - refusing (nothing was changed)"
  printf '%s\n' "$PKG_DIGEST" | grep -Eq '^sha256:[0-9a-f]{64}$' || die "package.json's manifestDigest \"$PKG_DIGEST\" is not sha256:<64 hex> - refusing (nothing was changed)"
  case "$parc" in ''|*/*|.*) die "package.json's archive \"$parc\" is not a file name in the package - refusing (nothing was changed)" ;; esac
  PKG_ARCHIVE="$PKG/$parc"
  [ -s "$PKG_ARCHIVE" ] || die "the package has no image archive $parc - refusing (nothing was changed)"
  mkdir -p "$WORK/pkg"
  # tar's status is not the judge (a missing member is no reason to stop here): the files it left are, checked below
  zstd -dc "$PKG_ARCHIVE" 2>"$WORK/pkg-zstd.err" | tar -xf - -C "$WORK/pkg" index.json manifest.json "blobs/sha256/${PKG_DIGEST#sha256:}" 2>"$WORK/pkg-tar.err" || true
  [ -s "$WORK/pkg/index.json" ] && [ -s "$WORK/pkg/manifest.json" ] \
    || die "cannot read index.json and manifest.json from the archive $parc: $(tail -1 "$WORK/pkg-zstd.err" "$WORK/pkg-tar.err" | tr '\n' ' ') - refusing (nothing was changed)"
  PKG_TAGS="$(python3 -I -c "$PYPKG" "$WORK/pkg/index.json" "$WORK/pkg/manifest.json" "$PKG_ID" "$PKG_DIGEST" "$WORK/pkg/blobs/sha256/${PKG_DIGEST#sha256:}" 2>&1)" \
    || die "the archive $parc: $PKG_TAGS - refusing (nothing was changed)"
  pkg_sql_check
  [ -s "$PKG/released-versions" ] || die "the package has no released-versions (the versions a server may run, written by the release kit) - refusing (nothing was changed)"
  note "package: $TAG $parch, image $PKG_ID, manifest $PKG_DIGEST (the archive $parc names that one manifest and its config is that ID; it is loaded, and its /aihub -version checked, in step 6)"
}

# The release kit cuts no package whose deploy/sql dirs differ from any tag that shipped them, so one that matches its seal
# carries them unchanged. A missing sql/ is refused: an empty list would read as "no schema".
pkg_sql_check() {
  [ -d "$PKG/sql" ] || die "the package $PKG has no sql/ (the target's deploy/sql) - refusing (nothing was changed)"
  [ -f "$PKG/sql/SHA256SUMS" ] || die "the package has no sql/SHA256SUMS (the release kit's seal of its SQL files) - refusing (nothing was changed)"
  if [ -s "$PKG/sql/SHA256SUMS" ]; then
    (cd "$PKG/sql" && sha256sum -c --strict --quiet SHA256SUMS) >"$WORK/sqlsums.log" 2>&1 \
      || die "the package's sql/ does not match its SHA256SUMS: $(head -3 "$WORK/sqlsums.log" | tr '\n' ' ')- refusing (nothing was changed)"
  fi
  (cd "$PKG/sql" && find . -type f ! -path ./SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort) >"$WORK/sql.files" \
    || die "cannot list the package's sql/ - refusing (nothing was changed)"
  awk '{ print $2 }' "$PKG/sql/SHA256SUMS" | LC_ALL=C sort >"$WORK/sql.sealed"
  extra="$(LC_ALL=C comm -23 "$WORK/sql.files" "$WORK/sql.sealed" | tr '\n' ' ')"
  [ -z "$extra" ] || die "the package's sql/ has files not in its SHA256SUMS: ${extra}- refusing (nothing was changed)"
  note "package sql/: $(wc -l <"$WORK/sql.files" | tr -d ' ') files, all as its SHA256SUMS seals them"
}

# Takes the image only by an identity pkg_check bound to the archive, never by a name the archive carries (the release run's).
pkg_load() {
  zstd -dc "$PKG_ARCHIVE" | docker load >"$WORK/load.log" 2>&1 || die "docker load of the package's archive failed: $(tail -3 "$WORK/load.log")"
  pref=""
  for r in "$PKG_ID" "$PKG_DIGEST"; do
    if [ "$(dk image inspect -f '{{.Id}}' "$r" 2>/dev/null || true)" = "$r" ]; then pref="$r"; break; fi
  done
  [ -n "$pref" ] || die "after the load, neither image $PKG_ID nor manifest $PKG_DIGEST (package.json) is on this server - the archive held another image (service untouched)"
  dk tag "$pref" "$1" || die "docker tag $pref $1 failed"
  for n in $PKG_TAGS; do
    [ "$n" != "$1" ] || continue
    if [ "$(dk image inspect -f '{{.Id}}' "$n" 2>/dev/null || true)" = "$pref" ]; then dk rmi "$n" >/dev/null 2>&1 || true; fi
  done
  dk run --rm --entrypoint git "$1" --version >/dev/null 2>&1 || die "image $1: git --version does not work"
  dk run --rm --entrypoint curl "$1" --version >/dev/null 2>&1 || die "image $1: curl --version does not work"
  note "image $1 loaded from the package as $pref (package.json's $( [ "$pref" = "$PKG_ID" ] && echo imageId || echo manifestDigest)); git and curl work"
}

# Line-based, scoped to the aihub service block. Drops build: so that a recreate never builds an older binary back in.
PYCOMPOSE='
import difflib, os, re, sys
path, svc, image, grace, mode = sys.argv[1:6]
src = open(path).read()
lines = src.split("\n")
start = None
for i, l in enumerate(lines):
    if re.match(r"^  " + re.escape(svc) + r":\s*$", l):
        start = i
        break
if start is None:
    sys.exit("service block \"  %s:\" not found (block-style yaml expected)" % svc)
end = len(lines)
for j in range(start + 1, len(lines)):
    l = lines[j]
    if l.strip() and not l.lstrip().startswith("#") and (len(l) - len(l.lstrip())) <= 2:
        end = j
        break
while end > start + 1 and not lines[end - 1].strip():
    end -= 1
block = lines[start + 1:end]
out, skip = [], False
has_hc = any(re.match(r"^    healthcheck:", b) for b in block)
for b in block:
    ind = len(b) - len(b.lstrip())
    if skip and (not b.strip() or ind > 4):
        continue
    skip = False
    if re.match(r"^    (build|image|stop_grace_period):", b):
        skip = True
        continue
    out.append(b)
head = ["    image: " + image, "    stop_grace_period: " + grace + "s"]
tail = [] if has_hc else [
    "    healthcheck:",
    "      # any HTTP answer proves the server is up (no unauthenticated health route)",
    "      test: [\"CMD\", \"curl\", \"-s\", \"-o\", \"/dev/null\", \"http://127.0.0.1:8080/\"]",
    "      interval: 30s", "      timeout: 3s", "      retries: 3"]
new = lines[:start + 1] + head + out + tail + lines[end:]
text = "\n".join(new)
if mode == "diff":
    d = "".join(difflib.unified_diff(src.splitlines(True), text.splitlines(True), path, path + " (new)"))
    sys.stdout.write(d if d else "(no change)\n")
else:
    open(path + ".tmp", "w").write(text)
    os.replace(path + ".tmp", path)
'
# Answers the server-side epoch when the stop began: the downtime clock.
# shellcheck disable=SC2016
STOP_SNIP='
cf="$1"; proj="$2"; svc="$3"; grace="$4"
t0=$(date +%s.%N)
docker compose -f "$cf" -p "$proj" stop -t "$grace" "$svc" </dev/null >/dev/null 2>&1 || { echo "STOP-FAILED"; exit 3; }
awk "BEGIN{printf \"%.1f\\n\", $t0}"
'
window_stop() {
  stopped_at="$(printf '%s\n' "$STOP_SNIP" | rssh sh -s -- "$COMPOSE_FILE" "$COMPOSE_PROJECT" "$AIHUB_SERVICE" "$DRAIN_SECS")"
}

# Sets $down: the seconds since t0 (the window's start, or the up itself on a rollback), or the failure token.
# shellcheck disable=SC2016
RESTART_SNIP='
cf="$1"; proj="$2"; svc="$3"; port="$4"; limit="$5"; t0="$6"
[ -n "$t0" ] || t0=$(date +%s.%N)
docker compose -f "$cf" -p "$proj" up -d --no-deps "$svc" </dev/null >/dev/null 2>&1 || { echo "UP-FAILED"; exit 3; }
while :; do
  code=$(curl -s -m 1 -o /dev/null -w "%{http_code}" "http://127.0.0.1:$port/" </dev/null 2>/dev/null || true)
  case "$code" in [1-5][0-9][0-9]) break ;; esac
  now=$(date +%s.%N)
  if awk "BEGIN{exit !($now - $t0 > $limit)}"; then echo "NOT-UP"; exit 4; fi
  sleep 0.2
done
t1=$(date +%s.%N)
awk "BEGIN{printf \"%.1f\\n\", $t1 - $t0}"
'
swap_up() {
  down=""
  down="$(printf '%s\n' "$RESTART_SNIP" | rssh sh -s -- "$COMPOSE_FILE" "$COMPOSE_PROJECT" "$AIHUB_SERVICE" "$AIHUB_PORT" "$UP_WAIT_SECS" "${1:-}")"
}

compose_edit() { printf '%s\n' "$PYCOMPOSE" | rssh python3 - "$COMPOSE_FILE" "$AIHUB_SERVICE" "$NEWIMG" "$DRAIN_SECS" "$1"; }


# The throwaway listener: HTTP on 80 and 443 serving the tokens in the probe dir until <dir>/.stop appears or <seconds> pass.
# Prints LISTENING, or BUSY <port>. Its first line names it for the tests.
PYLISTEN='# polyforge-deploy-probe-listener
import http.server, os, socketserver, sys, threading, time
root, limit = sys.argv[1], float(sys.argv[2])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        name = self.path.rsplit("/", 1)[-1]
        path = os.path.join(root, name)
        ok = self.path.startswith("/.well-known/polyforge-deploy-probe/") and name and not name.startswith(".") and os.path.isfile(path)
        body = open(path, "rb").read() if ok else b""
        self.send_response(200 if ok else 404)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
socketserver.TCPServer.allow_reuse_address = True
servers = []
for port in (80, 443):
    try:
        servers.append(socketserver.ThreadingTCPServer(("", port), H))
    except OSError:
        print("BUSY %d" % port, flush=True)
        sys.exit(3)
for srv in servers:
    threading.Thread(target=srv.serve_forever, daemon=True).start()
print("LISTENING", flush=True)
end = time.time() + limit
while time.time() < end and not os.path.exists(os.path.join(root, ".stop")):
    time.sleep(0.2)
'

# body: the answer must be the token (this server answered); any: any HTTP answer (a running front redirects port 80).
https_probe_url() {
  PROBE_FAIL=""
  _pu_rc=0
  _pu_out="$(curl -sS --max-time 10 -w '\n%{http_code} %{remote_ip}' "$1" 2>"$WORK/probe.err")" || _pu_rc=$?
  _pu_last="$(printf '%s\n' "$_pu_out" | tail -n 1)"
  _pu_body="$(printf '%s\n' "$_pu_out" | sed '$d')"
  _pu_code="${_pu_last%% *}"; _pu_ip="${_pu_last#* }"
  case "$_pu_rc" in
    0)
      [ "$_pu_body" = "$2" ] && return 0
      if [ "$3" = any ]; then case "$_pu_code" in [1-5][0-9][0-9]) return 0 ;; esac; fi
      PROBE_FAIL="$1 did not answer with this server's token: $AIHUB_DOMAIN resolves to another machine (it answered from ${_pu_ip:-an unknown address}, HTTP $_pu_code) - point its A record at this server's public address" ;;
    6) PROBE_FAIL="$AIHUB_DOMAIN does not resolve - add its A record, pointing at this server's public address" ;;
    7|28) PROBE_FAIL="$1 cannot be reached from this machine (refused or timed out) - open the port to the internet and check that $AIHUB_DOMAIN points at this server" ;;
    35|51|58|59|60|77|83|90|91) PROBE_FAIL="$1: the certificate is not valid ($(head -n 1 "$WORK/probe.err"))" ;;
    *) PROBE_FAIL="$1: curl exit $_pu_rc ($(head -n 1 "$WORK/probe.err"))" ;;
  esac
  return 1
}

# Goes through a throwaway listener while no front runs, through the running front otherwise. Sets CADDY_ID.
CADDY_ID=""
https_preflight() {
  _hp_dir="$HTTPS_DIR/deploy-probe"
  _hp_tok="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  _hp_run="$(dk inspect -f '{{.State.Running}}' "$HTTPS_SERVICE" 2>/dev/null || true)"
  rssh "mkdir -p '$_hp_dir' && printf '%s' '$_hp_tok' > '$_hp_dir/$_hp_tok'" || die "cannot write the HTTPS preflight's token under $_hp_dir on $AIHUB_HOST"
  if [ "$_hp_run" = true ]; then
    _hp_dom="$(rssh "sed -n 's/^\\([a-z0-9.-]*\\) {\$/\\1/p' '$HTTPS_DIR/Caddyfile'" 2>/dev/null | head -n 1 || true)"
    if [ "$_hp_dom" != "$AIHUB_DOMAIN" ]; then
      rssh "rm -f '$_hp_dir/$_hp_tok'" || true
      die "REFUSED: $HTTPS_SERVICE is running for ${_hp_dom:-a domain its Caddyfile does not name}, not $AIHUB_DOMAIN - a domain changes by hand: ${ON}docker compose -f $COMPOSE_FILE -p $COMPOSE_PROJECT stop $HTTPS_SERVICE, then deploy again (nothing was changed)"
    fi
    https_probe_url "https://$AIHUB_DOMAIN$PROBE_PATH/$_hp_tok" "$_hp_tok" body \
      && https_probe_url "http://$AIHUB_DOMAIN$PROBE_PATH/$_hp_tok" "$_hp_tok" any || true
    rssh "rm -f '$_hp_dir/$_hp_tok'" || true
    [ -z "$PROBE_FAIL" ] || die "REFUSED (HTTPS preflight): $PROBE_FAIL (nothing was changed)"
    note "HTTPS preflight: https://$AIHUB_DOMAIN/ answers through the running front (certificate valid), port 80 answers"
  else
    if [ "$AIHUB_PLAIN_PORT" = local ]; then
      rssh "rm -f '$_hp_dir/$_hp_tok'" || true
      die "REFUSED: AIHUB_PLAIN_PORT=local closes the plain :8080 to the outside, and no $HTTPS_SERVICE serves $AIHUB_DOMAIN yet - deploy once with AIHUB_PLAIN_PORT=open, check https://$AIHUB_DOMAIN/, then set local (nothing was changed)"
    fi
    printf '%s\n' "$PYLISTEN" | rssh python3 - "$_hp_dir" 30 >"$WORK/listener.out" 2>&1 &
    _hp_pid=$!
    _hp_i=0
    while ! grep -Eq '^(LISTENING|BUSY)' "$WORK/listener.out" 2>/dev/null && kill -0 "$_hp_pid" 2>/dev/null && [ "$_hp_i" -lt 50 ]; do
      sleep 0.2; _hp_i=$((_hp_i + 1))
    done
    _hp_busy="$(sed -n 's/^BUSY //p' "$WORK/listener.out" | head -n 1)"
    PROBE_FAIL=""
    if [ -n "$_hp_busy" ]; then
      PROBE_FAIL="port $_hp_busy on the server is in use by another program - the HTTPS front needs 80 and 443"
    elif ! grep -q '^LISTENING' "$WORK/listener.out"; then
      PROBE_FAIL="the throwaway listener did not start on $AIHUB_HOST: $(head -n 3 "$WORK/listener.out" | tr '\n' ' ')"
    else
      https_probe_url "http://$AIHUB_DOMAIN$PROBE_PATH/$_hp_tok" "$_hp_tok" body \
        && https_probe_url "http://$AIHUB_DOMAIN:443$PROBE_PATH/$_hp_tok" "$_hp_tok" body || true
    fi
    rssh "touch '$_hp_dir/.stop'" || true
    wait "$_hp_pid" 2>/dev/null || true
    rssh "rm -f '$_hp_dir/.stop' '$_hp_dir/$_hp_tok'" || true
    [ -z "$PROBE_FAIL" ] || die "REFUSED (HTTPS preflight): $PROBE_FAIL (nothing was changed)"
    note "HTTPS preflight: $AIHUB_DOMAIN reaches this server on 80 and 443 (a throwaway listener: no HTTPS front runs yet)"
  fi
  docker pull "$CADDY_IMAGE" >"$WORK/caddy-pull.log" 2>&1 || die "docker pull $CADDY_IMAGE failed on this machine: $(tail -n 2 "$WORK/caddy-pull.log")"
  CADDY_ID="$(docker image inspect -f '{{.Id}}' "$CADDY_IMAGE" 2>/dev/null || true)"
  [ -n "$CADDY_ID" ] || die "cannot read the image ID of $CADDY_IMAGE on this machine"
  note "HTTPS front image: $CADDY_IMAGE pulled on this machine (ID $CADDY_ID)"
}

https_caddyfile() {
  printf '# Written by .polyforge/deploy.sh from AIHUB_DOMAIN; a deploy rewrites it.\n'
  printf '%s {\n' "$AIHUB_DOMAIN"
  printf '\thandle %s/* {\n\t\troot * /srv\n\t\tfile_server\n\t}\n' "$PROBE_PATH"
  printf '\treverse_proxy %s:8080\n}\n' "$AIHUB_SERVICE"
}

# Rewrites the front's service block whole at the end of services:, and the AIHub's published port by AIHUB_PLAIN_PORT; open
# touches only a port that is bound to 127.0.0.1.
PYHTTPS='
import difflib, os, re, sys
path, svc, front, image, plain, mode = sys.argv[1:7]
src = open(path).read()
lines = src.split("\n")
def block(name):
    start = None
    for i, l in enumerate(lines):
        if re.match(r"^  " + re.escape(name) + r":\s*$", l):
            start = i
            break
    if start is None:
        return None, None
    end = len(lines)
    for j in range(start + 1, len(lines)):
        l = lines[j]
        if l.strip() and not l.lstrip().startswith("#") and (len(l) - len(l.lstrip())) <= 2:
            end = j
            break
    while end > start + 1 and not lines[end - 1].strip():
        end -= 1
    return start, end
s, e = block(front)
if s is not None:
    del lines[s:e]
s, e = block(svc)
if s is None:
    sys.exit("service block \"  %s:\" not found (block-style yaml expected)" % svc)
body = lines[s + 1:e]
has_local = any("127.0.0.1:8080:8080" in b for b in body)
want = "    ports: [\"127.0.0.1:8080:8080\"]" if plain == "local" else ("    ports: [\"8080:8080\"]" if has_local else None)
if want is not None:
    out, skip, placed = [], False, False
    for b in body:
        ind = len(b) - len(b.lstrip())
        if skip and (not b.strip() or ind > 4 or b.lstrip().startswith("- ")):
            continue
        skip = False
        if re.match(r"^    ports:", b):
            skip = True
            if not placed:
                out.append(want)
                placed = True
            continue
        out.append(b)
    if not placed:
        out.append(want)
    lines[s + 1:e] = out
top = None
for i, l in enumerate(lines):
    if re.match(r"^services:\s*$", l):
        top = i
        break
if top is None:
    sys.exit("no top-level services: key")
end = len(lines)
for j in range(top + 1, len(lines)):
    l = lines[j]
    if l.strip() and not l.startswith(" ") and not l.startswith("#"):
        end = j
        break
while end > top + 1 and not lines[end - 1].strip():
    end -= 1
fb = [
    "  " + front + ":",
    "    # the HTTPS front of AIHUB_DOMAIN, written by .polyforge/deploy.sh (a deploy rewrites this block)",
    "    image: " + image,
    "    container_name: " + front,
    "    restart: unless-stopped",
    "    ports: [\"80:80\", \"443:443\", \"443:443/udp\"]",
    "    volumes:",
    "      - ./Caddyfile:/etc/caddy/Caddyfile:ro",
    "      - ./" + front + "/data:/data",
    "      - ./" + front + "/config:/config",
    "      - ./deploy-probe:/srv/.well-known/polyforge-deploy-probe:ro",
]
lines[end:end] = fb
text = "\n".join(lines)
if mode == "diff":
    d = "".join(difflib.unified_diff(src.splitlines(True), text.splitlines(True), path, path + " (new)"))
    sys.stdout.write(d if d else "(no change)\n")
else:
    open(path + ".tmp", "w").write(text)
    os.replace(path + ".tmp", path)
'
https_edit() { printf '%s\n' "$PYHTTPS" | rssh python3 - "$COMPOSE_FILE" "$AIHUB_SERVICE" "$HTTPS_SERVICE" "$CADDY_LOCAL" "$AIHUB_PLAIN_PORT" "$1"; }

https_plan() {
  echo
  echo "planned HTTPS front (AIHUB_DOMAIN=$AIHUB_DOMAIN; step 6, with the compose edit above, validated together):"
  if https_edit diff >"$WORK/https.diff" 2>&1; then
    sed 's/^/   | /' "$WORK/https.diff"
  else
    sed 's/^/   | /' "$WORK/https.diff" >&2
    die "cannot compute the HTTPS front's compose edit of $COMPOSE_FILE: the real deploy would fail the same way. Nothing was changed."
  fi
  echo "   $HTTPS_DIR/Caddyfile:"
  https_caddyfile | sed 's/^/   | /'
  echo "   image: $CADDY_IMAGE shipped to the server as $CADDY_LOCAL (docker save | docker load, when its ID is not there yet)"
  echo "   after step 7: docker compose up -d --no-deps --force-recreate $HTTPS_SERVICE, then https://$AIHUB_DOMAIN/ is fetched once more"
  echo "   certificates: $HTTPS_DIR/$HTTPS_SERVICE/data (kept across deploys and rollbacks)"
  if [ "$AIHUB_PLAIN_PORT" = open ]; then
    echo "   NOTE: the plain :8080 stays open to the outside (AIHUB_PLAIN_PORT=open) - once https://$AIHUB_DOMAIN/ works, set AIHUB_PLAIN_PORT=local in the deploy configuration and deploy again"
  else
    echo "   the plain :8080 answers on 127.0.0.1 only (AIHUB_PLAIN_PORT=local)"
  fi
}

# Any failure restores the compose backup and stops before the window.
https_apply() {
  https_edit diff >"$WORK/https.diff" 2>&1 || { rssh "cp -p '$COMPOSE_BAK' '$COMPOSE_FILE'" || true; die "cannot compute the HTTPS front's compose edit (backup restored): $(cat "$WORK/https.diff")"; }
  sed 's/^/   | /' "$WORK/https.diff"
  https_edit apply >"$WORK/https.log" 2>&1 || { rssh "cp -p '$COMPOSE_BAK' '$COMPOSE_FILE'" || true; die "the HTTPS front's compose edit failed (backup restored): $(cat "$WORK/https.log")"; }
  https_caddyfile >"$WORK/Caddyfile"
  { rssh "mkdir -p '$HTTPS_DIR/$HTTPS_SERVICE/data' '$HTTPS_DIR/$HTTPS_SERVICE/config' '$HTTPS_DIR/deploy-probe'" \
      && srv_put "$WORK/Caddyfile" "$HTTPS_DIR/Caddyfile"; } \
    || { rssh "cp -p '$COMPOSE_BAK' '$COMPOSE_FILE'" || true; die "cannot write the HTTPS front's Caddyfile and dirs under $HTTPS_DIR (backup restored)"; }
  note "HTTPS front: compose block $HTTPS_SERVICE and $HTTPS_DIR/Caddyfile written (AIHUB_PLAIN_PORT=$AIHUB_PLAIN_PORT)"
}

https_ship() {
  _hs_got="$(dk image inspect -f '{{.Id}}' "$CADDY_LOCAL" 2>/dev/null || true)"
  if [ "$_hs_got" = "$CADDY_ID" ]; then note "HTTPS front image: $CADDY_LOCAL already on the server"; return 0; fi
  docker save -o "$WORK/caddy.tar" "$CADDY_IMAGE" || die "docker save $CADDY_IMAGE failed (service untouched)"
  rssh docker load <"$WORK/caddy.tar" >"$WORK/caddy-load.log" 2>&1 || die "docker load of $CADDY_IMAGE on $AIHUB_HOST failed (service untouched): $(tail -n 3 "$WORK/caddy-load.log")"
  rm -f "$WORK/caddy.tar"
  dk tag "$CADDY_ID" "$CADDY_LOCAL" || die "docker tag $CADDY_ID $CADDY_LOCAL failed on the server (service untouched)"
  note "HTTPS front image: $CADDY_IMAGE shipped as $CADDY_LOCAL (ID $CADDY_ID)"
}

# A failure here only warns: the AIHub itself is verified and stays.
HTTPS_RESULT=""
https_up() {
  if ! rssh docker compose -f "$COMPOSE_FILE" -p "$COMPOSE_PROJECT" up -d --no-deps --force-recreate "$HTTPS_SERVICE" >"$WORK/https-up.log" 2>&1; then
    HTTPS_RESULT="WARNING: docker compose up of $HTTPS_SERVICE failed: $(head -n 3 "$WORK/https-up.log" | tr '\n' ' ')"
    note "$HTTPS_RESULT"; return 0
  fi
  _hu_tok="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  rssh "printf '%s' '$_hu_tok' > '$HTTPS_DIR/deploy-probe/$_hu_tok'" || true
  # a first certificate takes Caddy a little while: up to 6 tries, 5 s apart
  _hu_i=0
  until https_probe_url "https://$AIHUB_DOMAIN$PROBE_PATH/$_hu_tok" "$_hu_tok" body; do
    _hu_i=$((_hu_i + 1)); [ "$_hu_i" -lt 6 ] || break
    sleep 5
  done
  rssh "rm -f '$HTTPS_DIR/deploy-probe/$_hu_tok'" || true
  if [ -z "$PROBE_FAIL" ]; then
    HTTPS_RESULT="https://$AIHUB_DOMAIN/ answers (certificate valid)"
  else
    HTTPS_RESULT="WARNING: https://$AIHUB_DOMAIN/ does not answer yet: $PROBE_FAIL - see ${ON}docker logs $HTTPS_SERVICE"
  fi
  note "HTTPS front: $HTTPS_RESULT"
}

step 0 "preflight"
note "target: $TAG on $AIHUB_HOST (container $AIHUB_CONTAINER, data $AIHUB_DATA)"
if [ -n "$PKG" ]; then
  note "server mode: deploying the package $PKG on this server (compose $COMPOSE_FILE, project $COMPOSE_PROJECT, service $AIHUB_SERVICE, port $AIHUB_PORT)"
  for c in docker python3 zstd tar sha256sum; do
    command -v "$c" >/dev/null 2>&1 || die "tool $c not found on this server"
  done
  pkg_check
  NEW_LOCAL_ID="$PKG_ID"
else
  for c in gh docker ssh scp rsync python3 sha256sum; do
    command -v "$c" >/dev/null 2>&1 || die "local tool $c not found on PATH"
  done
  REL="$WORK/release"
  note "downloading release assets of $GH_REPO $TAG ..."
  fetch_release "$TAG" "$REL" 1
  note "assets verified locally (SHA256SUMS covers $(awk '{print $2}' "$REL/SHA256SUMS" | tr '\n' ' '))"
  ghcr_login
  pull_verified "$TAG" "$REL" "$TAG"
  NEW_LOCAL_ID="$PULLED_ID"
  rssh true >/dev/null 2>&1 || die "ssh to $AIHUB_HOST failed (BatchMode)"
  note "ssh $AIHUB_HOST: reachable"
fi
# what the later steps run over ssh
# shellcheck disable=SC2016
missing="$(rssh 'for c in docker python3 rsync flock curl; do command -v "$c" >/dev/null 2>&1 || printf "%s " "$c"; done' 2>/dev/null || true)"
[ -z "$missing" ] || die "required tool(s) missing on $AIHUB_HOST: $missing- install them before deploying (nothing was changed)"
rssh docker compose version >/dev/null 2>&1 || die "docker compose (v2 plugin) is not available on $AIHUB_HOST (docker compose version failed)"
note "server tools present: docker (+compose) python3 rsync flock curl"

state="$(dk inspect -f '{{.State.Status}}' "$AIHUB_CONTAINER" 2>/dev/null || true)"
[ -n "$state" ] || die "container $AIHUB_CONTAINER does not exist on $AIHUB_HOST"
[ "$state" = "running" ] || die "container $AIHUB_CONTAINER is $state, not running - fix the service first, then deploy"
probe_ctr
OLDVER="$GOT"
[ -n "$OLDVER" ] || die "could not read the running version: docker exec $AIHUB_CONTAINER /aihub -version printed no release tag (a v0.2.x AIHub answers /pf aihub -version: upgrade it with a v0.3.0-dev.31 checkout's deploy.sh first); probe output: $PROBE_RAW"
note "container: running, version $OLDVER (/aihub -version) -> $TAG"
if [ -z "$PKG" ]; then
  cf_label="$(dk inspect "$AIHUB_CONTAINER" 2>/dev/null | python3 -I -c 'import json, sys
c = json.load(sys.stdin)[0]
print(((c.get("Config") or {}).get("Labels") or {}).get("com.docker.compose.project.config_files", ""))' 2>/dev/null || true)"
  [ "$cf_label" = "$COMPOSE_FILE" ] || die "COMPOSE_FILE is $COMPOSE_FILE, but the container $AIHUB_CONTAINER was started from ${cf_label:-<no compose label>} (its com.docker.compose.project.config_files): both deploy modes lock the .deploy.lock beside the container's compose file - point COMPOSE_FILE and DEPLOY_LOCK_FILE there (nothing was changed)"
fi
# A running pre-release with no tag here is another fork's build: its schema and rollback path are unknown.
if [ -n "$PKG" ]; then
  case "$OLDVER" in
    v[0-9]*.[0-9]*.[0-9]*-*|v[0-9]*.[0-9]*.[0-9]*.dev.*)
      grep -qxF -- "$OLDVER" "$PKG/released-versions" \
        || die "REFUSED: this server runs $OLDVER, a pre-release the release never tagged (not in the package's released-versions: another fork's line, or a build never released) - its schema and rollback are unknown here; handle it by hand (nothing was changed)" ;;
  esac
fi
[ -n "$PKG" ] || case "$OLDVER" in
  v[0-9]*.[0-9]*.[0-9]*-*|v[0-9]*.[0-9]*.[0-9]*.dev.*)
    if ! git -C "$SCRIPT_DIR" rev-parse -q --verify "refs/tags/$OLDVER^{commit}" >/dev/null; then
      if printf '%s\n' "$OLDVER" | grep -Eqx 'v[0-9]+\.[0-9]+\.[0-9]+(-dev\.[0-9]+|-dev\.[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]\.[1-9][0-9]*|(-rc\.[0-9]+)?\.dev\.[0-9]+)'; then
        die "REFUSED: $AIHUB_HOST runs $OLDVER, a dev-channel build with no tag $OLDVER in this repo - git fetch --tags; a build deployed by hand without a release record is handled by hand (nothing was changed)"
      else
        die "REFUSED: $AIHUB_HOST runs $OLDVER, a foreign version line (a pre-release suffix with no tag $OLDVER in this repo) - its schema and rollback are unknown here; handle this target by hand (nothing was changed)"
      fi
    fi ;;
esac
cmp="$(vcmp "$TAG" "$OLDVER")"
if [ "$TAG" = "$OLDVER" ] || [ "$cmp" = "0" ]; then
  # in a run of several targets this one is skipped, not failed: the run goes on
  if [ -n "${PF_DEPLOY_ONE:-}" ] && [ -z "$FORCE" ]; then
    note "$OLDVER is already running on $AIHUB_HOST - this target is skipped (nothing was changed)"
    echo "already_deployed=$TAG"
    exit 0
  fi
  [ -n "$FORCE" ] || die "$OLDVER is already running (use --force to redeploy it${PKG:+, from the command line: --on-server only upgrades})"
  note "WARNING: redeploying the running version (--force)"
elif [ "$cmp" = "-1" ]; then
  [ -n "$FORCE" ] || die "$TAG is OLDER than the running $OLDVER - a downgrade needs --force${PKG:+ on the command line (--on-server only upgrades)}"
  # an older binary without a deploy/sql dir the running version may have applied would start on a store it cannot read
  git -C "$SCRIPT_DIR" rev-parse -q --verify "refs/tags/$OLDVER^{commit}" >/dev/null \
    || die "tag $OLDVER (the running version) not in the local repo - git fetch --tags (needed to check the downgrade for schema changes)"
  tree_dirs "$TAG"; down_target=$TREE_DIRS
  tree_dirs "$OLDVER"
  down_missing=""
  for v in $TREE_DIRS; do
    in_list "$v" "$down_target" || down_missing="$down_missing $v"
  done
  if [ -n "$down_missing" ]; then
    die "REFUSED: the downgrade $OLDVER -> $TAG crosses the schema change of${down_missing} (deploy/sql/<version>/ in $OLDVER's tree, not in $TAG's) and deploy.sh does not run rollback SQL for a downgrade - roll back by hand: with the service stopped, for each crossed version newest first whose probe.sql answers 0 (applied), run its rollback.sql; one whose probe answers nonzero was never applied and needs nothing - or use the rollback path; nothing was changed"
  fi
  note "WARNING: downgrade $OLDVER -> $TAG (--force; $TAG's tree carries every deploy/sql dir of $OLDVER's)"
fi
# a stale clone without the target tag would silently skip that version's SQL
[ -n "$PKG" ] || git -C "$SCRIPT_DIR" rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null \
  || die "tag $TAG not in the local repo - git fetch --tags"

# The candidates are every deploy/sql dir of the target's tree after the running version, not a range of tags: an rc sorts
# below its core release, a target may embed a later dir, and a dir's own tag may never have been fetched - yet the binary
# carries their schema, as pf aihub migrate reads it. A dir after the target on another major line is refused, never guessed.
tree_dirs "$TAG"; TAG_DIRS=$TREE_DIRS
_tmaj=${TAG#v}; _tmaj=${_tmaj%%.*}
sql_tree_pick=$(printf '%s\n' "$TAG_DIRS" | grep -Ev "$RETIRED_SQL_RE" | LC_ALL=C awk -v tag="$TAG" -v old="$OLDVER" -v maj="$_tmaj" "$VORD_AWK"'
  $0 == "" || vord($0, old) <= 0 { next }
  { m = $0; sub(/^v/, "", m); sub(/\..*/, "", m) }
  m != maj && vord($0, tag) > 0 { print "foreign " $0; next }
  { print "take " $0 }')
foreign=$(printf '%s\n' "$sql_tree_pick" | sed -n 's/^foreign //p' | tr '\n' ' ')
[ -z "$foreign" ] || die "REFUSED: deploy/sql/${foreign% } of $TAG's tree sorts after $TAG on another major line - neither the target's line nor the retired one, so deploy.sh will not guess whether its binary carries that schema; nothing was changed"
SQL_TREE=$(printf '%s\n' "$sql_tree_pick" | sed -n 's/^take //p' | vsort_uniq | tr '\n' ' ')
SQL_TREE=${SQL_TREE% }
for v in $SQL_TREE; do
  note "deploy/sql/$v of $TAG's tree is after the running $OLDVER: a candidate (its probe decides)"
done

# A shipped deploy/sql dir is frozen from the first tag that carries it: its probe is structural, so a store that took the old
# upgrade.sql would read an edited one as applied, and the new binary would run without the change. The retired v2.x dirs are
# outside the freeze. A target tree without deploy/sql has nothing to compare: only then may the running version's tag be absent
# here (TestReuseNeedsNoLocalOldTag). Server mode has no git: the release kit compared the dirs when it cut the package
# (sql_frozen), and pkg_sql_check checked its seal.
if [ -n "$PKG" ]; then
  TREE_DIRS=""
  note "server mode: the package's sql/ is $TAG's tree as the release sealed it (the release refused shipped dirs that changed); no git here to compare it again"
elif [ -n "$TAG_DIRS" ]; then
  git -C "$SCRIPT_DIR" rev-parse -q --verify "refs/tags/$OLDVER^{commit}" >/dev/null \
    || die "tag $OLDVER (the running version) not in the local repo - git fetch --tags (needed to check that the deploy/sql dirs it shipped are unchanged)"
  tree_dirs "$OLDVER"
else
  TREE_DIRS=""
fi
for v in $TAG_DIRS; do
  in_list "$v" "$TREE_DIRS" || continue
  is_retired_sql "$v" && continue
  git -C "$SCRIPT_DIR" diff --quiet "$OLDVER:deploy/sql/$v" "$TAG:deploy/sql/$v" 2>/dev/null || {
    rc=$?
    [ "$rc" = 1 ] || die "cannot compare deploy/sql/$v between $OLDVER and $TAG (git diff exit $rc) - refusing (nothing was changed)"
    die "REFUSED: deploy/sql/$v changed after $OLDVER shipped it - a deploy/sql dir is frozen from the first tag that carries it (dev and rc included): write a new version dir; nothing was changed"
  }
done
for v in $SQL_TREE; do
  [ "$v" != "$TAG" ] && [ -z "$PKG" ] || continue
  is_retired_sql "$v" && continue
  git -C "$SCRIPT_DIR" rev-parse -q --verify "refs/tags/$v^{commit}" >/dev/null || continue
  git -C "$SCRIPT_DIR" diff --quiet "$v:deploy/sql/$v" "$TAG:deploy/sql/$v" 2>/dev/null || {
    rc=$?
    [ "$rc" = 1 ] || die "cannot compare deploy/sql/$v between $v and $TAG (git diff exit $rc) - refusing (nothing was changed)"
    die "REFUSED: deploy/sql/$v changed after $v shipped it - a deploy/sql dir is frozen from the first tag that carries it (dev and rc included): write a new version dir; nothing was changed"
  }
done

sql_plan

# The rollback image: the old release's GHCR image, else the running container's when it verifies as $OLDVER, else stop here.
if [ -n "$PKG" ]; then
  :   # server mode: no GHCR - the running container's image is the rollback image (reused below when it verifies)
elif gh release view "$OLDVER" -R "$GH_REPO" --json assets -q '.assets[].name' >"$WORK/oldassets.txt" 2>"$WORK/oldrel.err"; then
  if grep -qx "$ASSET_DIGEST" "$WORK/oldassets.txt"; then OLD_HAS_GHCR=1; fi
else
  note "WARNING: cannot read release $OLDVER of $GH_REPO ($(head -1 "$WORK/oldrel.err")); the rollback image falls back to the running container's image (reused when it verifies as $OLDVER)"
fi
if [ "$OLD_HAS_GHCR" = 1 ] && [ "$OLDVER" != "$TAG" ]; then
  note "rollback image: $OLDVER has a GHCR image - pulling and verifying it"
  fetch_release "$OLDVER" "$WORK/release-old" 1
  pull_verified "$OLDVER" "$WORK/release-old" "$OLDVER"
  OLD_LOCAL_ID="$PULLED_ID"
elif [ "$OLD_HAS_GHCR" = 1 ]; then
  OLD_LOCAL_ID="$NEW_LOCAL_ID"
  note "rollback image: same version as the target (--force); reusing the verified pull"
else
  note "rollback image: $OLDVER has no GHCR image - the running container's image is reused when it verifies as $OLDVER"
  # by ID: a tag name could already point elsewhere
  RUNIMG_ID="$(dk inspect -f '{{.Image}}' "$AIHUB_CONTAINER" 2>/dev/null || true)"
  if [ -n "$RUNIMG_ID" ]; then
    probe_img dk "$RUNIMG_ID"
    if [ "$GOT" = "$OLDVER" ]; then
      REUSE_PLAN="reuse: docker tag the running container's image $RUNIMG_ID as $OLDIMG (verified /aihub -version == $OLDVER)"
      note "rollback image: the running container's image $RUNIMG_ID reports $OLDVER - it will be reused; no local tag of $OLDVER is needed"
    fi
  fi
  [ -n "$REUSE_PLAN" ] || die "no rollback image for $OLDVER: it has no GHCR image and the running container's image ${RUNIMG_ID:-(unreadable ID)} does not verify as $OLDVER - handle this target by hand (nothing on the server was touched; probe output: $PROBE_RAW)"
fi

rssh "test -f '$COMPOSE_FILE'" || die "compose file $COMPOSE_FILE not found on $AIHUB_HOST"
rssh docker compose -f "$COMPOSE_FILE" -p "$COMPOSE_PROJECT" config -q >"$WORK/cfg0.log" 2>&1 || die "docker compose config -q fails on the CURRENT $COMPOSE_FILE: $(head -3 "$WORK/cfg0.log")"
note "compose: $COMPOSE_FILE (project $COMPOSE_PROJECT, service $AIHUB_SERVICE) validates"
[ -z "$AIHUB_DOMAIN" ] || https_preflight
note "images: $(rssh "docker images '$IMAGE_REPO' --format '{{.Repository}}:{{.Tag}}'" | tr '\n' ' ')"
DATA_KB="$(rssh "du -sk '$AIHUB_DATA'" | awk '{print $1}')"
FREE_KB="$(rssh "df -Pk '$SRV_ROOT'" | awk 'NR==2{print $4}')"
case "$DATA_KB$FREE_KB" in ''|*[!0-9]*) die "could not read server disk sizes (du='$DATA_KB' df='$FREE_KB')" ;; esac
note "server: data $((DATA_KB / 1024)) MiB, free on $SRV_ROOT $((FREE_KB / 1024)) MiB (need >= 2x data = $((DATA_KB * 2 / 1024)) MiB)"
[ "$FREE_KB" -ge $((DATA_KB * 2)) ] || die "not enough free space on $SRV_ROOT of the server for a full data copy (+ margin)"
if [ -z "$PKG" ]; then
  LB="$BACKUP_ROOT"
  while [ ! -d "$LB" ] && [ "$LB" != "/" ]; do LB="$(dirname "$LB")"; done
  LFREE_KB="$(df -Pk "$LB" | awk 'NR==2{print $4}')"
  note "local: free on $LB $((LFREE_KB / 1024)) MiB (need >= data = $((DATA_KB / 1024)) MiB) for $BACKUP_ROOT"
  [ "$LFREE_KB" -ge "$DATA_KB" ] || die "not enough free space locally under $BACKUP_ROOT for the off-host copy"
fi

step 1 "baseline (read-only)"
probe_to remote "$AIHUB_DATA/aihub.db" ro "$WORK/base.counts"
note "integrity_check: ok"
note "row counts:"
show_counts "$WORK/base.counts"
MEM_FILES="$(rssh "find '$AIHUB_DATA/memory' -type f | wc -l" | tr -d ' ')"
GIT_FILES="$(rssh "find '$AIHUB_DATA/git' -type f | wc -l" | tr -d ' ')"
note "files: memory/ $MEM_FILES, git/ $GIT_FILES"
for d in aihub.db aihub.db-wal memory git; do
  kb="$(rssh "du -sk '$AIHUB_DATA/$d' 2>/dev/null || echo 0" | awk '{print $1}')"
  note "size: $d $((${kb:-0} / 1024)) MiB"
done

BIN_SAVED="$SRV_ROOT/aihub-bin-$OLDVER-$TS"
SRV_BACKUP="$SRV_ROOT/aihub-backup-$OLDVER-$TS"
LOCAL_BACKUP="$BACKUP_ROOT/aihub-backup-$OLDVER-$TS"
[ -z "$PKG" ] || LOCAL_BACKUP=""   # server mode: no off-host copy
BACKUP_NAME="aihub-backup-$OLDVER-$TS"

# Retention counts a backup only with its .verified marker, written after step 5's checks: one without it (a failed run) is never
# counted and never pruned, only listed for removal by hand. A prune deletes for good, so it needs a person: a real deploy
# refuses before any change unless --confirm-prune names every dir the plan deletes (one list may cover several targets), and
# step 5 deletes only those.
KEEP_BACKUPS="${BACKUP_KEEP:-3}"
# one line per backup-shaped dir: "v <name>" (verified) or "u <name>"
# shellcheck disable=SC2016
LIST_BACKUPS='cd "$1" 2>/dev/null || exit 0
for d in aihub-backup-*; do
  [ -d "$d" ] && [ ! -L "$d" ] || continue
  if [ -f "$d/.verified" ]; then printf "v %s\n" "$d"; else printf "u %s\n" "$d"; fi
done
exit 0'
srv_backups() { printf '%s\n' "$LIST_BACKUPS" | rssh sh -s -- "'$SRV_ROOT'"; }
local_backups() { [ -z "$PKG" ] || return 0; sh -c "$LIST_BACKUPS" sh "$BACKUP_ROOT"; }
# This run's backup is counted in, though it may not exist yet, and never printed.
prune_candidates() {
  if [ "$KEEP_BACKUPS" = all ]; then cat >/dev/null; return 0; fi
  { awk '$1 == "v" { print $2 }'; printf '%s\n' "$BACKUP_NAME"; } | grep -E "$BACKUP_NAME_RE" | LC_ALL=C sort -u \
    | awk '{ print substr($0, length($0) - 15) " " $0 }' | LC_ALL=C sort -r \
    | awk -v keep="$KEEP_BACKUPS" -v cur="$BACKUP_NAME" 'NR > keep && $2 != cur { print $2 }'
}
unverified_backups() {
  awk '$1 == "u" { print $2 }' | grep -E "$BACKUP_NAME_RE" | grep -vxF "$BACKUP_NAME" || true
}
words() { if [ -n "$1" ]; then printf '%s' "$1" | tr '\n' ' '; else printf 'nothing'; fi; }
PLAN_SRV_LIST="$(srv_backups)"
PLAN_LOCAL_LIST="$(local_backups)"
PLAN_SRV_PRUNE="$(printf '%s\n' "$PLAN_SRV_LIST" | prune_candidates)"
PLAN_LOCAL_PRUNE="$(printf '%s\n' "$PLAN_LOCAL_LIST" | prune_candidates)"
PLAN_SRV_UNVER="$(printf '%s\n' "$PLAN_SRV_LIST" | unverified_backups)"
PLAN_LOCAL_UNVER="$(printf '%s\n' "$PLAN_LOCAL_LIST" | unverified_backups)"
printf '%s\n' "$PLAN_SRV_PRUNE" | grep . >"$WORK/prune.srv" || true
printf '%s\n' "$PLAN_LOCAL_PRUNE" | grep . >"$WORK/prune.local" || true
LC_ALL=C sort -u "$WORK/prune.srv" "$WORK/prune.local" >"$WORK/prune.plan"
printf '%s' "$CONFIRM_PRUNE" | tr ',' '\n' | grep . >"$WORK/prune.confirmed" || true
PRUNE_UNCONFIRMED="$(grep -vxF -f "$WORK/prune.confirmed" "$WORK/prune.plan" || true)"
PRUNE_FLAG="--confirm-prune $(tr '\n' ',' <"$WORK/prune.plan" | sed 's/,$//')"
# From this version on the AIHub keeps only its newest --backup-keep snapshots. This deploy takes none and deletes none; the
# plan names those the next database backup on the new version will remove.
SNAPSHOT_RETENTION_FROM="v0.3.0-dev.30"
SNAP_LINE=""
if [ "$(vcmp "$TAG" "$SNAPSHOT_RETENTION_FROM")" != "-1" ]; then
  snap_keep="$(rssh "grep -o -E -- '--backup-keep[=\" ,]+[0-9]+' '$COMPOSE_FILE'" 2>/dev/null | head -n 1 | sed 's/.*[^0-9]//' || true)"
  snap_src="the aihub service's --backup-keep in $COMPOSE_FILE"
  [ -n "$snap_keep" ] || { snap_keep=3; snap_src="the AIHub default"; }
  snap_gone="$(rssh "find '$AIHUB_DATA/backups' -maxdepth 1 -type f -name 'aihub-*.db' -printf '%f\n' 2>/dev/null" 2>/dev/null \
    | grep -E '^aihub-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}_[0-9]{2}_[0-9]{2}(\.[0-9]+)?Z\.db$' \
    | awk '{ t = substr($0, 7, 19); f = substr($0, 26); sub(/Z\.db$/, "", f); sub(/^\./, "", f); if (f == "") f = 0; print t, "0." f, $0 }' \
    | LC_ALL=C sort -k1,1r -k2,2gr | awk -v k="$snap_keep" 'NR >= k { print $3 }' || true)"
  SNAP_LINE="AIHub snapshots under $AIHUB_DATA/backups that $TAG removes at its next database backup (keeps the newest $snap_keep, $snap_src; this deploy runs none): $(words "$snap_gone")"
fi
OLDIMG="$IMAGE_REPO:$OLDVER"
NEWIMG="$IMAGE_REPO:$TAG"
COMPOSE_BAK="$COMPOSE_FILE.bak-$TS"
if [ -n "$OLD_HAS_GHCR" ]; then
  OLD_PLAN="docker save $GHCR_IMAGE:$OLDVER | ssh docker load, verify image ID, tag $OLDIMG"
else
  OLD_PLAN="$REUSE_PLAN"
fi
if [ "$KEEP_BACKUPS" = all ]; then
  RETAIN_TEXT="keep every verified aihub-backup-* dir (BACKUP_KEEP=all)"
else
  RETAIN_TEXT="keep the newest $KEEP_BACKUPS verified aihub-backup-* dirs (this one included; BACKUP_KEEP=$KEEP_BACKUPS)"
fi

echo
echo "== plan for steps 2-8 (ONLINE backup; the only interruption is the switch window: old container stop -> optional read-only count of the declared tables -> upgrade SQL -> count them again -> new container start) =="
if [ -n "$SQLTODO" ]; then
  # shellcheck disable=SC2086 # a version list, split on purpose
  SQL_LINE=": $(printf '%s ' $SQLTODO)(ascending, one transaction each)"
elif [ -n "$DRY" ] && [ -n "$SQLVERS" ]; then
  # shellcheck disable=SC2086 # a version list, split on purpose
  SQL_LINE=": candidates $(printf '%s ' $SQLVERS)(the probes run at deploy time)"
else
  SQL_LINE=": none (no pending deploy/sql in ($OLDVER, $TAG] nor after $OLDVER in $TAG's tree)"
fi
cat <<EOF
2. save old binary   ${ON}docker cp $AIHUB_CONTAINER:/aihub $BIN_SAVED
                     rollback image $OLDIMG (if absent on the server): $OLD_PLAN; verify /aihub -version == $OLDVER
3. online backup     (service keeps running; NO docker stop anywhere)
                     rsync -a $AIHUB_DATA/ -> $SRV_BACKUP/   (pass 1, excluding aihub.db, -wal, -shm, service.lock, bootstrap-admin.key, .verified)
                     python3 sqlite3 backup API: $AIHUB_DATA/aihub.db (ro) -> $SRV_BACKUP/aihub.db ; integrity_check + counts >= baseline
                     rsync -a again (catch-up, files at least as new as the DB)
4. consistency       every active memories row in the snapshot carries its content or has its memory.md in the backup (otherwise stop, nothing changed);
                     a snapshot predating memories.content: its memories rows == memory.md files under $SRV_BACKUP/memory (retry up to 2x; still different -> stop)
EOF
if [ -n "$PKG" ]; then
cat <<EOF
5. server backup     no off-host copy (--on-server): the backup stays on this server; integrity_check ok + row counts == frozen baseline on $SRV_BACKUP/aihub.db
   retention         then mark this backup .verified and $RETAIN_TEXT on this server; would prune: $(words "$PLAN_SRV_PRUNE")
                     unverified, kept (remove by hand): $(words "$PLAN_SRV_UNVER")
6. load + swap       (already checked in step 0: the archive names one image, its config is $PKG_ID)
                     zstd -dc $PKG_ARCHIVE | docker load  (service keeps running); image $PKG_ID (or manifest $PKG_DIGEST: a containerd image store) present
                     docker tag it -> $NEWIMG (the archive's own names are dropped) ; verify /aihub -version == $TAG, git, curl in it
EOF
else
cat <<EOF
5. off-host copy     rsync $AIHUB_HOST:$SRV_BACKUP/ -> $LOCAL_BACKUP/
                     server manifest == local manifest; integrity_check ok + row counts == frozen baseline on the local aihub.db
   retention         then mark this backup .verified on both sides and $RETAIN_TEXT on each side; would prune:
                     server $SRV_ROOT: $(words "$PLAN_SRV_PRUNE")
                     local $BACKUP_ROOT: $(words "$PLAN_LOCAL_PRUNE")
                     unverified, kept (remove by hand): server: $(words "$PLAN_SRV_UNVER") ; local: $(words "$PLAN_LOCAL_UNVER")
6. load + swap       (already verified in step 0 on this machine: $GHCR_IMAGE:$TAG repo digest == $ASSET_DIGEST, /aihub -version == $TAG)
                     docker save $GHCR_IMAGE:$TAG | ssh $AIHUB_HOST docker load  (service keeps running); server image ID == $NEW_LOCAL_ID
                     docker tag on the server -> $NEWIMG ; verify git, curl in it
EOF
fi
cat <<EOF
                     back up $COMPOSE_FILE -> $COMPOSE_BAK ; edit ONLY service $AIHUB_SERVICE (planned diff below) ; docker compose config -q (failure -> backup restored, stop)
   switch window     docker compose stop $AIHUB_SERVICE (graceful drain <= ${DRAIN_SECS}s) -> when an applied version declares expected_deltas, a read-only count of just those tables -> upgrade SQL${SQL_LINE} -> count the declared tables again -> docker compose -f $COMPOSE_FILE -p $COMPOSE_PROJECT up -d --no-deps $AIHUB_SERVICE ; poll http://127.0.0.1:$AIHUB_PORT/ every 0.2s ; downtime = stop until HTTP answers (warn > ${MAX_DOWNTIME_SECS}s, fail if not up in ${UP_WAIT_SECS}s)
   (a failure from the window on AUTO-ROLLS BACK: the rollback SQL of every version applied this run runs FIRST (descending, one transaction each), then the swap back to $OLDIMG; exits 10; rollback failure exits 11)
   lock               flock -n $DEPLOY_LOCK_FILE on $AIHUB_HOST held from step 2 to exit (not taken in dry-run)
7. verify            container image == $NEWIMG ; wait <= ${WAIT_SECS}s for 'docker exec $AIHUB_CONTAINER /aihub -version' == $TAG ; docker logs --since <start>: print error lines, FAIL on Go runtime panic/fatal error
                     integrity + row counts >= frozen baseline (read-only; a declared table is rebased to its post-SQL count, so it is still checked across the swap); local 'pf queue --limit 1'
8. rollback + summary; rollback commands for this run:
EOF
rollback_text
echo
echo "planned compose change (read-only preview of $COMPOSE_FILE):"
if compose_edit diff >"$WORK/plan.diff" 2>&1; then
  sed 's/^/   | /' "$WORK/plan.diff"
else
  sed 's/^/   | /' "$WORK/plan.diff" >&2
  die "cannot compute the compose edit of $COMPOSE_FILE (service $AIHUB_SERVICE): the real deploy would fail the same way. Nothing was changed."
fi
[ -z "$AIHUB_DOMAIN" ] || https_plan
echo
echo "   hosts: nothing to run - a host's own AIHub and pf change only through its Bundle upgrade"
echo
echo "== backups =="
if [ -s "$WORK/prune.plan" ]; then
  echo "   this deploy DELETES for good, after its own backup verified (BACKUP_KEEP=$KEEP_BACKUPS): server $SRV_ROOT: $(words "$PLAN_SRV_PRUNE") ; local $BACKUP_ROOT: $(words "$PLAN_LOCAL_PRUNE")"
  if [ -n "$PRUNE_UNCONFIRMED" ]; then
    echo "   a real deploy refuses before any change until you decide: delete them with $PRUNE_FLAG, or keep every backup with BACKUP_KEEP=all (or keep more with BACKUP_KEEP=<N>)"
  else
    echo "   --confirm-prune names every one of them"
  fi
else
  echo "   this deploy deletes no backup ($RETAIN_TEXT)"
fi
[ -z "$SNAP_LINE" ] || echo "   $SNAP_LINE"
echo
# machine-readable: the Mac app's drill shows these lines
if [ -n "$SQLTODO" ]; then
  plan_sql="$(words "$SQLTODO")(applied in the switch window)"
elif [ -n "$SQLVERS" ]; then
  if [ "$(printf '%s' "$SQLVERS" | grep -c .)" = 1 ]; then
    plan_sql="$(words "$SQLVERS")(candidate; its probe decides at upgrade time)"
  else
    plan_sql="$(words "$SQLVERS")(candidates; their probes decide at upgrade time)"
  fi
else
  plan_sql="none"
fi
if [ -n "$PKG" ]; then plan_backup="$SRV_BACKUP (this server only; no off-host copy)"; else plan_backup="$AIHUB_HOST:$SRV_BACKUP and $LOCAL_BACKUP"; fi
plan_prune="$(tr '\n' ',' <"$WORK/prune.plan" | sed 's/,$//')"
printf '@plan\tfrom\t%s\n@plan\tto\t%s\n@plan\tsql\t%s\n@plan\tbackup\t%s\n@plan\tprune\t%s\n' \
  "$OLDVER" "$TAG" "$plan_sql" "$plan_backup" "${plan_prune:-none}"

if [ -n "$DRY" ]; then
  if [ -n "$PKG" ]; then
    echo "dry-run: steps 0-1 ran read-only (the package was read, nothing loaded); steps 2-8 above were NOT executed. Nothing was changed."
  else
    echo "dry-run: steps 0-1 ran read-only (the image pull is local to this machine); steps 2-8 above were NOT executed. Nothing was changed."
  fi
  exit 0
fi
if [ -n "$PRUNE_UNCONFIRMED" ]; then
  die "REFUSED: this deploy would delete backup(s) that --confirm-prune does not name: $(words "$PRUNE_UNCONFIRMED")- read the list above, then run again with $PRUNE_FLAG to delete them, or with BACKUP_KEEP=all to keep every backup (nothing was changed)"
fi

# From here on the server is mutated.
step lock "server-side deploy lock"
take_lock
note "lock $DEPLOY_LOCK_FILE held on $AIHUB_HOST until this script exits"
# A deploy that finished between our preflight and the lock would make OLDVER (and the rollback target) stale.
probe_ctr; nowv="$GOT"
[ "$nowv" = "$OLDVER" ] || die "the running version changed to \"$nowv\" (was $OLDVER at preflight) - another deploy ran meanwhile; re-run (probe output: $PROBE_RAW)"

step 2 "save the old binary"
check_lock
dk cp "$AIHUB_CONTAINER:/aihub" "$BIN_SAVED" >"$WORK/cp.log" 2>&1 || die "docker cp of the old binary failed: $(cat "$WORK/cp.log")"
rssh "test -s '$BIN_SAVED' && chmod +x '$BIN_SAVED'" || die "saved binary $BIN_SAVED is missing or empty"
saved_v="$(rssh "'$BIN_SAVED' -version" 2>/dev/null | lastw || true)"
[ "$saved_v" = "$OLDVER" ] || die "saved binary reports version \"$saved_v\", expected $OLDVER"
note "old binary saved: $BIN_SAVED ($OLDVER)"
if rssh docker image inspect "$OLDIMG" >/dev/null 2>&1; then
  probe_img dk "$OLDIMG"
  [ "$GOT" = "$OLDVER" ] || die "image $OLDIMG already exists but it reports \"$GOT\", not $OLDVER - a rollback to it would be wrong; remove/retag it by hand (probe output: $PROBE_RAW)"
  exid="$(dk image inspect -f '{{.Id}}' "$OLDIMG" 2>/dev/null || true)"
  runid="$(dk inspect -f '{{.Image}}' "$AIHUB_CONTAINER" 2>/dev/null || true)"
  if [ -n "$exid" ] && [ -n "$runid" ] && [ "$exid" != "$runid" ]; then
    note "rollback image $OLDIMG already exists and reports $OLDVER; its image ID $exid differs from the running container's image ID $runid - the existing tag is kept"
  else
    note "rollback image $OLDIMG already exists and reports $OLDVER"
  fi
elif [ -n "$OLD_HAS_GHCR" ]; then
  ship_image "$OLDVER" "$OLD_LOCAL_ID" "$OLDIMG"
  probe_img dk "$OLDIMG"
  [ "$GOT" = "$OLDVER" ] || die "rollback image $OLDIMG reports \"$GOT\", expected $OLDVER; probe output: $PROBE_RAW"
else
  # Re-read and re-verified right before the tag: an image that does not verify is never tagged.
  rid="$(dk inspect -f '{{.Image}}' "$AIHUB_CONTAINER" 2>/dev/null || true)"
  reuse=""
  if [ -n "$rid" ]; then
    probe_img dk "$rid"
    [ "$GOT" = "$OLDVER" ] && reuse=1
  fi
  if [ -z "$reuse" ]; then
    if [ -n "$rid" ]; then
      why="the running container's image $rid does not verify as $OLDVER"
    else
      why="the running container's image ID is unreadable (docker inspect -f '{{.Image}}' $AIHUB_CONTAINER failed), so it cannot be verified as $OLDVER"
    fi
    die "$why (it verified at preflight), so there is no rollback image - re-deploy (nothing was tagged, the service is untouched; probe output: $PROBE_RAW)"
  fi
  dk tag "$rid" "$OLDIMG" || die "docker tag $rid $OLDIMG failed on the server"
  probe_img dk "$OLDIMG"
  [ "$GOT" = "$OLDVER" ] || die "rollback image $OLDIMG (reused from $rid) reports \"$GOT\", expected $OLDVER; probe output: $PROBE_RAW"
  note "rollback image $OLDIMG: reused the running container's image $rid (-version = $OLDVER); nothing was built"
fi

step 3 "online backup (service keeps running)"
# the backup API gives a consistent copy even under WAL writes
# shellcheck disable=SC2016
PYSNAP='
import os, sqlite3, sys
src, dst = sys.argv[1], sys.argv[2]
for suf in ("", "-wal", "-shm"):
    if os.path.exists(dst + suf):
        os.remove(dst + suf)
s = sqlite3.connect("file:" + src + "?mode=ro", uri=True, timeout=30)
d = sqlite3.connect(dst)
s.backup(d)
d.execute("pragma journal_mode=delete")
d.close()
s.close()
'
rsync_pass() {
  check_lock
  # not copied either: bootstrap-admin.key (one-time; the key lives in the DB as a hash) and .verified (a restored data dir must
  # not hand a fresh backup a marker it never earned)
  rssh rsync -a --exclude=/aihub.db --exclude=/aihub.db-wal --exclude=/aihub.db-shm --exclude=/service.lock \
    --exclude=/bootstrap-admin.key --exclude=/.verified "$AIHUB_DATA/" "$SRV_BACKUP/" >"$WORK/rs.log" 2>&1 \
    || die "rsync $AIHUB_DATA -> $SRV_BACKUP failed: $(tail -5 "$WORK/rs.log")"
}
snapshot() {
  check_lock
  printf '%s\n' "$PYSNAP" | rssh python3 - "$AIHUB_DATA/aihub.db" "$SRV_BACKUP/aihub.db" >"$WORK/snap.log" 2>&1 \
    || die "sqlite backup of aihub.db failed: $(tail -5 "$WORK/snap.log")"
  probe_to remote "$SRV_BACKUP/aihub.db" copy "$WORK/frozen.counts"
  counts_cmp "$WORK/base.counts" "$WORK/frozen.counts" ge >"$WORK/drift.txt" || { cat "$WORK/drift.txt" >&2; die "snapshot has FEWER rows than the step-1 baseline"; }
}
rssh "test ! -e '$SRV_BACKUP' && mkdir -p '$SRV_BACKUP'" || die "cannot create $SRV_BACKUP (exists?)"
rsync_pass; note "rsync pass 1 (bulk) done"
snapshot;   note "sqlite snapshot taken; snapshot integrity_check ok"
rsync_pass; note "rsync pass 2 (catch-up) done"
cat "$WORK/drift.txt"
note "snapshot row counts (frozen baseline from here):"
show_counts "$WORK/frozen.counts"

step 4 "consistency: memory content in the snapshot"
# A memory's document is memories.content. aihub fills a row without it from its memory file at start (a restored old backup),
# which is fine while the backup holds that file; an ACTIVE row with neither has no copy anywhere, so the deploy stops. Redacted
# rows are never served. A snapshot that predates the column keeps the documents in <data>/memory/<project>/[_redacted/]<id>/memory.md.
# shellcheck disable=SC2016
PYMEM='
import os, sqlite3, sys
db, root = sys.argv[1], sys.argv[2]
c = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=30)
bad = []
for mid, rel in c.execute("select id, authority_path from memories where content is null and status = \"active\""):
    head, _, tail = rel.rpartition("/")
    places = [rel, head + "/_redacted/" + tail] if rel else []
    if not any(os.path.isfile(os.path.join(root, p, "memory.md")) for p in places):
        bad.append(str(mid))
print(len(bad), " ".join(bad[:20]))
'
nocontent="$(sed -n 's/^memcontent //p' "$WORK/frozen.counts.raw")"
if [ "$nocontent" != "none" ]; then
  note "snapshot memories rows without content: $nocontent (aihub fills them from their memory files at start)"
  if [ "$nocontent" != 0 ]; then
    lost="$(printf '%s\n' "$PYMEM" | rssh python3 - "$SRV_BACKUP/aihub.db" "$SRV_BACKUP" 2>&1)" \
      || die "memory content check of the snapshot failed: $lost"
    [ "${lost%% *}" = 0 ] || die "${lost%% *} active memories rows have neither content nor a memory.md in the backup (${lost#* }) - aihub cannot fill or serve them; restore their memory.md under $AIHUB_DATA/memory from an older backup and restart aihub (nothing was changed)"
    note "every active row without content has its memory.md in the backup"
  fi
else
  tries=0
  while :; do
    rows="$(awk '$1 == "memories" {print $2}' "$WORK/frozen.counts")"
    files="$(rssh "find '$SRV_BACKUP/memory' -type f -name memory.md | wc -l" | tr -d ' ')"
    note "snapshot predates memories.content - memories rows: $rows ; memory.md files in the backup: $files"
    [ "$rows" = "$files" ] && break
    tries=$((tries + 1))
    [ "$tries" -le 2 ] || die "memories rows ($rows) != memory files ($files) after 2 retries - memory is being written during the backup or files are missing; re-run (nothing was changed)"
    note "mismatch: re-snapshot + catch-up (retry $tries)"
    snapshot; rsync_pass
  done
fi
note "consistent"

if [ -n "$PKG" ]; then
step 5 "server backup - no off-host copy (--on-server)"
check_lock
probe_to remote "$SRV_BACKUP/aihub.db" copy "$WORK/srvbak.counts"
counts_cmp "$WORK/frozen.counts" "$WORK/srvbak.counts" eq || die "row counts of the server backup differ from the baseline"
note "server backup $SRV_BACKUP: integrity_check ok, row counts equal the frozen baseline; no off-host copy (--on-server): it stays on this server"
else
step 5 "off-host copy"
check_lock
# the off-host copy holds the whole data dir: 0700, where rsync -a would give it the server dir's mode
( umask 077; mkdir -p "$BACKUP_ROOT" ) || die "cannot create $BACKUP_ROOT"
[ ! -e "$LOCAL_BACKUP" ] || die "$LOCAL_BACKUP already exists"
manifest_cmd() { printf "cd '%s' && find . -type f -exec sha256sum {} + | LC_ALL=C sort -k2" "$1"; }
rssh "$(manifest_cmd "$SRV_BACKUP")" >"$WORK/srvbak.manifest" || die "manifest of $SRV_BACKUP failed"
rsync -a -e "ssh -o BatchMode=yes" "$AIHUB_HOST:$SRV_BACKUP/" "$LOCAL_BACKUP/" >"$WORK/rsync.log" 2>&1 \
  || die "rsync to $LOCAL_BACKUP failed: $(tail -5 "$WORK/rsync.log")"
chmod 700 "$LOCAL_BACKUP" || die "cannot restrict $LOCAL_BACKUP to 0700"
(cd "$LOCAL_BACKUP" && find . -type f -exec sha256sum {} + | LC_ALL=C sort -k2) >"$WORK/local.manifest" || die "local manifest failed"
if ! cmp -s "$WORK/srvbak.manifest" "$WORK/local.manifest"; then
  diff "$WORK/srvbak.manifest" "$WORK/local.manifest" | head -20 >&2 || true
  die "local copy $LOCAL_BACKUP differs from the server backup"
fi
note "server and local manifests identical ($(wc -l <"$WORK/local.manifest" | tr -d ' ') files)"
probe_to local "$LOCAL_BACKUP/aihub.db" copy "$WORK/local.counts"
note "local aihub.db: integrity_check ok"
counts_cmp "$WORK/frozen.counts" "$WORK/local.counts" eq || die "row counts of the local copy differ from the baseline"
note "local row counts equal the frozen baseline"
fi
# A failed marker write or prune only warns: the backup is good, and an unmarked one is never pruned.
rssh "touch '$SRV_BACKUP/.verified'" || note "WARN: could not mark $SRV_BACKUP verified (retention will leave it alone)"
[ -n "$PKG" ] || touch "$LOCAL_BACKUP/.verified" || note "WARN: could not mark $LOCAL_BACKUP verified (retention will leave it alone)"
# a candidate that appeared since the plan is kept and named
SRV_LIST="$(srv_backups)" || SRV_LIST=""
SRV_ALL="$(printf '%s\n' "$SRV_LIST" | prune_candidates)"
SRV_PRUNE="$(printf '%s\n' "$SRV_ALL" | grep -xF -f "$WORK/prune.srv" || true)"
SRV_SKIP="$(printf '%s\n' "$SRV_ALL" | grep . | grep -vxF -f "$WORK/prune.srv" || true)"
[ -z "$SRV_SKIP" ] || note "retention: kept on the server, not in the plan --confirm-prune named: $(words "$SRV_SKIP")"
if [ -n "$SRV_PRUNE" ]; then
  # shellcheck disable=SC2016,SC2086 # remote script in single quotes; names match BACKUP_NAME_RE: no blanks or quotes
  if printf '%s\n' 'cd "$1" && shift && rm -rf -- "$@"' | rssh sh -s -- "'$SRV_ROOT'" $SRV_PRUNE; then
    note "retention: pruned on the server ($SRV_ROOT): $(words "$SRV_PRUNE")"
  else
    note "WARN: retention: could not prune on the server ($SRV_ROOT): $(words "$SRV_PRUNE")"
  fi
else
  note "retention: nothing to prune on the server ($RETAIN_TEXT)"
fi
LOCAL_LIST="$(local_backups)" || LOCAL_LIST=""
if [ -z "$PKG" ]; then
LOCAL_ALL="$(printf '%s\n' "$LOCAL_LIST" | prune_candidates)"
LOCAL_PRUNE="$(printf '%s\n' "$LOCAL_ALL" | grep -xF -f "$WORK/prune.local" || true)"
LOCAL_SKIP="$(printf '%s\n' "$LOCAL_ALL" | grep . | grep -vxF -f "$WORK/prune.local" || true)"
[ -z "$LOCAL_SKIP" ] || note "retention: kept locally, not in the plan --confirm-prune named: $(words "$LOCAL_SKIP")"
if [ -n "$LOCAL_PRUNE" ]; then
  # shellcheck disable=SC2086 # names match BACKUP_NAME_RE: no blanks or quotes
  if (cd "$BACKUP_ROOT" && rm -rf -- $LOCAL_PRUNE); then
    note "retention: pruned locally ($BACKUP_ROOT): $(words "$LOCAL_PRUNE")"
  else
    note "WARN: retention: could not prune locally ($BACKUP_ROOT): $(words "$LOCAL_PRUNE")"
  fi
else
  note "retention: nothing to prune locally ($RETAIN_TEXT)"
fi
fi
SRV_UNVER="$(printf '%s\n' "$SRV_LIST" | unverified_backups)"
LOCAL_UNVER="$(printf '%s\n' "$LOCAL_LIST" | unverified_backups)"
[ -z "$SRV_UNVER" ] || note "retention: unverified, kept; remove by hand: server ($SRV_ROOT): $(words "$SRV_UNVER")"
[ -z "$LOCAL_UNVER" ] || note "retention: unverified, kept; remove by hand: local ($BACKUP_ROOT): $(words "$LOCAL_UNVER")"

step 6 "load image, edit compose, run the switch window (stop -> upgrade SQL -> up)"
check_lock
if [ -n "$PKG" ]; then pkg_load "$NEWIMG"; else ship_image "$TAG" "$NEW_LOCAL_ID" "$NEWIMG"; fi
probe_img dk "$NEWIMG"
[ "$GOT" = "$TAG" ] || die "image $NEWIMG on the server does not report $TAG on /aihub -version (service untouched); probe output: $PROBE_RAW"
check_lock
rssh "cp -p '$COMPOSE_FILE' '$COMPOSE_BAK'" || die "cannot back up $COMPOSE_FILE"
note "compose backup: $COMPOSE_BAK"
compose_edit diff >"$WORK/compose.diff" || die "cannot compute the compose edit: $(cat "$WORK/compose.diff")"
sed 's/^/   | /' "$WORK/compose.diff"
compose_edit apply >"$WORK/compose.log" 2>&1 || { rssh "cp -p '$COMPOSE_BAK' '$COMPOSE_FILE'" || true; die "compose edit failed (backup restored): $(cat "$WORK/compose.log")"; }
[ -z "$AIHUB_DOMAIN" ] || https_apply
if ! rssh docker compose -f "$COMPOSE_FILE" -p "$COMPOSE_PROJECT" config -q >"$WORK/cfg.log" 2>&1; then
  rssh "cp -p '$COMPOSE_BAK' '$COMPOSE_FILE'" || echo "deploy: COULD NOT restore $COMPOSE_BAK -> $COMPOSE_FILE, do it by hand" >&2
  die "docker compose config -q rejected the edited file (backup restored, service untouched): $(head -5 "$WORK/cfg.log")"
fi
note "compose file edited and validated (docker compose config -q ok)"
[ -z "$AIHUB_DOMAIN" ] || https_ship
# The switch window, the only interruption of the service: the downtime clock starts at the stop.
START_AT="$(rssh "date -u +%Y-%m-%dT%H:%M:%SZ")"
check_lock restore   # the last look at the lock before the window (restores the compose file when it died)
SWAPPED=1   # from here on the service is interrupted: a failure means "rollback"
# Counted with the service stopped, right before and right after the upgrade SQL: the frozen baseline predates the window, and a
# live write must not look like migration work. Only the declared tables: the full check waits for step 7.
DELTA_TODO=""
for v in $SQLTODO; do
  if printf '%s\n' "$DELTA_VERS" | grep -qxF -- "$v"; then DELTA_TODO="$DELTA_TODO$v
"; fi
done
window_stop || die "stopping the old container failed: \"$stopped_at\" (docker compose stop $AIHUB_SERVICE)"
[ -z "$DELTA_TODO" ] || delta_counts_to "$AIHUB_DATA/aihub.db" "$WORK/delta.tables" "$WORK/pre_sql.counts"
apply_upgrade_sql
[ -z "$DELTA_TODO" ] || delta_counts_to "$AIHUB_DATA/aihub.db" "$WORK/delta.tables" "$WORK/post_sql.counts"
swap_up "$stopped_at" || die "swap did not complete: \"$down\" (docker compose up failed, or no HTTP answer within ${UP_WAIT_SECS}s of the window start)"
note "downtime: ${down}s (container stop [drain <= ${DRAIN_SECS}s] + upgrade SQL + compose up -d --no-deps $AIHUB_SERVICE, until HTTP answers)"
if awk -v d="$down" -v m="$MAX_DOWNTIME_SECS" 'BEGIN{exit !(d + 0 > m + 0)}'; then
  note "WARNING: downtime ${down}s exceeded ${MAX_DOWNTIME_SECS}s"
fi

step 7 "verify"
LAST_RUN=""; LAST_VER=""
img_now="$(dk inspect -f '{{.Config.Image}}' "$AIHUB_CONTAINER" 2>/dev/null || true)"
[ "$img_now" = "$NEWIMG" ] || die "container image is \"$img_now\", expected $NEWIMG"
note "container image: $img_now"
wait_version "$TAG" || die "after ${WAIT_SECS}s: container running=$LAST_RUN, version=\"$LAST_VER\" (wanted $TAG)"
note "container running, version $TAG"
dk logs --since "$START_AT" "$AIHUB_CONTAINER" >"$WORK/logs.txt" 2>&1 || true
if grep -Ei 'error' "$WORK/logs.txt" >"$WORK/logs.err"; then
  note "log lines mentioning error since $START_AT:"
  head -20 "$WORK/logs.err" | sed 's/^/     /'
else
  note "no error lines in the logs since $START_AT"
fi
# Go runtime signatures only: a bare "fatal"/"panic" substring would also match
# the git proxy forwarding git's own "fatal: ..." stderr (internal/aihub/git/proxy.go).
if grep -E '^(panic:|fatal error:|goroutine [0-9]+ \[)' "$WORK/logs.txt" >"$WORK/logs.bad"; then
  head -20 "$WORK/logs.bad" | sed 's/^/     /' >&2
  die "Go runtime panic / fatal error in the service log since the restart"
fi
probe_to remote "$AIHUB_DATA/aihub.db" ro "$WORK/after.counts"
note "integrity_check ok after the swap"
# A table the upgrade SQL drops on purpose is not a lost table. Statements are split on ';' once comments are stripped, so
# several on a line, one over several lines and quoted names are all recognized.
: >"$WORK/dropped.tables"
for v in $APPLIED_VERS; do
  awk '{ sub(/--.*$/, ""); s = s " " $0 }
       END {
         while ((i = index(s, "/*")) > 0) {
           j = index(substr(s, i + 2), "*/")
           if (j == 0) { s = substr(s, 1, i - 1); break }
           s = substr(s, 1, i - 1) " " substr(s, i + j + 3)
         }
         n = split(tolower(s), st, ";")
         for (k = 1; k <= n; k++) {
           t = st[k]; sub(/^[ \t\r]+/, "", t)
           if (t !~ /^drop[ \t\r]+table[ \t\r]/) continue
           sub(/^drop[ \t\r]+table[ \t\r]+/, "", t)
           sub(/^if[ \t\r]+exists[ \t\r]+/, "", t)
           gsub(/"/, "", t); gsub(/`/, "", t); gsub(/\[/, "", t); gsub(/\]/, "", t)
           sub(/^main\./, "", t)
           sub(/[^a-z0-9_].*$/, "", t)
           if (t != "") print t
         }
       }' "$WORK/sql-$v-upgrade.sql" >>"$WORK/dropped.tables"
done
# Only a dropped table that is really gone is left out: one the SQL drops and re-creates is still compared.
# (FILENAME, not NR == FNR: dropped.tables is empty on most deploys.)
: >"$WORK/gone.tables"
awk -v gone="$WORK/gone.tables" '
     FILENAME == ARGV[1] { d[$1] = 1; next }
     FILENAME == ARGV[2] { a[tolower($1)] = 1; next }
     { k = tolower($1) }
     (k in d) && !(k in a) { print $1, $2 >> gone; next }
     { print }' "$WORK/dropped.tables" "$WORK/after.counts" "$WORK/frozen.counts" >"$WORK/verify.counts"
while read -r t n; do
  note "table $t dropped by the upgrade SQL (was $n) - expected"
done <"$WORK/gone.tables"
# The declaration is a checklist, not an amnesty: a mismatch rolls back like data loss. A declared table's baseline is rebased to
# its post-SQL count, not dropped, so rows lost after the SQL (by the new binary's startup) are still caught.
deltas_files=""
for v in $APPLIED_VERS; do
  [ -s "$WORK/deltas-check-$v" ] && deltas_files="$deltas_files $WORK/deltas-check-$v"
done
if [ -n "$deltas_files" ]; then
  # shellcheck disable=SC2086  # one path per applied version; tags carry no whitespace
  awk '{ sum[$1] += $2 } END { for (t in sum) print t, sum[t] }' $deltas_files >"$WORK/declared.deltas"
  counts_deltas "$WORK/pre_sql.counts" "$WORK/post_sql.counts" "$WORK/declared.deltas" \
    || die "row count deltas after the upgrade SQL do not match the migration's expected_deltas"
  awk '
    FILENAME == ARGV[1] { d[$1] = 1; next }
    FILENAME == ARGV[2] { if ($1 in d) post[$1] = $2; next }
    { if ($1 in post) print $1, post[$1]; else print }
  ' "$WORK/declared.deltas" "$WORK/post_sql.counts" "$WORK/verify.counts" >"$WORK/verify.rebased.counts"
  mv "$WORK/verify.rebased.counts" "$WORK/verify.counts"
fi
counts_cmp "$WORK/verify.counts" "$WORK/after.counts" ge || die "row counts after the swap are BELOW the baseline"
note "row counts >= baseline"
note "HTTP answered during the restart poll (any status = serving)"
if [ -z "$PKG" ] && command -v pf >/dev/null 2>&1; then
  if pf queue --limit 1 >"$WORK/pf.out" 2>&1; then
    note "local 'pf queue --limit 1': ok ($(head -1 "$WORK/pf.out"))"
  else
    note "WARNING: local 'pf queue --limit 1' failed (maybe pf is not configured for this host): $(head -1 "$WORK/pf.out")"
  fi
fi

[ -z "$AIHUB_DOMAIN" ] || https_up

step 8 "rollback + summary"
sql_unstage
echo "rollback commands for this run (not executed):"
rollback_text
echo
echo "== summary =="
echo "  version:        $OLDVER -> $TAG   (downtime ${down}s)"
if [ -n "$APPLIED_VERS" ]; then
  # shellcheck disable=SC2086 # a version list, split on purpose
  echo "  upgrade SQL:    applied $(printf '%s ' $APPLIED_VERS)(deploy/sql/<tag>/upgrade.sql, one transaction each)"
else
  echo "  upgrade SQL:    none (no pending deploy/sql in ($OLDVER, $TAG] nor after $OLDVER in $TAG's tree)"
fi
echo "  old binary:     $AIHUB_HOST:$BIN_SAVED"
echo "  server backup:  $AIHUB_HOST:$SRV_BACKUP"
echo "  local backup:   ${LOCAL_BACKUP:-none (--on-server: the backup stays on this server)}"
[ -z "$AIHUB_DOMAIN" ] || echo "  https front:    $HTTPS_RESULT (AIHUB_PLAIN_PORT=$AIHUB_PLAIN_PORT)"
echo "  baseline counts (snapshot; files: memory/ $MEM_FILES, git/ $GIT_FILES at step 1):"
show_counts "$WORK/frozen.counts"
echo
echo "hosts: nothing to run - a host's own AIHub and pf change only through its Bundle upgrade"
FINISHED=1
echo "deployed=$TAG previous=$OLDVER"
