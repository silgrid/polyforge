#!/usr/bin/env bash
# carries: workstation/migrate-v02/*, workstation/service/migrations.ts, workstation/service/migration-ssh.ts, workstation/service/migration-samehost.ts, workstation/service/import-v02-upload.ts, workstation/service/import-v02-sessions.ts, workstation/service/session-skills.ts, workstation/bundle/package.mjs, client/src/renderer/migration/migration-api.ts
# The v0.2 → v0.3 migration end to end (acceptance ①–④ of lanes/D26-dist/MIG-BRIEF.md), on real components only:
# a v0.2.4 workstation image built from tag v0.2.4, its Pi Web, Pi and Claude, its pf and AIHub; a v0.3 Bundle packed
# by bundle/package.mjs from this tree (its TS pf built from this tree, its AIHub from the G checkout), booted by stage 1; the station's routes
# (「数据迁移」's /api/migrations with the page's own client); this machine's sshd and docker as the old machine the
# v0.3 host pulls the package from; the import/export skills' scripts. Models are a local stand-in (models.mjs) and
# step agents the fake harness (G test/fakepi): nothing leaves the machine. Phases (all by default, or --only a,b):
#   kit       a v0.3 host's 「数据迁移」 「下载导出工具，手动装」 (the kit the v0.2 user uploads, GET /api/migrations/kit)
#   local     v0.2.4 with its built-in AIHub: seed, upload the kit through Pi Web's file browser, export (probe → build),
#             download the package through Pi Web (checked against its .sha256); then a v0.3 host's 「数据迁移」 pulls
#             the package over SSH from the running v0.2.4 container and imports it (①②③)
#   external  the same against a team AIHub the workstation reaches as hub.mige.test: the last AIHub image v0.2.4 works with
#             (--team-hub-image) serves the v0.2.4 side (v0.2.4 has no word for the newer store's draft status), then this build's aihub
#             migrates the store (deploy/sql, as a shared AIHub's upgrade does) and the import reads it
#   v03       v0.3 → v0.3: 「⋯ → 导出」 on one host, 「数据迁移」 (the path typed by hand) on another
# Docker resources are named ${MIGE_PREFIX}* (default pf-migrate-e2e-) and removed on exit unless --keep; v0.3 hosts
# run in `unshare -n -m -p -f` (loopback only; their own /etc/hosts; an /etc/passwd whose root home is a throwaway
# directory, so the sshd host.mjs starts as the old machine never reads or writes the real root's .ssh; for an import,
# /srv the v0.2.4 container's, the remote its repository was pushed to; Docker's own
# /etc mounts of a container this runs in unmounted; /opt/polyforge/node/bin/node, the image's Node that the Bundle's
# bin/pf names in its shebang, is this machine's node on a namespace-only /opt; their processes die with the phase).
# Needs root, Docker with compose, Node 24, Go, git, unshare, sshd (openssh-server), pi (1.4.0+) and claude
# (2.1.326+) on this machine; docker, pi and claude are taken from PATH, else from $HOME/.local/bin.
# Usage: run.sh --g-repo DIR [--g-ref REF] [--work DIR] [--only PHASES] [--keep]
#               [--pf-artifact DIR] [--web DIR] [--fakepi-v03 F] [--fakepi-v024 F] [--v024-image IMAGE] [--team-hub-image IMAGE]
#   --team-hub-image  the external phase's first AIHub, the last one v0.2.4 works with (the release kit passes its
#               pinned MIGE_TEAM_HUB_IMAGE); required with the external phase; taken from this machine's images, never pulled
#   --g-ref     the G commit pf and the fake harness are built from (default HEAD); v0.2.4 always from tag v0.2.4
#   the prebuilt inputs skip their build; built inputs are cached in <work>/build, so phases can run one call at a time
# Exit 0 when no check failed. The report is <work>/report.txt (PASS / FAIL / KNOWN = a defect outside the migration
# that the run works around the way the product tells the owner to), one file per phase in <work>/reports/, evidence
# under <work>/{kit,local,external,v03}/.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
V=$(cd -- "$here/../../.." && pwd -P)
P=${MIGE_PREFIX:-pf-migrate-e2e-}
work='' g='' gref=HEAD only='kit,local,external,v03' keep=no artifact='' web='' fakepi3='' fakepi2='' image=''
hubimage=''
while (($#)); do
  case $1 in
    --g-repo) g=$2; shift 2 ;; --g-ref) gref=$2; shift 2 ;; --work) work=$2; shift 2 ;; --only) only=$2; shift 2 ;; --keep) keep=yes; shift ;;
    --pf-artifact) artifact=$2; shift 2 ;; --web) web=$2; shift 2 ;; --fakepi-v03) fakepi3=$2; shift 2 ;;
    --fakepi-v024) fakepi2=$2; shift 2 ;; --v024-image) image=$2; shift 2 ;; --team-hub-image) hubimage=$2; shift 2 ;;
    *) sed -n '2,30p' "$0" >&2; exit 2 ;;
  esac
