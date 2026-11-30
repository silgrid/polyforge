#!/usr/bin/env bash
# Offline installer contract tests. All Docker commands go to a recording mock
# whose containers, networks and volumes live in a fixture directory.
# WORKSTATION_TEST_REAL_COMPOSE=1 also renders each configuration with the
# local Docker Compose CLI (no Docker engine resources are created).
set -euo pipefail
umask 077
export LC_ALL=C
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
installer=$here/install-workstation.sh
work=$(mktemp -d -- "${TMPDIR:-/tmp}/pf-install-test.XXXXXXXX")
work=$(cd -- "$work" && pwd -P)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/bin" "$work/world" "$work/world/containers" "$work/world/networks" "$work/world/volumes"
export MOCK_WORLD=$work/world MOCK_STATE=$work/mock-state MOCK_TRACE=$work/trace MOCK_REAL_COMPOSE=''
if [[ ${WORKSTATION_TEST_REAL_COMPOSE:-0} == 1 ]]; then
  MOCK_REAL_COMPOSE=$(command -v docker)
fi
export MOCK_ID=sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
# An exact byte value with Compose interpolation and shell metacharacters.
# shellcheck disable=SC2016 # Literal interpolation syntax is part of the fixture.
export MOCK_KEY='fixture:${UNSET_VAR}$ !`"'"'"' key'
export PATH="$work/bin:$PATH"
# Settings that must not leak into the install: contexts, Compose files and
# profiles, and the variables the installer hands to Compose.
export DOCKER_CONTEXT=wrong COMPOSE_PROFILES=https COMPOSE_FILE=wrong PF_STATION_PASSWORD=wrong
export PF_STATION_ORIGIN=https://wrong.example WORKSTATION_IMAGE=wrong WORKSTATION_HTTPS_HOST=wrong.example

