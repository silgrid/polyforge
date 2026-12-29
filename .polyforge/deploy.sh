#!/bin/sh
# Deploys one released version onto the shared AIHub's server. Hosts are out of scope: their AIHub and pf ship in the Bundle.
# long-ok: an operator works from this text: usage, exit codes, environment and the hard constraints in one place.
# What each step does: the plan --dry-run prints, and docs/reference/release.md.
#
# Usage:
#   ./deploy.sh <version> --on-server --package <dir> (--dry-run | --confirm <version> [--confirm-prune ...])
#     --confirm        must equal <version>; deliberately no prompt and no --yes.
#     --confirm-prune  every backup dir this run may delete; a plan that prunes one it does not name is refused.
#     --dry-run        steps 0-1 really run (read-only on the server), steps 2-8 are printed; no lock is taken.
#     --on-server      server mode: runs on the AIHub's own server from a deploy package of the distribution channel; no
#                      deploy configuration, ssh, GitHub or git; upgrades only.
#
# Exit codes (the last stdout line is machine-readable on 0, 10 and 11):
#   0   deployed.            deployed=<version> previous=<old>
#   1   refused, or failed BEFORE the swap: nothing on the running service changed
#   2   usage error
#   3   deploy lock held by another deploy: nothing changed
#   10  failed AFTER the swap and ROLLED BACK.   deployed=ROLLED_BACK previous=<old> attempted=<version>
#   11  the rollback failed too: production state is uncertain, act by hand.   deployed=UNKNOWN previous=<old> attempted=<version>
#
# Hard constraints:
#   - only the switch window (old container stops, upgrade SQL, new container starts) interrupts the service; nothing else
#     may be added to it;
#   - a failure from the window on rolls back by itself, the rollback SQL first: the old binary must never see the
#     post-upgrade schema. Restoring data stays manual, as it needs a stop;
#   - one lock, <compose dir>/.deploy.lock, is held from step 2 to the exit; it is checked before every long step;
#   - a running pre-release that is not in the package's released-versions is another fork's line: refused, handled by hand.
#
# Environment (defaults):
#   AIHUB_CONTAINER=aihub   WAIT_SECS=60   LOCK_WAIT_SECS=20   (backups kept: <compose dir>/.deploy.keep, a number or all; 3)
#   DRAIN_SECS=15 (stop_grace_period; must exceed aihub's own 10s drain)   MAX_DOWNTIME_SECS=20 (warns; > DRAIN_SECS)
#   UP_WAIT_SECS=120 (fails)
set -eu

USAGE="usage: ./deploy.sh <version> --on-server --package <dir> (--dry-run | --confirm <version> [--confirm-prune <backup>[,<backup>...]])"
TAG=""
DRY=""
CONFIRM=""
CONFIRM_SET=""
CONFIRM_PRUNE=""; CONFIRM_PRUNE_SET=""
ON_SERVER=""; PKG=""
BACKUP_NAME_RE='^aihub-backup-[A-Za-z0-9._+-]+-[0-9]{8}T[0-9]{6}Z$'
while [ $# -gt 0 ]; do
  a="$1"; shift
  case "$a" in
    --dry-run) DRY=1 ;;
    --on-server) ON_SERVER=1 ;;
    --package)
      if [ $# -lt 1 ]; then echo "deploy: $a needs a value (the unpacked deploy package)" >&2; echo "$USAGE" >&2; exit 2; fi
      PKG="$1"; shift ;;
    --package=*) PKG="${a#--package=}" ;;
    --confirm)
      if [ $# -lt 1 ]; then echo "deploy: --confirm needs a value (the version again)" >&2; echo "$USAGE" >&2; exit 2; fi
      CONFIRM="$1"; CONFIRM_SET=1; shift ;;
    --confirm=*) CONFIRM="${a#--confirm=}"; CONFIRM_SET=1 ;;
    --confirm-prune)
      if [ $# -lt 1 ]; then echo "deploy: $a needs a value" >&2; echo "$USAGE" >&2; exit 2; fi
      CONFIRM_PRUNE="$1"; CONFIRM_PRUNE_SET=1; shift ;;
    --confirm-prune=*) CONFIRM_PRUNE="${a#--confirm-prune=}"; CONFIRM_PRUNE_SET=1 ;;
    --yes|-y) echo "deploy: --yes is not allowed - confirm with --confirm <version>" >&2; exit 2 ;;
    -*) echo "deploy: unknown flag $a (use --confirm <version>, --dry-run, --confirm-prune <backups>, --on-server --package <dir>)" >&2; exit 2 ;;
    *)
      if [ -n "$TAG" ]; then echo "deploy: more than one version given" >&2; exit 2; fi
      TAG="$a" ;;
  esac