done
[[ -n $g || ( -n $artifact && -n $fakepi3 && -n $fakepi2 && -n $image ) ]] || { echo 'run.sh: --g-repo is required (or every prebuilt input)' >&2; exit 2; }
[[ -n $hubimage || ,$only, != *,external,* ]] || { echo 'run.sh: the external phase needs --team-hub-image (the last AIHub image v0.2.4 works with)' >&2; exit 2; }
work=${work:-$(mktemp -d "${TMPDIR:-/tmp}/pf-migrate-e2e.XXXXXX")}
mkdir -p "$work"
work=$(cd -- "$work" && pwd -P)
short=$(mktemp -d /tmp/mige.XXXX)   # v0.3 host state: unix socket paths must stay short
mkdir -p "$work/reports"
report=$work/reports/bundle.txt   # the current phase's report (section)
: > "$report"
say() { printf 'mige: %s\n' "$*" >&2; }
check() { # check NAME CMD...: one PASS/FAIL line in the report
  local name=$1; shift
  if "$@" >/dev/null 2>&1; then echo "PASS $name" | tee -a "$report" >&2; else echo "FAIL $name" | tee -a "$report" >&2; fi
}
section() { report=$work/reports/$1.txt; : > "$report"; }
phase() { [[ ,$only, == *,$1,* ]]; }
kv() { sed -n "s/^$2=//p" "$1" | tail -1; }

cleanup() {
  local status=$?
  if [[ $keep == no ]]; then
    for mode in local external; do
      if [[ -f $work/hostfiles/compose.yaml ]]; then
        # compose.yaml requires PI_WEB_PASSWORD even to take a project down.
        PI_WEB_PASSWORD=x WORKSTATION_IMAGE="$image" docker compose -p "${P}v024-$mode" -f "$work/hostfiles/compose.yaml" -f "$work/override.yaml" \
          --profile aihub down -v >/dev/null 2>&1 || true
      fi
    done
    docker rm -f "${P}models" "${P}hub" >/dev/null 2>&1 || true
    docker network rm "${P}net" >/dev/null 2>&1 || true
    rm -rf "$short"
  fi
  exit "$status"
}
trap cleanup EXIT

# ------------------------------------------------------------------------------------------------ inputs
build=$work/build
mkdir -p "$build"
if [[ -z $artifact ]]; then
  artifact=$build/pf-artifact
  if [[ ! -x $artifact/pf ]]; then
    say "pf from $g $gref"
    mkdir -p "$artifact"
    commit=$(git -C "$g" rev-parse "$gref^{commit}")
    mkdir -p "$build/gsrc" && git -C "$g" archive "$commit" | tar -x -C "$build/gsrc"
    # CONTRACT 附录 D: pf is the TS pf (one JavaScript file, this tree's build) and the AIHub the Go cmd/aihub of the
    # G commit. go:embed needs the built webui (gitignored): take the checkout's own.
    node "$V/../packages/pf-cli/scripts/build.mjs" --outfile "$artifact/pf" --version v0.3.0-dev.0 --commit "$commit" > "$build/pf-build.log"
    cp -a "$g/webui/dist" "$build/gsrc/webui/dist"
    (cd "$build/gsrc" && GOWORK=off CGO_ENABLED=0 go build -trimpath -ldflags "-X github.com/silgrid/polyforge/internal/version.Version=v0.3.0-dev.0 -X github.com/silgrid/polyforge/internal/version.Commit=$commit" -o "$artifact/aihub" ./cmd/aihub)
    git -C "$g" archive "$commit" workflows skills/polyforge skills/output-format | tar -x -C "$artifact"
  fi
