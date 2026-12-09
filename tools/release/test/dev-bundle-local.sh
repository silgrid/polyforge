#!/usr/bin/env bash
# All inputs, keys and both distribution targets are local fixtures.
# shellcheck disable=SC2016
set -euo pipefail
kit=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
envelope=$kit/../../apps/workstation/channel/envelope.mjs
cli=$kit/dev-bundle-local.sh
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
ws=$t/dev-work
public=$t/public
published=2026-12-09T00:00:00Z
v1=0.3.0-rc.4.dev.1 v2=0.3.0-rc.4.dev.2 v3=0.3.0-rc.4.dev.3 v4=0.3.0-rc.4.dev.4
mkdir -p "$t/home" "$t/bin" "$t/input"
export HOME=$t/home XDG_CONFIG_HOME=$t/home/config PF_RELEASE_CONFIG=$t/must-not-load TRACE=$t/network
for f in curl ssh rsync wget ossutil; do
  printf '#!/bin/sh\necho "$0" >> "$TRACE"\nexit 90\n' > "$t/bin/$f"
  chmod +x "$t/bin/$f"
done
export PATH=$t/bin:$PATH
for ch in dev rc stable; do
  mkdir -p "$public/channels/$ch/bundle/amd64"
  printf '%s public pointer\n' "$ch" > "$public/channels/$ch/index.json"
  printf '%s public data\n' "$ch" > "$public/channels/$ch/bundle/amd64/manifest.json"
done
fingerprint() { (cd "$public" && find . -type f -print0 | sort -z | xargs -0 sha256sum); }
fingerprint > "$t/public.before"
umask 077
for k in new wrong; do
  openssl genpkey -algorithm ed25519 -out "$t/$k.pem"
  openssl pkey -in "$t/$k.pem" -pubout -out "$t/$k.pub"
