#!/usr/bin/env bash
# Offline installer contract tests. All Docker commands go to a recording mock
# whose containers, networks and volumes live in a fixture directory. The mock
# runs the installer's root helpers (directory owners, the volume migration)
# itself on the host paths their mounts name, a volume's content being a
# fixture directory, so as root the migration copies, verifies and renames
# real files. WORKSTATION_TEST_REAL_COMPOSE=1 also renders each configuration
# with the local Docker Compose CLI (no Docker engine resources are created).
set -euo pipefail
umask 077
export LC_ALL=C
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
installer=$here/install-workstation.sh
work=$(mktemp -d -- "${TMPDIR:-/tmp}/pf-install-test.XXXXXXXX")
work=$(cd -- "$work" && pwd -P)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/bin" "$work/world" "$work/world/containers" "$work/world/networks" "$work/world/volumes" "$work/world/volume-data"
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
  info)
    [[ $2 == --format && $3 == '{{.OSType}}/{{.Architecture}} {{.NCPU}} {{.MemTotal}}' ]]
    # The engine's CPUs and MemTotal (bytes); default 8 CPUs and 16 GiB.
    printf 'linux/x86_64 %s %s\n' "${MOCK_NCPU:-8}" "${MOCK_MEMTOTAL:-17179869184}"
    ;;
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
    # -aq lists every container, -q the running ones (`running=yes`).
    [[ $2 == -aq || $2 == -q ]]
    all=0
    [[ $2 == -q ]] || all=1
    shift 2
    filters=()
    while (($#)); do [[ $1 == --filter ]]; filters+=("$2"); shift 2; done
    for item in "$MOCK_WORLD/containers"/*; do
      [[ -e $item ]] || continue
      ok=$all
      [[ $(field running "$item") != yes ]] || ok=1
      for filter in "${filters[@]}"; do
        case $filter in
          # Like Docker: a bind source or any mount destination matches.
          volume=*)
            fail ps-volume
            grep -Fxq -e "bind=${filter#volume=}" -e "dest=${filter#volume=}" "$item" || ok=0
            ;;
          label=com.docker.compose.project=*) [[ $(field project "$item") == "${filter#*project=}" ]] || ok=0 ;;
          label=com.docker.compose.service=*) [[ $(field service "$item") == "${filter#*service=}" ]] || ok=0 ;;
          *) exit 99 ;;
        esac
      done
      if ((ok)); then printf '%s\n' "${item##*/}"; fi
    done
    ;;
  container)
    [[ $2 == inspect && $3 == --format ]]
    case $4 in
      '{{.State.Status}}') [[ -f $MOCK_WORLD/containers/$5 ]] || exit 1; printf 'running\n' ;;
      '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}')
        # Limits as Docker reports them: 0 when unset.
        fail limits
        nano=$(field nano "$MOCK_WORLD/containers/$5") memory=$(field memory "$MOCK_WORLD/containers/$5")
        printf '%s %s\n' "${nano:-0}" "${memory:-0}"
        ;;
      *'{{.Destination}}'*)
        # The workspace binds of an old station, one `wsbind=TARGET<TAB>SOURCE` line each.
        sed -n 's/^wsbind=//p' "$MOCK_WORLD/containers/$5"
        ;;
      *'{{.Source}}'*)
        # Docker prints the label, then a newline and the source of each bind.
        printf '%s' "$(field project "$MOCK_WORLD/containers/$5")"
        while IFS= read -r source; do printf '\n%s' "$source"; done < <(sed -n 's/^bind=//p' "$MOCK_WORLD/containers/$5")
        printf '\n'
        ;;
      *) exit 99 ;;
    esac
    ;;
  stop) [[ $2 == --time && $3 == 90 ]]; fail stop ;;
  wait) [[ -f $MOCK_WORLD/containers/$2 ]] ;;
  rm)
    shift
    fail rm
    [[ $1 != --force ]] || shift
    for id; do rm -- "$MOCK_WORLD/containers/$id"; done
    ;;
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
      inspect)
        if [[ $3 == --format ]]; then field role "$MOCK_WORLD/volumes/$5"; else [[ -f $MOCK_WORLD/volumes/$3 ]]; fi
        ;;
      rm) fail volume-rm; rm -- "$MOCK_WORLD/volumes/$3" ;;
      *) exit 99 ;;
    esac
    ;;
  run)
    [[ -z ${PF_STATION_PASSWORD+x} && $2 == --rm && $3 == --pull=never && $4 == --network && $5 == none &&
       $6 == --user && $7 == 0:0 ]]
    if [[ $8 == --entrypoint && $9 == find ]]; then
      # The read-only emptiness probe of a pre-v0.3.0 volume.
      [[ ${10} == --mount && ${12} == "$MOCK_ID" ]]
      [[ ${11} =~ ^type=volume,src=([^,]+),dst=/old,readonly,volume-nocopy$ ]]
      if [[ $(field empty "$MOCK_WORLD/volumes/${BASH_REMATCH[1]}") == no ]]; then printf '/old/projects\n'; fi
      exit 0
    fi
    # A root helper: options, the image, then `-c PROGRAM ARG0 ARGS...`.
    [[ $8 == --init && $9 == -e && ${10} == TINI_KILL_PROCESS_GROUP=1 ]]
    shift 10
    name='' entry='' maps=()
    while [[ $1 == --* || $1 == -v ]]; do
      case $1 in
        --name) name=$2 ;;
        --entrypoint) entry=$2 ;;
        -v) maps+=("$2") ;;
        *) exit 99 ;;
      esac
      shift 2
    done
    [[ $1 == "$MOCK_ID" && $2 == -c ]]
    program=$3
    shift 3
    # Container paths become the host paths (a volume: its fixture directory).
    args=()
    for arg; do
      for map in "${maps[@]}"; do
        IFS=: read -r source target _ <<< "$map"
        [[ $source == /* ]] || source=$MOCK_WORLD/volume-data/$source
        if [[ $arg == "$target" || $arg == "$target"/* ]]; then arg=$source${arg#"$target"}; break; fi
      done
      args+=("$arg")
    done
    case $entry in
      sh)
        # shellcheck disable=SC2016 # The helper's program text.
        [[ -z $name && ${args[0]} == own && $program == 'chown 1000:1000 "$1" && chmod "$2" "$1"' ]]
        fail own
        printf '%s\n' "${args[1]}" >> "$MOCK_STATE.owned"
        if [[ $(id -u) == 0 ]]; then bash -c "$program" "${args[@]}"; fi
        ;;
      bash)
        [[ $name == pf-station-*-migrate && ${args[0]} == migrate ]]
        # The helper's messages reach the user; it never sees the key.
        if [[ ${MOCK_FAIL:-} == "migrate-${args[1]}" ]]; then printf 'mock helper failure\n' >&2; exit 23; fi
        bash -c "$program" "${args[@]}"
        ;;
      *) exit 99 ;;
    esac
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
# world KIND NAME LINE...: a fixture object with key=value lines.
world() { local kind=$1 name=$2; shift 2; printf '%s\n' "$@" > "$MOCK_WORLD/$kind/$name"; }
# owner_mode PATH: uid:gid and mode.
owner_mode() { stat -c '%u:%g %a' -- "$1"; }
root=0
if [[ $(id -u) == 0 ]]; then root=1; fi
# The installer hands both directories to uid 1000 and checks that on reruns:
# without root the mock cannot change owners, so only uid 1000 itself can run this.
if ((!root)) && [[ $(id -u) != 1000 ]]; then
  printf 'SKIP: run as root or as uid 1000 (the installer hands both host directories to uid 1000)\n'
  exit 0
fi

: > "$MOCK_TRACE"
not_node=$work/not-node
mkdir "$not_node"
printf 'kept\n' > "$not_node/file"
if [[ $(id -u) == 1000 ]]; then not_node=/usr/share; fi
# Both paths carry YAML quotes and Compose interpolation.
data="$work/office data"
ws="$work/work 'space' \$HOME"
base=(--scheme http --host 127.0.0.1 --port 03027 --data-dir "$data" --workspace-dir "$ws" --offline)

# HTTP install: exact override, origin, project name, directories and private files.
run_ok "${base[@]}"
hash=$(hash_of "$data")
project=pf-station-$hash
assert_line "Workstation available at http://127.0.0.1:3027/app/ (Compose project $project)" "$work/output"
assert_line "Data directory: $data" "$work/output"
assert_line "Workspace directory: $ws" "$work/output"
assert_line 'Starting the host (waiting up to 180 s for its health check)...' "$work/output"
[[ $(tail -n1 "$work/output") == 'Resources: cpus=5 memory=11468m' ]] || fail 'the last line reports the resource limits'
refute_line 'Pulling' "$work/output"
assert_line 'image inspect --format {{.Id}} {{.Os}}/{{.Architecture}} ghcr.io/silgrid/polyforge-workstation:v0.3.0' "$MOCK_TRACE"
[[ $(< "$MOCK_STATE.env") == 'http://127.0.0.1:3027 127.0.0.1' ]] || fail 'origin and HTTPS host passed to Compose'
config=$(< "$MOCK_STATE.$project")
[[ $config == "$data/.pf-station" ]] || fail "unexpected config directory $config"
expected=$work/expected.yaml
ws_yaml="'$work/work ''space'' \$\$HOME'"
# Default limits: 70 % of the mock engine's 8 CPUs and 16384 MiB, rounded down.
limits=('    cpus: 5' '    mem_limit: 11468m' '    memswap_limit: 11468m')
printf '%s\n' 'services:' '  station:' '    platform: linux/amd64' "${limits[@]}" '    environment:' "      PF_STATION_WORKSPACE_HOST: $ws_yaml" \
  '    ports:' '      - "127.0.0.1:3027:30141"' '    volumes:' \
  '      - type: bind' "        source: '$data/station'" '        target: /var/lib/polyforge/station' \
  '        bind:' '          create_host_path: false' \
  '      - type: bind' "        source: $ws_yaml" '        target: /workspace' '        bind:' '          create_host_path: false' > "$expected"
cmp -s "$expected" "$config/install.override.yaml" || { diff "$expected" "$config/install.override.yaml" >&2 || true; fail 'HTTP override'; }
cmp -s "$here/compose.linux.yaml" "$config/compose.linux.yaml" || fail 'compose file copy'
cmp -s "$here/Caddyfile.linux" "$config/Caddyfile.linux" || fail 'Caddyfile copy'
for file in "$config"/*; do refute_line 'PI_WEB' "$file"; refute_line 'AIHUB' "$file"; refute_line '/root/.local/share/polyforge' "$file"; done
refute_line 'aihub' "$MOCK_TRACE"
refute_line 'migrate' "$MOCK_TRACE"
[[ ! -e $config/migrated.json ]] || fail 'migrated a fresh install'
[[ $(stat -c %a "$data" "$config" "$config/install.override.yaml" "$config/compose.linux.yaml") == $'700\n700\n600\n600' ]] || fail 'permissions'
[[ $(stat -c %a "$data/station" "$ws") == $'700\n750' ]] || fail 'modes of the two host directories'
# The root helper hands both new directories to node.
if ((root)); then
  [[ $(< "$MOCK_STATE.owned") == "$ws"$'\n'"$data/station" ]] || fail "directories handed to node: $(< "$MOCK_STATE.owned")"
  [[ $(owner_mode "$data/station") == '1000:1000 700' && $(owner_mode "$ws") == '1000:1000 750' ]] || fail 'owners of the two host directories'
  assert_line "run --rm --pull=never --network none --user 0:0 --init -e TINI_KILL_PROCESS_GROUP=1 --entrypoint sh -v $data/station:/target $MOCK_ID -c" "$MOCK_TRACE"
fi
if grep -rFq -- "$MOCK_KEY" "$data" "$ws"; then fail 'credential stored in installer files'; fi
[[ -z $(find "$config" -maxdepth 1 -name 'stage.*' -print -quit) ]] || fail 'staging directory leaked'
assert_line "compose --project-name $project --project-directory $config --env-file /dev/null -f $config/compose.linux.yaml -f $config/install.override.yaml --profile https rm --stop --force caddy" "$MOCK_TRACE"
if [[ -n $MOCK_REAL_COMPOSE ]]; then
  python3 - "$MOCK_STATE.compose.json" "$data" "$work/work 'space' \$HOME" <<'PY'
import json
import sys

rendered = json.load(open(sys.argv[1]))
station = rendered['services']['station']
# `config` prints a reusable file: a literal dollar sign stays escaped as $$.
data, ws = sys.argv[2], sys.argv[3].replace('$', '$$')
assert station['environment']['PF_STATION_WORKSPACE_HOST'] == ws, station['environment']
assert [(v['type'], v['source'], v['target'], v['bind']['create_host_path']) for v in station['volumes']] == [
    ('bind', data + '/station', '/var/lib/polyforge/station', False), ('bind', ws, '/workspace', False)], station['volumes']
port, = station['ports']
assert (port['host_ip'], str(port['published']), port['target']) == ('127.0.0.1', '3027', 30141), port
assert (station['cpus'], station['mem_limit'], station['memswap_limit']) == (5, str(11468 << 20), str(11468 << 20)), station
assert not {'state', 'workspace'} & set(rendered.get('volumes', {})), rendered.get('volumes')
PY
  printf 'PASS: HTTP configuration rendered by the local Compose CLI\n'
fi

# A rerun through a symlinked data directory reuses the project, the files and the owners.
first_inode=$(stat -c %i "$config/install.override.yaml")
ln -s -- "$data" "$work/data-link"
: > "$MOCK_TRACE"
run_ok --scheme http --host 127.0.0.1 --port 3027 --data-dir "$work/data-link" --workspace-dir "$ws" --offline
assert_line "$project" "$work/output"
[[ $(stat -c %i "$config/install.override.yaml") == "$first_inode" ]] || fail 'rerun rewrote an unchanged override'
if ((root)) && grep -q '^run ' "$MOCK_TRACE"; then fail 'rerun ran a root helper for directories node already owns'; fi
printf 'workspace content\n' > "$ws/kept"
printf 'station content\n' > "$data/station/kept"
run_ok --scheme http --host LOCALHOST. --port 3028 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line 'Workstation available at http://localhost:3028/app/' "$work/output"
assert_line '"127.0.0.1:3028:30141"' "$config/install.override.yaml"
# HTTP omits its default port in the origin, as HTTPS omits 443: the browser's Origin and Host carry no port.
run_ok --scheme http --host 127.0.0.1 --port 80 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line 'Workstation available at http://127.0.0.1/app/' "$work/output"
[[ $(< "$MOCK_STATE.env") == 'http://127.0.0.1 127.0.0.1' ]] || fail 'HTTP origin on port 80'
assert_line '"127.0.0.1:80:30141"' "$config/install.override.yaml"
# HTTP on any address: a remote host listens on every interface unless --bind says otherwise.
run_ok --scheme http --host Office.Example.com --port 8080 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line 'Workstation available at http://office.example.com:8080/app/' "$work/output"
assert_line '"0.0.0.0:8080:30141"' "$config/install.override.yaml"
run_ok --scheme http --host 10.0.0.5 --port 8080 --bind 10.0.0.5 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line 'Workstation available at http://10.0.0.5:8080/app/' "$work/output"
assert_line '"10.0.0.5:8080:30141"' "$config/install.override.yaml"
run_ok --scheme http --host 127.0.0.2 --port 8080 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line '"127.0.0.2:8080:30141"' "$config/install.override.yaml"
[[ $(< "$ws/kept") == 'workspace content' && $(< "$data/station/kept") == 'station content' ]] || fail 'reinstall lost directory content'

# HTTPS install: only Caddy publishes, the Caddyfile digest labels the front.
https_data=$work/https
https_ws=$work/https-workspace
https=(--scheme https --host Office.Example.com --port 9443 --data-dir "$https_data" --workspace-dir "$https_ws"
  --image "registry.example:5000/ws@sha256:${MOCK_ID#sha256:}")
printf '%s\n' "$MOCK_KEY" | bash -x "$installer" "${https[@]}" --key-stdin > "$work/output" 2>&1
assert_no_secret
https_project=pf-station-$(hash_of "$https_data")
assert_line "Workstation available at https://office.example.com:9443/app/ (Compose project $https_project)" "$work/output"
[[ $(< "$MOCK_STATE.env") == 'https://office.example.com:9443 office.example.com' ]] || fail 'HTTPS origin passed to Compose'
https_config=$(< "$MOCK_STATE.$https_project")
caddy_sum=$(sha256sum < "$here/Caddyfile.linux")
printf '%s\n' 'services:' '  station:' '    platform: linux/amd64' "${limits[@]}" '    environment:' "      PF_STATION_WORKSPACE_HOST: '$https_ws'" \
  '    volumes:' '      - type: bind' "        source: '$https_data/station'" '        target: /var/lib/polyforge/station' \
  '        bind:' '          create_host_path: false' \
  '      - type: bind' "        source: '$https_ws'" '        target: /workspace' '        bind:' '          create_host_path: false' \
  '  caddy:' '    platform: linux/amd64' '    labels:' \
  "      io.polyforge.station.caddyfile-sha256: \"${caddy_sum%% *}\"" '    ports:' '      - "0.0.0.0:9443:443"' > "$expected"
cmp -s "$expected" "$https_config/install.override.yaml" || { diff "$expected" "$https_config/install.override.yaml" >&2 || true; fail 'HTTPS override'; }
assert_line 'pull --policy missing caddy' "$MOCK_TRACE"
assert_line 'Pulling the HTTPS front (Caddy) if missing...' "$work/output"
assert_line 'up -d --no-build --pull never --wait --wait-timeout 180 station caddy' "$MOCK_TRACE"
if [[ -n $MOCK_REAL_COMPOSE ]]; then
  python3 - "$MOCK_STATE.compose.json" "$https_data" "$https_ws" <<'PY'
import json
import sys

rendered = json.load(open(sys.argv[1]))
services = rendered['services']
station, caddy = services['station'], services['caddy']
assert not station.get('ports'), station.get('ports')
assert station['environment'] == {'PF_STATION_ORIGIN': 'https://office.example.com:9443',
                                  'PF_STATION_PASSWORD': 'config-check-only',
                                  'PF_STATION_WORKSPACE_HOST': sys.argv[3]}, station['environment']
assert station['init'] is True and station['stop_grace_period'] == '1m30s', station
assert station['healthcheck']['test'][:3] == ['CMD', 'node', '-e'], station['healthcheck']
assert {(v['type'], v['source'], v['target']) for v in station['volumes']} == {
    ('bind', sys.argv[2] + '/station', '/var/lib/polyforge/station'), ('bind', sys.argv[3], '/workspace')}, station['volumes']
assert set(rendered['volumes']) == {'caddy-data', 'caddy-config'}, rendered['volumes']
port, = caddy['ports']
assert (port['host_ip'], str(port['published']), port['target']) == ('0.0.0.0', '9443', 443), port
assert caddy['environment'] == {'WORKSTATION_HTTPS_HOST': 'office.example.com'}, caddy['environment']
assert caddy['depends_on']['station']['condition'] == 'service_healthy'
assert any(v['target'] == '/etc/caddy/Caddyfile' and v.get('read_only') for v in caddy['volumes']), caddy['volumes']
PY
  printf 'PASS: HTTPS configuration rendered by the local Compose CLI\n'
fi
https_base=(--data-dir "$https_data" --workspace-dir "$https_ws" --offline)
run_ok --scheme https --host office.example.com --port 443 --bind 127.0.0.1 "${https_base[@]}"
assert_line 'Workstation available at https://office.example.com/app/' "$work/output"
assert_line '"127.0.0.1:443:443"' "$https_config/install.override.yaml"
mark=$(wc -l < "$MOCK_TRACE")
run_ok --scheme https --host 127.0.0.2 --port 8443 "${https_base[@]}"
assert_line '"127.0.0.2:8443:443"' "$https_config/install.override.yaml"
if tail -n "+$((mark + 1))" "$MOCK_TRACE" | grep -Eq 'pull --policy|image pull'; then fail '--offline pulled an image'; fi

# Rejections never contact Docker.
before=$(wc -l < "$MOCK_TRACE")
dirs=(--data-dir "$data" --workspace-dir "$ws")
for bad_port in 0 65536 nope '12+1'; do
  run_bad 'between 1 and 65535' --scheme http --host localhost --port "$bad_port" "${dirs[@]}"
done
run_bad 'must be http or https' --scheme ssh --host localhost --port 80 "${dirs[@]}"
run_bad 'must be a DNS hostname' --scheme http --host 'user:pass@localhost' --port 80 "${dirs[@]}"
run_bad 'must be a DNS hostname' --scheme http --host 'office_example.com' --port 80 "${dirs[@]}"
run_bad 'invalid IPv4' --scheme https --host 127.0.0.999 --port 80 "${dirs[@]}"
run_bad '--bind must be an IPv4 literal' --scheme https --host office.example.com --port 443 "${dirs[@]}" --bind 127.0.0.999
run_bad '--bind must be an IPv4 literal' "${base[@]}" --bind localhost
run_bad 'unknown argument' "${base[@]}" --app-dir "$work"
run_bad 'repeated option' "${base[@]}" --port 30
run_bad 'repeated option' "${base[@]}" --workspace-dir "$ws"
run_bad 'install-workstation: --mount was removed: put each directory under --workspace-dir (README: 迁移)' \
  --scheme http --host localhost --port 80 --data-dir "$data" --mount "$ws:/workspace/a:rw"
run_bad '--data-dir is required' --scheme http --host localhost --port 80 --workspace-dir "$ws"
run_bad '--workspace-dir is required' --scheme http --host localhost --port 80 --data-dir "$data"
run_bad '--data-dir must be a non-root absolute' --scheme http --host localhost --port 80 --data-dir "$work/../outside" --workspace-dir "$ws"
run_bad '--data-dir must be a non-root absolute' --scheme http --host localhost --port 80 --data-dir / --workspace-dir "$ws"
run_bad '--workspace-dir must be a non-root absolute' --scheme http --host localhost --port 80 --data-dir "$data" --workspace-dir relative
run_bad '--workspace-dir must be a non-root absolute' --scheme http --host localhost --port 80 --data-dir "$data" --workspace-dir "$work/a:b"
run_bad '--data-dir overlaps a protected host directory' --scheme http --host localhost --port 80 --data-dir /run/polyforge --workspace-dir "$ws"
run_bad '--workspace-dir overlaps a protected host directory' --scheme http --host localhost --port 80 --data-dir "$data" --workspace-dir /dev/shm/ws
for pair in "$data:$data" "$data:$data/workspace" "$ws/data:$ws" "$work/data-link:$data/station"; do
  run_bad 'must be two directories, neither inside the other' --scheme http --host localhost --port 80 \
    --data-dir "${pair%%:*}" --workspace-dir "${pair#*:}"
done
printf 'a file\n' > "$work/a-file"
run_bad '--workspace-dir must be a directory' --scheme http --host localhost --port 80 --data-dir "$data" --workspace-dir "$work/a-file"
run_bad 'the workspace directory must belong to uid 1000 (the container user node): sudo chown 1000:1000' \
  --scheme http --host localhost --port 80 --data-dir "$data" --workspace-dir "$not_node"
run_bad 'requires an explicit' "${base[@]}" --image workstation:latest
run_bad 'choose either' "${base[@]}" --image workstation:fixed --version v0.3.0
run_bad 'invalid --version' "${base[@]}" --version latest
run_bad 'invalid --version' "${base[@]}" --version v0.3.0-rc.1
for bad_cpus in 0 00 -1 1.5 '' ' 2' 2c 1234567890; do
  run_bad 'install-workstation: CPU 上限须为正整数。' "${base[@]}" --cpus "$bad_cpus"
done
for bad_memory in 0 2047 1g 1.5g 6144k 6144mb 2048MiB '' -4096 1234567890; do
  run_bad 'install-workstation: 内存上限须为不小于 2048 的整数（MiB' "${base[@]}" --memory "$bad_memory"
done
run_bad 'missing value for --cpus' "${base[@]}" --cpus
run_bad 'missing value for --memory' "${base[@]}" --memory --cpus 2
run_bad 'repeated option: --cpus' "${base[@]}" --cpus 2 --cpus 3
[[ $(wc -l < "$MOCK_TRACE") == "$before" ]] || fail 'invalid inputs contacted Docker'
[[ ! -e $work/outside && ! -e $ws/data && ! -e $data/workspace ]] || fail 'a rejected run created a directory'

# An empty workspace directory that is not node's yet is handed over; a new one gets its parents.
empty_ws=$work/empty-workspace
mkdir -m 0755 "$empty_ws"
run_ok --scheme http --host localhost --port 3030 --data-dir "$work/empty-data" --workspace-dir "$empty_ws" --offline
if ((root)); then [[ $(owner_mode "$empty_ws") == '1000:1000 750' ]] || fail 'empty workspace directory not handed over'; fi
run_ok --scheme http --host localhost --port 3031 --data-dir "$work/nested-data" --workspace-dir "$work/new/parents/ws" --offline
[[ -d $work/new/parents/ws && $(stat -c %a "$work/new/parents/ws") == 750 ]] || fail 'new nested workspace directory'

# Environment and engine failures.
mode_dir=$work/mode
mkdir "$mode_dir"
chmod 755 "$mode_dir"
run_bad 'mode 0700' --scheme http --host localhost --port 80 --data-dir "$mode_dir" --workspace-dir "$ws" --offline
(
  flock -n 8
  run_bad 'directory lock' "${base[@]}"
) 8< "$data"
if ((root)); then
  # station/ that is neither node's nor an empty leftover of this user.
  odd=$work/odd-station
  mkdir -m 0700 "$odd" "$odd/station"
  printf 'data\n' > "$odd/station/file"
  run_bad "must belong to uid 1000 with mode 0700: sudo chown 1000:1000 $odd/station && sudo chmod 0700 $odd/station" \
    --scheme http --host localhost --port 80 --data-dir "$odd" --workspace-dir "$ws" --offline
  rm -r "$odd/station"
  ln -s "$ws" "$odd/station"
  run_bad 'must be a directory, not a symbolic link' --scheme http --host localhost --port 80 --data-dir "$odd" --workspace-dir "$ws" --offline
  rm "$odd/station"
  # An empty station/ left by a run that stopped before the helper: handed over.
  mkdir -m 0755 "$odd/station"
  run_ok --scheme http --host localhost --port 3032 --data-dir "$odd" --workspace-dir "$work/odd-ws" --offline
  [[ $(owner_mode "$odd/station") == '1000:1000 700' ]] || fail 'empty leftover station/ not handed over'
fi
if ((root)); then
  MOCK_FAIL=own run_bad 'cannot hand' --scheme http --host localhost --port 80 --data-dir "$work/own-data" --workspace-dir "$work/own-ws" --offline
fi
MOCK_PLATFORM=linux/arm64 run_bad 'must be Linux amd64' "${base[@]}"
MOCK_MISSING=yes run_bad 'missing locally' "${base[@]}"
pull_args=(--scheme http --host localhost --port 80 --data-dir "$work/pull" --workspace-dir "$work/pull-ws")
MOCK_MISSING=yes MOCK_FAIL=pull run_bad 'image pull failed' "${pull_args[@]}"
MOCK_MISSING=yes run_ok "${pull_args[@]}" --version v0.3.0-dev.12
assert_line 'image pull --platform linux/amd64 ghcr.io/silgrid/polyforge-workstation:v0.3.0-dev.12' "$MOCK_TRACE"
assert_line 'Pulling image ghcr.io/silgrid/polyforge-workstation:v0.3.0-dev.12...' "$work/output"
for phase in config rm up; do
  case $phase in
    config) message='Compose configuration rejected' ;;
    rm) message='cannot remove the previous HTTPS front' ;;
    up) message="workstation startup failed (or timed out) in project $project; both directories were retained" ;;
  esac
  MOCK_FAIL=$phase run_bad "$message" "${base[@]}"
  [[ $(< "$ws/kept") == 'workspace content' && $(< "$data/station/kept") == 'station content' ]] || fail 'data lost after Docker failure'
done

# Old installs (before v0.3.0, pf-ws-<hash>): the project of this data
# directory, a pf-ws project named after another path that binds it, an
# unrelated container binding it, an unrelated project, and the project of a
# directory renamed to this one since (it still binds its old path, which
# Docker keeps, so it is left alone). The data directory keeps the old
# installer's files and daemon data.
legacy=$work/legacy
legacy_ws=$work/legacy-workspace
mkdir -m 0700 "$legacy"
mkdir -p "$legacy/.workstation-install/abc" "$legacy/workstation" "$legacy_ws/project"
printf 'old compose\n' > "$legacy/.workstation-install/abc/compose.yaml"
printf '{}\n' > "$legacy/workstation/first-boot.json"
printf 'source file\n' > "$legacy_ws/project/kept"
if ((root)); then chown 1000:1000 "$legacy_ws"; fi
old=pf-ws-$(hash_of "$legacy")
aliased=pf-ws-$(hash_of "$work/another-path")
renamed=pf-ws-$(hash_of "$work/legacy-before-rename")
world containers c-old-ws project="$old" "bind=$legacy" "bind=$legacy_ws/project"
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
legacy_args=(--scheme http --host localhost --port 3029 --data-dir "$legacy" --workspace-dir "$legacy_ws" --offline)

: > "$MOCK_TRACE"
MOCK_FAIL=volume-rm run_bad "cannot remove the old volume ${old}_aihub" "${legacy_args[@]}"
if grep -q ' up -d ' "$MOCK_TRACE"; then fail 'started after a failed retirement'; fi
assert_line "stop --time 90 c-old-front c-old-ws" "$MOCK_TRACE"
assert_line "rm c-old-front c-old-ws" "$MOCK_TRACE"
assert_line "network rm ${old}_default" "$MOCK_TRACE"
: > "$MOCK_TRACE"
run_ok "${legacy_args[@]}"
assert_line "Kept the old volume ${old}_workspace: it is not empty" "$work/output"
assert_line "Copy what you need into --workspace-dir, then remove it: docker volume rm ${old}_workspace" "$work/output"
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
[[ -f $legacy_ws/project/kept ]] || fail 'workspace content removed'
[[ -f $(< "$MOCK_STATE.pf-station-$(hash_of "$legacy")")/install.override.yaml ]] || fail 'new installation not configured'
# A rerun only reminds about the kept volume.
: > "$MOCK_TRACE"
run_ok "${legacy_args[@]}"
assert_line "Kept the old volume ${old}_workspace" "$work/output"
refute_line 'Removed the old installation' "$work/output"
if grep -Eq '^(stop|rm|network rm|volume rm) ' "$MOCK_TRACE"; then fail 'rerun removed Docker objects'; fi
MOCK_FAIL=ps-volume run_bad 'cannot list Docker resources for the old installation check' "${legacy_args[@]}"
printf 'PASS: offline Docker mock: overrides, origins, rejections, directories, rerun, failures, old-install retirement, host paths kept, credentials\n'

# Resource limits (README: 资源上限): 70 % of the engine's totals, given
# values, the station container's current limits kept, rejections.
lim_data=$work/lim-data
lim_project=pf-station-$(hash_of "$lim_data")
lim=(--scheme http --host localhost --port 3050 --data-dir "$lim_data" --workspace-dir "$work/lim-ws" --offline)
# limits_ok EXPECTED ARGS...: install; the last line and the override carry `cpus=C memory=Mm`.
limits_ok() {
  local expected=$1 cpus memory
  shift
  run_ok "${lim[@]}" "$@"
  [[ $(tail -n1 "$work/output") == "Resources: $expected" ]] || fail "limits: expected $expected, got $(tail -n1 "$work/output")"
  cpus=${expected#cpus=} cpus=${cpus%% *} memory=${expected##*memory=}
  [[ $(grep -E '^    (cpus|mem_limit|memswap_limit): ' "$lim_data/.pf-station/install.override.yaml") == \
     "    cpus: $cpus"$'\n'"    mem_limit: $memory"$'\n'"    memswap_limit: $memory" ]] || fail "limits override for $expected"
  if [[ -n $MOCK_REAL_COMPOSE ]]; then
    python3 - "$MOCK_STATE.compose.json" "$cpus" "${memory%m}" <<'PY'
import json
import sys

station = json.load(open(sys.argv[1]))['services']['station']
cpus, mib = float(sys.argv[2]), int(sys.argv[3])
assert (station['cpus'], station['mem_limit'], station['memswap_limit']) == (cpus, str(mib << 20), str(mib << 20)), station
PY
  fi
}
limits_ok 'cpus=5 memory=11468m'
# Memory is whole MiB before 70 %, as defaultResources in the client: 16387 MiB
# and 1023 KiB give 11470 (not the 11471 of 70 % of the bytes); one CPU stays one.
MOCK_NCPU=1 MOCK_MEMTOTAL=$(((16387 * 1024 + 1023) * 1024)) limits_ok 'cpus=1 memory=11470m'
MOCK_NCPU=3 MOCK_MEMTOTAL=$((2500 << 20)) limits_ok 'cpus=2 memory=2048m'
# Below 2048 MiB in all the default is the 2048 MiB floor; a given limit cannot fit.
MOCK_MEMTOTAL=$((1024 << 20)) limits_ok 'cpus=5 memory=2048m'
MOCK_MEMTOTAL=$((1024 << 20)) run_bad 'install-workstation: 内存只有 1024 MiB，不够设置上限（至少 2048 MiB）。' "${lim[@]}" --memory 2048
limits_ok 'cpus=3 memory=6144m' --cpus 3 --memory 6g
limits_ok 'cpus=8 memory=4096m' --cpus 08 --memory 004096
limits_ok 'cpus=5 memory=6144m' --memory 6144M
limits_ok 'cpus=5 memory=16384m' --memory 16G
# Above the engine's totals: refused before anything is written.
: > "$MOCK_TRACE"
cp -p "$lim_data/.pf-station/install.override.yaml" "$work/lim-before"
run_bad 'install-workstation: CPU 上限须为 1 到 8 之间的整数。' "${lim[@]}" --cpus 9
run_bad 'install-workstation: 内存上限须为 2048 到 16384 之间的整数（MiB）。' "${lim[@]}" --memory 16385
run_bad 'install-workstation: 内存上限须为 2048 到 16384 之间的整数（MiB）。' "${lim[@]}" --memory 17g
cmp -s "$work/lim-before" "$lim_data/.pf-station/install.override.yaml" || fail 'a refused limit changed the override'
if grep -Eqv '^info ' "$MOCK_TRACE"; then fail "a refused limit went past docker info: $(grep -Ev '^info ' "$MOCK_TRACE")"; fi
MOCK_NCPU=x run_bad 'install-workstation: 无法从 Docker 读取服务器的 CPU 核数和内存总量。' "${lim[@]}"
MOCK_MEMTOTAL=0 run_bad 'install-workstation: 无法从 Docker 读取服务器的 CPU 核数和内存总量。' "${lim[@]}"
# The station container's limits (say, from docker update) are kept where no value is given.
world containers c-lim project="$lim_project" service=station nano=2500000000 memory=$((3072 << 20))
: > "$MOCK_TRACE"
limits_ok 'cpus=2.5 memory=3072m'
assert_line "ps -aq --filter label=com.docker.compose.project=$lim_project --filter label=com.docker.compose.service=station" "$MOCK_TRACE"
assert_line 'container inspect --format {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} c-lim' "$MOCK_TRACE"
limits_ok 'cpus=4 memory=3072m' --cpus 4
limits_ok 'cpus=2.5 memory=8192m' --memory 8g
: > "$MOCK_TRACE"
limits_ok 'cpus=2 memory=2048m' --cpus 2 --memory 2048
refute_line 'NanoCpus' "$MOCK_TRACE"
refute_line 'service=station' "$MOCK_TRACE"
# More CPUs than the engine has now are capped; memory is taken in whole MiB.
world containers c-lim project="$lim_project" service=station nano=12000000000 memory=$(((3072 << 20) + 5))
limits_ok 'cpus=8 memory=3072m'
world containers c-lim project="$lim_project" service=station nano=1250000000 memory=0
limits_ok 'cpus=1.25 memory=11468m'
# Kept in hundredths of a CPU: Compose turns `cpus: 22` into 22000001024 (float32).
world containers c-lim project="$lim_project" service=station nano=22000001024 memory=$((3072 << 20))
MOCK_NCPU=32 limits_ok 'cpus=22 memory=3072m'
world containers c-lim project="$lim_project" service=station nano=1000 memory=$((3072 << 20))
limits_ok 'cpus=0.01 memory=3072m'
# A station container without limits (installed before them) gets the default.
world containers c-lim project="$lim_project" service=station
limits_ok 'cpus=5 memory=11468m'
MOCK_FAIL='ps' run_bad 'install-workstation: 无法列出现有的主机容器，读不到它的资源上限。' "${lim[@]}"
MOCK_FAIL=limits run_bad 'install-workstation: 无法读取现有主机容器的资源上限。' "${lim[@]}"
MOCK_FAIL=limits limits_ok 'cpus=6 memory=4096m' --cpus 6 --memory 4096
rm "$MOCK_WORLD/containers/c-lim"
printf 'PASS: resource limits: 70 %% defaults and rounding, given values, units, rejections, current limits kept and capped\n'


if ((!root)); then
  printf 'SKIP: the volume migration needs root (its helper hands copies to uid 1000)\n'
  exit 0
fi

# Migration from a v0.3.0-dev install with the Compose volumes `state` and
# `workspace`: the old station binds two workspaces with --mount; the
# workspace volume holds one more workspace, an attachments directory and the
# empty mount points of the two binds.
mdata=$work/m-data
mws=$work/m-binds
mkdir -m 0700 "$mdata"
mkdir -p "$mws/proj" "$mws/docs"
printf 'bound project\n' > "$mws/proj/README"
chown -R 1000:1000 "$mws"
mproject=pf-station-$(hash_of "$mdata")
state=$MOCK_WORLD/volume-data/${mproject}_state
volume=$MOCK_WORLD/volume-data/${mproject}_workspace
mkdir -p "$state/home/.claude" "$state/sessions/s1" "$state/polyforge-config/polyforge" "$state/polyforge-data" "$state/components" \
  "$volume/scratch-ws/notes" "$volume/.polyforge-attachments" "$volume/proj" "$volume/docs"
printf '{"token":"fixture"}\n' > "$state/home/.claude.json"
printf '{"cwd":"/workspace/proj"}\n' > "$state/sessions/s1/meta.json"
printf '[workspace."/workspace/proj"]\nproject = "p"\n' > "$state/polyforge-config/polyforge/cli.toml"
printf '1234\n' > "$state/polyforge-data/daemon.lock"
ln -s ../sessions "$state/home/sessions-link"
(cd "$state/components" && python3 -c 'import socket; socket.socket(socket.AF_UNIX).bind("control.sock")')
printf 'only in the volume\n' > "$volume/scratch-ws/notes/a.md"
printf 'upload\n' > "$volume/.polyforge-attachments/u.png"
chmod 0600 "$state/home/.claude.json"
chown -R 1000:1000 "$state" "$volume"
chmod 0700 "$state"
world volumes "${mproject}_state" project="$mproject" role=state
world volumes "${mproject}_workspace" project="$mproject" role=workspace
world volumes "${mproject}_caddy-data" project="$mproject" role=caddy-data
world containers c-station project="$mproject" service=station running=yes \
  "wsbind=/workspace/proj"$'\t'"$mws/proj" "wsbind=/workspace/docs"$'\t'"$mws/docs"
# listing PATH: what the migration verifies, without sockets.
listing() { (cd -- "$1" && find . ! -type s -printf '%P %y %m %U:%G %l\n' | sort && find . -type f -print0 | sort -z | xargs -0r sha256sum); }
listing "$state" > "$work/state-before"
listing "$volume" > "$work/volume-before"
migration=(--scheme http --host localhost --port 3040 --data-dir "$mdata" --offline)

# The binds are outside --workspace-dir: stop, print the moves and their common parent.
: > "$MOCK_TRACE"
run_bad 'the old install binds these workspaces from outside --workspace-dir; move them and rerun:' "${migration[@]}" --workspace-dir "$work/m-ws"
assert_line "  mv -T -- $mws/proj $work/m-ws/proj" "$work/output"
assert_line "  mv -T -- $mws/docs $work/m-ws/docs" "$work/output"
assert_line "or keep them in place with --workspace-dir $mws" "$work/output"
# A conflict between the volume and --workspace-dir: stop before stopping the station.
mkdir "$mws/scratch-ws"
printf 'host copy\n' > "$mws/scratch-ws/other.md"
run_bad 'the old workspace volume and --workspace-dir both have these names' "${migration[@]}" --workspace-dir "$mws"
assert_line '  scratch-ws' "$work/output"
refute_line '  proj' "$work/output"
if grep -Eq '^stop ' "$MOCK_TRACE"; then fail 'stopped the station before the migration checks passed'; fi
[[ ! -e $mdata/station && ! -e $mdata/.pf-station/migrated.json && ! -e $mws/.polyforge-migrating ]] || fail 'a refused migration wrote'
rm -r "$mws/scratch-ws"
# Not enough free space: stop before stopping the station.
mkdir "$work/fakebin"
cat > "$work/fakebin/df" <<'DF'
#!/bin/sh
echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
echo 'fake 100 99 1 99% /'
DF
chmod 755 "$work/fakebin/df"
PATH="$work/fakebin:$PATH" run_bad 'not enough free space' "${migration[@]}" --workspace-dir "$mws"
if grep -Eq '^stop ' "$MOCK_TRACE"; then fail 'stopped the station without free space'; fi
# The copy fails: the station is stopped, the volumes unchanged; the rerun completes.
: > "$MOCK_TRACE"
MOCK_FAIL=migrate-copy run_bad 'the migration stopped with the old station stopped' "${migration[@]}" --workspace-dir "$mws"
assert_line 'stop --time 90 c-station' "$MOCK_TRACE"
: > "$MOCK_TRACE"
run_ok "${migration[@]}" --workspace-dir "$mws"
assert_line "Copying the old volumes into $mdata/station and $mws (the old host stops meanwhile)..." "$work/output"
assert_line "Copied the old volumes into $mdata/station and $mws." "$work/output"
assert_line "The old volumes were kept. Once the host works, remove them: docker volume rm ${mproject}_state ${mproject}_workspace" "$work/output"
check_line=$(grep -n -- '-migrate --entrypoint bash' "$MOCK_TRACE" | head -1 | cut -d: -f1)
stop_line=$(grep -n '^stop --time 90 c-station$' "$MOCK_TRACE" | cut -d: -f1)
copy_line=$(grep -n -- '-migrate --entrypoint bash' "$MOCK_TRACE" | tail -1 | cut -d: -f1)
up_line=$(grep -n ' up -d ' "$MOCK_TRACE" | cut -d: -f1)
((check_line < stop_line && stop_line < copy_line && copy_line < up_line)) || fail 'migration steps out of order'
assert_line "-v ${mproject}_state:/old/state:ro,nocopy -v ${mproject}_workspace:/old/workspace:ro,nocopy -v $mdata:/data:ro -v $mws:/workspace:ro" "$MOCK_TRACE"
# The data directory is the state volume as it was, without its socket; the
# workspaces of the volume moved next to the bound ones; the volumes stay.
listing "$mdata/station" > "$work/state-after"
cmp -s "$work/state-before" "$work/state-after" || { diff "$work/state-before" "$work/state-after" >&2 || true; fail 'state copy'; }
[[ ! -e $mdata/station/components/control.sock ]] || fail 'copied a socket'
[[ $(owner_mode "$mdata/station") == '1000:1000 700' && $(stat -c %a "$mdata/station/home/.claude.json") == 600 ]] || fail 'state owner or modes'
[[ $(< "$mws/scratch-ws/notes/a.md") == 'only in the volume' && -f $mws/.polyforge-attachments/u.png ]] || fail 'workspace volume entries'
[[ $(stat -c %u:%g "$mws/scratch-ws/notes/a.md") == 1000:1000 ]] || fail 'workspace entry owner'
[[ $(< "$mws/proj/README") == 'bound project' && -z $(ls -A "$mws/docs") ]] || fail 'bound workspaces changed'
[[ ! -e $mws/.polyforge-migrating && ! -e $mdata/station.migrating ]] || fail 'staging left behind'
[[ $(< "$mdata/.pf-station/migrated.json") == "{\"schema\":1,\"volumes\":[\"${mproject}_state\",\"${mproject}_workspace\"]}" ]] || fail 'migration record'
[[ $(stat -c '%u %a' "$mdata/.pf-station/migrated.json") == "$(id -u) 600" ]] || fail 'migration record owner'
listing "$volume" > "$work/volume-after"
cmp -s "$work/volume-before" "$work/volume-after" || fail 'the old workspace volume changed'
[[ -S $state/components/control.sock && -f $MOCK_WORLD/volumes/${mproject}_state ]] || fail 'the old state volume changed'
assert_line "source: '$mdata/station'" "$mdata/.pf-station/install.override.yaml"
# A rerun is a plain reinstall that repeats the reminder. A helper still
# running from a killed installer (and Docker client) is waited for first.
printf 'after migration\n' > "$mdata/station/home/new"
world containers "${mproject}-migrate" project=none
: > "$MOCK_TRACE"
run_ok "${migration[@]}" --workspace-dir "$mws"
assert_line 'Waiting for the migration helper of an interrupted run to finish...' "$work/output"
assert_line "wait ${mproject}-migrate" "$MOCK_TRACE"
assert_line "rm --force ${mproject}-migrate" "$MOCK_TRACE"
[[ ! -e $MOCK_WORLD/containers/${mproject}-migrate ]] || fail 'leftover helper not removed'
if grep -Eq -- '-migrate --entrypoint|^stop ' "$MOCK_TRACE"; then fail 'rerun migrated again'; fi
assert_line "docker volume rm ${mproject}_state ${mproject}_workspace" "$work/output"
[[ $(< "$mdata/station/home/new") == 'after migration' ]] || fail 'rerun touched the data directory'
rm "$MOCK_WORLD/volumes/${mproject}_state" "$MOCK_WORLD/volumes/${mproject}_workspace"
run_ok "${migration[@]}" --workspace-dir "$mws"
refute_line 'docker volume rm' "$work/output"

# Interrupted runs. (1) During both copies: the partial copies are redone.
rdata=$work/r-data
rws=$work/r-ws
mkdir -m 0700 "$rdata"
mkdir -p "$rws/.polyforge-migrating/copy/partial" "$rdata/station.migrating/junk"
chown -R 1000:1000 "$rws"
rproject=pf-station-$(hash_of "$rdata")
cp -a "$state" "$MOCK_WORLD/volume-data/${rproject}_state"
mkdir -p "$MOCK_WORLD/volume-data/${rproject}_workspace/ws-a" "$MOCK_WORLD/volume-data/${rproject}_workspace/ws-b"
printf 'a\n' > "$MOCK_WORLD/volume-data/${rproject}_workspace/ws-a/f"
printf 'b\n' > "$MOCK_WORLD/volume-data/${rproject}_workspace/ws-b/f"
world volumes "${rproject}_state" project="$rproject" role=state
world volumes "${rproject}_workspace" project="$rproject" role=workspace
resume=(--scheme http --host localhost --port 3041 --data-dir "$rdata" --workspace-dir "$rws" --offline)
run_ok "${resume[@]}"
[[ ! -e $rdata/station/junk && ! -e $rdata/station.migrating && ! -e $rws/.polyforge-migrating && ! -e $rws/partial ]] ||
  fail 'partial copies were not redone'
[[ $(< "$rws/ws-a/f") == a && $(< "$rws/ws-b/f") == b ]] || fail 'resumed workspace copy'
listing "$rdata/station" > "$work/state-after"
cmp -s "$work/state-before" "$work/state-after" || fail 'resumed state copy'
# (2) After the state rename and between two workspace renames: the rest is renamed.
rm "$rdata/.pf-station/migrated.json"
mkdir -p "$rws/.polyforge-migrating/ready"
mv "$rws/ws-b" "$rws/.polyforge-migrating/ready/ws-b"
printf 'changed after the copy\n' > "$rdata/station/home/marker"
: > "$MOCK_TRACE"
run_ok "${resume[@]}"
[[ $(< "$rws/ws-b/f") == b && $(< "$rws/ws-a/f") == a && ! -e $rws/.polyforge-migrating ]] || fail 'resumed renames'
[[ $(< "$rdata/station/home/marker") == 'changed after the copy' ]] || fail 'a finished state copy was redone'
assert_line 'docker volume rm' "$work/output"
printf 'PASS: volume migration: bind checks, conflicts, free space, copy, verification, resume, idempotent rerun, volumes kept\n'
