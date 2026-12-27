#!/usr/bin/env bash
# stage.mjs (vm/lib/stage.mjs): the client items (mac-app with its DMG, linux-client), --site-builder building the home
# page from this upload's envelopes (V/site/build.mjs) in the same process (its files as site/, no SHA256SUMS), the
# reading rule of the page (a section shows the newest of its channel and the more stable ones), the aihub series and
# the site-only stage. A throwaway key on the test channel only.
# shellcheck disable=SC2016  # bash -c and node -e bodies expand their own $1…
set -uo pipefail
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../../lib/common.sh
. "$HERE/../../lib/common.sh"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { local name=$1; shift; if ("$@") > "$T/out" 2>&1; then pass=$((pass + 1)); printf 'ok   %s\n' "$name"; else fail=$((fail + 1)); printf 'FAIL %s\n' "$name"; sed 's/^/     /' "$T/out" | tail -n 8; fi; }
no() { local name=$1; shift; if ("$@") > "$T/out" 2>&1; then fail=$((fail + 1)); printf 'FAIL %s（应失败）\n' "$name"; else pass=$((pass + 1)); printf 'ok   %s\n' "$name"; fi; }
refuses() {   # refuses NAME TEXT CMD...: CMD fails and says TEXT (the refusal is the one meant, not any failure)
  local name=$1 text=$2; shift 2
  if ("$@") > "$T/out" 2>&1; then fail=$((fail + 1)); printf 'FAIL %s（应失败）\n' "$name"
  elif grep -qF -- "$text" "$T/out"; then pass=$((pass + 1)); printf 'ok   %s\n' "$name"
  else fail=$((fail + 1)); printf 'FAIL %s（失败了，但没说「%s」）\n' "$name" "$text"; sed 's/^/     /' "$T/out" | tail -n 4; fi
}
ENV=$LIB/envelope.mjs
openssl genpkey -algorithm ed25519 -out "$T/key.pem" 2> /dev/null
openssl pkey -in "$T/key.pem" -pubout -out "$T/pub.pem"
mkdir -p "$T/mirror"
head -c 2000 /dev/urandom > "$T/mac.zip"
head -c 3000 /dev/urandom > "$T/linux.tar.gz"
items() {   # items FILE: a mac-app and a linux-client item of 0.3.0-dev.26 on the test channel
  jq -n --arg m "$T/mac.zip" --arg l "$T/linux.tar.gz" '{channel: "test", version: "0.3.0-dev.26", items: [
    {kind: "mac-app", file: $m, name: "Polyforge-0.3.0-dev.26-arm64.zip", payload: {arch: "arm64", minMacOS: "14.0", signing: "adhoc"}},
    {kind: "linux-client", arch: "amd64", file: $l, name: "Polyforge-0.3.0-dev.26-linux-amd64.tar.gz", payload: {security: false}}]}' > "$1"
}
build() {   # build OUT ITEMS [extra]
  local out=$1 items=$2
  shift 2
  node "$STAGE_MJS" build --input "$items" --mirror "$T/mirror" --out "$out" --run 20261202T000000Z-test-0-3-0-dev-26 \
    --envelope "$ENV" --key-name test --public-key "$T/pub.pem" --published 2026-12-02T00:00:00Z "$@" < "$T/key.pem"
}
items "$T/items.json"
ok 'mac + Linux 客户端 + site builder：stage 成功' build "$T/o1" "$T/items.json" --site-builder "$APPS/site/build.mjs"
U=$T/o1/upload/files
ok 'Linux 客户端进 linux-client/linux-amd64/，信封 kind linux-client、platform linux/amd64' bash -c '
  cmp "$2" "$1/upload/files/dl/channels/test/linux-client/linux-amd64/Polyforge-0.3.0-dev.26-linux-amd64.tar.gz" &&
  jq -e ".kind == \"linux-client\" and .platform == \"linux/amd64\" and .file == \"Polyforge-0.3.0-dev.26-linux-amd64.tar.gz\" and .security == false" \
    "$1/payloads/linux-client-linux-amd64-manifest-0.3.0-dev.26.json"' _ "$T/o1" "$T/linux.tar.gz"
ok '索引的 live 含 linux-client/linux-amd64 与 mac' bash -c 'jq -e ".live[\"linux-client/linux-amd64\"] == \"0.3.0-dev.26\" and .live.mac == \"0.3.0-dev.26\"" "$1/plan.json"' _ "$T/o1"
ok '主页文件随同上传，install-mac.sh 钉住本次 mac zip 的 sha256，Linux 卡指向 latest，没有 SHA256SUMS' bash -c '
  test -s "$1/site/index.html" && grep -q "$(sha256sum < "$2" | cut -c1-64)" "$1/site/install-mac.sh" && test ! -e "$1/site/SHA256SUMS" &&
  grep -q "/channels/test/linux-client/linux-amd64/latest\" download>" "$1/site/index.html"' _ "$U" "$T/mac.zip"
ok '主页文件在 plan 的指针里（最后上线）' bash -c 'jq -e ".pointers | has(\"site/install-mac.sh\") and has(\"site/index.html\")" "$1/plan.json"' _ "$T/o1"
jq '.items |= map(select(.kind != "mac-app"))' "$T/items.json" > "$T/items-nomac.json"
no 'site builder 没有 mac 信封（本次与镜像目录都没有）：拒绝' build "$T/o5" "$T/items-nomac.json" --site-builder "$APPS/site/build.mjs"
for kind in bundle-envelope base installer deps key; do
  jq --arg k "$kind" '.items += [{kind: $k, arch: "amd64", file: "/dev/null"}]' "$T/items.json" > "$T/items-$kind.json"
  refuses "不再有的条目 $kind：拒绝" "unknown item kind $kind" build "$T/o-$kind" "$T/items-$kind.json"
done

