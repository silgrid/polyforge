#!/usr/bin/env bash
# host-smoke.sh: the native host's lifecycle on throwaway Ubuntu hosts with sshd, driven by the client's own headless
# code (host-smoke.ts). Test only: the containers run unprivileged (sshd as PID 1, no sudo), listen on loopback only,
# and are deleted at the end with their image, whatever the outcome.
# Usage: host-smoke.sh --source DIR --commit SHA --pf-artifact DIR --runtime DIR --tailscale DIR --web DIR --hostop FILE --version V
#                      --min-client V --work DIR --prefix NAME
#   --source       a product tree with its dependencies installed (the snapshot): its packer, pf build and client code
#   --pf-artifact  the linux-amd64 pf artifact (aihub, workflows, skills); pf itself is rebuilt per test version
#   --tailscale    the linux-amd64 Tailscale dir (tailscale, tailscaled, LICENSE) of the pinned download; every test
#                  tar carries the three files unchanged — the preflight verifies them, nothing runs the node, and no
#                  test ever logs in
#   --version V    the release version: the three test builds are dev versions of its core a < b < c,
#                  from the same inputs; c's station never becomes ready (the bad candidate)
# The client can install developer builds only, so the release's own tars are not the ones installed here: a and b
# stand for N-1 and N, from the same commit.
# Per account (root, then an ordinary account without sudo, each on a fresh host): install a → upgrade b → c rolls back
# by itself → manual rollback with SSH dropped and the operation killed -9 at each step → two clients rerun one
# interrupted operation at once, one attempt runs it → uninstall keeping data → install again → the built-in AIHub's
# data survived every step; then the supervisor restarts a killed station, start-host replaces a killed supervisor
# (also when two clients ask at once), and a container restart leaves everything stopped until start-host restores it.
# Exit 0 only when both accounts pass.
set -euo pipefail
usage() { sed -n '/^# Usage:/,/^set -euo pipefail$/p' "$0" | sed '$d' >&2; exit 2; }
src='' commit='' artifact='' runtime='' tailscale='' web='' hostop='' version='' min_client='' work='' prefix=''
while (( $# )); do
  [[ $# -ge 2 ]] || usage
  case $1 in
    --source) src=$2 ;; --commit) commit=$2 ;; --pf-artifact) artifact=$2 ;; --runtime) runtime=$2 ;; --tailscale) tailscale=$2 ;;
    --web) web=$2 ;;
    --hostop) hostop=$2 ;; --version) version=$2 ;; --min-client) min_client=$2 ;; --work) work=$2 ;; --prefix) prefix=$2 ;;
    *) usage ;;
  esac
  shift 2
done
for v in src commit artifact runtime tailscale web hostop version min_client work prefix; do [[ -n ${!v} ]] || usage; done
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
image=${prefix}image
say() { printf 'host-smoke: %s\n' "$*"; }
# shellcheck disable=SC2317  # run by the EXIT trap
cleanup() {
  docker rm -f "${prefix}root" "${prefix}ordinary" > /dev/null 2>&1 || true
  docker rmi -f "$image" > /dev/null 2>&1 || true
  rm -f "$work/key" "$work/key.pub"   # this run's only: the hosts that took them are gone
  rm -rf "$work"/art-* "$work/bad"   # unpacked copies of the shipped pf/aihub/hostop (the artifact scan covers the originals)
}
trap cleanup EXIT
rm -rf "$work"
mkdir -p "$work/builds" "$work/node"
# The tar carries the release's Tailscale files unchanged: the preflight verifies them, nothing runs the node.
cp "$tailscale/tailscale" "$tailscale/tailscaled" "$tailscale/LICENSE" "$work/node/"

