#!/usr/bin/env bash
# Local Android test device for the S0 spike: Redroid (Android 15 x86_64 in a container) plus a private tailnet
# (Headscale 0.29.8 + a tsnet test host) and a direct http host, all on one Docker network. Local testing only.
#
#   s0/redroid.sh up       load binder_linux on the host (needs a privileged throwaway container), start everything
#   s0/redroid.sh status   containers, adb, Headscale nodes
#   s0/redroid.sh down     remove the containers and the network (PURGE=1 also removes the Redroid /data volume)
#
# Env: WORK (default ~/.cache/pf286-s0; certificates, keys and binaries, secrets 0600), HEADSCALE (required by up: the
# headscale_0.29.8 linux_amd64 binary, sha256 checked), ADB_PORT (default 15555, bound to 127.0.0.1 only), REDROID_IMAGE,
# REDROID_PREFIX (default pf286-d26-redroid) and REDROID_NET (the lab's /24 as its first three octets, default
# 172.31.226): a second lab beside the first takes its own prefix, /24, ADB_PORT and WORK (the e2e scripts read the same
# lab from PF_REDROID_PREFIX, PF_REDROID_NET and ADB_PORT, e2e/run_e2e.py). REDROID_CPUS caps the device's CPUs (docker
# run --cpus; default 0 = no cap).
# Names: every container, the network and the /data volume start with the prefix. Nothing else is touched.
#
# binder_linux on this kernel is "[permanent]" (no module_exit): it cannot be rmmod'ed; it stays loaded until the host
# reboots. It does nothing unless something opens /dev/binder* or mounts binderfs.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
WORK=${WORK:-$HOME/.cache/pf286-s0}
HEADSCALE=${HEADSCALE:-}
HEADSCALE_SHA256=4f55dc066924bdc234a4b300c7330df4fbd89d42ba180176b6335d4a3c19759b
ADB_PORT=${ADB_PORT:-15555}
REDROID_IMAGE=${REDROID_IMAGE:-redroid/redroid:15.0.0_64only-latest@sha256:b51bde9cef80f7bd7581148192f2b2f4d41f23c6344cfe88eceeb8ddd67490ee}
P=${REDROID_PREFIX:-pf286-d26-redroid}
N=${REDROID_NET:-172.31.226}
[[ $P =~ ^[a-z0-9][a-z0-9_.-]*$ && $N =~ ^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || { echo 'REDROID_PREFIX must be a Docker name, REDROID_NET a.b.c' >&2; exit 2; }
NET=$P-net SUBNET=$N.0/24 HS_IP=$N.10 TSHOST_IP=$N.11 DIRECT_IP=$N.12 DEV_IP=$N.20
DOMAIN=tse2e.test

log() { printf '[redroid] %s\n' "$*" >&2; }

load_binder() {
  if docker run --rm --name "$P-modcheck" alpine grep -q '^binder_linux ' /proc/modules; then log "binder_linux already loaded"; return; fi
  docker run --rm --name "$P-modprobe" --privileged -v /lib/modules:/lib/modules:ro alpine sh -c \
    'apk add -q kmod zstd >/dev/null && modprobe binder_linux devices=binder,hwbinder,vndbinder && grep "^binder_linux " /proc/modules'
}

certs() {
  mkdir -p "$WORK/secrets/hs" "$WORK/secrets/tshost" "$WORK/ca" "$WORK/bin"
  chmod 700 "$WORK/secrets"
  [[ -s $WORK/ca/ca.crt ]] && return
  local s=$WORK/secrets
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$s/ca.key" -out "$WORK/ca/ca.crt" -days 30 \
    -subj '/CN=pf286 S0 test CA' -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign 2>/dev/null
  sign() { # name key crt san
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$2" -out "$s/$1.csr" -subj "/CN=$1" 2>/dev/null
    printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' "$4" >"$s/$1.ext"
    openssl x509 -req -in "$s/$1.csr" -CA "$WORK/ca/ca.crt" -CAkey "$s/ca.key" -set_serial "0x$(openssl rand -hex 8)" \
      -out "$3" -days 30 -extfile "$s/$1.ext" 2>/dev/null
  }
  sign hs "$s/hs/tls.key" "$s/hs/tls.crt" "IP:$HS_IP"
  sign tshost "$s/tshost/tls.key" "$s/tshost/tls.crt" "DNS:tshost.$DOMAIN"
  python3 "$here/headscale-config.py" "https://$HS_IP" "$DOMAIN" >"$s/hs/config.yaml"
  chmod 600 "$s"/hs/* "$s"/tshost/* "$s/ca.key"
  cat /etc/ssl/certs/ca-certificates.crt "$WORK/ca/ca.crt" >"$WORK/ca/bundle.pem"
}

binaries() {
  : "${HEADSCALE:?set HEADSCALE to the headscale_0.29.8 linux_amd64 binary}"
  echo "$HEADSCALE_SHA256  $HEADSCALE" | sha256sum -c --quiet
  cp "$HEADSCALE" "$WORK/bin/headscale"
  (cd "$here/../tsbridge" && CGO_ENABLED=0 go build -trimpath -o "$WORK/bin/s0-testhost" ./cmd/s0-testhost)
}

up() {
  load_binder
  certs
  binaries
  docker network inspect "$NET" >/dev/null 2>&1 || docker network create --subnet "$SUBNET" "$NET" >/dev/null
  if ! docker inspect "$P-hs" >/dev/null 2>&1; then
    docker run -d --name "$P-hs" --network "$NET" --ip "$HS_IP" -v "$WORK/bin/headscale:/usr/local/bin/headscale:ro" \
      -v "$WORK/secrets/hs:/etc/headscale:ro" --tmpfs /var/lib/headscale --tmpfs /var/run/headscale alpine headscale serve >/dev/null
    for _ in $(seq 30); do docker exec "$P-hs" headscale users list >/dev/null 2>&1 && break; sleep 1; done
    docker exec "$P-hs" headscale users create owner >/dev/null
  fi
  if ! docker inspect "$P-tshost" >/dev/null 2>&1; then
    local uid key
    uid=$(docker exec "$P-hs" headscale users list -o json | python3 -c 'import json,sys; print([u["id"] for u in json.load(sys.stdin) if u["name"]=="owner"][0])')
    key=$(docker exec "$P-hs" headscale preauthkeys create --user "$uid" --expiration 24h -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["key"])')
    (umask 077; printf '%s' "$key" >"$WORK/secrets/tshost.authkey")
    unset key
    docker run -d --name "$P-tshost" --network "$NET" --ip "$TSHOST_IP" -v "$WORK/bin/s0-testhost:/s0-testhost:ro" \
      -v "$WORK/secrets/tshost:/tls:ro" -v "$WORK/ca/bundle.pem:/ca.pem:ro" -v "$WORK/secrets/tshost.authkey:/authkey:ro" \
      -e SSL_CERT_FILE=/ca.pem --tmpfs /state --entrypoint sh alpine -c \
      "TS_AUTHKEY=\$(cat /authkey) exec /s0-testhost -dir /state -hostname tshost -control https://$HS_IP -cert /tls/tls.crt -key /tls/tls.key" >/dev/null
  fi
  docker inspect "$P-direct" >/dev/null 2>&1 || docker run -d --name "$P-direct" --network "$NET" --ip "$DIRECT_IP" \
    -v "$WORK/bin/s0-testhost:/s0-testhost:ro" alpine /s0-testhost -direct :8080 >/dev/null
  if ! docker inspect "$P" >/dev/null 2>&1; then
    docker run -d --name "$P" --privileged --cpus "${REDROID_CPUS:-0}" --network "$NET" --ip "$DEV_IP" -p 127.0.0.1:"$ADB_PORT":5555 -v "$P-data":/data \
      "$REDROID_IMAGE" androidboot.redroid_width=1080 androidboot.redroid_height=2340 androidboot.redroid_dpi=420 \
      androidboot.redroid_gpu_mode=guest >/dev/null
  fi
  adb connect 127.0.0.1:"$ADB_PORT" >/dev/null
  for _ in $(seq 90); do
    [[ $(adb -s 127.0.0.1:"$ADB_PORT" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r') == 1 ]] && break
    adb connect 127.0.0.1:"$ADB_PORT" >/dev/null 2>&1 || true; sleep 2
  done
  status
}

status() {
  docker ps -a --filter name="$P" --format '{{.Names}}\t{{.Status}}'
  # shellcheck disable=SC2016 # expanded by the device shell
  adb -s 127.0.0.1:"$ADB_PORT" shell 'echo android=$(getprop ro.build.version.release) boot=$(getprop sys.boot_completed) webview=$(dumpsys package com.android.webview | grep -m1 versionName)' 2>&1 || true
  docker exec "$P-hs" headscale nodes list -o json 2>/dev/null | python3 -c 'import json,sys
for n in json.load(sys.stdin): print("node", n["given_name"], n["ip_addresses"][0], "online" if n.get("online") else "offline")' || true
}

down() {
  adb disconnect 127.0.0.1:"$ADB_PORT" >/dev/null 2>&1 || true
  for c in "$P" "$P-hs" "$P-tshost" "$P-direct" "$P-pcap"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  docker network rm "$NET" >/dev/null 2>&1 || true
  if [[ ${PURGE:-0} == 1 ]]; then docker volume rm "$P-data" >/dev/null 2>&1 || true; fi
  log "down (binder_linux stays loaded: [permanent] module, unloads only at host reboot)"
}

case ${1:-} in
  up) up ;; down) down ;; status) status ;;
  *) sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d'; exit 2 ;;
esac