# Mac DMG: a mac-app item's "dmg" goes up beside the zip in mac/ and stage names it in the payload as dmg {file, size,
# sha256}; the page built from that envelope offers it at mac/latest.dmg, install-mac.sh keeps the zip.
dmg=$T/Polyforge-0.3.0-dev.26-arm64.dmg
head -c 3000 /dev/urandom > "$dmg"
jq --arg d "$dmg" '(.items[] | select(.kind == "mac-app")) += {dmg: $d}' "$T/items.json" > "$T/items-dmg.json"
ok 'mac-app 带 dmg：stage 成功' build "$T/o6" "$T/items-dmg.json" --site-builder "$APPS/site/build.mjs"
ok 'DMG 与 zip 同在 mac/，payload 的 dmg 是它的 file、size、sha256；主页按钮指 latest.dmg，install-mac.sh 仍钉 zip' bash -c '
  d=$1/upload/files/dl/channels/test/mac; cmp "$2" "$d/Polyforge-0.3.0-dev.26-arm64.dmg" &&
  jq -e --arg s "$(sha256sum < "$2" | cut -c1-64)" --argjson n "$(stat -c %s "$2")" \
    ".dmg == {file: \"Polyforge-0.3.0-dev.26-arm64.dmg\", size: \$n, sha256: \$s} and .file == \"Polyforge-0.3.0-dev.26-arm64.zip\"" "$1/payloads/mac-manifest-0.3.0-dev.26.json" &&
  grep -q "/channels/test/mac/latest.dmg\" download>" "$1/upload/files/site/index.html" &&
  grep -q "^PF_FILE=.Polyforge-0.3.0-dev.26-arm64.zip.$" "$1/upload/files/site/install-mac.sh"' _ "$T/o6" "$dmg"

# The reading rule on the public channels (one key named dev): an rc release whose mirror already has a newer release
# mac app shows that one in the rc section; the release section its own; install-mac.sh is rc's.
mkdir -p "$T/mirror-pub/dl/channels/release/mac"
jq -cn '{schema:2,kind:"mac-app",channel:"release",version:"0.3.1",published:"2026-12-02T00:00:00Z",arch:"arm64",
  file:"Polyforge-0.3.1-arm64.zip",size:1,sha256:("c"*64),minMacOS:"14.0",signing:"adhoc"}' > "$T/rel-payload.json"
node "$ENV" sign --name dev "$T/rel-payload.json" "$T/mirror-pub/dl/channels/release/mac/manifest.json" < "$T/key.pem" > /dev/null
jq '.channel = "rc" | .version = "0.3.1-rc.1" | .items |= map(.name |= sub("0.3.0-dev.26"; "0.3.1-rc.1"))' "$T/items.json" > "$T/items-pub.json"
ok '读取规则：rc 一栏取 rc 与更稳定的 release 里最新的 Mac 应用（这里是 release 的 0.3.1），Linux 客户端取本次 rc 的' bash -c '
  node "$1" build --input "$2" --mirror "$3" --out "$4" --run 20261202T000000Z-rc-0-3-1-rc-1 --envelope "$5" --key-name dev \
    --public-key "$6" --published 2026-12-02T00:00:00Z --site-builder "$7" < "$8" > /dev/null || exit 1
  s=$4/upload/files/site
  jq -e ".key | startswith(\"dev-\")" "$4/upload/files/dl/channels/rc/mac/manifest.json" > /dev/null &&
  cmp "$s/install-mac.sh" "$s/install-mac-rc.sh" && grep -q "^PF_VERSION=.0.3.1.$" "$s/install-mac-rc.sh" && grep -q "^PF_CHANNEL=.release.$" "$s/install-mac-rc.sh" &&
  grep -q "/channels/release/mac/latest\" download>" "$s/index.html" && grep -q "/channels/rc/linux-client/linux-amd64/latest\" download>" "$s/index.html"' \
  _ "$STAGE_MJS" "$T/items-pub.json" "$T/mirror-pub" "$T/o-pub" "$ENV" "$T/pub.pem" "$APPS/site/build.mjs" "$T/key.pem"
mkdir -p "$T/mirror-empty"
ok '读取规则：镜像目录是空的（404 跳过）→ rc 一栏用本次的，没有 release 的脚本' bash -c '
  node "$1" build --input "$2" --mirror "$3" --out "$4" --run 20261202T000000Z-rc-0-3-1-rc-1 --envelope "$5" --key-name dev \
    --public-key "$6" --published 2026-12-02T00:00:00Z --site-builder "$7" < "$8" > /dev/null || exit 1
  s=$4/upload/files/site
  cmp "$s/install-mac.sh" "$s/install-mac-rc.sh" && test ! -e "$s/install-mac-release.sh" && grep -q "^PF_VERSION=.0.3.1-rc.1.$" "$s/install-mac-rc.sh"' \
  _ "$STAGE_MJS" "$T/items-pub.json" "$T/mirror-empty" "$T/o-rconly" "$ENV" "$T/pub.pem" "$APPS/site/build.mjs" "$T/key.pem"
for ch in stable; do
  jq --arg c "$ch" '.channel = $c' "$T/items.json" > "$T/items-$ch.json"
  refuses "没有 $ch 频道：拒绝" "channel $ch not allowed" build "$T/o-$ch" "$T/items-$ch.json"
done
cp "$dmg" "$T/not-a-dmg.zip"
jq --arg d "$T/not-a-dmg.zip" '(.items[] | select(.kind == "mac-app")) += {dmg: $d}' "$T/items.json" > "$T/items-dmg-name.json"
no 'dmg 的文件名不是 .dmg：拒绝' build "$T/o7" "$T/items-dmg-name.json"
jq '(.items[] | select(.kind == "mac-app") | .payload) += {dmg: {file: "x.dmg", size: 1, sha256: "0"}}' "$T/items.json" > "$T/items-dmg-payload.json"
no 'payload 自带 dmg：拒绝（只由 stage 按上传的文件填）' build "$T/o8" "$T/items-dmg-payload.json"
jq --arg d "$dmg" '(.items[] | select(.kind == "linux-client")) += {dmg: $d}' "$T/items.json" > "$T/items-dmg-linux.json"
no '别的系列带 dmg：拒绝' build "$T/o9" "$T/items-dmg-linux.json"
jq '(.items[] | select(.kind == "linux-client")) |= del(.arch)' "$T/items.json" > "$T/items-linux-noarch.json"
no 'linux-client 不写 arch：拒绝' build "$T/o10" "$T/items-linux-noarch.json"
jq '(.items[] | select(.kind == "mac-app")) += {arch: "arm64"}' "$T/items.json" > "$T/items-mac-arch.json"
no 'mac 条目写 arch：拒绝（mac 的 arch 在 payload 里）' build "$T/o12" "$T/items-mac-arch.json"