fi
if [[ -z $fakepi3 ]]; then
  fakepi3=$build/fakepi-v03
  if [[ ! -x $fakepi3 ]]; then
    [[ -d $build/gsrc ]] || { mkdir -p "$build/gsrc" && git -C "$g" archive "$(git -C "$g" rev-parse "$gref^{commit}")" | tar -x -C "$build/gsrc"; }
    (cd "$build/gsrc" && GOWORK=off CGO_ENABLED=0 go build -trimpath -o "$fakepi3" ./test/fakepi)
  fi
fi
if [[ -z $fakepi2 || -z $image ]]; then
  src=$build/v024src
  if [[ ! -d $src ]]; then mkdir -p "$src" && git -C "$g" archive v0.2.4 | tar -x -C "$src"; fi
  if [[ -z $fakepi2 ]]; then fakepi2=$build/fakepi-v024; [[ -x $fakepi2 ]] || (cd "$src" && GOWORK=off CGO_ENABLED=0 go build -trimpath -o "$fakepi2" ./test/fakepi); fi
  if [[ -z $image ]]; then
    image=${P}v024:local
    if ! docker image inspect "$image" >/dev/null 2>&1; then
      say "building the v0.2.4 workstation image $image (dist/workstation/Containerfile of tag v0.2.4)"
      (cd "$src" && docker build -q -f dist/workstation/Containerfile --build-arg SEED_VERSION=v0.2.4 \
        --build-arg SEED_COMMIT="$(git -C "$g" rev-parse 'v0.2.4^{commit}')" -t "$image" .) > "$build/v024-image.log"
    fi
  fi
fi
if [[ -z $web ]]; then
  web=$build/web
  [[ -s $web/index.html ]] || (cd "$V/client" && npx vite build --config vite.web.config.ts --outDir "$web" --emptyOutDir > "$build/web.log" 2>&1)
fi
release=$build/release
if [[ ! -x $release/bin/pf ]]; then
  say 'packing the Bundle (ephemeral signing key) and unpacking its release tree'
  rm -rf "$build/bundle" "$release"
  (umask 077; node -e "process.stdout.write(require('crypto').generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}))" > "$build/key.pem")
  node "$V/workstation/bundle/package.mjs" --version 0.3.0-dev.0 --channel dev --arch amd64 --pf-artifact "$artifact" \
    --aihub-sha256 "$(sha256sum "$artifact/aihub" | cut -d' ' -f1)" --web "$web" --out "$build/bundle" \
    --published 2026-12-03T00:00:00Z --requires-base 1 --key-name e2e < "$build/key.pem" > /dev/null
  rm -f "$build/key.pem"
  mkdir -p "$release"
  for c in pf station web workflows; do unzip -q "$build/bundle/amd64/components/$c.zip" -d "$release"; done
fi
check 'Bundle: station/migrate-v02 and station/skills/import-v02 are in the release' test -f "$release/station/migrate-v02/export-v02.mjs" -a -f "$release/station/skills/import-v02/SKILL.md"
check 'Bundle: station/pi-extensions/workflow-author/index.ts is in the release' test -f "$release/station/pi-extensions/workflow-author/index.ts"
check 'Bundle: workflows/_authoring/SKILL.md is in the release' test -f "$release/workflows/_authoring/SKILL.md"

printf '127.0.0.1 localhost models.mige.test hub.mige.test\n::1 localhost\n' > "$work/hosts"
# Inside a phase's namespace: the engine's own /etc mounts of a container this script may run in go (Docker's or Kiri's) (the v0.3 host then runs as a
# process on the machine, never naming that container), /etc/hosts and /etc/passwd are this run's, loopback is up.
# The Bundle's bin/pf is a node script for the workstation image: its shebang names the image's private Node
# (bundle/package.mjs PF_SHEBANG, #!/opt/polyforge/node/bin/node). Where this machine has none, /opt in the namespace
# becomes a tmpfs ($3, an empty directory) holding the machine's own /opt entries, bound back, and polyforge/node/bin/node,
# a link to the node this runs on; the machine's /opt is never written.
# shellcheck disable=SC2016
ns_setup='for m in $(awk '"'"'$5 ~ /^\/etc\/(hostname|hosts|resolv\.conf)$/ && $4 ~ /\/(containers|kiri)\/[0-9a-f]{64}\// {print $5}'"'"' /proc/self/mountinfo); do umount "$m" || exit 1; done
mount --bind "$1" /etc/hosts && mount --bind "$2" /etc/passwd && ip link set lo up || exit 1
if [ -n "${MIGE_SRV:-}" ]; then
  [ -d /srv ] || { echo "mige: no /srv on this machine to put the repository remote on" >&2; exit 1; }
  mount --bind "$MIGE_SRV" /srv || exit 1