done
if [ -n "$ON_SERVER$PKG" ]; then
  [ -n "$PKG" ] || { echo "deploy: --on-server needs --package <dir> (the unpacked deploy package)" >&2; echo "$USAGE" >&2; exit 2; }
  [ -n "$ON_SERVER" ] || { echo "deploy: --package needs --on-server (a deploy package is deployed on the AIHub's server itself)" >&2; echo "$USAGE" >&2; exit 2; }
  [ -d "$PKG" ] || { echo "deploy: --package $PKG is not a directory" >&2; exit 2; }
  PKG="$(cd "$PKG" && pwd -P)"
  case "$PKG" in
    *[!A-Za-z0-9._/+@:,%=-]*) echo "deploy: --package must be a plain path (letters, digits, . _ / + - @ : , % =), got $PKG" >&2; exit 2 ;;
  esac
fi
if [ -z "$TAG" ] || [ -z "$PKG" ]; then
  echo "$USAGE" >&2
  exit 2
fi
if [ -n "$CONFIRM_PRUNE_SET" ]; then
  for _cp in $(printf '%s' "$CONFIRM_PRUNE" | tr ',' ' '); do
    printf '%s\n' "$_cp" | grep -Eq "$BACKUP_NAME_RE" \
      || { echo "deploy: --confirm-prune: \"$_cp\" is not a backup directory name (aihub-backup-<version>-<YYYYMMDDTHHMMSSZ>)" >&2; exit 2; }
  done
fi
case "$TAG" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "deploy: tag must look like v<major>.<minor>.<patch> (got \"$TAG\")" >&2; exit 2 ;;
esac
case "$TAG" in
  *[!A-Za-z0-9._-]*) echo "deploy: tag has unexpected characters (got \"$TAG\")" >&2; exit 2 ;;
esac
if [ -n "$CONFIRM_SET" ] && [ "$CONFIRM" != "$TAG" ]; then
  echo "deploy: REFUSED - --confirm \"$CONFIRM\" does not equal the version \"$TAG\". Nothing was touched." >&2
  echo "$USAGE" >&2
  exit 1
fi
if [ -z "$DRY" ] && [ -z "$CONFIRM_SET" ]; then
  echo "deploy: REFUSED - a real deploy needs --confirm $TAG (no prompt, no --yes). Nothing was touched." >&2
  echo "$USAGE" >&2
  exit 1
fi

server_facts() {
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
  KEEP_FILE="$(dirname "$COMPOSE_FILE")/.deploy.keep"
  BACKUP_KEEP=""
  [ ! -f "$KEEP_FILE" ] || BACKUP_KEEP="$(head -n 1 "$KEEP_FILE" | tr -d ' \r')"
}
server_facts
case "${BACKUP_KEEP:-3}" in
  all) ;;
  ''|*[!0-9]*|0*) echo "deploy: BACKUP_KEEP must be all or a whole number of 1 or more (got \"${BACKUP_KEEP:-}\"${KEEP_FILE:+ from $KEEP_FILE, the server mode .deploy.keep}). Nothing was touched." >&2; exit 2 ;;
esac
WAIT_SECS="${WAIT_SECS:-60}"
POLL_SECS="${POLL_SECS:-2}"
DRAIN_SECS="${DRAIN_SECS:-15}"
MAX_DOWNTIME_SECS="${MAX_DOWNTIME_SECS:-20}"
UP_WAIT_SECS="${UP_WAIT_SECS:-120}"
LOCK_WAIT_SECS="${LOCK_WAIT_SECS:-20}"
IMAGE_REPO="${IMAGE_REPO:-polyforge/aihub}"
SRV_ROOT="$(dirname "$AIHUB_DATA")"
KEY_TABLES="work_items memories projects users api_keys machines"
TS="$(date -u +%Y%m%dT%H%M%SZ)"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/pf-deploy.XXXXXX")"
SWAPPED=""
ROLLING=""
FINISHED=""
LOCK_PID=""
STEP="0"
OLDVER=""; OLDIMG=""; NEWIMG=""; COMPOSE_BAK=""; BIN_SAVED=""; SRV_BACKUP=""; LOCAL_BACKUP=""
RUNIMG_ID=""; REUSE_PLAN=""
GOT=""
PROBE_RAW=""
SQL_TREE=""
# The same regex as retiredVersionRe (internal/aihub/migrate.go) and sql_frozen (tools/release/lib/aihub-build.sh).
RETIRED_SQL_RE='^v2\.([4-9]|1[0-9]|20)\.(0|[1-9][0-9]*)$'
SQLVERS=""
SQLTODO=""
APPLIED_VERS=""
SQLSRV=""
DELTA_VERS=""