# aihub/amd64, aihub/arm64: a shared AIHub's image archive and its deploy package, one envelope per arch
# naming both; imageId, manifestDigest and the aihub executable's sha256 come from the run, the deploy entry from stage.
head -c 4000 /dev/urandom > "$T/aihub-amd64.tar.zst"
head -c 4100 /dev/urandom > "$T/aihub-arm64.tar.zst"
mkdir -p "$T/kit"; head -c 500 /dev/urandom > "$T/kit/polyforge-aihub-deploy-0.3.0-dev.26.tar.gz"
aihub_items() {   # aihub_items OUT JQ-FILTER: items.json plus both aihub items, then FILTER
  jq --arg a "$T/aihub-amd64.tar.zst" --arg r "$T/aihub-arm64.tar.zst" --arg d "$T/kit/polyforge-aihub-deploy-0.3.0-dev.26.tar.gz" \
    --arg i "sha256:$(printf 'a%.0s' {1..64})" --arg m "sha256:$(printf 'b%.0s' {1..64})" --arg x "$(printf 'c%.0s' {1..64})" '
    .items += [
      {kind: "aihub", arch: "amd64", file: $a, name: "polyforge-aihub-0.3.0-dev.26-amd64.tar.zst", deploy: $d,
       payload: {imageId: $i, manifestDigest: $m, aihub: {sha256: $x}}},
      {kind: "aihub", arch: "arm64", file: $r, name: "polyforge-aihub-0.3.0-dev.26-arm64.tar.zst", deploy: $d,
       payload: {imageId: $i, manifestDigest: $m, aihub: {sha256: $x}}}] | '"$2" "$T/items.json" > "$1"
}
aihub_items "$T/items-aihub.json" .
ok 'aihub 两个架构：stage 成功' build "$T/o20" "$T/items-aihub.json"
ok 'aihub：信封 kind aihub、platform 按架构、带 imageId/manifestDigest/aihub.sha256 与 stage 写的 deploy；两个文件都进 aihub/<arch>/' bash -c '
  for arch in amd64 arm64; do
    p=$1/payloads/aihub-$arch-manifest-0.3.0-dev.26.json
    jq -e --arg arch "$arch" --arg d "$(sha256sum < "$3" | cut -c1-64)" ".kind == \"aihub\" and .platform == \"linux/\(\$arch)\" and
      .file == \"polyforge-aihub-0.3.0-dev.26-\(\$arch).tar.zst\" and (.imageId | startswith(\"sha256:\")) and (.manifestDigest | startswith(\"sha256:\")) and
      (.aihub.sha256 | length) == 64 and .deploy == {file: \"polyforge-aihub-deploy-0.3.0-dev.26.tar.gz\", size: 500, sha256: \$d}" "$p" || exit 1
    cmp "$2/aihub-$arch.tar.zst" "$1/upload/files/dl/channels/test/aihub/$arch/polyforge-aihub-0.3.0-dev.26-$arch.tar.zst" || exit 1
    cmp "$3" "$1/upload/files/dl/channels/test/aihub/$arch/polyforge-aihub-deploy-0.3.0-dev.26.tar.gz" || exit 1
    test -f "$1/upload/files/dl/channels/test/aihub/$arch/manifest.json" || exit 1
  done
  jq -e ".live[\"aihub/amd64\"] == \"0.3.0-dev.26\" and .retained[\"aihub/arm64\"] == [\"0.3.0-dev.26\"]" "$1/plan.json"' _ "$T/o20" "$T" "$T/kit/polyforge-aihub-deploy-0.3.0-dev.26.tar.gz"
ok 'aihub：pf-channel 收下这次上传，retain 与 pf-channel prune 对 aihub 的保留一致、留着部署包' bash -c '
  mkdir -p "$2/incoming" && cp -a "$1/upload" "$2/incoming/20261202T000000Z-test-0-3-0-dev-26" &&
  PF_CHANNEL_ROOT=$2 python3 -I "$4" promote 20261202T000000Z-test-0-3-0-dev-26 --confirm 0.3.0-dev.26 > /dev/null &&
  node "$3" retain --root "$2" --channel test > "$2/retain.json" && PF_CHANNEL_ROOT=$2 python3 -I "$4" prune test --dry-run > "$2/prune.json" &&
  jq -e "(.keep | index(\"dl/channels/test/aihub/arm64/polyforge-aihub-deploy-0.3.0-dev.26.tar.gz\"))" "$2/retain.json" &&
  [[ $(jq -S .retained "$2/retain.json") == "$(jq -S .retained "$2/prune.json")" ]]' _ "$T/o20" "$T/aihub-root" "$STAGE_MJS" "$PF_CHANNEL"
aihub_items "$T/items-aihub-nodeploy.json" '(.items[] | select(.kind == "aihub" and .arch == "arm64")) |= del(.deploy)'
refuses 'aihub 不带部署包：拒绝' 'aihub/arm64: no deploy package' build "$T/o21" "$T/items-aihub-nodeploy.json"
aihub_items "$T/items-aihub-noarch.json" '(.items[] | select(.kind == "aihub" and .arch == "arm64")) |= del(.arch)'
refuses 'aihub 不写 arch：拒绝' 'aihub: arch undefined' build "$T/o22" "$T/items-aihub-noarch.json"
for field in imageId manifestDigest aihub; do
  aihub_items "$T/items-aihub-no-$field.json" "(.items[] | select(.kind == \"aihub\" and .arch == \"amd64\")) |= del(.payload.$field)"
  refuses "aihub 的 payload 缺 $field：拒绝" 'aihub/amd64: payload needs imageId' build "$T/o23-$field" "$T/items-aihub-no-$field.json"
done
aihub_items "$T/items-aihub-deploy-set.json" '(.items[] | select(.kind == "aihub" and .arch == "amd64")).payload.deploy = {file: "x"}'
refuses 'aihub 的 payload 自己写 deploy：拒绝（由 stage 写）' 'payload field deploy is set by stage' build "$T/o24" "$T/items-aihub-deploy-set.json"
aihub_items "$T/items-aihub-name.json" '(.items[] | select(.kind == "aihub" and .arch == "amd64")).name = "polyforge-aihub-0.3.0-dev.26-arm64.tar.zst"'
refuses 'aihub 存档名与版本、架构不符：拒绝' 'aihub: file name polyforge-aihub-0.3.0-dev.26-arm64.tar.zst' build "$T/o25" "$T/items-aihub-name.json"
cp "$T/kit/polyforge-aihub-deploy-0.3.0-dev.26.tar.gz" "$T/other-deploy.tar.gz"
aihub_items "$T/items-aihub-kitname.json" '(.items[] | select(.kind == "aihub" and .arch == "amd64")).deploy = "'"$T/other-deploy.tar.gz"'"'
refuses 'aihub 部署包名不是 polyforge-aihub-deploy-<版本>.tar.gz：拒绝' 'deploy package other-deploy.tar.gz' build "$T/o26" "$T/items-aihub-kitname.json"

# stage.mjs site (home page only, SITEONLY): a live channel = o1's upload promoted by pf-channel into a mirror; the page
# is rebuilt from its live envelopes by a copy of V/site (SV) that the cases edit. No key on stdin, nothing signed.
M=$T/live
mkdir -p "$M/incoming"
cp -a "$T/o1/upload" "$M/incoming/20261202T000000Z-test-0-3-0-dev-26"
pfc_at "$M" promote 20261202T000000Z-test-0-3-0-dev-26 --confirm 0.3.0-dev.26 > /dev/null
ok 'retain（prune-vm 的独立实现）与 pf-channel prune 对 Linux 客户端的保留一致' bash -c '
  node "$1" retain --root "$2" --channel test > "$3/retain.json" && PF_CHANNEL_ROOT=$2 python3 -I "$4" prune test --dry-run > "$3/prune.json" &&
  jq -e ".retained[\"linux-client/linux-amd64\"] == [\"0.3.0-dev.26\"] and (.keep | index(\"dl/channels/test/linux-client/linux-amd64/Polyforge-0.3.0-dev.26-linux-amd64.tar.gz\"))" "$3/retain.json" &&
  [[ $(jq -S .retained "$3/retain.json") == "$(jq -S .retained "$3/prune.json")" ]]' _ "$STAGE_MJS" "$M" "$T" "$PF_CHANNEL"
ok 'versionCmp：共用版本向量，保持 stage 的既有版本语法' node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  const [, , stage, vectors] = process.argv;
  const { retainedSet, versionCmp } = await import(stage);
  const { ordered } = JSON.parse(readFileSync(vectors, "utf8"));
  const versions = ordered.map(([v, tag]) => { assert.throws(() => versionCmp(tag, "0.3.0")); return v; });
  const admitted = versions.filter(v => v.includes("-") || !v.includes(".dev."));
  for (const v of versions.filter(v => !admitted.includes(v))) assert.throws(() => versionCmp(v, "0.3.0"));
  for (const [i, a] of admitted.entries()) for (const [j, b] of admitted.entries()) {
    assert.equal(versionCmp(a, b), Math.sign(i - j), `${a} vs ${b}`);
  }
  const mixed = ["0.3.0-alpha", "0.3.0-rc.4.dev.2", "0.3.0-rc.4", "0.3.0-rc.4.alpha", "0.3.0-rc.4.dev.0"];
  assert.deepEqual([...mixed].reverse().sort(versionCmp), mixed);
  const rc = [1, 2, 3, 8, 9, 10, 11].map(n => `0.3.0-rc.${n}`);
  const manifests = { mac: Object.fromEntries(rc.map(v => [v, { file: `${v}.zip` }])) };
  const ordinary = retainedSet("test", manifests, { mac: rc[0] }, { mac: [rc[1], rc[0]] });
  assert.deepEqual(ordinary.retained.mac, [...rc].reverse());
' _ "$STAGE_MJS" "$REPO/conformance/tables/release-versions.json"

stage_order() (   # stage_order VERSION LIVE SERIES: mock only the locally mirrored signed pointer or index
  local version=$1 live=$2 series=$3
  local root=$T/order/$series-$version dir kind pointer
  if [[ $series == index ]]; then dir=$root/dl/channels/test; kind=channel-index; pointer=index.json
  else dir=$root/dl/channels/test/mac; kind=mac-app; pointer=manifest.json; fi
  mkdir -p "$dir" || return
  jq -cn --arg v "$live" --arg k "$kind" '{schema:2, kind:$k, channel:"test", version:$v, published:"2026-12-02T00:00:00Z"}' > "$root/payload.json" || return
  node "$ENV" sign --name test "$root/payload.json" "$dir/$pointer" < "$T/key.pem" > /dev/null || return
  jq -n --arg v "$version" --arg f "$T/mac.zip" '{channel:"test",version:$v,items:[{kind:"mac-app",file:$f,name:"Polyforge-\($v)-arm64.zip",payload:{arch:"arm64"}}]}' > "$root/items.json" || return
  node "$STAGE_MJS" build --input "$root/items.json" --mirror "$root" --out "$T/order-out-$series-$version" \
    --run 20261202T000000Z-test-order --envelope "$ENV" --key-name test --public-key "$T/pub.pem" \
    --published 2026-12-02T00:00:00Z < "$T/key.pem"
)
ok 'stage：普通 RC 可前进' stage_order 0.3.0-rc.10 0.3.0-rc.9 mac
refuses 'stage：普通 RC 防降级' 'mac: live is 0.3.0-rc.10, 0.3.0-rc.9 is not newer' stage_order 0.3.0-rc.9 0.3.0-rc.10 mac
ok 'stage：RC 可替换开发版指针（仅合成 test）' stage_order 0.3.0-rc.4 0.3.0-rc.4.dev.2 mac
refuses 'stage：index 拒绝从 RC 退回开发号' 'index: live is 0.3.0-rc.4, 0.3.0-rc.4.dev.2 is not newer' stage_order 0.3.0-rc.4.dev.2 0.3.0-rc.4 index
ok 'retain：普通 RC 和开发号均按预期保留，且与 Python promoter 一致' bash -c '
  set -e
  root=$1; mkdir -p "$root/dl/channels/test/mac"
  for v in 0.3.0-rc.3 0.3.0-rc.3.1 0.3.0-rc.4.dev.1 0.3.0-rc.4.dev.2 0.3.0-rc.4.dev.10 0.3.0-rc.4 0.3.0-rc.10; do
    jq -cn --arg v "$v" '\''{schema:2,kind:"mac-app",channel:"test",version:$v,published:"2026-12-02T00:00:00Z",file:"fixture.zip",size:1,sha256:("a"*64)}'\'' > "$root/payload.json"
    node "$3" sign --name test "$root/payload.json" "$root/dl/channels/test/mac/manifest-$v.json" < "$4" > /dev/null
  done
  node "$2" retain --root "$root" --channel test > "$root/retain.json"
  PF_CHANNEL_ROOT=$root python3 -I "$5" prune test --dry-run > "$root/prune.json"
  jq -e '\''.retained.mac == ["0.3.0-rc.10","0.3.0-rc.4","0.3.0-rc.4.dev.10","0.3.0-rc.4.dev.2","0.3.0-rc.4.dev.1"]'\'' "$root/retain.json"
  [[ $(jq -S .retained "$root/retain.json") == "$(jq -S .retained "$root/prune.json")" ]]' _ "$T/rc-retain" "$STAGE_MJS" "$ENV" "$T/key.pem" "$PF_CHANNEL"
SV=$T/sv/apps
mkdir -p "$SV" "$T/sv/tools/release/lib" "$T/sv/packages/contract" "$T/sv/node_modules/@polyforge"
cp -a "$APPS/site" "$SV/site"
cp "$LIB/envelope.mjs" "$T/sv/tools/release/lib/"
cp -a "$REPO/packages/contract/src" "$T/sv/packages/contract/"
cp "$REPO/packages/contract/package.json" "$T/sv/packages/contract/"
ln -s ../../packages/contract "$T/sv/node_modules/@polyforge/contract"
site_only() {   # site_only OUT [MIRROR]: stage.mjs site with SV's builder, stdin closed (no key can be read)
  node "$STAGE_MJS" site --mirror "${2:-$M}" --channel test --out "$1" --run 20261202T000001Z-test-site-0-3-0-dev-26 \
    --site-builder "$SV/site/build.mjs" --public-key "$T/pub.pem" < /dev/null
}
ok 'site：线上主页与重建相同 → stage 成功' site_only "$T/s1"
ok 'site：无变化 → noop（plan.noop、没有 upload/）' bash -c '
  jq -e ".noop == true and .siteOnly == true and (.pointers | length) == 0 and .files == {} and (.site.unchanged | length) == 8" "$1/plan.json" && test ! -e "$1/upload"' _ "$T/s1"
printf '\n/* siteonly test */\n' >> "$SV/site/src/style.css"
mkdir -p "$M/site/old"; printf 'x\n' > "$M/site/old/gone.html"
ok 'site：改了 style.css → stage 成功' site_only "$T/s2"
ok 'site：只改了 style.css → 只上传 site/style.css' bash -c '
  [[ $(jq -c "[.items[].path]" "$1/upload/PROMOTE.json") == "[\"site/style.css\"]" ]] &&
  [[ $(cd "$1/upload/files" && find . -type f) == ./site/style.css ]] && grep -q "siteonly test" "$1/upload/files/site/style.css"' _ "$T/s2"
ok 'site：plan 只有 site/ 指针、files 为空、版本 = 线上 index、changed/liveOnly 如实' bash -c '
  jq -e ".siteOnly and (.noop | not) and (.pointers | keys) == [\"site/style.css\"] and .files == {} and .version == \"0.3.0-dev.26\"
    and .site.changed == [\"style.css\"] and .site.added == [] and .site.liveOnly == [\"old/gone.html\"]" "$1/plan.json" &&
  jq -e ".version == \"0.3.0-dev.26\" and .channel == \"test\"" "$1/upload/PROMOTE.json"' _ "$T/s2"
cp -a "$T/s2/upload" "$M/incoming/20261202T000001Z-test-site-0-3-0-dev-26"
pfc_at "$M" promote 20261202T000001Z-test-site-0-3-0-dev-26 --dry-run > "$T/s2-dry.json"
ok 'site：pf-channel 接受这个 run（dry-run 只有 replace site/style.css）' bash -c '
  [[ $(jq -c "[.actions[] | [.action, .path]]" "$1") == "[[\"replace\",\"site/style.css\"]]" ]]' _ "$T/s2-dry.json"
no 'site：输出目录已存在 → 拒绝' site_only "$T/s2"
# A site file pf-channel published that the build does not write is removed (PROMOTE.json remove, the
# plan's site.remove); one it never published (old/gone.html, put there by hand) stays live only, and so does an export
# skill an older page build published (export-v02/<sha256>.tar: older hosts still name it). legacy.html and that kit — provenance-ok: legacy.html is the fixture's own file name
# are published through pf-channel first, as an older page build would have.
OLD_KIT=export-v02/$(printf 'old kit\n' | sha256sum | cut -c1-64).tar
mkdir -p "$M/incoming/20261202T000002Z-test-legacy/files/site/export-v02"
printf 'legacy\n' > "$M/incoming/20261202T000002Z-test-legacy/files/site/legacy.html"
printf 'old kit\n' > "$M/incoming/20261202T000002Z-test-legacy/files/site/$OLD_KIT"
jq -n --arg s "$(printf 'legacy\n' | sha256sum | cut -c1-64)" --arg k "$(printf 'old kit\n' | sha256sum | cut -c1-64)" --arg kp "site/$OLD_KIT" \
  '{schema: 1, run: "20261202T000002Z-test-legacy", channel: "test", version: "0.3.0-dev.26",
  items: [{path: "site/legacy.html", sha256: $s, size: 7}, {path: $kp, sha256: $k, size: 8}]}' > "$M/incoming/20261202T000002Z-test-legacy/PROMOTE.json"
pfc_at "$M" promote 20261202T000002Z-test-legacy --confirm 0.3.0-dev.26 > /dev/null
ok 'site：发布过而这次不再生成的 legacy.html → remove；手放的 old/gone.html 与旧的导出 skill 只在线上（保留）' bash -c '
  node "$1" site --mirror "$2" --channel test --out "$3" --run 20261202T000003Z-test-site-0-3-0-dev-26 --site-builder "$4" \
    --public-key "$5" < /dev/null &&
  jq -e --arg k "$6" ".noop == false and .site.remove == [\"legacy.html\"] and .site.liveOnly == [\$k, \"old/gone.html\"]" "$3/plan.json" &&
  jq -e ".remove == [\"site/legacy.html\"]" "$3/upload/PROMOTE.json"' _ "$STAGE_MJS" "$M" "$T/s5" "$SV/site/build.mjs" "$T/pub.pem" "$OLD_KIT"
cp -a "$T/s5/upload" "$M/incoming/20261202T000003Z-test-site-0-3-0-dev-26"
ok 'site：pf-channel 的 dry-run 列出 remove site/legacy.html（最后一步），promote 后它不在了，old/gone.html 与旧的导出 skill 还在' bash -c '
  PF_CHANNEL_ROOT=$1 python3 -I "$2" promote 20261202T000003Z-test-site-0-3-0-dev-26 --dry-run > "$3" &&
  [[ $(jq -r ".actions[-1] | \"\(.action) \(.path)\"" "$3") == "remove site/legacy.html" ]] &&
  PF_CHANNEL_ROOT=$1 python3 -I "$2" promote 20261202T000003Z-test-site-0-3-0-dev-26 --confirm 0.3.0-dev.26 > /dev/null &&
  test ! -e "$1/site/legacy.html" -a -f "$1/site/old/gone.html" -a -f "$1/site/$4"' _ "$M" "$PF_CHANNEL" "$T/s5-dry.json" "$OLD_KIT"
ok 'site：删完再跑 → 没有可删的，noop' bash -c '
  node "$1" site --mirror "$2" --channel test --out "$3" --run 20261202T000004Z-test-site-0-3-0-dev-26 --site-builder "$4" \
    --public-key "$5" < /dev/null && jq -e ".noop == true and .site.remove == []" "$3/plan.json" && test ! -e "$3/upload"' \
  _ "$STAGE_MJS" "$M" "$T/s6" "$SV/site/build.mjs" "$T/pub.pem"
# ... and the same in a release run's stage (stage.mjs build --site-builder): a mac-only 0.3.0-dev.27 upload over M.
mkdir -p "$M/incoming/20261202T000005Z-test-legacy/files/site/old"
printf 'legacy2\n' > "$M/incoming/20261202T000005Z-test-legacy/files/site/old/legacy2.html"
jq -n --arg s "$(printf 'legacy2\n' | sha256sum | cut -c1-64)" '{schema: 1, run: "20261202T000005Z-test-legacy", channel: "test",
  version: "0.3.0-dev.26", items: [{path: "site/old/legacy2.html", sha256: $s, size: 8}]}' > "$M/incoming/20261202T000005Z-test-legacy/PROMOTE.json"
