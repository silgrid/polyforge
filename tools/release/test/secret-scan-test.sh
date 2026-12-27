#!/usr/bin/env bash
# secret-scan of a rehearsal's run directory: the throwaway signing key in its own directory is not a leak, the same
# key in a log is.
# Standalone: needs no release config, no real key, no Docker. Exit 0 when both cases match.
set -uo pipefail
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
KIT=$(cd -- "$HERE/.." && pwd -P)
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
cp "$KIT/../gate/release-public.pem" "$T/scan-public.pem" || exit 1
cat > "$T/release.env" <<CFG
PF_RELEASE_PUBLIC_KEY=$T/scan-public.pem
PF_RELEASE_DATA_DIR=$T/data
PF_RELEASE_DL_ORIGIN=https://scan-dl.invalid
PF_RELEASE_SITE_ORIGIN=https://scan-site.invalid
PF_RELEASE_SIGNING_KEY=$T/no-signing-key.pem
PF_RELEASE_MIRROR=$T/no-mirror
PF_RELEASE_STATE_DIR=$T/no-state
PF_RELEASE_SCRATCH=$T/scratch
PF_RELEASE_VM_HOST=192.0.2.10
PF_RELEASE_VM_PUB_USER=scanpub
PF_RELEASE_VM_PUB_KEY=$T/no-scan-key
CFG
chmod 600 "$T/release.env"
export PF_RELEASE_CONFIG=$T/release.env

pass=0 fail=0
run_case() {   # run_case NAME EXPECT KEY_LINE [LEAK]: KEY_LINE is what the scan reports, LEAK the log the key is copied to
  local name=$1 want=$2 line=$3 leak=${4:-}
  local W=$T/$name/w L=$T/$name/l rc
  mkdir -p "$W/rehearsal-key" "$L"
  openssl genpkey -algorithm ed25519 -out "$W/rehearsal-key/private.pem" 2> /dev/null || exit 1
  openssl pkey -in "$W/rehearsal-key/private.pem" -pubout -out "$W/rehearsal-key/public.pem" || exit 1
  [[ -z $leak ]] || cp "$W/rehearsal-key/private.pem" "$L/$leak"
  env MODE=full VERSION=0.3.0-dev.1 TAG=dev1 PFX=pf286-rh-dev1- W="$W" L="$L" REHEARSAL=1 \
    bash "$KIT/lib/steps/secret-scan.sh" > "$T/$name.log" 2>&1
  rc=$?
  if [[ $rc == "$want" ]] && grep -qxF "私钥命中（日志、脚本）：$line" "$T/$name.log"; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    echo "FAIL $name: expected exit $want and hits: $line; got $rc"
    sed 's/^/    /' "$T/$name.log"
  fi
}
run_case own-key-dir 0 无
run_case leaked-key 1 "$T/leaked-key/l/build.log" build.log
printf '\n通过 %d，失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