fi
if [ ! -e /opt/polyforge/node/bin/node ]; then
  [ ! -e /opt/polyforge ] || { echo "mige: /opt/polyforge on this machine has no node/bin/node" >&2; exit 1; }
  mount -t tmpfs -o mode=755 mige-opt "$3" || exit 1
  for e in /opt/* /opt/.[!.]*; do
    n=${e##*/}
    if [ -L "$e" ]; then ln -s "$(readlink "$e")" "$3/$n"
    elif [ -d "$e" ]; then mkdir "$3/$n" && mount --rbind "$e" "$3/$n"
    elif [ -e "$e" ]; then : > "$3/$n" && mount --bind "$e" "$3/$n"
    fi || exit 1
  done
  mkdir -p "$3/polyforge/node/bin" && ln -s "$(node -p process.execPath)" "$3/polyforge/node/bin/node" && mount --rbind "$3" /opt || exit 1
fi
shift 3
exec node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "$@"'
srv=''  # a directory the namespace shows at /srv (the import phases' repository remote), or none
netns() { # netns OUT-DIR COMMAND host.mjs-args...: one v0.3 phase in its own network, mount and pid namespace
  local out=$1 machine rc=0; shift
  # Root's home in the namespace (the old machine's, host.mjs Machine): a fresh directory, named by a copy of /etc/passwd.
  machine=$(mktemp -d "$short/machine.XXXX")
  sed "s#^root:\([^:]*\):0:0:\([^:]*\):[^:]*:#root:\1:0:0:\2:$machine:#" /etc/passwd > "$machine.passwd"
  grep -q "^root:[^:]*:0:0:[^:]*:$machine:" "$machine.passwd" || { echo "FAIL $1: no root entry in /etc/passwd to point at $machine" | tee -a "$report" >&2; return 1; }
  mkdir -p "$short/opt"
  MIGE_SRV=$srv unshare -n -m -p -f --mount-proc sh -c "$ns_setup" sh "$work/hosts" "$machine.passwd" "$short/opt" \
    "$here/host.mjs" "$@" --release "$release" --fakepi "$fakepi3" --machine "$machine" --out "$out" 2> "$out.log" || rc=$?
  grep '^mige-host: \(PASS\|FAIL\|KNOWN\)' "$out.log" | sed 's/^mige-host: //' | tee -a "$report" >&2
  if ((rc != 0)) && ! grep -q '^mige-host: FAIL' "$out.log"; then
    echo "FAIL $1: host.mjs exited $rc before reporting a check (see $out.log)" | tee -a "$report" >&2
  fi
  ((rc == 0)) && ! grep -q '^mige-host: FAIL' "$out.log"
}

# ------------------------------------------------------------------------------------------------ kit
if phase kit || phase local || phase external; then
  if [[ ! -s $work/kit/export-v02-kit.tar.gz ]]; then
    say 'phase kit'
    section kit
    mkdir -p "$work/kit"
    netns "$work/kit" kit --work "$short/kit" || true
  fi
fi

# ------------------------------------------------------------------------------------------------ v0.2.4 side
docker_up() {
  docker network inspect "${P}net" >/dev/null 2>&1 || docker network create "${P}net" >/dev/null
  if ! docker inspect "${P}models" >/dev/null 2>&1; then
    mkdir -p "$work/client"
    docker run -d --name "${P}models" --network "${P}net" --network-alias models.mige.test -v "$here:/e2e:ro" -v "$work/client:/work" \
      --entrypoint node "$image" /e2e/models.mjs --port 8080 --log /work/models-v024.jsonl >/dev/null
  fi
  if [[ ! -f $work/hostfiles/compose.yaml ]]; then
    mkdir -p "$work/hostfiles"
    docker run --rm --name "${P}hostfiles" --entrypoint tar "$image" -C /opt/polyforge/host-files -cf - . | tar -x -C "$work/hostfiles"
    printf 'services:\n  workstation:\n    ports: !reset []\n    networks:\n      mige: {}\nnetworks:\n  mige:\n    name: %snet\n    external: true\n' "$P" > "$work/override.yaml"
  fi
}