pfc_at "$M" promote 20261202T000005Z-test-legacy --confirm 0.3.0-dev.26 > /dev/null
jq -n --arg m "$T/mac.zip" '{channel: "test", version: "0.3.0-dev.27", items: [
  {kind: "mac-app", file: $m, name: "Polyforge-0.3.0-dev.27-arm64.zip", payload: {arch: "arm64", minMacOS: "14.0", signing: "adhoc"}}]}' > "$T/items-27.json"
ok 'build --site-builder：镜像目录里发布过、这次主页不再生成的 old/legacy2.html → remove（plan 的 site.remove 与 PROMOTE.json）' bash -c '
  node "$1" build --input "$2" --mirror "$3" --out "$4" --run 20261202T000006Z-test-0-3-0-dev-27 --envelope "$5" --key-name test \
    --public-key "$6" --published 2026-12-02T00:00:06Z --site-builder "$7" < "$8" &&
  jq -e ".site.remove == [\"old/legacy2.html\"]" "$4/plan.json" && jq -e ".remove == [\"site/old/legacy2.html\"]" "$4/upload/PROMOTE.json" &&
  ! jq -e ".pointers | has(\"site/old/legacy2.html\")" "$4/plan.json"' \
  _ "$STAGE_MJS" "$T/items-27.json" "$M" "$T/o13" "$ENV" "$T/pub.pem" "$APPS/site/build.mjs" "$T/key.pem"