cat > "$work/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == --host && $2 == unix:///var/run/docker.sock && -z ${DOCKER_CONTEXT+x} ]] || exit 99
shift 2
printf '%s\n' "$*" >> "$MOCK_TRACE"
if [[ $* == *"$MOCK_KEY"* || -n ${COMPOSE_FILE+x} || -n ${COMPOSE_PROFILES+x} ]]; then exit 99; fi
fail() { if [[ ${MOCK_FAIL:-} == "$1" ]]; then printf 'mock Docker diagnostic: %s\n' "$MOCK_KEY" >&2; exit 23; fi; }
field() { sed -n "s/^$1=//p" "$2"; }
# Objects of one kind whose `project=` line matches a label filter.
labelled() {
  local kind=$1 project=${2#label=com.docker.compose.project=} item
  for item in "$MOCK_WORLD/$kind"/*; do
    [[ -e $item && $(field project "$item") == "$project" ]] && printf '%s\n' "${item##*/}"
  done
  return 0
}
case $1 in
  info) printf 'linux/x86_64\n' ;;
  image)
    [[ -z ${PF_STATION_PASSWORD+x} ]]
    case $2 in
      pull) fail pull; touch "$MOCK_STATE.pulled" ;;
      inspect)
        [[ ${MOCK_MISSING:-} != yes || -f $MOCK_STATE.pulled ]] || exit 1
        printf '%s %s\n' "$MOCK_ID" "${MOCK_PLATFORM:-linux/amd64}"
        ;;
      *) exit 99 ;;
    esac
    ;;
  ps)
    fail ps
    if [[ $2 == -aq && $3 == --filter && $4 == volume=* ]]; then
      # Like Docker: a bind source or any mount destination matches.
      for item in "$MOCK_WORLD/containers"/*; do
        [[ -e $item ]] || continue
        if grep -Fxq -e "bind=${4#volume=}" -e "dest=${4#volume=}" "$item"; then printf '%s\n' "${item##*/}"; fi
      done
    elif [[ $2 == -aq && $3 == --filter ]]; then
      labelled containers "$4"
    else
      exit 99
    fi
    ;;
  container)
    [[ $2 == inspect && $3 == --format && $4 == *'{{.Source}}'* ]]
    # Docker prints the label, then a newline and the source of each bind.
    printf '%s' "$(field project "$MOCK_WORLD/containers/$5")"
    while IFS= read -r source; do printf '\n%s' "$source"; done < <(sed -n 's/^bind=//p' "$MOCK_WORLD/containers/$5")
    printf '\n'
    ;;
  stop) [[ $2 == --time && $3 == 90 ]]; fail stop ;;
  rm) shift; fail rm; for id; do rm -- "$MOCK_WORLD/containers/$id"; done ;;
  network)
    case $2 in
      ls) [[ $3 == -q && $4 == --filter ]]; labelled networks "$5" ;;
      rm) shift 2; for name; do rm -- "$MOCK_WORLD/networks/$name"; done ;;
      *) exit 99 ;;
    esac
    ;;
  volume)
    case $2 in
      ls) [[ $3 == -q && $4 == --filter ]]; labelled volumes "$5" ;;
      inspect) [[ $3 == --format ]]; field role "$MOCK_WORLD/volumes/$5" ;;
      rm) fail volume-rm; rm -- "$MOCK_WORLD/volumes/$3" ;;
      *) exit 99 ;;
    esac
    ;;
  run)
    # Only the read-only emptiness probe of an old volume is allowed.
    [[ -z ${PF_STATION_PASSWORD+x} && $2 == --rm && $3 == --pull=never && $4 == --network && $5 == none &&
       $6 == --user && $7 == 0:0 && $8 == --entrypoint && $9 == find && ${10} == --mount && ${12} == "$MOCK_ID" ]]
    [[ ${11} =~ ^type=volume,src=([^,]+),dst=/old,readonly,volume-nocopy$ ]]
    if [[ $(field empty "$MOCK_WORLD/volumes/${BASH_REMATCH[1]}") == no ]]; then printf '/old/projects\n'; fi
    ;;
  compose)
    [[ $2 != version ]] || exit 0
    project='' dir='' https=0
    shift
    compose_args=("$@")
    global_count=0
    while (($#)); do
      case $1 in
        --project-name) project=$2; shift 2 ;;
        --project-directory) dir=$2; shift 2 ;;
        --env-file) [[ $2 == /dev/null ]]; shift 2 ;;
        -f) [[ -f $2 ]]; shift 2 ;;
        --profile) [[ $2 == https ]]; https=1; shift 2 ;;
        *) break ;;
      esac
      ((global_count += 2))
    done
    [[ $project == pf-station-* && -d $dir && $WORKSTATION_IMAGE == "$MOCK_ID" && $PF_STATION_ORIGIN != *wrong* &&
       $WORKSTATION_HTTPS_HOST != *wrong* ]]
    case $1 in
      config)
        [[ $* == 'config --quiet' && $PF_STATION_PASSWORD == config-check-only ]]
        fail config
        printf '%s %s\n' "$PF_STATION_ORIGIN" "$WORKSTATION_HTTPS_HOST" > "$MOCK_STATE.env"
        if [[ -n $MOCK_REAL_COMPOSE ]]; then
          "$MOCK_REAL_COMPOSE" --host unix:///var/run/docker.sock compose \
            "${compose_args[@]:0:global_count}" config --format json > "$MOCK_STATE.compose.json"
        fi
        ;;
      pull) [[ $* == 'pull --policy missing caddy' && $PF_STATION_PASSWORD == config-check-only && $https == 1 ]]; fail pull ;;
      rm) [[ $* == 'rm --stop --force caddy' && $https == 1 && $PF_STATION_PASSWORD == config-check-only ]]; fail rm ;;
      up)
        [[ $PF_STATION_PASSWORD == "$MOCK_KEY" ]]
        if ((https)); then
          [[ $* == 'up -d --no-build --pull never --wait --wait-timeout 180 station caddy' ]]
        else
          [[ $* == 'up -d --no-build --pull never --wait --wait-timeout 180 station' ]]
        fi
        fail up
        printf '%s\n' "$dir" > "$MOCK_STATE.$project"
        ;;
      *) exit 99 ;;
    esac
    ;;
  *) exit 99 ;;