done
keyid=$(node "$envelope" key-id --name devbundle --public-key "$t/new.pub")
run() { timeout 12 bash "$cli" "$@"; }
no() {
  local reason=$1 rc=0
  shift
  run "$@" > "$t/refusal" 2>&1 || rc=$?
  if [[ $rc != 1 ]] || ! grep -Fq -- "$reason" "$t/refusal"; then
    printf 'expected refusal (%s), exit %s\n' "$reason" "$rc" >&2
    head -8 "$t/refusal" >&2
    exit 1
  fi
  printf 'exit %s: %s\n' "$rc" "$reason"
}
fixture() {   # package.mjs output shape, synthetic component bytes
  local v=$1 a n
  for a in amd64 arm64; do
    mkdir -p "$t/input/$a/components"
    for n in pf station web workflows; do printf '%s %s %s\n' "$v" "$a" "$n" > "$t/input/$a/components/$n.zip"; done
  done
  node --input-type=module - "$t/input" "$v" "$published" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const [root, version, published] = process.argv.slice(2);
for (const arch of ['amd64', 'arm64']) {
  const components = ['pf', 'station', 'web', 'workflows'].map(name => {
    const bytes = readFileSync(`${root}/${arch}/components/${name}.zip`);
    return {name, size: bytes.length, expanded: bytes.length, tree: '0'.repeat(64), sha256: createHash('sha256').update(bytes).digest('hex')};
  });
  writeFileSync(`${root}/${arch}/payload-${version}.json`, JSON.stringify({schema:2, kind:'bundle', channel:'dev',
    version, platform:`linux/${arch}`, published, requires:{base:1}, stage0:2, security:false, components}));
}
JS
}
assert_live() {
  local v=$1 a payload f
  local live=$ws/download/development
  payload=$(node "$envelope" verify --public-key "$t/new.pub" --key-id "$keyid" --channel dev --kind channel-index --version "$v" "$live/index.json")
  jq -e --arg v "$v" '.live == {"bundle/amd64":$v,"bundle/arm64":$v}' <<< "$payload" > /dev/null
  for a in arm64 amd64; do
    f=$live/bundle/$a/manifest.json
    cmp "$f" "$live/bundle/$a/manifest-$v.json"
    payload=$(node "$envelope" verify --public-key "$t/new.pub" --key-id "$keyid" --kind bundle --channel dev --version "$v" "$f")
    jq -e --arg p "linux/$a" '.platform == $p' <<< "$payload" > /dev/null
    while read -r sha; do [[ $(sha256sum < "$live/blobs/sha256/$sha") == "$sha  -" ]]; done < <(jq -r '.components[].sha256' <<< "$payload")
    if node "$envelope" verify --public-key "$t/wrong.pub" "$f" > /dev/null 2>&1; then exit 1; fi
  done
  printf 'verified Bundle amd64 + arm64 and index: %s\n' "$v"
}
no 'workspace already exists' init "$public" "$t/new.pub" "$keyid"
no 'development key pin does not match' init "$ws" "$t/wrong.pub" "$keyid"
grep -F '{"channel":"dev","origins":' "$kit/../../apps/workstation/boot/CONTRACT.md" | jq -er '.publicKeyPem' > "$t/legacy.pub"
legacy_pin=$(node "$envelope" key-id --name devbundle --public-key "$t/legacy.pub")
no 'legacy public signing key' init "$ws" "$t/legacy.pub" "$legacy_pin"
no 'expected a public key PEM' init "$ws" "$t/new.pem" "$keyid"
run init "$ws" "$t/new.pub" "$keyid"
(
  exec 9< "$ws"
  flock -n 9
  rc=0
  run promote "$ws" "$v1" > "$t/locked" 2>&1 || rc=$?
  [[ $rc == 1 && ! -s $t/locked && ! -e $ws/download/development ]]
)
echo 'exit 1: workspace lock already held'
fixture "$v1"
no 'not this public key' stage "$ws" "$v1" "$t/input" < "$t/wrong.pem"
rm "$t/input/arm64/payload-$v1.json"
no 'arm64' stage "$ws" "$v1" "$t/input" < "$t/new.pem"
fixture "$v1"
printf 'wrong bytes' >> "$t/input/amd64/components/pf.zip"
no 'not the signed component' stage "$ws" "$v1" "$t/input" < "$t/new.pem"
fixture "$v1"
run stage "$ws" "$v1" "$t/input" < "$t/new.pem"
[[ ! -e $ws/download/development ]]
run promote "$ws" "$v1"
assert_live "$v1"
run rollback "$ws" "$v1"
[[ ! -e $ws/download/development ]]
run resume "$ws" "$v1"
assert_live "$v1"
target=$t/target
contract=$t/approved.json
legacy=$public/channels/dev
snapshot=$(timeout 5 bash "$kit/dev-target.sh" snapshot "$legacy")
node --input-type=module - "$contract" "$t/new.pub" "$keyid" "$snapshot" "$v1" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const [out, pub, keyId, legacySha256, version] = process.argv.slice(2);
writeFileSync(out, JSON.stringify({schema:1, transport:'alibaba-vm-caddy', origin:'https://dl.polyforge.silgrid.ai',
  prefix:'/channels/dev', vmRoot:'/srv/polyforge-development', publicKeyPem:readFileSync(pub,'utf8'), keyId,
  version, commit:'1'.repeat(40), approvalRef:'fixture-owner-approval',
  handover:{hostCount:1, migrated:true, legacyEntryUnused:true, legacySha256,
    migrationEvidence:'fixture-migration', rollbackEvidence:'fixture-rollback', gatesEvidence:'fixture-gates'}}));