ok 'build 不带 --site-builder：不删任何主页文件（没有 remove）' bash -c '
  node "$1" build --input "$2" --mirror "$3" --out "$4" --run 20261202T000007Z-test-0-3-0-dev-27 --envelope "$5" --key-name test \
    --public-key "$6" --published 2026-12-02T00:00:07Z < "$7" &&
  jq -e "has(\"remove\") | not" "$4/upload/PROMOTE.json" && jq -e "(.site.remove // []) == []" "$4/plan.json"' \
  _ "$STAGE_MJS" "$T/items-27.json" "$M" "$T/o14" "$ENV" "$T/pub.pem" "$T/key.pem"
# The dev Mac installer is written by dev-publish, not by the home page build: a page build on release/rc keeps it.
mkdir -p "$M/incoming/20261202T000009Z-dev-installer/files/site"
printf 'dev installer\n' > "$M/incoming/20261202T000009Z-dev-installer/files/site/install-mac-dev.sh"
jq -n --arg s "$(printf 'dev installer\n' | sha256sum | cut -c1-64)" \
  '{schema: 1, run: "20261202T000009Z-dev-installer", channel: "rc", version: "0.3.0",
  items: [{path: "site/install-mac-dev.sh", sha256: $s, size: 14}]}' > "$M/incoming/20261202T000009Z-dev-installer/PROMOTE.json"