v024_phase() { # v024_phase local|external → <work>/<mode>/{facts.json,package…}
  local mode=$1 dir=$work/$1 proj=${P}v024-$1 c ip
  mkdir -p "$dir" "$work/client/$mode"
  docker_up
  local -a env=(WORKSTATION_IMAGE="$image" PI_WEB_ALLOWED_HOSTS= WORKSTATION_AIHUB_SERVER= WORKSTATION_AIHUB_KEY= WORKSTATION_AIHUB_PROJECT=)
  # The project stays up for the v0.3 import (its container is where 数据迁移 finds the package): v024_down after it.
  head -c 24 /dev/urandom | base64 | tr -d '/+=\n' > "$work/client/$mode/pw"
  env+=(PI_WEB_PASSWORD="$(cat "$work/client/$mode/pw")")
  if [[ $mode == external ]]; then
    rm -rf "$dir/hub-data" "$dir/hub-key"; mkdir -m 700 "$dir/hub-data" "$dir/hub-key"
    docker run --rm --pull never -v "$dir/hub-data:/data" -v "$dir/hub-key:/key" --entrypoint /aihub "$hubimage" init --data-dir /data \
      --key-out /key/key --email=team@e2e.invalid --display-name=Team --role=admin --project=team --key-name=mige > "$dir/hub-init.log" 2>&1
    docker run -d --pull never --name "${P}hub" --network "${P}net" --network-alias hub.mige.test -v "$dir/hub-data:/data" \
      --entrypoint /aihub "$hubimage" -data-dir /data -listen 0.0.0.0:8421 >/dev/null
    env+=(WORKSTATION_AIHUB_SERVER=http://hub.mige.test:8421 WORKSTATION_AIHUB_KEY="$(cat "$dir/hub-key/key")" WORKSTATION_AIHUB_PROJECT=team)
  fi
  # Empty volumes: a project left by an earlier run of the same prefix goes first.
  (cd "$work/hostfiles" && env "${env[@]}" docker compose -p "$proj" -f compose.yaml -f "$work/override.yaml" --profile aihub down -v) > "$dir/compose.log" 2>&1
  (cd "$work/hostfiles" && env "${env[@]}" docker compose -p "$proj" -f compose.yaml -f "$work/override.yaml" --profile aihub up -d) >> "$dir/compose.log" 2>&1
  c=$(cd "$work/hostfiles" && env "${env[@]}" docker compose -p "$proj" -f compose.yaml -f "$work/override.yaml" --profile aihub ps -q workstation)
  docker exec "$c" mkdir -p /opt/mige /root/mige-proj
  docker cp "$here/v024.sh" "$c:/opt/mige/v024.sh" && docker cp "$fakepi2" "$c:/opt/mige/fakepi" && docker cp "$here/lane" "$c:/opt/mige/lane"
  docker exec -e MIGE_MODE="$mode" "$c" sh /opt/mige/v024.sh prepare 2> "$dir/prepare.log"
  ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"${P}net\").IPAddress}}" "$c")
  client() { docker exec -e PIWEB="http://$ip:30141" -e PWFILE="/work/$mode/pw" "${P}models" sh /e2e/piweb-client.sh "$@"; }
  client login 2> "$dir/client.log"
  client probe-dir /workspace > "$dir/probe-dir-before.txt" 2>> "$dir/client.log"
  client sessions /root/mige-proj > "$dir/piweb-sessions.txt" 2>> "$dir/client.log"
  docker exec -e MIGE_MODE="$mode" "$c" sh /opt/mige/v024.sh seed > "$dir/seed.txt" 2> "$dir/seed.log"
  # The kit: downloaded from 数据迁移 ① of a v0.3 host, uploaded with Pi Web's file browser, installed by the export skill's steps.
  cp "$work/kit/export-v02-kit.tar.gz" "$work/client/$mode/"
  client upload "/work/$mode/export-v02-kit.tar.gz" /root > "$dir/kit-upload.txt" 2>> "$dir/client.log"
  docker exec "$c" sh /opt/mige/v024.sh install-kit /root/export-v02-kit.tar.gz "$(cut -d' ' -f1 < "$work/kit/export-v02-kit.sha256")" > "$dir/kit-install.txt" 2>> "$dir/seed.log"
  local cats=sessions,files,repos
  [[ $mode == local ]] && cats=sessions,files,repos,work-items,memories,capsules
  docker exec -e MIGE_MODE="$mode" "$c" sh /opt/mige/v024.sh export "$cats" raw/20261201T000000Z-logs-ab12,sessions/20261202T000000Z-s1 > "$dir/export.txt" 2> "$dir/export.log"
  docker cp "$c:/opt/mige/probe.json" "$dir/probe.json"; docker cp "$c:/opt/mige/build.json" "$dir/build.json"
  # The remote .repo/demo was pushed to (v024.sh seed: /srv/mige/demo.git in the container), for the v0.3 host to reach
  # at the same path, as a team's git server stays reachable: package v2 clones a repository from its remote, then
  # adds the unpushed commits from its bundle.
  rm -rf "$dir/srv" && mkdir -p "$dir/srv" && docker cp "$c:/srv/mige" "$dir/srv/mige"
  local pkg; pkg=$(kv "$dir/export.txt" package)
  client probe-dir /workspace > "$dir/probe-dir-after.txt" 2>> "$dir/client.log"
  # Download the package and its .sha256 with Pi Web's file browser, where the export put them.
  mkdir -p "$work/client/$mode/download"
  client download "$pkg" "/work/$mode/download/$(basename "$pkg")" > "$dir/download.txt" 2>> "$dir/client.log"
  client download "$pkg.sha256" "/work/$mode/download/$(basename "$pkg").sha256" >> "$dir/download.txt" 2>> "$dir/client.log"
  if [[ $(sed -n 's/^download_status=//p' "$dir/download.txt" | sort -u) != 200 ]]; then
    # Where the default output is out of the file browser's reach, the user exports into HOME instead.
    say "$mode: Pi Web could not download $pkg ($(tr '\n' ' ' < "$dir/download.txt")); exporting again with --out /root/mige-export"
    docker exec -e MIGE_MODE="$mode" "$c" sh /opt/mige/v024.sh export "$cats" raw/20261201T000000Z-logs-ab12,sessions/20261202T000000Z-s1 /root/mige-export > "$dir/export-home.txt" 2> "$dir/export-home.log"
    docker cp "$c:/opt/mige/build.json" "$dir/build-home.json"
    pkg=$(kv "$dir/export-home.txt" package)
    cp "$dir/export-home.txt" "$dir/export.txt"
    rm -f "$work/client/$mode/download/"*
    client download "$pkg" "/work/$mode/download/$(basename "$pkg")" > "$dir/download-home.txt" 2>> "$dir/client.log"
    client download "$pkg.sha256" "/work/$mode/download/$(basename "$pkg").sha256" >> "$dir/download-home.txt" 2>> "$dir/client.log"
  fi
  cp "$work/client/$mode/download/"* "$dir/"
  local file
  file=$dir/$(basename "$pkg")
  # ① checks on what the v0.2.4 side produced.
  check "① $mode: Pi Web created a Pi session and a Claude session" test -n "$(kv "$dir/piweb-sessions.txt" piweb_claude)"
  check "① $mode: the kit went in through Pi Web's file browser upload" grep -qx upload_status=200 "$dir/kit-upload.txt"
  check "① $mode: probe listed every category it can export" node -e '
    const p=JSON.parse(require("fs").readFileSync(process.argv[1]));const a=p.categories.filter(c=>c.available).map(c=>c.name);
    const want=process.argv[2]==="local"?["sessions","files","repos","work-items","memories","capsules"]:["sessions","files","repos"];
    process.exit(want.every(n=>a.includes(n))&&p.sessions.pi+p.sessions.claude>=4?0:1)' "$dir/probe.json" "$mode"
  check "① $mode: probe named the credential files it leaves out" node -e '
    const p=JSON.parse(require("fs").readFileSync(process.argv[1]));const c=p.excluded.credentials.join(" ");
    process.exit(["/.ssh","/.git-credentials","/.config/gh","/cli.toml","/models.json",".env","deploy.pem"].every(n=>c.includes(n))?0:1)' "$dir/probe.json"
  check "① $mode: the package is downloadable with Pi Web's file browser and matches its .sha256" sh -c "cd '$dir' && sha256sum -c '$(basename "$file").sha256'"
  check "① $mode: the package is marked as a test run's (manifest test=migrate-e2e), so a 数据迁移 page lists it apart" sh -c "tar -xzOf '$file' manifest.json | node -e 'let s=\"\";process.stdin.on(\"data\",c=>s+=c).on(\"end\",()=>process.exit(JSON.parse(s).test===\"migrate-e2e\"?0:1))'"
  check "① $mode: no credential file and no credential bytes in the package" sh -c "grep -qx credential_found=no '$dir/export.txt' && ! tar -tzf '$file' | grep -E '(^|/)(\\.ssh/|\\.env$|\\.git-credentials|hosts\\.yml|auth\\.json|models\\.json|settings\\.json|cli[^/]*\\.toml|deploy\\.pem|machine-key)'"
  node -e '
    const fs=require("fs"),[dir,mode,pkg]=process.argv.slice(1),kv=f=>Object.fromEntries(fs.readFileSync(f,"utf8").split("\n").filter(l=>l.includes("=")).map(l=>[l.slice(0,l.indexOf("=")),l.slice(l.indexOf("=")+1)]));
    fs.writeFileSync(dir+"/facts.json",JSON.stringify({mode,...kv(dir+"/seed.txt"),...kv(dir+"/piweb-sessions.txt"),...kv(dir+"/export.txt"),package:pkg,
      container:process.argv[4],container_package:process.argv[5],
      list_before:kv(dir+"/probe-dir-before.txt").list_status,list_after:kv(dir+"/probe-dir-after.txt").list_status,download:fs.readFileSync(dir+"/download.txt","utf8").trim()},null,2))' "$dir" "$mode" "$file" "$c" "$pkg"
  docker rm -f "${P}hub" >/dev/null 2>&1 || true
  if [[ $mode == external ]]; then
    # The team AIHub upgraded to this release before the import, as a shared AIHub is upgraded ahead of its hosts.
    "$release/station/aihub/aihub" migrate --data-dir "$dir/hub-data" > "$dir/hub-migrate.log" 2>&1
    check "② external: this release's aihub migrates the team AIHub's store from $hubimage (deploy/sql, ending up to date)" \
      grep -qx 'aihub migrate: up to date' "$dir/hub-migrate.log"
  fi
}
v024_down() { # v024_down MODE: the v0.2.4 project of MODE removed with its volumes (unless --keep)
  [[ $keep == no && -f $work/hostfiles/compose.yaml ]] || return 0
  PI_WEB_PASSWORD=x WORKSTATION_IMAGE="$image" docker compose -p "${P}v024-$1" -f "$work/hostfiles/compose.yaml" -f "$work/override.yaml" \
    --profile aihub down -v >> "$work/$1/compose.log" 2>&1 || true
}