esac
MOCK
chmod 700 "$work/bin/docker"

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
assert_line() { grep -Fq -- "$1" "$2" || fail "missing assertion: $1 in ${2##*/}"; }
refute_line() { if grep -Fq -- "$1" "$2"; then fail "unexpected: $1 in ${2##*/}"; fi; }
assert_no_secret() {
  if grep -Fq -- "$MOCK_KEY" "$work/output" "$MOCK_TRACE"; then fail 'credential leaked into logs'; fi
}
run_ok() {
  "$installer" "$@" --key "$MOCK_KEY" > "$work/output" 2>&1 || { assert_no_secret; cat "$work/output" >&2; fail 'install failed'; }
  assert_no_secret
}
run_bad() {
  local expected=$1
  shift
  if "$installer" "$@" --key "$MOCK_KEY" > "$work/output" 2>&1; then fail "unexpected install success ($expected)"; fi
  assert_no_secret
  assert_line "$expected" "$work/output"
}
hash_of() { local sum; sum=$(printf '%s' "$1" | sha256sum); printf '%s' "${sum:0:24}"; }
# world_* create fixture objects: name, project, extra key=value lines.
world() { local kind=$1 name=$2; shift 2; printf '%s\n' "$@" > "$MOCK_WORLD/$kind/$name"; }

: > "$MOCK_TRACE"
# A writable source must belong to uid 1000 (node in the container).
node_dir() { mkdir -p -- "$1"; if [[ $(id -u) == 0 ]]; then chown 1000:1000 -- "$1"; fi; }
not_node=$work/not-node
mkdir "$not_node"
if [[ $(id -u) == 1000 ]]; then not_node=/usr/share; fi
docs="$work/docs with 'quotes and \$dollars"
mkdir "$docs"
printf 'reference\n' > "$docs/reference"
project_dir=$work/project
node_dir "$project_dir"
printf 'source file\n' > "$project_dir/kept"
ln -s -- "$docs" "$work/docs-link"
data="$work/office data"
base=(--scheme http --host 127.0.0.1 --port 03027 --data-dir "$data" --offline)
mounts=(--mount "$docs:/workspace/docs:ro")
rw_ok=0
if [[ $(stat -c %u "$project_dir") == 1000 ]]; then
  rw_ok=1
  mounts+=(--mount "$project_dir:/workspace/project/:rw")
else
  printf 'SKIP: no uid 1000 directory available; rw --mount acceptance not exercised\n'
fi