pfc_at "$M" promote 20261202T000009Z-dev-installer --confirm 0.3.0 > /dev/null
ok 'site：dev 的 install-mac-dev.sh 不在 remove（保留在线上）' bash -c '
  node "$1" site --mirror "$2" --channel test --out "$3" --run 20261202T000010Z-test-site-0-3-0-dev-26 \
    --site-builder "$4" --public-key "$5" < /dev/null &&
  jq -e "(.site.remove | index(\"install-mac-dev.sh\")) == null and (.site.liveOnly | index(\"install-mac-dev.sh\")) != null" "$3/plan.json" &&
  test -f "$2/site/install-mac-dev.sh"' \
  _ "$STAGE_MJS" "$M" "$T/s-devkeep" "$SV/site/build.mjs" "$T/pub.pem"
mkdir -p "$T/empty"
no 'site：镜像目录没有 index.json（频道未上线）→ 拒绝' site_only "$T/s3" "$T/empty"
no 'site：信封验签失败（换了公钥）→ 拒绝' node "$STAGE_MJS" site --mirror "$M" --channel test --out "$T/s4" \
  --run 20261202T000001Z-test-site-0-3-0-dev-26 --site-builder "$SV/site/build.mjs" --public-key "$PUBKEY"
# Dev channel: mac-app carries only its DMG (payload file = the DMG, no dmg field); native-host is accepted on dev;
# site rejects dev.
DEV_V=0.3.0-dev.20261217.1
DEV_DMG=$T/Polyforge-$DEV_V-arm64.dmg
head -c 3000 /dev/urandom > "$DEV_DMG"
DEV_LINUX=$T/Polyforge-$DEV_V-linux-amd64.tar.gz
cp "$T/linux.tar.gz" "$DEV_LINUX"
mkdir -p "$T/devhost"
printf '{"version":"%s","platform":"linux/amd64","commit":"%s","minClient":"0.3.0-rc.4"}\n' "$DEV_V" "$(printf 'a%.0s' {1..40})" > "$T/devhost/.release.json"
DEV_TAR=$T/polyforge-host-$DEV_V-linux-amd64.tar
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$T/devhost" -cf "$DEV_TAR" .release.json
DEV_SHA=$(sha256sum "$DEV_TAR" | cut -d' ' -f1)
DEV_CD=$(printf 'd%.0s' {1..64})
node "$KIT/native-envelope.mjs" sign --tar "$DEV_TAR" --channel dev --version "$DEV_V" --platform linux/amd64 \
  --min-client 0.3.0-rc.4 --public-key "$T/pub.pem" --sha256 "$DEV_SHA" --content-digest "$DEV_CD" \
  --published 2026-12-02T00:00:00Z --out "$T/dev-manifest.json" < "$T/key.pem"