# 1. the three test builds
test_date=$(date -u +%Y%m%d)
mapfile -t versions < <(cd "$src" && node --input-type=module -e '
  import { parseReleasePayloadVersion } from "./packages/contract/src/release-order.mjs";
  const parsed = parseReleasePayloadVersion(process.argv[1]);
  if (!parsed) throw new Error(`not a release version: ${process.argv[1]}`);
  const core = parsed.anchor.split("-")[0];
  for (const n of [1, 2, 3]) {
    const v = `${core}-dev.${process.argv[2]}.${n}`;
    if (parseReleasePayloadVersion(v)?.kind !== "dev") throw new Error(`not a dev version: ${v}`);
    console.log(v);
  }
' "$version" "$test_date")
(( ${#versions[@]} == 3 )) || { say "no dev versions of $version"; exit 1; }
core=${versions[0]%%-dev.*}
client_version=$core-dev.$test_date.99
for v in "${versions[@]}"; do
  art=$work/art-$v
  cp -a "$artifact" "$art"
  node "$src/apps/pf/scripts/build.mjs" --outfile "$art/pf" --version "$v" --commit "$commit" > "$work/pf-$v.log" 2>&1
  node "$src/apps/station/bundle/native-package.mjs" --unsigned --os linux --arch amd64 --version "$v" \
    --min-client "$min_client" --pf-artifact "$art" --runtime "$runtime" --tailscale "$work/node" --web "$web" --hostop "$hostop" --out "$work/builds" \
    > "$work/package-$v.log" 2>&1 || { say "packing $v failed ($work/package-$v.log)"; exit 1; }
done
bad=polyforge-host-${versions[2]}-linux-amd64.tar
rm -rf "$work/bad" && mkdir "$work/bad"
tar -xf "$work/builds/$bad" -C "$work/bad"
printf 'process.exit(1);\n' > "$work/bad/station/station.mjs"
(cd "$work/bad" && find . -mindepth 1 ! -type d -printf '%P\0' | LC_ALL=C sort -z |
  tar --create --format=ustar --mtime=@0 --owner=0 --group=0 --numeric-owner --no-recursion --null --files-from=- \
    --file "$work/builds/$bad")
(cd "$work/builds" && sha256sum "$bad" > "$bad.sha256")
say "builds: ${versions[*]} (the last one's station exits at once)"

# 2. the host image
docker build -q -t "$image" "$here/host-smoke" > "$work/image.log" 2>&1 || { say "image build failed ($work/image.log)"; exit 1; }
ssh-keygen -q -t ed25519 -N '' -C host-smoke -f "$work/key"

# host NAME USER: a fresh host for one account; prints the driver's config path
host() {
  local name=$prefix$1 user=$2 port home keys channel=/tmp/polyforge-dev-channel i up=''
  docker rm -f "$name" > /dev/null 2>&1 || true
  docker run -d --name "$name" -p 127.0.0.1::22 "$image" > /dev/null
  port=$(docker port "$name" 22/tcp 2> /dev/null | head -n 1 || true)
  port=${port##*:}
  [[ -n $port ]] || { say "$name: sshd port not published" >&2; return 1; }
  for (( i = 0; i < 120; i++ )); do
    if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then up=1; break; fi
    sleep 1
  done
  [[ -n $up ]] || { say "$name: sshd did not accept connections" >&2; return 1; }
  if [[ $user != root ]]; then docker exec "$name" useradd -m -s /bin/bash "$user"; fi
  home=$(docker exec "$name" getent passwd "$user" | cut -d : -f6)
  keys=$home/.ssh
  docker exec "$name" install -d -m 0700 -o "$user" -g "$user" "$keys"
  docker cp "$work/key.pub" "$name:$keys/authorized_keys"
  docker exec "$name" sh -c "chown -R $user:$user '$keys' && chmod 0600 '$keys/authorized_keys'"
  docker exec "$name" mkdir -p "$channel"
  docker cp "$work/builds/." "$name:$channel/"
  docker exec "$name" sh -c "chmod 0755 '$channel' && chmod 0644 '$channel'/*"
  docker exec -d "$name" python3 -m http.server 18080 --bind 127.0.0.1 --directory "$channel" > /dev/null 2>&1
  up=''
  for (( i = 0; i < 50; i++ )); do
    if docker exec "$name" curl -fsS -o /dev/null "http://127.0.0.1:18080/polyforge-host-${versions[0]}-linux-amd64.tar.sha256" 2> /dev/null; then up=1; break; fi
    sleep 0.2
  done
  [[ -n $up ]] || { say "$name: local dev channel did not answer" >&2; return 1; }
  jq -n --arg port "$port" --arg user "$user" --arg key "$(docker exec "$name" cut -d ' ' -f2 /etc/ssh/ssh_host_ed25519_key.pub)" \
    --arg container "$name" --arg client "$client_version" --arg minclient "$min_client" \
    --arg a "${versions[0]}" --arg b "${versions[1]}" --arg c "${versions[2]}" \
    --arg sha_a "$(cut -d ' ' -f1 "$work/builds/polyforge-host-${versions[0]}-linux-amd64.tar.sha256")" \
    --arg sha_b "$(cut -d ' ' -f1 "$work/builds/polyforge-host-${versions[1]}-linux-amd64.tar.sha256")" \
    --arg sha_c "$(cut -d ' ' -f1 "$work/builds/polyforge-host-${versions[2]}-linux-amd64.tar.sha256")" \
    --arg url_base "http://127.0.0.1:18080" --arg work "$work/$1" --arg dir "$work" \
    '{host: "127.0.0.1", port: ($port | tonumber), user: $user, hostKey: $key, privateKey: "\($dir)/key",
      container: $container, clientVersion: $client, minClient: $minclient, urlBase: $url_base,
      versions: {a: $a, b: $b, c: $c}, hashes: {($a): $sha_a, ($b): $sha_b, ($c): $sha_c}, work: $work}' > "$work/$1.json"
  printf '%s\n' "$work/$1.json"
}

rc=0
for account in root:root ordinary:pfsmoke; do
  name=${account%%:*} user=${account#*:}
  cfg=$(host "$name" "$user")
  say "$user on $prefix$name"
  if node --conditions=source \
      --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "$src/tools/release/lib/smoke/host-smoke.ts" "$cfg"; then
    say "$user: pass"
  else
    rc=1
    if [[ $user == root ]]; then state=/var/lib/polyforge/station; else state=/home/$user/.local/state/polyforge/station; fi
    say "$user: FAIL (host logs: $work/$name-logs/)"
    mkdir -p "$work/$name-logs"
    if docker exec "$prefix$name" test -d "$state/host/logs"; then
      docker cp "$prefix$name:$state/host/logs/." "$work/$name-logs/" 2>/dev/null || true
    fi
  fi
  docker rm -f "$prefix$name" > /dev/null 2>&1 || true
done
exit "$rc"