rssh() { sh -c "$*"; }
srv_put() { cp "$1" "$2"; }
ON=""; ONQ="sh -c"
check_lock() {
  if [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; then
    if [ -n "${1:-}" ]; then
      rssh "cp -p '$COMPOSE_BAK' '$COMPOSE_FILE'" || echo "deploy: COULD NOT restore $COMPOSE_BAK -> $COMPOSE_FILE, do it by hand" >&2
    fi
    die "deploy lock session died: refusing to continue without the lock"
  fi
}
dk() { rssh docker "$@"; }
step() { STEP="$1"; printf '\n== step %s: %s ==\n' "$1" "$2"; }
note() { printf '   %s\n' "$*"; }

# Closing the fifo ends the remote cat, and flock drops the lock; waiting for it lets a deploy started right after find
# it free.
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
on_exit() {
  rc=$?
  if [ -n "$SWAPPED" ] && [ -z "$FINISHED" ] && [ -z "$ROLLING" ]; then
    echo "deploy: unexpected exit (status $rc) after the switch window began - rolling back" >&2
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

take_lock() {
  mkfifo "$WORK/lock.in" || die "mkfifo failed"
  exec 7<>"$WORK/lock.in"
  : >"$WORK/lock.out"
  # fd 7 is closed for the lock child: only THIS script may keep the pipe open
  lock_cmd="flock -n '$DEPLOY_LOCK_FILE' sh -c 'echo LOCKED; exec cat'; rc=\$?; [ \$rc -eq 1 ] && echo LOCK-BUSY; exit \$rc"
  sh -c "$lock_cmd" <"$WORK/lock.in" >"$WORK/lock.out" 2>&1 7>&- &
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
  # the running container's image) and recreate it
  # (seconds of downtime):
  $ONQ "sed -i 's|image: $NEWIMG|image: $OLDIMG|' $COMPOSE_FILE"
  ${ON}docker compose -f $COMPOSE_FILE -p $COMPOSE_PROJECT up -d --no-deps $AIHUB_SERVICE
  ${ON}docker exec $AIHUB_CONTAINER /aihub -version   # must print $OLDVER
  # (the pre-deploy compose file is kept as $COMPOSE_BAK: it names the old version's image, so it
  #  can be used as it is)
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
        echo "  # rollback SQL of $v (if it did not run yet), newest first, ONE transaction against $AIHUB_DATA/aihub.db: $PKG/sql/$v/rollback.sql"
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

# The release order of packages/contract/src/release-order.mjs in awk: the server has no node. Needs LC_ALL=C.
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

sql_candidate_versions() {
  {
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

# Never call it inside $(...): its die must stop the deploy.
tree_dirs() {
  TREE_DIRS=""
  [ -d "$PKG/sql" ] || die "the package $PKG has no sql/ - refusing (nothing was changed)"
  _lst=$(cd "$PKG/sql" && ls) || die "cannot list the package's sql/ - refusing (nothing was changed)"
  TREE_DIRS=$(for _d in $_lst; do [ ! -f "$PKG/sql/$_d/upgrade.sql" ] || printf '%s\n' "$_d"; done | sed -n '/^v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*$/p')
}

sql_fetch() {
  sv="$1"; sf="$2"; dst="$3"
  if [ -s "$PKG/sql/$sv/$sf" ]; then cp "$PKG/sql/$sv/$sf" "$dst"; return 0; fi
  rm -f "$dst"
  return 1
}

sql_version_gate() {
  ver="$(printf 'import sqlite3\nprint(sqlite3.sqlite_version)\n' | rssh python3 - 2>/dev/null || true)"
  n="$(printf '%s\n' "$ver" | awk '{split($1, a, "."); print a[1] * 1000000 + a[2] * 1000 + a[3] + 0}')"
  [ "$n" -ge 3035000 ] || die "the python3 on $AIHUB_HOST links SQLite \"$ver\" - 3.35 or newer is required (DROP COLUMN) for the upgrade SQL; refusing BEFORE the window (nothing was changed)"
  note "server python3 sqlite3: $ver (>= 3.35: DROP COLUMN supported)"
}

# One script = ONE transaction. python3's sqlite3: the server need not have the sqlite3 CLI.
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

run_sql() {
  printf '%s\n' "$PYRUNSQL" | rssh python3 - "$AIHUB_DATA/aihub.db" "$1"
}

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

# Before the old image is recreated: the old binary must never see the post-upgrade schema.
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

# A stopped db with a leftover -wal cannot be opened read-only in place, so a copy is.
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
finally:
    if tmp:
        shutil.rmtree(tmp, ignore_errors=True)
'
dbprobe_remote() { printf '%s\n' "$PYCHK" | rssh python3 - "$1" "$2"; }

# The names arrive as argv: the server cannot read $WORK.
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
delta_counts_to() {
  # shellcheck disable=SC2046  # validated names, one per line, no blanks
  printf '%s\n' "$PYDELTA" | rssh python3 - "$1" $(cat "$2") >"$3.raw" 2>"$3.err" \
    || die "read-only count of the declared tables on $1 failed: $(cat "$3.err")"
  sed -n 's/^count //p' "$3.raw" >"$3"
}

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

lastw() { awk 'NF{v=$NF} END{print v}'; }

tagshape() { case "$1" in v[0-9]*.[0-9]*.[0-9]*) return 0 ;; esac; return 1; }

probe_read() {
  pro="$("$@" 2>/dev/null || true)"
  PROBE_RAW="${PROBE_RAW:+$PROBE_RAW; }$* -> \"$(printf '%s' "$pro" | tr '\n' ' ')\""
  prw="$(printf '%s\n' "$pro" | lastw)"
  tagshape "$prw" || return 1
  GOT="$prw"
}

probe_ctr() {
  GOT=""; PROBE_RAW=""
  probe_read dk exec "$AIHUB_CONTAINER" /aihub -version || true
}

probe_img() {
  GOT=""; PROBE_RAW=""
  probe_read "$1" run --rm --entrypoint /aihub "$2" -version || true
}

wait_version() {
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

# Docker names a loaded image by its config digest (classic store) or its manifest digest (the containerd store of a new
# Docker 29): both are checked.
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
  zstd -dc "$PKG_ARCHIVE" 2>"$WORK/pkg-zstd.err" | tar -xf - -C "$WORK/pkg" index.json manifest.json "blobs/sha256/${PKG_DIGEST#sha256:}" 2>"$WORK/pkg-tar.err" || true
  [ -s "$WORK/pkg/index.json" ] && [ -s "$WORK/pkg/manifest.json" ] \
    || die "cannot read index.json and manifest.json from the archive $parc: $(tail -1 "$WORK/pkg-zstd.err" "$WORK/pkg-tar.err" | tr '\n' ' ') - refusing (nothing was changed)"
  PKG_TAGS="$(python3 -I -c "$PYPKG" "$WORK/pkg/index.json" "$WORK/pkg/manifest.json" "$PKG_ID" "$PKG_DIGEST" "$WORK/pkg/blobs/sha256/${PKG_DIGEST#sha256:}" 2>&1)" \
    || die "the archive $parc: $PKG_TAGS - refusing (nothing was changed)"
  pkg_sql_check
  [ -s "$PKG/released-versions" ] || die "the package has no released-versions (the versions a server may run, written by the release kit) - refusing (nothing was changed)"
  note "package: $TAG $parch, image $PKG_ID, manifest $PKG_DIGEST (the archive $parc names that one manifest and its config is that ID; it is loaded, and its /aihub -version checked, in step 6)"
}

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

# Only by an identity pkg_check bound to the archive, never by a name the archive carries.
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

# Drops build: so that a recreate never builds an older binary back in.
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

step 0 "preflight"
note "target: $TAG on $AIHUB_HOST (container $AIHUB_CONTAINER, data $AIHUB_DATA)"
note "server mode: deploying the package $PKG on this server (compose $COMPOSE_FILE, project $COMPOSE_PROJECT, service $AIHUB_SERVICE, port $AIHUB_PORT)"
for c in docker python3 zstd tar sha256sum; do command -v "$c" >/dev/null 2>&1 || die "tool $c not found on this server"; done
pkg_check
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
[ -n "$OLDVER" ] || die "could not read the running version: docker exec $AIHUB_CONTAINER /aihub -version printed no release tag; probe output: $PROBE_RAW"
note "container: running, version $OLDVER (/aihub -version) -> $TAG"
case "$OLDVER" in
  v[0-9]*.[0-9]*.[0-9]*-*|v[0-9]*.[0-9]*.[0-9]*.dev.*)
    grep -qxF -- "$OLDVER" "$PKG/released-versions" || die "REFUSED: this server runs $OLDVER, a pre-release the release never tagged (not in the package's released-versions: another fork's line, or a build never released) - its schema and rollback are unknown here; handle it by hand (nothing was changed)" ;;
esac
cmp="$(vcmp "$TAG" "$OLDVER")"
if [ "$TAG" = "$OLDVER" ] || [ "$cmp" = "0" ]; then
  die "$OLDVER is already running (--on-server only upgrades)"
elif [ "$cmp" = "-1" ]; then
  die "$TAG is OLDER than the running $OLDVER (--on-server only upgrades)"
fi

# The candidates are every deploy/sql dir of the target's tree after the running version, not a range of tags: an rc
# sorts below its core release, and a dir's own tag may never have been fetched.
tree_dirs; TAG_DIRS=$TREE_DIRS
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

sql_plan

rollback_image_check() {
  RUNIMG_ID="$(dk inspect -f '{{.Image}}' "$AIHUB_CONTAINER" 2>/dev/null || true)"
  if [ -n "$RUNIMG_ID" ]; then
    probe_img dk "$RUNIMG_ID"
    if [ "$GOT" = "$OLDVER" ]; then
      REUSE_PLAN="reuse: docker tag the running container's image $RUNIMG_ID as $OLDIMG (verified /aihub -version == $OLDVER)"
      note "rollback image: the running container's image $RUNIMG_ID reports $OLDVER - it will be reused; no local tag of $OLDVER is needed"
    fi
  fi
  [ -n "$REUSE_PLAN" ] || die "no rollback image for $OLDVER: the running container's image ${RUNIMG_ID:-(unreadable ID)} does not verify as $OLDVER - handle this target by hand (nothing on the server was touched; probe output: $PROBE_RAW)"
}
rollback_image_check

rssh "test -f '$COMPOSE_FILE'" || die "compose file $COMPOSE_FILE not found on $AIHUB_HOST"
rssh docker compose -f "$COMPOSE_FILE" -p "$COMPOSE_PROJECT" config -q >"$WORK/cfg0.log" 2>&1 || die "docker compose config -q fails on the CURRENT $COMPOSE_FILE: $(head -3 "$WORK/cfg0.log")"
note "compose: $COMPOSE_FILE (project $COMPOSE_PROJECT, service $AIHUB_SERVICE) validates"
note "images: $(rssh "docker images '$IMAGE_REPO' --format '{{.Repository}}:{{.Tag}}'" | tr '\n' ' ')"
DATA_KB="$(rssh "du -sk '$AIHUB_DATA'" | awk '{print $1}')"
FREE_KB="$(rssh "df -Pk '$SRV_ROOT'" | awk 'NR==2{print $4}')"
case "$DATA_KB$FREE_KB" in ''|*[!0-9]*) die "could not read server disk sizes (du='$DATA_KB' df='$FREE_KB')" ;; esac
note "server: data $((DATA_KB / 1024)) MiB, free on $SRV_ROOT $((FREE_KB / 1024)) MiB (need >= 2x data = $((DATA_KB * 2 / 1024)) MiB)"
[ "$FREE_KB" -ge $((DATA_KB * 2)) ] || die "not enough free space on $SRV_ROOT of the server for a full data copy (+ margin)"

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
BACKUP_NAME="aihub-backup-$OLDVER-$TS"

# Only a backup with its .verified marker, written after step 5's checks, counts; one without it is never pruned.
KEEP_BACKUPS="${BACKUP_KEEP:-3}"
# shellcheck disable=SC2016
LIST_BACKUPS='cd "$1" 2>/dev/null || exit 0
for d in aihub-backup-*; do
  [ -d "$d" ] && [ ! -L "$d" ] || continue
  if [ -f "$d/.verified" ]; then printf "v %s\n" "$d"; else printf "u %s\n" "$d"; fi
done
exit 0'
srv_backups() { printf '%s\n' "$LIST_BACKUPS" | rssh sh -s -- "'$SRV_ROOT'"; }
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
PLAN_SRV_PRUNE="$(printf '%s\n' "$PLAN_SRV_LIST" | prune_candidates)"
PLAN_SRV_UNVER="$(printf '%s\n' "$PLAN_SRV_LIST" | unverified_backups)"
printf '%s\n' "$PLAN_SRV_PRUNE" | grep . >"$WORK/prune.srv" || true
LC_ALL=C sort -u "$WORK/prune.srv" >"$WORK/prune.plan"
printf '%s' "$CONFIRM_PRUNE" | tr ',' '\n' | grep . >"$WORK/prune.confirmed" || true
PRUNE_UNCONFIRMED="$(grep -vxF -f "$WORK/prune.confirmed" "$WORK/prune.plan" || true)"
PRUNE_FLAG="--confirm-prune $(tr '\n' ',' <"$WORK/prune.plan" | sed 's/,$//')"
snap_keep="$(rssh "grep -o -E -- '--backup-keep[=\" ,]+[0-9]+' '$COMPOSE_FILE'" 2>/dev/null | head -n 1 | sed 's/.*[^0-9]//' || true)"
snap_src="the aihub service's --backup-keep in $COMPOSE_FILE"
[ -n "$snap_keep" ] || { snap_keep=3; snap_src="the AIHub default"; }
snap_gone="$(rssh "find '$AIHUB_DATA/backups' -maxdepth 1 -type f -name 'aihub-*.db' -printf '%f\n' 2>/dev/null" 2>/dev/null \
  | grep -E '^aihub-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}_[0-9]{2}_[0-9]{2}(\.[0-9]+)?Z\.db$' \
  | awk '{ t = substr($0, 7, 19); f = substr($0, 26); sub(/Z\.db$/, "", f); sub(/^\./, "", f); if (f == "") f = 0; print t, "0." f, $0 }' \
  | LC_ALL=C sort -k1,1r -k2,2gr | awk -v k="$snap_keep" 'NR >= k { print $3 }' || true)"
SNAP_LINE="AIHub snapshots under $AIHUB_DATA/backups that $TAG removes at its next database backup (keeps the newest $snap_keep, $snap_src; this deploy runs none): $(words "$snap_gone")"
OLDIMG="$IMAGE_REPO:$OLDVER"
NEWIMG="$IMAGE_REPO:$TAG"
COMPOSE_BAK="$COMPOSE_FILE.bak-$TS"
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
                     rollback image $OLDIMG (if absent on the server): $REUSE_PLAN; verify /aihub -version == $OLDVER
3. online backup     (service keeps running; NO docker stop anywhere)
                     rsync -a $AIHUB_DATA/ -> $SRV_BACKUP/   (pass 1, excluding aihub.db, -wal, -shm, service.lock, bootstrap-admin.key, slack.json, jira.json, .verified)
                     python3 sqlite3 backup API: $AIHUB_DATA/aihub.db (ro) -> $SRV_BACKUP/aihub.db ; integrity_check + counts >= baseline
                     rsync -a again (catch-up, files at least as new as the DB)
4. consistency       every active memories row in the snapshot carries its content (otherwise stop, nothing changed)
5. server backup     no off-host copy (--on-server): the backup stays on this server; integrity_check ok + row counts == frozen baseline on $SRV_BACKUP/aihub.db
   retention         then mark this backup .verified and $RETAIN_TEXT on this server; would prune: $(words "$PLAN_SRV_PRUNE")
                     unverified, kept (remove by hand): $(words "$PLAN_SRV_UNVER")
6. load + swap       (already checked in step 0: the archive names one image, its config is $PKG_ID)
                     zstd -dc $PKG_ARCHIVE | docker load  (service keeps running); image $PKG_ID (or manifest $PKG_DIGEST: a containerd image store) present
                     docker tag it -> $NEWIMG (the archive's own names are dropped) ; verify /aihub -version == $TAG, git, curl in it
                     back up $COMPOSE_FILE -> $COMPOSE_BAK ; edit ONLY service $AIHUB_SERVICE (planned diff below) ; docker compose config -q (failure -> backup restored, stop)
   switch window     docker compose stop $AIHUB_SERVICE (graceful drain <= ${DRAIN_SECS}s) -> when an applied version declares expected_deltas, a read-only count of just those tables -> upgrade SQL${SQL_LINE} -> count the declared tables again -> docker compose -f $COMPOSE_FILE -p $COMPOSE_PROJECT up -d --no-deps $AIHUB_SERVICE ; poll http://127.0.0.1:$AIHUB_PORT/ every 0.2s ; downtime = stop until HTTP answers (warn > ${MAX_DOWNTIME_SECS}s, fail if not up in ${UP_WAIT_SECS}s)
   (a failure from the window on AUTO-ROLLS BACK: the rollback SQL of every version applied this run runs FIRST (descending, one transaction each), then the swap back to $OLDIMG; exits 10; rollback failure exits 11)
   lock               flock -n $DEPLOY_LOCK_FILE on $AIHUB_HOST held from step 2 to exit (not taken in dry-run)
7. verify            container image == $NEWIMG ; wait <= ${WAIT_SECS}s for 'docker exec $AIHUB_CONTAINER /aihub -version' == $TAG ; docker logs --since <start>: print error lines, FAIL on Go runtime panic/fatal error
                     integrity + row counts >= frozen baseline (read-only; a declared table is rebased to its post-SQL count, so it is still checked across the swap)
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
echo
echo "   hosts: nothing to run - a host's own AIHub and pf change only through its Bundle upgrade"
echo
echo "== backups =="
if [ -s "$WORK/prune.plan" ]; then
  echo "   this deploy DELETES for good, after its own backup verified (BACKUP_KEEP=$KEEP_BACKUPS): server $SRV_ROOT: $(words "$PLAN_SRV_PRUNE")"
  if [ -n "$PRUNE_UNCONFIRMED" ]; then
    echo "   a real deploy refuses before any change until you decide: delete them with $PRUNE_FLAG, or write all (or a larger number) to $KEEP_FILE to keep them"
  else
    echo "   --confirm-prune names every one of them"
  fi
else
  echo "   this deploy deletes no backup ($RETAIN_TEXT)"
fi
echo "   $SNAP_LINE"
echo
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
plan_backup="$SRV_BACKUP (this server only; no off-host copy)"
plan_prune="$(tr '\n' ',' <"$WORK/prune.plan" | sed 's/,$//')"
printf '@plan\tfrom\t%s\n@plan\tto\t%s\n@plan\tsql\t%s\n@plan\tbackup\t%s\n@plan\tprune\t%s\n' \
  "$OLDVER" "$TAG" "$plan_sql" "$plan_backup" "${plan_prune:-none}"

if [ -n "$DRY" ]; then
  echo "dry-run: steps 0-1 ran read-only (the package was read, nothing loaded); steps 2-8 above were NOT executed. Nothing was changed."
  exit 0
fi
if [ -n "$PRUNE_UNCONFIRMED" ]; then
  die "REFUSED: this deploy would delete backup(s) that --confirm-prune does not name: $(words "$PRUNE_UNCONFIRMED")- read the list above, then run again with $PRUNE_FLAG to delete them, or write all to $KEEP_FILE to keep every backup (nothing was changed)"
fi

step lock "server-side deploy lock"
take_lock
note "lock $DEPLOY_LOCK_FILE held on $AIHUB_HOST until this script exits"
# A deploy that finished between the preflight and the lock would make OLDVER and the rollback target stale.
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
else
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
  # not copied: bootstrap-admin.key (one-time), slack.json and jira.json (the Slack and Jira logins) and
  # .verified (a restored data dir must not hand a fresh backup a marker it never earned)
  rssh rsync -a --exclude=/aihub.db --exclude=/aihub.db-wal --exclude=/aihub.db-shm --exclude=/service.lock \
    --exclude=/bootstrap-admin.key --exclude=/slack.json --exclude=/jira.json --exclude=/.verified "$AIHUB_DATA/" "$SRV_BACKUP/" >"$WORK/rs.log" 2>&1 \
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
# shellcheck disable=SC2016
PYMEM='
import sqlite3, sys
c = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True, timeout=30)
bare = [str(r[0]) for r in c.execute("select id from memories where content is null and status = \"active\"")]
print(len(bare), " ".join(bare[:20]))
'
bare="$(printf '%s\n' "$PYMEM" | rssh python3 - "$SRV_BACKUP/aihub.db" 2>"$WORK/mem.err")" \
  || die "memory content check of the snapshot failed: $(cat "$WORK/mem.err")"
[ "${bare%% *}" = 0 ] || die "${bare%% *} active memories rows have no content (${bare#* }) - the AIHub would never serve them (nothing was changed)"
note "consistent"

step 5 "server backup - no off-host copy (--on-server)"
check_lock
probe_to remote "$SRV_BACKUP/aihub.db" copy "$WORK/srvbak.counts"
counts_cmp "$WORK/frozen.counts" "$WORK/srvbak.counts" eq || die "row counts of the server backup differ from the baseline"
note "server backup $SRV_BACKUP: integrity_check ok, row counts equal the frozen baseline; no off-host copy (--on-server): it stays on this server"
rssh "touch '$SRV_BACKUP/.verified'" || note "WARN: could not mark $SRV_BACKUP verified (retention will leave it alone)"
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
SRV_UNVER="$(printf '%s\n' "$SRV_LIST" | unverified_backups)"
[ -z "$SRV_UNVER" ] || note "retention: unverified, kept; remove by hand: server ($SRV_ROOT): $(words "$SRV_UNVER")"

step 6 "load image, edit compose, run the switch window (stop -> upgrade SQL -> up)"
check_lock
pkg_load "$NEWIMG"
probe_img dk "$NEWIMG"
[ "$GOT" = "$TAG" ] || die "image $NEWIMG on the server does not report $TAG on /aihub -version (service untouched); probe output: $PROBE_RAW"
check_lock
rssh "cp -p '$COMPOSE_FILE' '$COMPOSE_BAK'" || die "cannot back up $COMPOSE_FILE"
note "compose backup: $COMPOSE_BAK"
compose_edit diff >"$WORK/compose.diff" || die "cannot compute the compose edit: $(cat "$WORK/compose.diff")"
sed 's/^/   | /' "$WORK/compose.diff"
compose_edit apply >"$WORK/compose.log" 2>&1 || { rssh "cp -p '$COMPOSE_BAK' '$COMPOSE_FILE'" || true; die "compose edit failed (backup restored): $(cat "$WORK/compose.log")"; }
if ! rssh docker compose -f "$COMPOSE_FILE" -p "$COMPOSE_PROJECT" config -q >"$WORK/cfg.log" 2>&1; then
  rssh "cp -p '$COMPOSE_BAK' '$COMPOSE_FILE'" || echo "deploy: COULD NOT restore $COMPOSE_BAK -> $COMPOSE_FILE, do it by hand" >&2
  die "docker compose config -q rejected the edited file (backup restored, service untouched): $(head -5 "$WORK/cfg.log")"
fi
note "compose file edited and validated (docker compose config -q ok)"
START_AT="$(rssh "date -u +%Y-%m-%dT%H:%M:%SZ")"
check_lock restore
SWAPPED=1
# Right before and after the upgrade SQL, with the service stopped: a live write must not look like migration work.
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
# Go runtime signatures only: the git proxy forwards git's own "fatal: ..." stderr.
if grep -E '^(panic:|fatal error:|goroutine [0-9]+ \[)' "$WORK/logs.txt" >"$WORK/logs.bad"; then
  head -20 "$WORK/logs.bad" | sed 's/^/     /' >&2
  die "Go runtime panic / fatal error in the service log since the restart"
fi
probe_to remote "$AIHUB_DATA/aihub.db" ro "$WORK/after.counts"
note "integrity_check ok after the swap"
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
# FILENAME, not NR == FNR: dropped.tables is empty on most deploys.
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
# A declared table's baseline is rebased, not dropped, so rows lost after the SQL are still caught.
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
echo "  baseline counts (snapshot; files: memory/ $MEM_FILES, git/ $GIT_FILES at step 1):"
show_counts "$WORK/frozen.counts"
echo
echo "hosts: nothing to run - a host's own AIHub and pf change only through its Bundle upgrade"
FINISHED=1
echo "deployed=$TAG previous=$OLDVER"