jq -n --arg v "$DEV_V" --arg d "$DEV_DMG" --arg l "$DEV_LINUX" --arg t "$DEV_TAR" --arg e "$T/dev-manifest.json" --arg cd "$DEV_CD" \
  '{channel: "dev", version: $v, items: [
    {kind: "mac-app", file: $d, name: "Polyforge-\($v)-arm64.dmg", contentDigest: $cd, payload: {arch: "arm64", minMacOS: "13.0", signing: "adhoc"}},
    {kind: "linux-client", arch: "amd64", file: $l, name: "Polyforge-\($v)-linux-amd64.tar.gz", contentDigest: $cd, payload: {}},
    {kind: "native-host", platform: "linux/amd64", minClient: "0.3.0-rc.4", contentDigest: $cd, file: $t, envelope: $e}]}' > "$T/items-dev.json"
ok 'dev：mac-app 只发 DMG、linux-client、native-host 成功（无 site builder）' bash -c '
  node "$1" build --input "$2" --mirror "$3" --out "$4" --run 20261202T000000Z-dev-0-3-0-dev-20261217-1 \
    --envelope "$5" --key-name dev --public-key "$6" --published 2026-12-02T00:00:00Z < "$7" &&
  jq -e --arg f "Polyforge-0.3.0-dev.20261217.1-arm64.dmg" --arg cd "$8" ".file == \$f and (has(\"dmg\") | not) and .size > 0 and (.sha256 | length) == 64 and .contentDigest == \$cd" \
    "$4/payloads/mac-manifest-0.3.0-dev.20261217.1.json" &&
  test -f "$4/upload/files/dl/channels/dev/mac/Polyforge-0.3.0-dev.20261217.1-arm64.dmg" &&
  jq -e --arg cd "$8" ".platform == \"linux/amd64\" and .file == \"Polyforge-0.3.0-dev.20261217.1-linux-amd64.tar.gz\" and .contentDigest == \$cd" \
    "$4/payloads/linux-client-linux-amd64-manifest-0.3.0-dev.20261217.1.json" &&
  jq -e --arg cd "$8" ".kind == \"native-host\" and .channel == \"dev\" and .minClient == \"0.3.0-rc.4\" and .contentDigest == \$cd" \
    "$4/payloads/bundle-linux-amd64-manifest-0.3.0-dev.20261217.1.json" &&
  test ! -e "$4/upload/files/site/index.html"' \
  _ "$STAGE_MJS" "$T/items-dev.json" "$T/mirror-dev" "$T/o-dev" "$ENV" "$T/pub.pem" "$T/key.pem" "$DEV_CD"
for jq_expr in '.items[0].contentDigest = "bad"' '.items[1].contentDigest = "bad"' '.items[2].contentDigest = "bad"'; do
  jq "$jq_expr" "$T/items-dev.json" > "$T/items-dev-bad.json"
  refuses "dev：条目 contentDigest 格式不对（$jq_expr）→ 拒绝" 'invalid contentDigest' \
    node "$STAGE_MJS" build --input "$T/items-dev-bad.json" --mirror "$T/mirror-dev-bad" --out "$T/o-dev-bad" \
      --run 20261202T000000Z-dev-0-3-0-dev-20261217-1 --envelope "$ENV" --key-name dev --public-key "$T/pub.pem" \
      --published 2026-12-02T00:00:00Z < "$T/key.pem"
  rm -rf "$T/o-dev-bad"