for mode in local external; do
  phase "$mode" || continue
  section "$mode"
  say "phase $mode: v0.2.4"
  set +e; (set -e; v024_phase "$mode"); rc=$?; set -e
  ((rc == 0)) || echo "FAIL $mode: the v0.2.4 phase stopped (exit $rc; see $work/$mode/*.log)" | tee -a "$report" >&2
  if [[ -f $work/$mode/facts.json ]]; then
    say "phase $mode: v0.3 import"
    args=(import --mode "$mode" --facts "$work/$mode/facts.json" --work "$short/$mode")
    [[ $mode == external ]] && args+=(--hub-data "$work/$mode/hub-data" --hub-key "$work/$mode/hub-key/key")
    mkdir -p "$work/$mode/v03"
    srv=$work/$mode/srv
    netns "$work/$mode/v03" "${args[@]}" || true
    srv=''
  fi
  v024_down "$mode"
done

if phase v03; then
  say 'phase v03: v0.3 → v0.3'
  section v03
  mkdir -p "$work/v03"
  netns "$work/v03" v03 --work "$short/v03" || true
fi

# The whole report: every phase that has run in this work dir (one call per phase is fine).
report=$work/report.txt
for name in bundle kit local external v03; do
  [[ -f $work/reports/$name.txt ]] && { echo "## $name"; cat "$work/reports/$name.txt"; }
done > "$report"
pass=$(grep -c '^PASS' "$report" || true)
fail=$(grep -c '^FAIL' "$report" || true)
known=$(grep -c '^KNOWN' "$report" || true)
say "$pass passed, $fail failed, $known known defect(s) worked around — $report"
[[ $fail == 0 ]]