# HTTP install: exact override, origin, project name and private files.
run_ok "${base[@]}" "${mounts[@]}"
hash=$(hash_of "$data")
project=pf-station-$hash
assert_line "Workstation available at http://127.0.0.1:3027/app/ (Compose project $project)" "$work/output"
assert_line 'image inspect --format {{.Id}} {{.Os}}/{{.Architecture}} ghcr.io/silgrid/polyforge-workstation:v0.3.0' "$MOCK_TRACE"
[[ $(< "$MOCK_STATE.env") == 'http://127.0.0.1:3027 127.0.0.1' ]] || fail 'origin and HTTPS host passed to Compose'
config=$(< "$MOCK_STATE.$project")
[[ $config == "$data/.pf-station" ]] || fail "unexpected config directory $config"
expected=$work/expected.yaml
{
  printf '%s\n' 'services:' '  station:' '    platform: linux/amd64' '    ports:' '      - "127.0.0.1:3027:30141"' '    volumes:' \
    '      - type: bind' "        source: '$work/docs with ''quotes and \$\$dollars'" "        target: '/workspace/docs'" \
    '        read_only: true' '        bind:' '          create_host_path: false'
  if ((rw_ok)); then
    printf '%s\n' '      - type: bind' "        source: '$project_dir'" "        target: '/workspace/project'" \
      '        read_only: false' '        bind:' '          create_host_path: false'
  fi
} > "$expected"
cmp -s "$expected" "$config/install.override.yaml" || { diff "$expected" "$config/install.override.yaml" >&2 || true; fail 'HTTP override'; }
cmp -s "$here/compose.linux.yaml" "$config/compose.linux.yaml" || fail 'compose file copy'
cmp -s "$here/Caddyfile.linux" "$config/Caddyfile.linux" || fail 'Caddyfile copy'
for file in "$config"/*; do refute_line 'PI_WEB' "$file"; refute_line 'AIHUB' "$file"; refute_line '/root/.local/share/polyforge' "$file"; done
refute_line 'aihub' "$MOCK_TRACE"
if grep -q '^run ' "$MOCK_TRACE"; then fail 'probed a volume without an old installation'; fi
[[ $(stat -c %a "$data" "$config" "$config/install.override.yaml" "$config/compose.linux.yaml") == $'700\n700\n600\n600' ]] || fail 'permissions'
if grep -rFq -- "$MOCK_KEY" "$data"; then fail 'credential stored in installer files'; fi
[[ -z $(find "$config" -maxdepth 1 -name 'stage.*' -print -quit) ]] || fail 'staging directory leaked'
assert_line "compose --project-name $project --project-directory $config --env-file /dev/null -f $config/compose.linux.yaml -f $config/install.override.yaml --profile https rm --stop --force caddy" "$MOCK_TRACE"

# A rerun through a symlinked data directory reuses the project and files.
first_inode=$(stat -c %i "$config/install.override.yaml")
ln -s -- "$data" "$work/data-link"
run_ok --scheme http --host 127.0.0.1 --port 3027 --data-dir "$work/data-link" --offline "${mounts[@]}"
assert_line "$project" "$work/output"
[[ $(stat -c %i "$config/install.override.yaml") == "$first_inode" ]] || fail 'rerun rewrote an unchanged override'
run_ok --scheme http --host LOCALHOST. --port 3028 --data-dir "$data" --offline
assert_line 'Workstation available at http://localhost:3028/app/' "$work/output"
assert_line '"127.0.0.1:3028:30141"' "$config/install.override.yaml"
refute_line 'volumes:' "$config/install.override.yaml"

# HTTPS install: only Caddy publishes, the Caddyfile digest labels the front.
https_data=$work/https
https=(--scheme https --host Office.Example.com --port 9443 --data-dir "$https_data" --image "registry.example:5000/ws@sha256:${MOCK_ID#sha256:}")
printf '%s\n' "$MOCK_KEY" | bash -x "$installer" "${https[@]}" --key-stdin > "$work/output" 2>&1
assert_no_secret
https_project=pf-station-$(hash_of "$https_data")
assert_line "Workstation available at https://office.example.com:9443/app/ (Compose project $https_project)" "$work/output"
[[ $(< "$MOCK_STATE.env") == 'https://office.example.com:9443 office.example.com' ]] || fail 'HTTPS origin passed to Compose'
https_config=$(< "$MOCK_STATE.$https_project")
caddy_sum=$(sha256sum < "$here/Caddyfile.linux")
printf '%s\n' 'services:' '  station:' '    platform: linux/amd64' '  caddy:' '    platform: linux/amd64' '    labels:' \
  "      io.polyforge.station.caddyfile-sha256: \"${caddy_sum%% *}\"" '    ports:' '      - "0.0.0.0:9443:443"' > "$expected"
cmp -s "$expected" "$https_config/install.override.yaml" || { diff "$expected" "$https_config/install.override.yaml" >&2 || true; fail 'HTTPS override'; }
assert_line 'pull --policy missing caddy' "$MOCK_TRACE"
assert_line 'up -d --no-build --pull never --wait --wait-timeout 180 station caddy' "$MOCK_TRACE"
if [[ -n $MOCK_REAL_COMPOSE ]]; then
  python3 - "$MOCK_STATE.compose.json" <<'PY'
import json
import sys

with open(sys.argv[1]) as rendered:
    services = json.load(rendered)['services']
station, caddy = services['station'], services['caddy']
assert not station.get('ports'), station.get('ports')
assert station['environment'] == {'PF_STATION_ORIGIN': 'https://office.example.com:9443',
                                  'PF_STATION_PASSWORD': 'config-check-only'}, station['environment']
assert station['init'] is True and station['stop_grace_period'] == '1m30s', station
assert station['healthcheck']['test'][:3] == ['CMD', 'node', '-e'], station['healthcheck']
assert {(v['type'], v['source'], v['target']) for v in station['volumes']} == {
    ('volume', 'state', '/var/lib/polyforge/station'), ('volume', 'workspace', '/workspace')}, station['volumes']
port, = caddy['ports']
assert (port['host_ip'], str(port['published']), port['target']) == ('0.0.0.0', '9443', 443), port
assert caddy['environment'] == {'WORKSTATION_HTTPS_HOST': 'office.example.com'}, caddy['environment']
assert caddy['depends_on']['station']['condition'] == 'service_healthy'
assert any(v['target'] == '/etc/caddy/Caddyfile' and v.get('read_only') for v in caddy['volumes']), caddy['volumes']
PY
  printf 'PASS: HTTPS configuration rendered by the local Compose CLI\n'
fi
run_ok --scheme https --host office.example.com --port 443 --bind 127.0.0.1 --data-dir "$https_data" --offline
assert_line 'Workstation available at https://office.example.com/app/' "$work/output"
assert_line '"127.0.0.1:443:443"' "$https_config/install.override.yaml"
mark=$(wc -l < "$MOCK_TRACE")
run_ok --scheme https --host 127.0.0.2 --port 8443 --data-dir "$https_data" --offline
assert_line '"127.0.0.2:8443:443"' "$https_config/install.override.yaml"
if tail -n "+$((mark + 1))" "$MOCK_TRACE" | grep -Eq 'pull --policy|image pull'; then fail '--offline pulled an image'; fi

# Rejections never contact Docker.
before=$(wc -l < "$MOCK_TRACE")
for bad_port in 0 65536 nope '12+1'; do
  run_bad 'between 1 and 65535' --scheme http --host localhost --port "$bad_port" --data-dir "$data"
done
run_bad 'must be http or https' --scheme ssh --host localhost --port 80 --data-dir "$data"
run_bad 'must be a DNS hostname' --scheme http --host 'user:pass@localhost' --port 80 --data-dir "$data"
run_bad 'invalid IPv4' --scheme https --host 127.0.0.999 --port 80 --data-dir "$data"
for remote in office.example.com 127.0.0.2 10.0.0.5 ws.localhost; do
  run_bad 'HTTP serves only localhost or 127.0.0.1' --scheme http --host "$remote" --port 80 --data-dir "$data"
done
run_bad '--bind applies to --scheme https only' "${base[@]}" --bind 127.0.0.1
run_bad '--bind must be an IPv4 literal' --scheme https --host office.example.com --port 443 --data-dir "$data" --bind 127.0.0.999
run_bad 'unknown argument' "${base[@]}" --app-dir "$work"
run_bad 'repeated option' "${base[@]}" --port 30
run_bad 'non-root absolute' --scheme http --host localhost --port 80 --data-dir "$work/../outside"
run_bad 'non-root absolute' --scheme http --host localhost --port 80 --data-dir /
run_bad 'protected host directory' --scheme http --host localhost --port 80 --data-dir /run/polyforge
run_bad 'requires an explicit' "${base[@]}" --image workstation:latest
run_bad 'choose either' "${base[@]}" --image workstation:fixed --version v0.3.0
run_bad 'invalid --version' "${base[@]}" --version latest
run_bad 'must be /SOURCE:/workspace/NAME' "${base[@]}" --mount "$docs:/workspace/in:no"
for target in /mnt/docs /workspace /workspace/ /workspace/a/b /workspace/.. /workspace/.hidden /var/lib/polyforge/station/x '/workspace/with space'; do
  run_bad 'target must be /workspace/NAME' "${base[@]}" --mount "$docs:$target:ro"
done
run_bad 'targets must be distinct' "${base[@]}" --mount "$docs:/workspace/a:ro" --mount "$work/docs-link:/workspace/a/:ro"
run_bad 'non-root absolute' "${base[@]}" --mount "relative:/workspace/a:ro"
run_bad 'existing directory' "${base[@]}" --mount "$work/missing:/workspace/a:ro"
[[ ! -e $work/missing ]] || fail 'created a missing mount source'
run_bad 'owned by uid 1000' "${base[@]}" --mount "$not_node:/workspace/a:rw"
run_bad 'overlaps the data directory' "${base[@]}" --mount "$work/data-link:/workspace/a:ro"
run_bad 'protected host directory' "${base[@]}" --mount "/proc:/workspace/a:ro"
if ((rw_ok)); then
  run_bad 'both be read-only' "${base[@]}" --mount "$project_dir:/workspace/a:rw" --mount "$project_dir:/workspace/b:ro"
fi
[[ $(wc -l < "$MOCK_TRACE") == "$before" ]] || fail 'invalid inputs contacted Docker'
run_ok "${base[@]}" --mount "$docs:/workspace/one:ro" --mount "$work/docs-link:/workspace/two:ro"

# Environment and engine failures.
mode_dir=$work/mode
mkdir "$mode_dir"
chmod 755 "$mode_dir"
run_bad 'mode 0700' --scheme http --host localhost --port 80 --data-dir "$mode_dir" --offline
(
  flock -n 8
  run_bad 'directory lock' "${base[@]}"
) 8< "$data"
MOCK_PLATFORM=linux/arm64 run_bad 'must be Linux amd64' "${base[@]}"
MOCK_MISSING=yes run_bad 'missing locally' "${base[@]}"
pull_args=(--scheme http --host localhost --port 80 --data-dir "$work/pull")
MOCK_MISSING=yes MOCK_FAIL=pull run_bad 'image pull failed' "${pull_args[@]}"
MOCK_MISSING=yes run_ok "${pull_args[@]}" --version v0.3.0-dev.12
assert_line 'image pull --platform linux/amd64 ghcr.io/silgrid/polyforge-workstation:v0.3.0-dev.12' "$MOCK_TRACE"
printf 'persistent state\n' > "$data/sentinel"
for phase in config rm up; do
  case $phase in
    config) message='Compose configuration rejected' ;;
    rm) message='cannot remove the previous HTTPS front' ;;
    up) message="workstation startup failed (or timed out) in project $project" ;;
  esac
  MOCK_FAIL=$phase run_bad "$message" "${base[@]}"
  [[ $(< "$data/sentinel") == 'persistent state' ]] || fail 'data lost after Docker failure'
done

# Old installs (before v0.3.0, pf-ws-<hash>): the project of this data
# directory, a pf-ws project named after another path that binds it, an
# unrelated container binding it, an unrelated project, and the project of a
# directory renamed to this one since (it still binds its old path, which
# Docker keeps, so it is left alone). The data directory keeps the old
# installer's files and daemon data.
legacy=$work/legacy
mkdir -m 0700 "$legacy"
mkdir -p "$legacy/.workstation-install/abc" "$legacy/workstation"
printf 'old compose\n' > "$legacy/.workstation-install/abc/compose.yaml"
printf '{}\n' > "$legacy/workstation/first-boot.json"
old=pf-ws-$(hash_of "$legacy")
aliased=pf-ws-$(hash_of "$work/another-path")
renamed=pf-ws-$(hash_of "$work/legacy-before-rename")
world containers c-old-ws project="$old" "bind=$legacy" "bind=$project_dir"
world containers c-old-front project="$old"
world containers c-aliased project="$aliased" "bind=$legacy"
world containers c-renamed project="$renamed" "bind=$work/legacy-before-rename"
world volumes "${renamed}_pf-home" project="$renamed" role=pf-home
world containers c-other project=other "bind=$legacy"
world containers c-unrelated project=pf-ws-unrelated "bind=$work/elsewhere"
# Mounts something at a container path equal to the data directory's host path.
world containers c-destination project=pf-ws-destination "dest=$legacy" "bind=$work/elsewhere"
world volumes pf-ws-destination_pf-home project=pf-ws-destination role=pf-home
world networks "${old}_default" project="$old"
for role in aihub caddy-data components pf-home podman-storage; do world volumes "${old}_$role" project="$old" role="$role"; done
world volumes "${old}_workspace" project="$old" role=workspace empty=no
world volumes "${aliased}_workspace" project="$aliased" role=workspace empty=yes
world volumes "${aliased}_pf-home" project="$aliased" role=pf-home
world volumes pf-ws-unrelated_workspace project=pf-ws-unrelated role=workspace empty=no
legacy_args=(--scheme http --host localhost --port 3029 --data-dir "$legacy" --offline --mount "$docs:/workspace/docs:ro")
if ((rw_ok)); then legacy_args+=(--mount "$project_dir:/workspace/project:rw"); fi

: > "$MOCK_TRACE"
MOCK_FAIL=volume-rm run_bad "cannot remove the old volume ${old}_aihub" "${legacy_args[@]}"
if grep -q ' up -d ' "$MOCK_TRACE"; then fail 'started after a failed retirement'; fi
assert_line "stop --time 90 c-old-front c-old-ws" "$MOCK_TRACE"
assert_line "rm c-old-front c-old-ws" "$MOCK_TRACE"
assert_line "network rm ${old}_default" "$MOCK_TRACE"
: > "$MOCK_TRACE"
run_ok "${legacy_args[@]}"
assert_line "Kept the old volume ${old}_workspace: it is not empty" "$work/output"
assert_line "docker volume rm ${old}_workspace" "$work/output"
assert_line "Removed the old installation $old; its host directories were left in place." "$work/output"
assert_line "Removed the old installation $aliased;" "$work/output"
refute_line 'other' "$work/output"
assert_line "ps -aq --filter volume=$legacy" "$MOCK_TRACE"
assert_line 'c-destination' "$MOCK_TRACE"
# The failed run above already stopped and removed the containers of $old.
assert_line "stop --time 90 c-aliased" "$MOCK_TRACE"
assert_line "rm c-aliased" "$MOCK_TRACE"
assert_line "run --rm --pull=never --network none --user 0:0 --entrypoint find --mount type=volume,src=${old}_workspace,dst=/old,readonly,volume-nocopy $MOCK_ID /old -mindepth 1 -maxdepth 1 -print -quit" "$MOCK_TRACE"
for volume in "${old}_aihub" "${old}_caddy-data" "${old}_components" "${old}_pf-home" "${old}_podman-storage" "${aliased}_workspace" "${aliased}_pf-home"; do
  assert_line "volume rm $volume" "$MOCK_TRACE"
done
refute_line "volume rm ${old}_workspace" "$MOCK_TRACE"
refute_line 'pf-ws-unrelated' "$MOCK_TRACE"
refute_line 'pf-ws-destination' "$MOCK_TRACE"
refute_line "$renamed" "$MOCK_TRACE"
refute_line 'c-renamed' "$MOCK_TRACE"
# ${old} hashes a temporary path: sort the expected names the same way instead of assuming where it falls.
kept_objects=$(printf '%s\n' ./containers/c-destination ./containers/c-other ./containers/c-renamed ./containers/c-unrelated \
  "./volumes/${old}_workspace" ./volumes/pf-ws-destination_pf-home "./volumes/${renamed}_pf-home" ./volumes/pf-ws-unrelated_workspace |
  sort | tr '\n' ' ')
[[ $(cd "$MOCK_WORLD" && find . -type f | sort | tr '\n' ' ') == "$kept_objects" ]] ||
  fail "unexpected Docker objects left: $(cd "$MOCK_WORLD" && find . -type f | sort | tr '\n' ' ')"
# Retiring happens after the configuration check and before the new project starts.
config_line=$(grep -n ' config --quiet$' "$MOCK_TRACE" | head -1 | cut -d: -f1)
retire_line=$(grep -n '^volume rm ' "$MOCK_TRACE" | head -1 | cut -d: -f1)
up_line=$(grep -n ' up -d ' "$MOCK_TRACE" | cut -d: -f1)
((config_line < retire_line && retire_line < up_line)) || fail 'old installation retired out of order'
# Host paths are never removed.
[[ -f $legacy/.workstation-install/abc/compose.yaml && -f $legacy/workstation/first-boot.json ]] || fail 'old data directory content removed'
[[ -f $docs/reference && -f $project_dir/kept ]] || fail 'mount source content removed'
[[ -f $(< "$MOCK_STATE.pf-station-$(hash_of "$legacy")")/install.override.yaml ]] || fail 'new installation not configured'
# A rerun only reminds about the kept volume.
: > "$MOCK_TRACE"
run_ok "${legacy_args[@]}"
assert_line "Kept the old volume ${old}_workspace" "$work/output"
refute_line 'Removed the old installation' "$work/output"
if grep -Eq '^(stop|rm|network rm|volume rm) ' "$MOCK_TRACE"; then fail 'rerun removed Docker objects'; fi
MOCK_FAIL='ps' run_bad 'cannot list Docker resources for the old installation check' "${legacy_args[@]}"
printf 'PASS: offline Docker mock: overrides, origins, rejections, rerun, failures, old-install retirement, host paths kept, credentials\n'