JS
jq '.handover.migrated=false' "$contract" > "$t/unconfirmed.json"
if timeout 5 bash "$kit/dev-target.sh" init "$target" "$t/unconfirmed.json" "$legacy" > "$t/refusal" 2>&1; then exit 1; fi
[[ ! -e $target ]]
cp "$legacy/index.json" "$t/old-index"
printf 'drift' >> "$legacy/index.json"
if timeout 5 bash "$kit/dev-target.sh" init "$target" "$contract" "$legacy" > "$t/refusal" 2>&1; then exit 1; fi
[[ ! -e $target ]]
cp "$t/old-index" "$legacy/index.json"
timeout 5 bash "$kit/dev-target.sh" init "$target" "$contract" "$legacy"
mkdir -p "$t/http/channels"
ln -s "$target/current" "$t/http/channels/dev"
cp "$ws/download/development/index.json" "$t/local-index"
timeout 12 bash "$kit/dev-target.sh" publish "$target" "$contract" "$(readlink -f "$ws/download/development")"
cmp "$t/local-index" "$target/current/index.json"
[[ $(stat -c %a "$(dirname "$(readlink -f "$target/current")")") == 755 ]]
[[ $(stat -c %a "$target/current/index.json") == 644 ]]
timeout 12 bash "$kit/dev-target.sh" verify "$target" "$contract"
printf 'drift' >> "$legacy/index.json"
if timeout 12 bash "$kit/dev-target.sh" verify "$target" "$contract" > "$t/refusal" 2>&1; then exit 1; fi
cmp "$t/local-index" "$target/current/index.json"
cp "$t/old-index" "$legacy/index.json"
timeout 5 bash "$kit/dev-target.sh" rollback "$target" "$contract"
cmp "$legacy/index.json" "$target/current/index.json"
timeout 12 bash "$kit/dev-target.sh" publish "$target" "$contract" "$(readlink -f "$ws/download/development")"
fixture "$v2"
run stage "$ws" "$v2" "$t/input" < "$t/new.pem"
# Supply intact file hashes but an invalid signature to exercise post-promote verification in the private generation.
u=$ws/stages/$v2/upload
idx=$u/files/dl/channels/dev/index.json
cp "$idx" "$t/index.good"
cp "$u/PROMOTE.json" "$t/promote.good"
jq -c '.signature |= (if startswith("A") then "B" else "A" end) + .[1:]' "$t/index.good" > "$idx"
jq --arg sha "$(sha256sum < "$idx" | cut -c1-64)" --argjson size "$(stat -c %s "$idx")" \
  '(.items[] | select(.path == "dl/channels/dev/index.json")) |= (.sha256 = $sha | .size = $size)' "$t/promote.good" > "$u/PROMOTE.json"
before=$(readlink "$ws/download/development")
no 'signature does not verify' promote "$ws" "$v2"
[[ $(readlink "$ws/download/development") == "$before" ]]
assert_live "$v1"
cp "$t/index.good" "$idx"
cp "$t/promote.good" "$u/PROMOTE.json"
run resume "$ws" "$v2"
assert_live "$v2"
run resume "$ws" "$v2"
jq --arg v "$v2" '.version=$v' "$contract" > "$t/approved2.json"
cp -a "$(readlink -f "$ws/download/development")" "$t/bad-delivery"
printf 'invalid' > "$t/bad-delivery/index.json"
if timeout 12 bash "$kit/dev-target.sh" publish "$target" "$t/approved2.json" "$t/bad-delivery" > "$t/refusal" 2>&1; then exit 1; fi
cmp "$t/local-index" "$target/current/index.json"
timeout 12 bash "$kit/dev-target.sh" publish "$target" "$t/approved2.json" "$(readlink -f "$ws/download/development")"
cmp "$ws/download/development/index.json" "$t/http/channels/dev/index.json"
for arch in amd64 arm64; do
  cmp "$ws/download/development/bundle/$arch/manifest.json" "$t/http/channels/dev/bundle/$arch/manifest.json"
done
timeout 5 bash "$kit/dev-target.sh" rollback "$target" "$t/approved2.json"
cmp "$t/local-index" "$target/current/index.json"
echo 'final /channels/dev mapping: real distributor bytes, failed publish unchanged, rollback verified'
newer_manifest=$ws/download/development/bundle/amd64/manifest-$v2.json
cp "$newer_manifest" "$t/newer.manifest"
no 'not the active development version' rollback "$ws" "$v1"
run rollback "$ws" "$v2"
assert_live "$v1"
cmp "$t/newer.manifest" "$newer_manifest"
fixture "$v3"
run stage "$ws" "$v3" "$t/input" < "$t/new.pem"
fixture "$v4"
run stage "$ws" "$v4" "$t/input" < "$t/new.pem"
run promote "$ws" "$v3"
assert_live "$v3"
no 'different development pointer set' resume "$ws" "$v4"
assert_live "$v3"
rc=0
timeout 5 bash "$kit/dev-release.sh" bundle --channel dev --version "$v1" > "$t/production" 2>&1 || rc=$?
[[ $rc == 1 ]]
grep -Fq '尚未接通分发' "$t/production"
echo 'exit 1: production remains blocked'
fingerprint > "$t/public.after"
cmp "$t/public.before" "$t/public.after"
[[ ! -e $TRACE ]]
echo 'legacy dev, rc, stable trees unchanged; no network command invoked'