done
jq '.items[0].payload.contentDigest = "x"' "$T/items-dev.json" > "$T/items-dev-extra.json"
refuses 'dev：payload 自带 contentDigest → 拒绝（由 stage 写）' 'payload field contentDigest is set by stage' \
  node "$STAGE_MJS" build --input "$T/items-dev-extra.json" --mirror "$T/mirror-dev-extra" --out "$T/o-dev-extra" \
    --run 20261202T000000Z-dev-0-3-0-dev-20261217-1 --envelope "$ENV" --key-name dev --public-key "$T/pub.pem" \
    --published 2026-12-02T00:00:00Z < "$T/key.pem"
jq '.items[2].contentDigest = ("e" * 64)' "$T/items-dev.json" > "$T/items-dev-mismatch.json"
refuses 'dev：native-host item 的 contentDigest 与预签信封不一致 → 拒绝' 'native-host contentDigest mismatch' \
  node "$STAGE_MJS" build --input "$T/items-dev-mismatch.json" --mirror "$T/mirror-dev-mm" --out "$T/o-dev-mm" \
    --run 20261202T000000Z-dev-0-3-0-dev-20261217-1 --envelope "$ENV" --key-name dev --public-key "$T/pub.pem" \
    --published 2026-12-02T00:00:00Z < "$T/key.pem"
jq -n --arg l "$T/linux.tar.gz" --arg cd "$DEV_CD" '{channel: "dev", version: "0.3.0-dev.20261217.2", items: [
  {kind: "linux-client", arch: "amd64", file: $l, name: "Polyforge-0.3.0-dev.20261217.2-linux-amd64.tar.gz", contentDigest: $cd, payload: {}}]}' > "$T/items-dev-part.json"
ok 'dev 部分系列 stage：只写选中系列的 manifest/指针，index 前进、未选系列 live 保持旧版本、retained 按系列重算' bash -c '
  set -e
  M=$1/devmirror
  mkdir -p "$M/incoming"
  cp -a "$2/upload" "$M/incoming/20261202T000000Z-dev-0-3-0-dev-20261217-1"
  PF_CHANNEL_ROOT=$M python3 -I "$3" promote 20261202T000000Z-dev-0-3-0-dev-20261217-1 --confirm 0.3.0-dev.20261217.1 > /dev/null
  node "$4" build --input "$5" --mirror "$M" --out "$1/o-dev-part" --run 20261202T000002Z-dev-0-3-0-dev-20261217-2 \
    --envelope "$6" --key-name dev --public-key "$7" --published 2026-12-02T00:00:02Z < "$8"
  jq -e --argjson live "{\"bundle/linux-amd64\":\"0.3.0-dev.20261217.1\",\"mac\":\"0.3.0-dev.20261217.1\",\"linux-client/linux-amd64\":\"0.3.0-dev.20261217.2\"}" \
    ".version == \"0.3.0-dev.20261217.2\" and .live == \$live and .retained[\"mac\"] == [\"0.3.0-dev.20261217.1\"] and .retained[\"linux-client/linux-amd64\"] == [\"0.3.0-dev.20261217.2\",\"0.3.0-dev.20261217.1\"]" "$1/o-dev-part/plan.json"
  test -f "$1/o-dev-part/upload/files/dl/channels/dev/linux-client/linux-amd64/manifest.json"
  test ! -e "$1/o-dev-part/upload/files/dl/channels/dev/mac/manifest.json"
  test ! -e "$1/o-dev-part/upload/files/dl/channels/dev/mac/Polyforge-0.3.0-dev.20261217.2-arm64.dmg"' \
  _ "$T" "$T/o-dev" "$PF_CHANNEL" "$STAGE_MJS" "$T/items-dev-part.json" "$ENV" "$T/pub.pem" "$T/key.pem"
jq -n --arg m "$T/mac.zip" --arg v "$DEV_V" --arg cd "$DEV_CD" '{channel:"dev",version:$v,items:[{kind:"mac-app",file:$m,name:"Polyforge-\($v)-arm64.zip",contentDigest:$cd,payload:{arch:"arm64"}}]}' > "$T/items-dev-zip.json"
refuses 'dev：mac-app 发 zip → 拒绝' 'dev mac-app file must be a dmg' build "$T/o-dev-zip" "$T/items-dev-zip.json"
refuses 'stage.mjs site：dev 频道没有主页 → 拒绝' 'channel dev has no home page' \
  node "$STAGE_MJS" site --mirror "$M" --channel dev --out "$T/s-dev" --run 20261202T000001Z-dev-site \
    --site-builder "$SV/site/build.mjs" --public-key "$T/pub.pem" < /dev/null

# A client release's Mac item says the macOS the app itself asks for: the Info.plist of the package the mac step unpacked.
RW=$T/client-run RV=0.3.0-rc.27
mkdir -p "$RW/mac-verify/Polyforge.app/Contents" "$RW/delivery" "$RW/logs"
ln -s "$(cd -- "$HERE/../../../.." && pwd -P)" "$RW/source"
printf '<plist version="1.0"><dict><key>LSMinimumSystemVersion</key><string>12.3</string></dict></plist>' > "$RW/mac-verify/Polyforge.app/Contents/Info.plist"
for f in "Polyforge-$RV-arm64.zip" "Polyforge-$RV-arm64.dmg" "Polyforge-$RV-linux-amd64.tar.gz"; do echo "$f" > "$RW/delivery/$f"; done
ok 'client 发布：Mac 条目的最低 macOS 取自应用自己的 Info.plist' bash -c '
  env RELEASE_ARTIFACTS="$1/none" MODE=client DIST_CHANNEL=rc DIST_KEY_NAME=dev DIST_PUBKEY="$1/pub.pem" DIST_KEY="$1/key.pem" MIRROR="$1/client-mirror" \
    W="$2" L="$2/logs" VERSION="$3" TAG=rc27 PFX=x SECURITY=false PUBLISHED=2026-12-27T00:00:00Z bash "$4/steps/stage.sh" || exit 1
  [[ $(jq -r ".items[] | select(.kind == \"mac-app\") | .payload.minMacOS" "$2/channel-input/items.json") == 12.3 ]]' _ "$T" "$RW" "$RV" "$LIB"

printf '\nstage-test：通过 %d，失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
