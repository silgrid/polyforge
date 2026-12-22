#!/usr/bin/env bash
# Unit tests of the kit's pure logic (lib/common.sh): version compare, channel assertions, publish decisions, steps.tsv
# and --resume, run-dir lookup, env files, the step plans, the cleanup guard, the signing plumbing, the snapshot
# fingerprint. Everything runs in a temp directory with a throwaway Ed25519 key and a simulated channel: no real
# channel, key, Docker or network. Exit code: 0 when every case passes.
# The bash -c snippets read their own $1.. at run time: single quotes are meant. Helpers like vrf take their arguments
# from the ok/no wrappers, which shellcheck does not follow.
# shellcheck disable=SC2016,SC2119,SC2120
set -uo pipefail
# The kit's run-time knobs never come from the caller's environment: a VERIFY_* left in a shell would change what the
# verify cases see. Cases that need one set it. (The gates' GATE_REUSE is not the kit's: it reads VERIFY_REUSE.)
unset VERIFY_REUSE VERIFY_ONLY VERIFY_PARALLEL VERIFY_PARALLEL_MAX_LOAD VERIFY_BROWSER_WORKERS
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
# Use the checked-in public pin without loading an operator's config or signing key.
cp "$HERE/../../gate/release-public.pem" "$T/baseline-public.pem" || exit 1
cat > "$T/release.env" <<CFG
PF_RELEASE_PUBLIC_KEY=$T/baseline-public.pem
PF_RELEASE_DATA_DIR=$T/data
PF_RELEASE_DL_ORIGIN=https://fixture-dl.invalid
PF_RELEASE_SITE_ORIGIN=https://fixture-site.invalid
PF_RELEASE_SIGNING_KEY=$T/no-signing-key.pem
PF_RELEASE_MIRROR=$T/no-mirror
PF_RELEASE_STATE_DIR=$T/no-state
PF_RELEASE_SCRATCH=$T/scratch
PF_RELEASE_VM_HOST=192.0.2.10
PF_RELEASE_VM_PUB_USER=pubtest
PF_RELEASE_VM_PUB_KEY=$T/no-pub-key
CFG
chmod 600 "$T/release.env"
export PF_RELEASE_CONFIG=$T/release.env
# No case writes a gate record into the real release data or takes the real heavy lock.
export RELEASE_GATE_RECORDS=$T/gate-records RELEASE_HEAVY_LOCK=$T/heavy.lock RELEASE_RUN_LOCK=$T/run.lock
# shellcheck source=../lib/common.sh
. "$HERE/../lib/common.sh"
# No case may reach the real Docker, even with a broken guard: a fake docker comes first on PATH, logs, and fails.
mkdir -p "$T/fakebin"
printf '#!/bin/sh\necho "docker $*" >> "%s/docker-calls"\nexit 1\n' "$T" > "$T/fakebin/docker"
chmod +x "$T/fakebin/docker"
export PATH=$T/fakebin:$PATH
pass=0 fail=0
ok() {   # ok NAME CMD...: CMD succeeds (in a subshell: die/exit stay inside)
  local name=$1
  shift
  if ( "$@" ) < /dev/null > "$T/out" 2>&1; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL（应成功）%s\n' "$name"; sed 's/^/    /' "$T/out"; fi
}
no() {   # no NAME CMD...: CMD fails
  local name=$1
  shift
  if ( "$@" ) < /dev/null > "$T/out" 2>&1; then fail=$((fail + 1)); printf 'FAIL（应失败）%s\n' "$name"; sed 's/^/    /' "$T/out"; else pass=$((pass + 1)); fi
}
eq() {   # eq NAME WANT CMD...: CMD's stdout is WANT
  local name=$1 want=$2 got
  shift 2
  got=$( ( "$@" ) < /dev/null 2> /dev/null )
  if [[ $got == "$want" ]]; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL %s：要 %q 得 %q\n' "$name" "$want" "$got"; fi
}

# ---------------------------------------------------------------- versions
ok '0.3.0-dev.23 合法' version_valid 0.3.0-dev.23
ok '正式版号合法' version_valid 0.3.0
ok 'RC 的开发号合法' version_valid 0.3.0-rc.4.dev.2
ok '正式版的开发号合法' version_valid 0.3.0.dev.1
ok '桥接版本合法' version_valid 0.3.0-rc.3.1
no '开发号从 1 起' version_valid 0.3.0-rc.4.dev.0
no '旧 dev 线没有开发号' version_valid 0.3.0-dev.4.dev.1
no '前导零' version_valid 0.3.0-dev.023
ok '0.3.0-rc.1 合法（rc 里程碑的预发布）' version_valid 0.3.0-rc.1
no 'beta 不是本线的预发布词（SemVer 下 beta 排在 dev 之前）' version_valid 0.3.0-beta.1
no 'rc 前导零' version_valid 0.3.0-rc.01
no '缺 rc 号' version_valid 0.3.0-rc
no '带 v' version_valid v0.3.0-dev.1
ok '开发频道版本 0.3.0-dev.20261217.1 合法' version_valid 0.3.0-dev.20261217.1
no '开发频道版本 N 从 1 起' version_valid 0.3.0-dev.20261217.0
no '开发频道版本日期必须 8 位' version_valid 0.3.0-dev.2026121.1
ok '开发频道版本属于 0.3.0 线' version_in_line 0.3.0-dev.20261217.1
eq '开发频道版本 dev 内按日期与 N 排序 1' 1 version_cmp 0.3.0-dev.20261217.2 0.3.0-dev.20261217.1
eq '开发频道版本 dev 内按日期与 N 排序 2' -1 version_cmp 0.3.0-dev.20261217.10 0.3.0-dev.20261218.1
eq '日期式开发版排在其 rc 之后' 1 version_cmp 0.3.0-dev.20261217.1 0.3.0-rc.10
eq '日期式开发版排在 X.dev.M 之前' -1 version_cmp 0.3.0-dev.20261217.1 0.3.0.dev.1
eq '两段式 dev.N 仍排在 rc 之前' -1 version_cmp 0.3.0-dev.31 0.3.0-rc.1
ok '属于 0.3.0 线' version_in_line 0.3.0-dev.7
no '不属于 0.3.0 线' version_in_line 0.4.0-dev.1
eq 'tag' dev23 version_tag 0.3.0-dev.23
ok 'rc 属于 0.3.0 线' version_in_line 0.3.0-rc.1
no 'rc 不属于 0.3.0 线' version_in_line 0.3.1-rc.1
eq 'rc 的 tag' rc1 version_tag 0.3.0-rc.1
eq 'rc 的 tag（两位）' rc12 version_tag 0.3.0-rc.12
eq 'RC 开发号的 tag' rc4dev2 version_tag 0.3.0-rc.4.dev.2
eq '桥接版本的 tag 不与 rc.31 相撞' rc3-1 version_tag 0.3.0-rc.3.1
eq '正式版的 tag' v0-3-0 version_tag 0.3.0
eq '正式版开发号的 tag' v0-3-0dev1 version_tag 0.3.0.dev.1
ok 'RC 开发号属于 0.3.0 线' version_in_line 0.3.0-rc.4.dev.2
ok '正式版属于 0.3.0 线' version_in_line 0.3.0
eq 'RC 开发号排在 RC 之前' -1 version_cmp 0.3.0-rc.4.dev.2 0.3.0-rc.4
eq 'RC 开发号排在上一个 RC 之后' 1 version_cmp 0.3.0-rc.4.dev.1 0.3.0-rc.3
eq '桥接版本在 rc.3 与 rc.4 之间' '1 -1' bash -c '. "$1"; printf "%s %s" "$(version_cmp 0.3.0-rc.3.1 0.3.0-rc.3)" "$(version_cmp 0.3.0-rc.3.1 0.3.0-rc.4)"' _ "$LIB/common.sh"
eq '23 > 22' 1 version_cmp 0.3.0-dev.23 0.3.0-dev.22
eq '9 < 10（数值比较）' -1 version_cmp 0.3.0-dev.9 0.3.0-dev.10
eq '同号' 0 version_cmp 0.3.0-dev.13 0.3.0-dev.13
eq '正式版高于其 dev' 1 version_cmp 0.3.0 0.3.0-dev.99
eq 'dev 低于正式版' -1 version_cmp 0.3.0-dev.99 0.3.0
eq 'minor 优先' 1 version_cmp 0.4.0-dev.1 0.3.0-dev.99
eq 'patch 优先' -1 version_cmp 0.3.0-dev.50 0.3.1-dev.1
no '前导零不是发布版本' version_cmp 0.3.0-dev.10 0.3.0-dev.09
no '格式错' version_cmp 0.3.0-dev.x 0.3.0-dev.1
no 'beta 不比' version_cmp 0.3.0-beta.1 0.3.0-dev.1
# The release order (packages/contract/src/release-order.mjs): every pair compares by position.
VERSION_ORDER=(0.2.9 0.3.0-dev.9 0.3.0-dev.10 0.3.0-dev.31 0.3.0-rc.1 0.3.0-rc.2 0.3.0-rc.3 0.3.0-rc.3.1 0.3.0-rc.4.dev.1
  0.3.0-rc.4.dev.2 0.3.0-rc.4 0.3.0-rc.10 0.3.0-dev.20261217.1 0.3.0-dev.20261217.10 0.3.0-dev.20261218.1
  0.3.0.dev.1 0.3.0 0.3.1-dev.1 0.3.1-rc.1 0.3.1 0.10.0)
order_ok() {
  local i j want got
  for i in "${!VERSION_ORDER[@]}"; do
    for j in "${!VERSION_ORDER[@]}"; do
      want=$(( (i > j) - (i < j) ))
      got=$(version_cmp "${VERSION_ORDER[i]}" "${VERSION_ORDER[j]}") || { echo "${VERSION_ORDER[i]} ${VERSION_ORDER[j]}: 格式错"; return 1; }
      [[ $got == "$want" ]] || { echo "${VERSION_ORDER[i]} ${VERSION_ORDER[j]}: 要 $want 得 $got"; return 1; }
    done
  done
}
ok '发布顺序：dev.N、rc、日期式 dev、X.dev.M、正式版（两两比较）' order_ok

DBH=$T/dev-build-home
mkdir -p "$DBH"
no 'dev-build.sh host：--version 必须是开发版本' env HOME="$DBH" bash "$KIT/../dev-build.sh" host --min-client 0.3.0-rc.5 --version 0.3.0-dev.20261217.0
no 'dev-build.sh client：--app-release 必须是开发版本' env HOME="$DBH" bash "$KIT/../dev-build.sh" client --os linux --app-release 0.3.0-dev.20261217.0
no 'dev-build.sh android：--version 必须是开发版本' env HOME="$DBH" bash "$KIT/../dev-build.sh" android --version 0.3.0-rc.5
no 'dev-build.sh aihub：--version 必须是开发版本' env HOME="$DBH" bash "$KIT/../dev-build.sh" aihub --version 0.3.0-rc.5
DBA=$T/devbuild-android; DBA_LOG=$T/devbuild-android.log
mkdir -p "$DBA/tools/release/lib" "$DBA/packages/contract/src" "$DBA/apps/android/app" "$DBA/bt"
cp "$KIT/../dev-build.sh" "$DBA/tools/"; cp "$LIB/content-digest.mjs" "$LIB/client-package-check.mjs" "$LIB/dev-channel-version.mjs" "$LIB/android-source.sh" "$DBA/tools/release/lib/"
cp "$REPO/packages/contract/src/release-order.mjs" "$DBA/packages/contract/src/"
printf 'val minHost = "0.3.0-dev.26"\n// versionName = devBuild?.versionName ?: "0.3.0-rc.2"\n' > "$DBA/apps/android/app/build.gradle.kts"
printf '#!/bin/sh\necho aar >> "$BUILD_LOG"\nmkdir -p build/tsbridge\nprintf "aar\\n" > build/tsbridge/tsbridge.aar\nprintf "{}\\n" > build/tsbridge/licenses-go.json\n' > "$DBA/apps/android/build-aar.sh"
printf '#!/bin/sh\necho "gradlew $*" >> "$BUILD_LOG"\nmkdir -p app/build/outputs/apk/debug\nprintf "APK %%s\\n" "$*" > app/build/outputs/apk/debug/app-debug.apk\n' > "$DBA/apps/android/gradlew"
chmod +x "$DBA/apps/android/build-aar.sh" "$DBA/apps/android/gradlew"
printf '#!/bin/sh\nfor last; do :; done\necho "Signer #1 certificate SHA-256 digest: %s"\n' "$(printf 'c%.0s' {1..64})" > "$DBA/bt/apksigner"
chmod +x "$DBA/bt/apksigner"
ok 'dev-build.sh android：先 build-aar，同一 pf.devVersion 跑单测与 assemble，产出 APK、两个侧车与源码快照' bash -c '
  v=$5; dl=$1/.polyforge/dev-builds/android; out=$(env HOME="$1" BUILD_LOG="$2" ANDROID_BUILD_TOOLS="$3" bash "$4/tools/dev-build.sh" android --version "$v" 2>&1) || { echo "$out"; exit 1; }
  apk=polyforge-android-$v-arm64.apk; snap=polyforge-android-$v-src.tar.gz
  [[ $out == *"$dl/$apk"* ]] && test -f "$dl/$apk" && test -f "$dl/$apk.sha256" && test -f "$dl/$apk.content-digest" && test -f "$dl/$snap" &&
  [[ $(head -n 1 "$2") == aar ]] && grep -q "gradlew .*-Ppf.devVersion=$v :app:testDebugUnitTest :app:assembleDebug" "$2" &&
  [[ $(head -n 1 "$dl/$apk.content-digest") == "$(ANDROID_BUILD_TOOLS="$3" node "$4/tools/release/lib/content-digest.mjs" android "$dl/$apk" "$dl/$snap")  $apk" ]] &&
  [[ $(cut -d " " -f1 "$dl/$apk.sha256") == "$(sha256sum "$dl/$apk" | cut -d " " -f1)" ]] &&
  tar -tzf "$dl/$snap" | grep -q "^android/build/tsbridge/tsbridge.aar$" &&
  ! tar -tzf "$dl/$snap" | grep -q "^android/app/build/"' _ "$DBA" "$DBA_LOG" "$DBA/bt" "$DBA" 0.3.0-dev.20261217.9
ok 'dev-build.sh android：缺省版本取当天开发频道下一个号（读不到从 1 起）' bash -c '
  v="0.3.0-dev.$(date -u +%Y%m%d).1"; out=$(env HOME="$1" BUILD_LOG="$2" ANDROID_BUILD_TOOLS="$3" PF_DEV_CHANNEL_ORIGIN=http://127.0.0.1:9 bash "$4/tools/dev-build.sh" android 2>&1) || { echo "$out"; exit 1; }
  [[ $out == *"$1/.polyforge/dev-builds/android/polyforge-android-$v-arm64.apk"* ]]' _ "$DBA" "$T/devbuild-android-default.log" "$DBA/bt" "$DBA"
DB=$T/devbuild-clean; mkdir -p "$DB/tools/release/lib" "$DB/packages/contract/src" "$DB/apps/desktop" "$DB/node_modules/ssh2/build"
cp "$KIT/../dev-build.sh" "$DB/tools/"; cp "$LIB/client-package-check.mjs" "$LIB/dev-channel-version.mjs" "$LIB/content-digest.mjs" "$DB/tools/release/lib/"
cp "$REPO/packages/contract/src/release-order.mjs" "$DB/packages/contract/src/"
printf '{"name":"polyforge-client","version":"0.3.0"}' > "$DB/apps/desktop/package.json"
printf 'sentinel\n' > "$DB/node_modules/ssh2/build/sshcrypto.node"
mkdir -p "$T/db-bin"
cat > "$T/db-bin/npm" <<'SH'
#!/bin/sh
echo "$PWD $*" >> "$LOGFILE"
if [ "$1" = ci ]; then mkdir -p node_modules/electron; printf 'console.log("electron-install")\n' > node_modules/electron/install.js; exit 0; fi
if [ "$1" = run ] && [ "$2" = package:linux ]; then
  mkdir -p release .asar/0.3.0-dev/resources
  if [ -n "${BAD_NATIVE:-}" ]; then node "$ASAR_HELPER" .asar/app.asar out/main/chunks/x.node; else node "$ASAR_HELPER" .asar/app.asar out/main/index.js; fi
  cp .asar/app.asar .asar/0.3.0-dev/resources/app.asar
  tar -czf release/polyforge-client_0.3.0_amd64.tar.gz -C .asar 0.3.0-dev; rm -rf .asar; exit 0
fi
exit 1
SH
chmod +x "$T/db-bin/npm"
SHGT=$T/db-home; mkdir -p "$SHGT"
ok 'dev-build.sh client：在临时树以 --ignore-scripts 清理依赖并装 Electron，交付前检查无 .node，写 .content-digest' bash -c '
  dl=$1/.polyforge/dev-builds/client
  out=$(env HOME="$1" PATH="$2:$PATH" LOGFILE="$3" ASAR_HELPER="$4" bash "$5/tools/dev-build.sh" client --os linux --app-release 0.3.0-dev.20261217.9 2>&1) || { echo "$out"; exit 1; }
  f=Polyforge-0.3.0-dev.20261217.9-linux-amd64.tar.gz
  [[ $out == *"OK linux "*"0 .node"* ]] && test -f "$dl/$f" && test -f "$dl/$f.content-digest" &&
  [[ $(head -n 1 "$dl/$f.content-digest") == "$(node "$6/tools/release/lib/content-digest.mjs" linux-client "$dl/$f")  $f" ]] &&
  test -f "$6/node_modules/ssh2/build/sshcrypto.node" &&
  grep -q "ci --include=dev --ignore-scripts --no-audit --no-fund" "$3" &&
  grep -q "run package:linux" "$3" && ! grep -q "$6" "$3"' _ "$SHGT" "$T/db-bin" "$T/db-npm.log" "$HERE/channel/asar-fixture.mjs" "$DB" "$DB"
ok 'dev-build.sh client：成品含 .node 时在交付前失败，不写产物' bash -c '
  ! env HOME="$1" PATH="$2:$PATH" LOGFILE="$3" ASAR_HELPER="$4" BAD_NATIVE=1 bash "$5/tools/dev-build.sh" client --os linux --app-release 0.3.0-dev.20261217.10 > "$3.bad" 2>&1 &&
  [[ ! -e "$1/.polyforge/dev-builds/client/Polyforge-0.3.0-dev.20261217.10-linux-amd64.tar.gz" ]] &&
  grep -qF "out/main/chunks/x.node" "$3.bad"' _ "$SHGT" "$T/db-bin" "$T/db-npm.log" "$HERE/channel/asar-fixture.mjs" "$DB"
dev_build_host_case() {   # dev_build_host_case T LIB: fake host build with pinned fixture archives
  local T0=$1 LIBDIR=$2 DB2=$1/devbuild-host HGH=$1/dbh-home HOST=$1/dbh-home/.polyforge/dev-builds/host
  local RT=$1/dbh-runtime TS=$1/dbh-ts v f out
  set -e
  # fake commands: curl serves the pinned Tailscale fixtures, go builds aihub, git archives nothing, npm writes web.
  mkdir -p "$T0/dbh-bin"
  printf '#!/bin/bash\nout=; url=; while (( $# )); do case $1 in -o) out=$2; shift 2 ;; --*) shift ;; -*) shift ;; *) url=$1; shift ;; esac; done\ncase $url in *tailscale_1.0.0_amd64.tgz) cp "$FAKE_TS_TGZ" "$out" ;; *LICENSE) cp "$FAKE_TS_LICENSE" "$out" ;; *) exit 1 ;; esac\n' > "$T0/dbh-bin/curl"
  printf '#!/bin/bash\ncase "$*" in *"rev-parse HEAD"*) printf "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n" ;; *archive*) tar -cf - -T /dev/null ;; *) exit 1 ;; esac\n' > "$T0/dbh-bin/git"
  printf '#!/bin/bash\nfor a; do last=$a; done\ncase "$*" in *build:web*) mkdir -p "$last"; printf "web\\n" > "$last/index.html" ;; *) exit 1 ;; esac\n' > "$T0/dbh-bin/npm"
  printf '#!/bin/bash\nprintf "%%s " "$*" >> "$FAKE_GO_LOG"; printf "\\n" >> "$FAKE_GO_LOG"\nout=; while (( $# )); do case $1 in -o) out=$2; shift 2 ;; *) shift ;; esac; done\nprintf "aihub\\n" > "$out"\n' > "$T0/dbh-bin/go"
  chmod +x "$T0/dbh-bin/"*
  mkdir -p "$DB2/tools/release/lib" "$DB2/apps/pf/scripts" "$DB2/apps/station/bundle" "$HOST"
  cp "$LIBDIR/../../dev-build.sh" "$DB2/tools/" && cp "$LIBDIR/content-digest.mjs" "$LIBDIR/client-package-check.mjs" "$DB2/tools/release/lib/"
  mkdir -p "$DB2/packages/contract/src" && cp "$LIBDIR/../../../packages/contract/src/release-order.mjs" "$DB2/packages/contract/src/"
  printf 'a\n' > "$DB2/hostop.mjs"
  printf 'import { writeFileSync } from "node:fs"; const i = process.argv.indexOf("--outfile"); writeFileSync(process.argv[i + 1], "pf\\n");\n' > "$DB2/apps/pf/scripts/build.mjs"
  mkdir -p "$RT/node-v24.0.0-linux-x64/bin"
  printf 'node\n' > "$RT/node-v24.0.0-linux-x64/bin/node"; chmod 755 "$RT/node-v24.0.0-linux-x64/bin/node"
  printf 'license\n' > "$RT/node-v24.0.0-linux-x64/LICENSE"
  tar -cJf "$T0/dbh-runtime.tar.xz" -C "$RT" node-v24.0.0-linux-x64
  mkdir -p "$TS/tailscale_1.0.0_amd64"
  printf 'ts\n' > "$TS/tailscale_1.0.0_amd64/tailscale"; printf 'tsd\n' > "$TS/tailscale_1.0.0_amd64/tailscaled"
  tar -czf "$T0/dbh-ts.tgz" -C "$TS" tailscale_1.0.0_amd64
  printf 'ts license\n' > "$T0/dbh-ts-license"
  jq -n --arg s "$(sha256sum "$T0/dbh-runtime.tar.xz" | cut -d' ' -f1)" '{version:"24.0.0", sha256:{amd64:$s}}' > "$DB2/apps/station/bundle/runtime.json"
  jq -n --arg a "$(sha256sum "$T0/dbh-ts.tgz" | cut -d' ' -f1)" --arg l "$(sha256sum "$T0/dbh-ts-license" | cut -d' ' -f1)" '{version:"1.0.0", sha256:{amd64:$a, license:$l}}' > "$DB2/apps/station/bundle/tailscale.json"
  cat > "$DB2/apps/station/bundle/native-package.mjs" <<'JS'
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const arg = n => process.argv[process.argv.indexOf(n) + 1];
const [out, version, os, arch] = [arg('--out'), arg('--version'), arg('--os'), arg('--arch')];
const work = mkdtempSync(join(tmpdir(), 'fake-native-')), tree = join(work, 'tree'), commit = 'a'.repeat(40);
mkdirSync(join(tree, 'bin'), { recursive: true });
writeFileSync(join(tree, '.release.json'), JSON.stringify({ version, platform: `${os}/${arch}`, commit, minClient: '0.3.0' }) + '\n');
writeFileSync(join(tree, 'bin/pf.mjs'), `const v = ${JSON.stringify(version)}, c = ${JSON.stringify(commit)};\n`);
mkdirSync(out, { recursive: true });
const file = `polyforge-host-${version}-${os}-${arch}.tar`;
execFileSync('tar', ['--format=ustar', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-cf', join(out, file), '-C', tree, '.']);
writeFileSync(join(out, file + '.sha256'), `${createHash('sha256').update(readFileSync(join(out, file))).digest('hex')}  ${file}\n`);
rmSync(work, { recursive: true, force: true });
JS
  for n in 18 19 20; do
    v=0.3.0-dev.20261217.$n
    f=$HOST/polyforge-host-$v-linux-amd64.tar
    printf 'old\n' > "$f"
    printf '%064d  %s\n' 0 "${f##*/}" > "$f.sha256"
    printf '%064d  %s\n' 0 "${f##*/}" > "$f.content-digest"
  done
  out=$(env HOME="$HGH" PATH="$T0/dbh-bin:$PATH" FAKE_TS_TGZ="$T0/dbh-ts.tgz" FAKE_TS_LICENSE="$T0/dbh-ts-license" \
    FAKE_GO_LOG="$T0/dbh-go.log" bash "$DB2/tools/dev-build.sh" host --os linux --arch amd64 --min-client 0.3.0 --base-version 0.3.0 \
      --version 0.3.0-dev.20261217.21 --runtime-tarball "$T0/dbh-runtime.tar.xz" --hostop "$DB2/hostop.mjs" 2>&1) || { echo "$out"; exit 1; }
  grep -q -- '-buildvcs=false' "$T0/dbh-go.log"
  v21=polyforge-host-0.3.0-dev.20261217.21-linux-amd64.tar
  test -f "$HOST/$v21" && test -f "$HOST/$v21.sha256" && test -f "$HOST/$v21.content-digest"
  test ! -e "$HOST/polyforge-host-0.3.0-dev.20261217.18-linux-amd64.tar" &&
  test ! -e "$HOST/polyforge-host-0.3.0-dev.20261217.18-linux-amd64.tar.sha256" &&
  test ! -e "$HOST/polyforge-host-0.3.0-dev.20261217.18-linux-amd64.tar.content-digest" &&
  test -f "$HOST/polyforge-host-0.3.0-dev.20261217.19-linux-amd64.tar" &&
  [[ $(head -n 1 "$HOST/$v21.content-digest") == "$(node "$DB2/tools/release/lib/content-digest.mjs" native-host "$HOST/$v21")  $v21" ]]
}
ok 'dev-build.sh host：写 .content-digest 侧车，清理旧版本时连 .content-digest 一起删' dev_build_host_case "$T" "$LIB"
dev_build_aihub_case() {   # dev_build_aihub_case T LIB REPO: fake make/go/docker; naming, sidecars, digest stability, sql_frozen
  local T0=$1 LIBDIR=$2 REPO0=$3 H=$1/ab-home R=$1/ab-repo BIN=$1/ab-bin LOG=$1/ab-logs
  local dl=$H/.polyforge/dev-builds/aihub vdef v1=0.3.0-dev.20261217.1 v2=0.3.0-dev.20261217.2 v3=0.3.0-dev.20261217.3 a f out dig dig2 want
  set -e
  mkdir -p "$H" "$R/tools/release/lib" "$R/packages/contract/src" "$R/deploy/sql/v0.3.17" "$R/.polyforge" "$R/cmd/aihub" "$BIN" "$LOG"
  cp "$LIBDIR/../../dev-build.sh" "$R/tools/"
  cp "$LIBDIR/aihub-build.sh" "$LIBDIR/entry.sh" "$LIBDIR/content-digest.mjs" "$LIBDIR/client-package-check.mjs" "$LIBDIR/dev-channel-version.mjs" "$R/tools/release/lib/"
  cp "$REPO0/packages/contract/src/release-order.mjs" "$R/packages/contract/src/"
  printf 'package main\nfunc main() {}\n' > "$R/cmd/aihub/main.go"
  printf '#!/bin/sh\n# usage: deploy.sh v<version> --on-server --package <dir>\necho deploy\n' > "$R/.polyforge/deploy.sh"
  chmod +x "$R/.polyforge/deploy.sh"
  printf 'select 1;\n' > "$R/deploy/sql/v0.3.17/upgrade.sql"
  printf 'services: {}\n' > "$R/deploy/docker-compose.yml"
  printf 'FROM debian:bookworm-slim\nCOPY aihub /aihub\n' > "$R/deploy/Dockerfile"
  printf '%s\n' '#!/bin/sh' 'printf "%s GOOS=%s GOARCH=%s\n" "$*" "${GOOS:-}" "${GOARCH:-}" >> "$FAKE_MAKE_LOG"' 'out=' 'for a; do case $a in OUT=*) out=${a#OUT=} ;; esac; done' 'printf "stamped %s %s\n" "$*" "${GOARCH:-}" > "$out"' > "$BIN/make"
  printf '%s\n' '#!/bin/sh' 'printf "%s GOOS=%s GOARCH=%s\n" "$*" "${GOOS:-}" "${GOARCH:-}" >> "$FAKE_GO_LOG"' 'out=' 'while [ $# -gt 0 ]; do if [ "$1" = -o ]; then out=$2; shift 2; else shift; fi; done' 'cat cmd/aihub/main.go > "$out"' 'printf "%s\n" "$GOARCH" >> "$out"' > "$BIN/go"
  cat > "$BIN/docker" <<'SH'
#!/bin/bash
printf 'docker %s\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
  "buildx build")
    shift 2; arch=; tag=; dest=
    while (( $# )); do case $1 in
      --platform) arch=${2#linux/}; shift 2 ;; -t) tag=$2; shift 2 ;;
      --output) [[ $2 == *dest=* ]] && { dest=${2#*dest=}; dest=${dest%%,*}; }; shift 2 ;; *) shift ;; esac; done
    sha=$(sha256sum aihub | cut -d' ' -f1)
    id=$(printf 'id-%s-%s' "$arch" "$sha" | sha256sum | cut -d' ' -f1)
    mdig=$(printf 'manifest-%s' "$id" | sha256sum | cut -d' ' -f1)
    mkdir -p "$FAKE_DOCKER_STATE"; printf '%s\n' "$sha" > "$FAKE_DOCKER_STATE/$tag.sha"
    printf '[{"Id":"sha256:%s","Os":"linux","Architecture":"%s","Config":{"Entrypoint":["/aihub"],"Cmd":null}}]\n' "$id" "$arch" > "$FAKE_DOCKER_STATE/$tag.inspect"
    d=$FAKE_DOCKER_STATE/tar-$RANDOM; mkdir -p "$d"
    printf '{"schemaVersion":2,"manifests":[{"digest":"sha256:%s"}]}\n' "$mdig" > "$d/index.json"
    printf '[{"Config":"blobs/sha256/%s","Layers":[]}]\n' "$id" > "$d/manifest.json"
    tar -cf "$dest" -C "$d" index.json manifest.json; rm -rf "$d" ;;
  "image inspect") cat "$FAKE_DOCKER_STATE/${3:-}.inspect" ;;
  "run "*)
    shift; entry=; tag=
    while (( $# )); do case $1 in --entrypoint) entry=$2; shift 2 ;; *aihub:*) tag=$1; shift ;; *) shift ;; esac; done
    case $entry in sha256sum) printf '%s  /aihub\n' "$(cat "$FAKE_DOCKER_STATE/$tag.sha")" ;; /aihub) v=${tag#pf286-devbuild-aihub-}; printf 'v%s\n' "${v%-aihub:*}" ;; esac ;;
  "exec "*) printf '200' ;;
esac
exit 0
SH
  chmod +x "$BIN/make" "$BIN/go" "$BIN/docker"
  git init -q -b main "$R" && git -C "$R" -c user.email=t@t -c user.name=t add -A && git -C "$R" -c user.email=t@t -c user.name=t commit -q -m one && git -C "$R" tag v0.3.0-rc.5
  ab_run() { local home=$1 label=$2; shift 2; env HOME="$home" PATH="$BIN:$PATH" FAKE_DOCKER_LOG="$LOG/docker-$label.log" FAKE_DOCKER_STATE="$LOG/state-$label" FAKE_GO_LOG="$LOG/go-$label.log" FAKE_MAKE_LOG="$LOG/make-$label.log" PF_DEV_CHANNEL_ORIGIN=http://127.0.0.1:9 bash "$R/tools/dev-build.sh" aihub "$@" 2>&1; }
  vdef=0.3.0-dev.$(date -u +%Y%m%d).1
  out=$(ab_run "$H" default) || { echo "$out"; return 1; }
  for a in arm64 amd64; do for f in polyforge-aihub-$vdef-$a.tar.zst polyforge-aihub-$vdef-$a.json; do test -f "$dl/$f.sha256" && test -f "$dl/$f.content-digest"; done; done
  test -f "$dl/polyforge-aihub-deploy-$vdef.tar.gz.content-digest" && [[ $out == *"$dl/polyforge-aihub-deploy-$vdef.tar.gz"* ]]
  out=$(ab_run "$H" v1 --version "$v1") || { echo "$out"; return 1; }
  files=("polyforge-aihub-deploy-$v1.tar.gz" "polyforge-aihub-$v1-arm64.tar.zst" "polyforge-aihub-$v1-amd64.tar.zst" "polyforge-aihub-$v1-arm64.json" "polyforge-aihub-$v1-amd64.json")
  dig=$(head -n 1 "$dl/polyforge-aihub-deploy-$v1.tar.gz.content-digest"); dig=${dig%%  *}
  [[ $dig =~ ^[0-9a-f]{64}$ ]]
  for f in "${files[@]}"; do
    test -f "$dl/$f" && test -f "$dl/$f.sha256" && test -f "$dl/$f.content-digest" &&
      [[ $(head -n 1 "$dl/$f.sha256") == "$(sha256sum "$dl/$f" | cut -d' ' -f1)  $f" && $(cat "$dl/$f.content-digest") == "$dig  $f" ]]
  done
  want=$(PATH="$BIN:$PATH" node "$R/tools/release/lib/content-digest.mjs" aihub "$dl/polyforge-aihub-deploy-$v1.tar.gz" --source "$R")
  [[ $dig == "$want" && $(tar -xOzf "$dl/polyforge-aihub-deploy-$v1.tar.gz" ./released-versions) == v0.3.0-rc.5 ]]
  grep -q "dev-build VERSION=v$v1 COMMIT=.*GOOS=linux GOARCH=arm64" "$LOG/make-v1.log" &&
    grep -q "dev-build VERSION=v$v1 COMMIT=.*GOOS=linux GOARCH=amd64" "$LOG/make-v1.log" &&
    grep -q -- '-trimpath -buildvcs=false' "$LOG/go-v1.log" && grep -q 'GOOS=linux GOARCH=amd64' "$LOG/go-v1.log"
  grep -q "buildx create --name pf286-devbuild-aihub-$v1-builder" "$LOG/docker-v1.log" &&
    grep -q "buildx build --builder pf286-devbuild-aihub-$v1-builder --platform linux/arm64" "$LOG/docker-v1.log" &&
    grep -q "buildx build --builder pf286-devbuild-aihub-$v1-builder --platform linux/amd64" "$LOG/docker-v1.log" &&
    grep -q "buildx rm pf286-devbuild-aihub-$v1-builder" "$LOG/docker-v1.log" &&
    grep -q "image rm pf286-devbuild-aihub-$v1-aihub:arm64" "$LOG/docker-v1.log" && ! grep -q 'docker save' "$LOG/docker-v1.log"
  ab_run "$H" v2 --version "$v2" > /dev/null || return 1
  dig2=$(head -n 1 "$dl/polyforge-aihub-deploy-$v2.tar.gz.content-digest")
  [[ ${dig2%%  *} == "$dig" && $(head -n 1 "$dl/polyforge-aihub-$v1-arm64.tar.zst.sha256") != "$(head -n 1 "$dl/polyforge-aihub-$v2-arm64.tar.zst.sha256")" ]]
  printf 'select 2;\n' > "$R/deploy/sql/v0.3.17/upgrade.sql"
  if ab_run "$T0/ab-home-dirty" dirty --version "$v3" > "$LOG/dirty.out" 2>&1; then echo 'SQL 未提交改动应被拒'; return 1; fi
  grep -q '未提交改动' "$LOG/dirty.out" && [[ ! -e "$T0/ab-home-dirty/.polyforge/dev-builds/aihub/polyforge-aihub-deploy-$v3.tar.gz" ]]
  git -C "$R" -c user.email=t@t -c user.name=t commit -q -am edited-sql
  if ab_run "$T0/ab-home2" fail --version "$v3" > "$LOG/fail.out" 2>&1; then echo 'SQL 冻结应失败'; return 1; fi
  grep -q '目录冻结不成立' "$LOG/fail.out" && [[ ! -e "$T0/ab-home2/.polyforge/dev-builds/aihub/polyforge-aihub-deploy-$v3.tar.gz" ]] &&
    ! grep -q 'buildx build' "$LOG/docker-fail.log"
}
ok 'dev-build.sh aihub：缺省取号、两架构镜像与部署包、各侧车与输出命名、不同 N 摘要相同、SQL 未提交改动被拒、SQL 冻结失败不出部署包' dev_build_aihub_case "$T" "$LIB" "$REPO"
ok '开发频道版本选择：读 index/manifest 当天最大 N 加 1，读不到从 1 起' node --test "$HERE/dev-channel-version.test.mjs"

# ---------------------------------------------------------------- a throwaway signing key
openssl genpkey -algorithm ed25519 -out "$T/test-private.pem" 2> /dev/null
openssl pkey -in "$T/test-private.pem" -pubout -out "$T/test-public.pem" 2> /dev/null
no '缺 manifest：失败' manifest_version "$T/nowhere"
ok '老格式的步骤脚本、冒烟脚本与帮手函数都已删除' bash -c '. "$1"
  for f in steps/publish-legacy.sh steps/smoke.sh smoke/smoke.py smoke/legacy-image-check.mjs; do [[ ! -e $2/$f ]] || { echo "还在：$f"; exit 1; }; done
  for fn in assert_newer_than_channel publish_action extra_hop dev2_takes_bundle; do ! declare -F "$fn" > /dev/null || { echo "还在：$fn"; exit 1; }; done' \
  _ "$LIB/common.sh" "$LIB"

# ---------------------------------------------------------------- steps.tsv and --resume
S=$T/steps.tsv
printf '# step\trc\tstarted\tended\tlog\n' > "$S"
read -r -a BP <<< "$(plan_for host)"
steps_record "$S" preflight 0 a b l
steps_record "$S" baseline 0 a b l
steps_record "$S" freeze 1 a b l
eq '最新退出码' 1 steps_last_rc "$S" freeze
eq '未运行为空' '' steps_last_rc "$S" verify
eq '文件不存在为空' '' steps_last_rc "$T/none.tsv" verify
ok '从失败的 freeze 续跑' resume_check "$S" freeze "${BP[@]}"
ok '从第一步续跑总可以' resume_check "$S" preflight "${BP[@]}"
no '越过失败的 freeze 续跑：拒绝' resume_check "$S" deps "${BP[@]}"
steps_record "$S" freeze 0 a b l
eq '重跑后最新为 0' 0 steps_last_rc "$S" freeze
ok 'freeze 修好后从 deps 续跑' resume_check "$S" deps "${BP[@]}"
no '跳过未运行的 deps：拒绝' resume_check "$S" verify "${BP[@]}"
no 'host 计划里没有 mac' resume_check "$S" mac "${BP[@]}"
no '未知步骤' resume_check "$S" nope "${BP[@]}"

# ---------------------------------------------------------------- plans
read -r -a FP <<< "$(plan_for full)"
read -r -a HP <<< "$(plan_for host)"
read -r -a CP <<< "$(plan_for client)"
idx() { local i=0 s; for s in "${@:2}"; do [[ $s == "$1" ]] && { echo "$i"; return 0; }; i=$((i + 1)); done; echo -1; }
eq 'host 计划' 'preflight baseline freeze deps verify pf aihub package bundle-check host-smoke knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff' plan_for host
eq 'client 计划' 'preflight baseline freeze deps verify mac linux-client android-smoke knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff' plan_for client
eq 'full 计划' 'preflight baseline freeze deps verify pf aihub package bundle-check host-smoke mac linux-client android-smoke knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff' plan_for full
for m in bundle app image quick; do no "不再是发布类型：$m" plan_for "$m"; done
ok 'full = host ∪ client（每一步都在 full 里）' bash -c 'for s in $1; do [[ " $2 " == *" $s "* ]] || { echo "full 缺 $s"; exit 1; }; done' _ "${HP[*]} ${CP[*]}" "${FP[*]}"
for s in base images caddy installer verify-installer smoke-local ssh-e2e drill smoke-bundle publish-legacy; do
  ok "没有 $s 步骤（三种计划都没有，也没有脚本）" bash -c 'for m in host client full; do [[ " $(plan_for $m) " != *" $2 "* ]] || exit 1; done; [[ ! -e $3/steps/$2.sh ]]' _ "$LIB/common.sh" "$s" "$LIB"
  no "不再是步骤：$s（没有超时上限）" step_limits "$s"
done
for s in mac linux-client android-smoke; do ok "host 没有 $s（主机发布不发客户端）" test "$(idx "$s" "${HP[@]}")" -lt 0; done
for s in pf aihub package bundle-check host-smoke; do ok "client 没有 $s（客户端发布不发主机）" test "$(idx "$s" "${CP[@]}")" -lt 0; done
for plan in HP CP FP; do
  declare -n p=$plan
  ok "$plan：先冻结后验证" test "$(idx freeze "${p[@]}")" -lt "$(idx verify "${p[@]}")"
  ok "$plan：stage → gates → rehearse → publish-vm → prune-vm" bash -c '[[ $1 == *" stage gates rehearse publish-vm prune-vm "* ]]' _ " ${p[*]} "
  for s in verify bundle-check host-smoke mac linux-client android-smoke knob-audit stage gates rehearse; do
    [[ $(idx "$s" "${p[@]}") -ge 0 ]] || continue
    ok "$plan：$s 在任何发布之前" test "$(idx "$s" "${p[@]}")" -lt "$(idx publish-vm "${p[@]}")"
  done
  ok "$plan：发布后才恢复 Docker 基线" test "$(idx prune-vm "${p[@]}")" -lt "$(idx docker-restore "${p[@]}")"
  eq "$plan：最后是 secret-scan、handoff" 'secret-scan handoff' echo "${p[@]: -2}"
  unset -n p
done
ok 'host、full：pf → aihub → package → bundle-check → host-smoke（共享 AIHub 先于主机 Bundle）' bash -c '. "$1"
  for m in host full; do [[ " $(plan_for $m) " == *" pf aihub package bundle-check host-smoke "* ]] || exit 1; done' _ "$LIB/common.sh"
eq 'stage_kinds host' 'native-host aihub' stage_kinds host
eq 'stage_kinds client' 'mac linux-client android' stage_kinds client
eq 'stage_kinds full' 'native-host aihub mac linux-client android' stage_kinds full
eq 'stage_kinds dev-publish' 'native-host aihub mac linux-client android' stage_kinds dev-publish
no 'stage_kinds：未知模式' stage_kinds site
eq 'keep_going_step：只有两个冒烟' 'host-smoke android-smoke' bash -c '. "$1"; for s in $(plan_for full); do keep_going_step "$s" && printf "%s " "$s"; done | sed "s/ $//"' _ "$LIB/common.sh"
eq 'PLATFORMS：三个平台的主机 Bundle' 'linux-amd64 linux-arm64 darwin-arm64' echo "${PLATFORMS[*]}"
eq 'PUBLIC_CHANNELS：release、rc、dev' 'release rc dev' echo "${PUBLIC_CHANNELS[*]}"
ok '没有 lanes 步：每种模式的计划与演练都没有' bash -c '. "$1"
  for m in host client full site; do [[ " $(plan_for $m) " != *" lanes "* ]] || exit 1; done
  [[ " $(rehearsal_plan full) " != *" lanes "* ]]' _ "$LIB/common.sh"
LC=$T/lanes-cfg
mkdir -p "$LC"
no '发布配置：开发者名单的键已删（未知键）' bash -c '
  cp "$PF_RELEASE_CONFIG" "$2/release.env" && printf "PF_RELEASE_VM_DEVLIST_KEY=%s/d\n" "$2" >> "$2/release.env" &&
  chmod 600 "$2/release.env" && PF_RELEASE_CONFIG=$2/release.env bash -c ". \"\$1\"" _ "$1"' _ "$LIB/common.sh" "$LC"
# live_native: the channel's live native Bundle (host-smoke and android-smoke read the tar).
LO=$T/live-native
mkdir -p "$LO/mroot"
ok 'live_native：上线指针验不过签 → 失败' bash -c '. "$1"; mkdir -p "$2/mroot/dl/channels/rc/bundle/linux-amd64"
  printf "{\"key\":\"x\",\"payload\":\"%s\",\"signature\":\"x\"}" "$(printf "{\"version\":\"0.3.0-rc.5\",\"minClient\":\"0.3.0-rc.5\"}" | base64 -w0)" > "$2/mroot/dl/channels/rc/bundle/linux-amd64/manifest.json"
  ! live_native "$2/mroot" rc linux-amd64' _ "$LIB/common.sh" "$LO"
ok 'dev-release.sh client（dry-run）：列出计划，不收 --min-client' bash -c '
  out=$(RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" client --version 0.3.0-rc.40 --channel rc --security --dry-run 2>&1)
  [[ $out == *"linux-client"* && $out == *"android-smoke"* && $out != *"host-smoke —"* ]] || { printf "%s\n" "$out" | tail -n 30; exit 1; }
  ! RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" client --version 0.3.0-rc.40 --channel rc --min-client 0.3.0-rc.5 --dry-run > /dev/null 2>&1' _ "$KIT" "$T"
no 'dev-release.sh host：没有 --min-client → 拒绝' env RELEASE_STATE_DIR="$T/state-empty" RELEASE_SESSIONS="$T/s" RELEASE_RAW="$T/r" bash "$KIT/dev-release.sh" host --version 0.3.0-rc.5 --channel rc --dry-run
no 'dev-release.sh：--version 0.3.0-beta.1 → 拒绝' env RELEASE_STATE_DIR="$T/state-empty" RELEASE_SESSIONS="$T/s" RELEASE_RAW="$T/r" bash "$KIT/dev-release.sh" full --version 0.3.0-beta.1 --channel rc --min-client 0.3.0-rc.5 --dry-run
# One pipeline for the two public channels: only the target directory differs; the key name is always dev.
for ch in release rc; do
  ok "dev-release.sh full --channel $ch（dry-run）：信封钥匙名 dev、原生信封与 minClient、发到 /channels/$ch" bash -c '
    out=$(RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" full --version 0.3.0-rc.5 --channel "$3" --min-client 0.3.0-rc.4 --dry-run 2>&1)
    [[ $out == *"频道 $3（"*"/channels/$3）"* && $out == *"--key-name dev "* && $out == *"native-envelope.mjs sign"*"--channel $3 "*"--min-client 0.3.0-rc.4 "* &&
      $out == *"Docker 前缀 pf286-rc5-"* ]] || { printf "%s\n" "$out" | tail -n 40; exit 1; }' _ "$KIT" "$T" "$ch"
done
for ch in stable test; do
  no "dev-release.sh：没有 $ch 公开频道" env RELEASE_STATE_DIR="$T/state-empty" RELEASE_SESSIONS="$T/s" RELEASE_RAW="$T/r" bash "$KIT/dev-release.sh" host --version 0.3.0-rc.5 --channel "$ch" --min-client 0.3.0-rc.5 --dry-run
done
ok 'dev-release.sh host --channel dev（dry-run，开发版号）：允许' bash -c '
  out=$(RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" host --version 0.3.0-dev.20261217.1 --channel dev --min-client 0.3.0-rc.4 --dry-run 2>&1)
  [[ $out == *"频道 dev（"*"/channels/dev）"* && $out == *"--key-name dev "* && $out == *"--channel dev "* ]]' _ "$KIT" "$T"
eq 'dist_key_name：公开频道都是 dev，test 是 test' 'dev dev dev test' bash -c '. "$1"; echo $(dist_key_name release) $(dist_key_name rc) $(dist_key_name dev) $(dist_key_name test)' _ "$LIB/common.sh"
ok 'dist_check：dev 是公开频道、同一把 dev 密钥' dist_check dev dev "$PUBKEY"
no 'dist_check：dev 密钥名不是 dev' dist_check dev rc "$PUBKEY"
eq 'latest_alias：mac 指针 → 302 到其文件' "$DL_ORIGIN/channels/rc/mac/latest $DL_ORIGIN/channels/rc/mac/Polyforge-0.3.0-rc.5-arm64.zip" \
  latest_alias dl/channels/rc/mac/manifest.json Polyforge-0.3.0-rc.5-arm64.zip
eq 'latest_alias：Linux 客户端' "$DL_ORIGIN/channels/release/linux-client/linux-amd64/latest $DL_ORIGIN/channels/release/linux-client/linux-amd64/f.tar.gz" \
  latest_alias dl/channels/release/linux-client/linux-amd64/manifest.json f.tar.gz
eq 'latest_alias：主机 Bundle 没有别名' '' latest_alias dl/channels/rc/bundle/linux-amd64/manifest.json x
eq 'latest_alias：index.json 没有别名' '' latest_alias dl/channels/rc/index.json x
eq 'latest_alias：test 频道没有别名路由' '' latest_alias dl/channels/test/mac/manifest.json x
eq 'latest_alias：dev 频道 mac' "$DL_ORIGIN/channels/dev/mac/latest $DL_ORIGIN/channels/dev/mac/Polyforge-0.3.0-dev.20261217.1-arm64.dmg" latest_alias dl/channels/dev/mac/manifest.json Polyforge-0.3.0-dev.20261217.1-arm64.dmg
eq 'latest_alias：release 的 android' "$DL_ORIGIN/channels/release/android/latest $DL_ORIGIN/channels/release/android/f.apk" latest_alias dl/channels/release/android/manifest.json f.apk
no 'latest_alias：文件名不合规' latest_alias dl/channels/rc/mac/manifest.json '../x'
# dev-publish content digests: sidecar reading, live contentDigest and the per-series selection (host is one group).
DS=$T/devsel; mkdir -p "$DS/in"
live_dev() {   # live_dev ROOT SERIES [DIGEST]: a dev manifest pointer carrying contentDigest when DIGEST is given
  local root=$1 s=$2 d=${3:-} p
  mkdir -p "$root/dl/channels/dev/$s"
  if [[ -n $d ]]; then p=$(jq -cn --arg d "$d" '{schema:2, kind:"mac-app", channel:"dev", version:"0.3.0-dev.1", published:"2026-12-01T00:00:00Z", contentDigest:$d}' | base64 -w0)
  else p=$(jq -cn '{schema:2, kind:"mac-app", channel:"dev", version:"0.3.0-dev.1", published:"2026-12-01T00:00:00Z"}' | base64 -w0); fi
  printf '{"key":"dev-0000000000000000","payload":"%s","signature":"s"}\n' "$p" > "$root/dl/channels/dev/$s/manifest.json"
}
for f in $(dev_input_files 0.3.0-dev.20261217.7); do printf '%s  %s\n' "$(printf 'a%.0s' {1..64})" "$f" > "$DS/in/$f.content-digest"; done
eq 'dev_input_sidecar：读单行 <digest>  <file> 侧车' "$(printf 'a%.0s' {1..64})" dev_input_sidecar "$DS/in" Polyforge-0.3.0-dev.20261217.7-arm64.dmg
rm "$DS/in/Polyforge-0.3.0-dev.20261217.7-linux-amd64.tar.gz.content-digest"
no 'dev_input_sidecar：侧车缺了拒绝' dev_input_sidecar "$DS/in" Polyforge-0.3.0-dev.20261217.7-linux-amd64.tar.gz
printf 'garbage\n' > "$DS/in/Polyforge-0.3.0-dev.20261217.7-linux-amd64.tar.gz.content-digest"
no 'dev_input_sidecar：格式不对拒绝' dev_input_sidecar "$DS/in" Polyforge-0.3.0-dev.20261217.7-linux-amd64.tar.gz
for f in $(dev_input_files 0.3.0-dev.20261217.7); do printf '%s  %s\n' "$(printf 'a%.0s' {1..64})" "$f" > "$DS/in/$f.content-digest"; done
eq 'dev_input_files：含 android APK' polyforge-android-0.3.0-dev.20261217.7-arm64.apk \
  bash -c '. "$1"; dev_input_files 0.3.0-dev.20261217.7 | tail -n 1' _ "$LIB/common.sh"
for s in mac linux-client/linux-amd64 android bundle/linux-amd64 bundle/linux-arm64 bundle/darwin-arm64; do live_dev "$DS/live" "$s" "$(printf 'a%.0s' {1..64})"; done
eq 'dev_selected_series：内容全同 → 空（不发布）' '' dev_selected_series "$DS/in" 0.3.0-dev.20261217.7 "$DS/live"
live_dev "$DS/live" mac "$(printf 'b%.0s' {1..64})"
eq 'dev_selected_series：Mac 变化 → mac' 'mac' dev_selected_series "$DS/in" 0.3.0-dev.20261217.7 "$DS/live"
live_dev "$DS/live" mac
eq 'dev_selected_series：live 缺 contentDigest 视为有变化' 'mac' dev_selected_series "$DS/in" 0.3.0-dev.20261217.7 "$DS/live"
live_dev "$DS/live" mac "$(printf 'a%.0s' {1..64})"
rm "$DS/live/dl/channels/dev/android/manifest.json"
eq 'dev_selected_series：首轮线上无 android manifest → android' 'android' dev_selected_series "$DS/in" 0.3.0-dev.20261217.7 "$DS/live"
live_dev "$DS/live" android "$(printf 'a%.0s' {1..64})"
live_dev "$DS/live" linux-client/linux-amd64 "$(printf 'b%.0s' {1..64})"
eq 'dev_selected_series：Linux 变化 → linux-client' 'linux-client' dev_selected_series "$DS/in" 0.3.0-dev.20261217.7 "$DS/live"
live_dev "$DS/live" linux-client/linux-amd64 "$(printf 'a%.0s' {1..64})"
live_dev "$DS/live" bundle/linux-arm64 "$(printf 'b%.0s' {1..64})"
eq 'dev_selected_series：主机任一平台不同 → 主机整组 native-host' 'native-host' dev_selected_series "$DS/in" 0.3.0-dev.20261217.7 "$DS/live"
# AIHub inputs are optional; when all five are present both arch manifests take part in the group.
ADV=0.3.0-dev.20261217.7
mkdir -p "$DS/ai" "$DS/ver"
for s in mac linux-client/linux-amd64 android aihub/arm64 aihub/amd64 bundle/linux-amd64 bundle/linux-arm64 bundle/darwin-arm64; do live_dev "$DS/live-ai" "$s" "$(printf 'a%.0s' {1..64})"; done
for f in $(dev_input_files "$ADV"); do printf '%s  %s\n' "$(printf 'a%.0s' {1..64})" "$f" > "$DS/ai/$f.content-digest"; done
eq 'dev_selected_series：没有 AIHub 文件 → aihub 不算变化' '' dev_selected_series "$DS/ai" "$ADV" "$DS/live-ai"
for f in $(dev_aihub_files "$ADV"); do : > "$DS/ai/$f"; printf '%s  %s\n' "$(printf 'a%.0s' {1..64})" "$f" > "$DS/ai/$f.content-digest"; : > "$DS/ver/$f"; done
eq 'dev_input_version：认 AIHub 的五个文件' "$ADV" dev_input_version "$DS/ver"
eq 'dev_selected_series：AIHub 两架构摘要相同 → 空' '' dev_selected_series "$DS/ai" "$ADV" "$DS/live-ai"
live_dev "$DS/live-ai" aihub/amd64 "$(printf 'b%.0s' {1..64})"
eq 'dev_selected_series：AIHub 任一架构不同 → aihub' 'aihub' dev_selected_series "$DS/ai" "$ADV" "$DS/live-ai"
rm "$DS/live-ai/dl/channels/dev/aihub/arm64/manifest.json"
eq 'dev_selected_series：首轮线上没有 aihub manifest → aihub' 'aihub' dev_selected_series "$DS/ai" "$ADV" "$DS/live-ai"
: > "$DS/ver/polyforge-aihub-0.3.0-dev.20261217.8-amd64.json"
no 'dev_input_version：AIHub 文件版本不一致拒绝' dev_input_version "$DS/ver"
ok 'deploy.sh：--force 帮助示例含日期式开发版，VORD_AWK 日期式正则不用 {8}' bash -c 'sed -n "/--force    allow/,/downgrade is refused/p" "$1" | grep -q "v0.3.0-dev.20261217.1" && ! grep -Fq "dev\\.[0-9]{8}" "$1" && grep -Fq "dev\\.[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]" "$1"' _ "$REPO/.polyforge/deploy.sh"
ok 'dev_publish_aihub：识别 plan 里的 AIHub 指针（两架构任一）' bash -c '. "$1"; printf "%s\n" "{\"pointers\":{\"dl/channels/dev/aihub/arm64/manifest.json\":\"x\"}}" > "$2/a.json"; printf "%s\n" "{\"pointers\":{\"dl/channels/dev/mac/manifest.json\":\"x\"}}" > "$2/m.json"; dev_publish_aihub "$2/a.json" && ! dev_publish_aihub "$2/m.json"' _ "$LIB/common.sh" "$T"
ok 'publish-vm：公网后检查核对 latest 别名（302 到指针的文件）' grep -q 'latest_alias "$rel"' "$LIB/steps/publish-vm.sh"
ok 'dl-block.caddy 的 latest 路由与 latest_alias 认的系列一致' bash -c '
  got=$(grep -o "^	import latest [a-z]* [a-z/0-9-]*" "$1" | awk "{print \$3 \"/\" \$4}" | LC_ALL=C sort | tr "\n" " ")
  [[ $got == "dev/android dev/linux-client/linux-amd64 dev/mac rc/android rc/linux-client/linux-amd64 rc/mac release/android release/linux-client/linux-amd64 release/mac " ]] || { echo "$got"; exit 1; }' _ "$VM_KIT/files/dl-block.caddy"
mkdir -p "$T/helpers"
helpers_status() {   # helpers_status PF_CHANNEL_SHA PF_CHANNEL_SSH_SHA: a status --json with those helper sha256s (pf-vm-selfcheck the kit's)
  jq -n --arg a "$1" --arg b "$2" --arg c "$(sha256sum "$VM_KIT/files/pf-vm-selfcheck" | cut -d ' ' -f1)" \
    '{helpers: {"pf-channel": (if $a == "null" then null else $a end), "pf-channel-ssh": $b, "pf-vm-selfcheck": $c}}' > "$T/helpers/vm.json"
}
KIT_PFC=$(sha256sum "$VM_KIT/files/pf-channel" | cut -d ' ' -f1) KIT_PFCS=$(sha256sum "$VM_KIT/files/pf-channel-ssh" | cut -d ' ' -f1)
helpers_status "$KIT_PFC" "$KIT_PFCS"
ok 'vm_helpers_current：VM 的 helper 是 kit 的字节 → 通过' vm_helpers_current "$T/helpers/vm.json"
helpers_status "$(printf 'd%.0s' {1..64})" "$KIT_PFCS"
no 'vm_helpers_current：VM 上是旧的 pf-channel → 停' vm_helpers_current "$T/helpers/vm.json"
ok 'vm_helpers_current：停下时说哪一个不同、先用 vm/provision.sh 重装（不动频道内容）' bash -c '
  out=$(. "$1"; vm_helpers_current "$2" 2>&1); [[ $out == *"VM 上的 pf-channel（VM dddddddddddd，kit "*"） 与 kit 不同"* && $out != *"pf-channel-ssh（VM"* &&
    $out == *"先用 vm/provision.sh 重装 VM 上的 pf-channel、pf-channel-ssh 与 pf-vm-selfcheck"* && $out == *"不动频道内容"* ]]' \
  _ "$LIB/common.sh" "$T/helpers/vm.json"
helpers_status null "$KIT_PFCS"
no 'vm_helpers_current：VM 读不到 pf-channel（null）→ 停' vm_helpers_current "$T/helpers/vm.json"
ok 'preflight 的 vm_ready 与 publish-vm（rsync 之前）都用 vm_helpers_current 核对 helper' bash -c '
  grep -q "vm_helpers_current \"\$tmp/vm.json\"" "$1" &&
  h=$(grep -n "vm_helpers_current \"\$CW/vm-before.json\"" "$2" | cut -d: -f1) && up=$(grep -n "^pub_rsync " "$2" | cut -d: -f1) &&
  [[ -n $h && -n $up ]] && (( h < up ))' _ "$LIB/steps/preflight.sh" "$LIB/steps/publish-vm.sh"
mkdir -p "$T/room/upload/files"
head -c 1000 /dev/zero > "$T/room/upload/files/a"; head -c 24 /dev/zero > "$T/room/upload/PROMOTE.json"
room_status() { printf '{"disk_used_pct": 40, "disk_free_bytes": %s}\n' "$1" > "$T/room/vm.json"; }
room_status $((2 * 1024 + 1024 * 1024 * 1024))
ok 'vm_room：剩余正好 2×上传量＋1 GiB → 够' vm_room "$T/room/vm.json" "$T/room/upload"
room_status $((2 * 1024 + 1024 * 1024 * 1024 - 1))
no 'vm_room：少 1 字节 → 不够' vm_room "$T/room/vm.json" "$T/room/upload"
eq 'vm_room：不够时说剩余、上传量、需要多少与怎么办' \
  "VM 剩余 1073743871 B，本次上传 1024 B，需要 ≥ 2×上传量＋1 GiB = 1073743872 B：先 prune-vm 修剪或扩容 VM 磁盘" \
  bash -c '. "$1"; vm_room "$2" "$3" 2>&1' _ "$LIB/common.sh" "$T/room/vm.json" "$T/room/upload"
printf '{"disk_used_pct": 40}\n' > "$T/room/vm.json"
no 'vm_room：VM 的 status 没有 disk_free_bytes（旧 pf-channel）→ 不够' vm_room "$T/room/vm.json" "$T/room/upload"
ok 'publish-vm：rsync 之前核对 VM 容量（vm_room vm-before.json 与本次 upload）' bash -c '
  room=$(grep -n "vm_room \"\$CW/vm-before.json\" \"\$CW/upload\"" "$1" | cut -d: -f1); up=$(grep -n "^pub_rsync " "$1" | cut -d: -f1)
  [[ -n $room && -n $up ]] && (( room < up ))' _ "$LIB/steps/publish-vm.sh"
ok 'publish-vm：不再刷新开发者名单' bash -c '! grep -nE "devlist|DEVLIST|refresh-dev-list" "$1" && [[ ! -e $2/refresh-dev-list.sh && ! -e $2/files/pf-dev-hashes ]]' _ "$LIB/steps/publish-vm.sh" "$VM_KIT"
ok 'package（dry-run）：每个平台 native-package.mjs（--min-client、--hostop、--runtime、--tailscale：Linux 用 tailscale_dir 钉值，darwin 用 tailscale_source_dir 源码构建），信封由 native-envelope.mjs 签（私钥只走 stdin）' bash -c '
  out=$(DRY=1 MODE=host DIST_CHANNEL=rc DIST_KEY_NAME=dev DIST_PUBKEY=$2 DIST_KEY=$3 W=/w L=/l VERSION=0.3.0-rc.5 TAG=rc5 PFX=x PUBLISHED=2026-12-03T00:00:00Z MIN_CLIENT=0.3.0-rc.4 \
    bash "$1/steps/package.sh" 2>&1)
  for p in linux-amd64 linux-arm64 darwin-arm64; do [[ $out == *"native-package.mjs --unsigned --os ${p%-*} --arch ${p#*-} --version 0.3.0-rc.5 --min-client 0.3.0-rc.4 --pf-artifact /w/pf-artifact/$p"*"--tailscale "* ]] || { echo "$p 应带 --tailscale"; exit 1; }; done
  [[ $out == *"tailscale_source_dir darwin-arm64 > /l/tsbuild-darwin-arm64.log"* ]] || { echo "darwin 的 Tailscale 应从源码构建"; exit 1; }
  [[ $(grep -c "源码构建" <<< "$out") == 1 ]] || { echo "只有 darwin 该用源码构建的 Tailscale"; exit 1; }
  [[ $out == *"native-envelope.mjs sign"*"--platform darwin/arm64"*"< $3 "* && $out == *"hostop/build.mjs /w/bundle/hostop.mjs"* ]] || { printf "%s\n" "$out"; exit 1; }' _ "$LIB" "$PUBKEY" "$T/test-private.pem"
ok 'package：两平台都带 --tailscale（Linux 对照 tailscale_dir 钉值，darwin 对照 tailscale_source_dir 源码构建）' bash -c '
  grep -q "tailscale_dir \"\$platform\")" "$1" && grep -q "tailscale_source_dir \"\$platform\")" "$1" &&
  grep -q "ts_args=(--tailscale \"\$ts\")" "$1"' _ "$LIB/steps/package.sh"
ok 'bundle/tailscale.json：版本与 tsbridge go.mod 的 tailscale.com 同步，三个钉值都是 sha256' bash -c '
  f=$1/apps/station/bundle/tailscale.json
  v=$(jq -r .version "$f")
  g=$(sed -n "s/^require tailscale.com v//p" "$1/apps/android/tsbridge/go.mod")
  [[ -n $v && $v == "$g" ]] || { echo "tailscale.json 的 $v 与 tsbridge go.mod 的 $g 不同"; exit 1; }
  [[ $v =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "tailscale.json 的版本形状不对：$v"; exit 1; }
  [[ $(jq -r ".sha256 | keys | sort | join(\"\")" "$f") == amd64arm64license ]] || { echo "tailscale.json 的钉值键不对"; exit 1; }
  for k in amd64 arm64 license; do
    jq -er ".sha256.$k | test(\"^[0-9a-f]{64}\$\")" "$f" > /dev/null || { echo "tailscale.json 的 $k 不是 sha256"; exit 1; }
  done
  [[ $(jq -r .sha256.amd64 "$f") != "$(jq -r .sha256.arm64 "$f")" ]]' _ "$REPO"
ok 'bundle-check：每个平台都对照本次构建核对 tailscale/ 三文件（Linux 的 tailscale_dir 钉值，darwin 的 tailscale_source_dir 源码构建）' bash -c '
  [[ $(grep -c "ts=\$(tailscale_dir \"\$platform\")\|ts=\$(tailscale_source_dir \"\$platform\")" "$1") == 2 ]] || { echo "应有 tailscale_dir 与 tailscale_source_dir 两处对照"; exit 1; }
  grep -q "for f in tailscale tailscaled LICENSE; do cmp -s \"\$x/tailscale/\$f\" \"\$ts/\$f\"" "$1" || { echo "三文件的比对不该有平台分支"; exit 1; }' _ "$LIB/steps/bundle-check.sh"
ok 'tailscale_source_dir：只从源码构建 darwin 的 Tailscale（linux 走 tailscale_dir 钉值）' bash -c '
  . "$1"
  out=$(tailscale_source_dir linux-amd64 2>&1) && { printf "%s\n" "$out"; exit 1; }
  [[ $out == *"只从源码构建 darwin"* ]] || { printf "%s\n" "$out"; exit 1; }' _ "$LIB/common.sh"
ok 'pf（dry-run）：三个平台的 aihub，darwin 的 pf-pty' bash -c '
  out=$(DRY=1 MODE=host W=/w L=/l VERSION=0.3.0-rc.5 TAG=rc5 PFX=x bash "$1/steps/pf.sh" 2>&1)
  [[ $out == *"GOOS=darwin GOARCH=arm64 make"*"dev-build"* && $out == *"GOOS=linux GOARCH=arm64 make"* && $out == *"./cmd/pf-pty"* &&
     $out == *"--version 0.3.0-rc.5 "* ]] || { printf "%s\n" "$out"; exit 1; }' _ "$LIB"
mkdir -p "$T/digest"
printf '%s  linux-amd64/pf\n%s  linux-amd64/aihub\n' "$(printf a%.0s {1..64})" "$(printf c%.0s {1..64})" > "$T/digest/SHA256SUMS"
ok 'aihub 步：用 linux-<arch> 的 aihub 与 SHA256SUMS 行' bash -c 'grep -q "artifacts/linux-\$arch/aihub" "$1" && grep -q "f=\"linux-\$arch/aihub\"" "$1" && grep -q "aihub_build_images" "$2"' _ "$LIB/aihub-build.sh" "$LIB/steps/aihub.sh"
ok 'preflight、gates、package、bundle-check、handoff、dev-release.sh 不再有镜像、安装包与 dev 频道的分支' bash -c '
  ! grep -nE "builds_images|FULL_IMAGE|BASE_LEVEL|STAGE0|host_tag|installer/|base/amd64|DEVLIST|last_full_file" "$@"' \
  _ "$LIB/steps/preflight.sh" "$LIB/steps/gates.sh" "$LIB/steps/package.sh" "$LIB/steps/handoff.sh" "$LIB/steps/bundle-check.sh" "$KIT/dev-release.sh" "$LIB/common.sh"
preflight_dry() {   # preflight_dry DATA_DIR [MODE [MIRROR [VERSION]]]: use the synthetic release context
  sed -e "s#^PF_RELEASE_DATA_DIR=.*#PF_RELEASE_DATA_DIR=$1#" -e "s#^PF_RELEASE_PUBLIC_KEY=.*#PF_RELEASE_PUBLIC_KEY=$T/test-public.pem#" \
    -e "s#^PF_RELEASE_MIRROR=.*#PF_RELEASE_MIRROR=${3:-$T/no-mirror}#" "$T/release.env" > "$T/pf-dry.env" && chmod 600 "$T/pf-dry.env"
  env PF_RELEASE_CONFIG="$T/pf-dry.env" DRY=1 MODE="${2:-host}" VERSION="${4:-0.3.0-rc.29}" TAG=rc29 PFX=x W=/w L=/l DIST_CHANNEL="${DIST_CHANNEL:-rc}" \
    bash "$LIB/steps/preflight.sh" 2>&1
}
mkdir -p "$T/pf-data"
ok 'preflight（dry-run）：判分发频道（新于上线系列、VM、证书），不判旧频道' bash -c '
  [[ $1 != *"/bundle/"* && $1 == *"新于频道 rc 的全部上线系列"* && $1 == *"VM（只读"*"dl 与主页证书"* ]] || { printf "%s\n" "$1"; exit 1; }' _ "$(preflight_dry "$T/pf-data")"
preflight_order() (
  local version=$1 live=$2 mirror
  mirror=$(mktemp -d "$T/pf-order.XXXXXX") || return
  local root=$mirror/root
  root=$root/dl/channels/test/mac
  mkdir -p "$root" || return
  jq -cn --arg v "$live" '{schema:2,kind:"mac-app",channel:"test",version:$v,published:"2026-12-02T00:00:00Z"}' > "$mirror/payload.json" || return
  node "$LIB/envelope.mjs" sign --name test "$mirror/payload.json" "$root/manifest.json" < "$T/test-private.pem" > /dev/null || return
  local report
  report=$(DIST_CHANNEL=test preflight_dry "$T/pf-data" host "$mirror" "$version")
  grep -F "新于频道 test 的全部上线系列" <<< "$report"
)
ok 'preflight：RC.10 新于 RC.9；RC.9 不比 RC.10 新；同号也拒绝' bash -c '
  [[ $1 == *"✓ 版本 0.3.0-rc.10 新于"* && $2 == *"✗ 版本 0.3.0-rc.9 新于"* && $3 == *"✗ 版本 0.3.0-rc.9 新于"* ]] || { printf "%s\n" "$@"; exit 1; }' \
  _ "$(preflight_order 0.3.0-rc.10 0.3.0-rc.9)" "$(preflight_order 0.3.0-rc.9 0.3.0-rc.10)" "$(preflight_order 0.3.0-rc.9 0.3.0-rc.9)"
mkdir -p "$T/okdocker" "$T/bl-w" "$T/bl-l"
printf '#!/bin/sh\necho "docker $*" >> "%s/okdocker-calls"\nexit 0\n' "$T" > "$T/okdocker/docker"
chmod +x "$T/okdocker/docker"
ok 'baseline：本机没有 pf286-dev-bundle-http（Docker 里什么都没有）也照常记录基线' env PATH="$T/okdocker:$PATH" DRY=0 MODE=bundle \
  VERSION=0.3.0-dev.29 TAG=dev29 PFX=pf286-dev29- W="$T/bl-w" L="$T/bl-l" bash "$LIB/steps/baseline.sh"
ok 'common.sh：镜像、安装包、dev 频道的变量与函数都已删除' bash -c '. "$1"
  for v in ORIGIN CHANNEL PUBLIC BUNDLE_HTTP CADDY_IMAGE KIRI_REPO SSHD_IMAGE BASE_LEVEL STAGE0 IMAGE_GATES DEVLIST_REFRESH; do [[ ! -v $v ]] || { echo "还在：$v"; exit 1; }; done
  for fn in builds_images last_full_file live_mac_base bundle_component host_tag base_dir write_channel_json static_elf sign_bundle; do ! declare -F "$fn" > /dev/null || { echo "还在：$fn"; exit 1; }; done' _ "$LIB/common.sh"
# The aihub step builds and runs the shared AIHub's arm64 image under QEMU; binfmt's qemu-aarch64 registration is lost
# when the Docker host reboots, so preflight runs `uname -m` in an arm64 container first. A fake docker (a function)
# answers like a working, a lost and a broken emulation.
probe() {   # probe ANSWER RC: arm64_runs IMAGE with a docker that logs its arguments, prints ANSWER and exits RC
  bash -c '. "$1"; a=$2 r=$3 f=$4; docker() { printf "%s\n" "$*" > "$f"; printf "%s\n" "$a"; return "$r"; }; PFX=pf286-dev31-; arm64_runs img:arm64' \
    _ "$LIB/common.sh" "$1" "$2" "$T/probe-args"
}
ok 'arm64_runs：arm64 容器里 uname -m = aarch64 → 通过' probe aarch64 0
ok 'arm64_runs：按 linux/arm64 起记录的镜像（--rm、无网络、本次前缀的名字），入口换成 uname -m' bash -c '
  [[ $(cat "$1") == "run --rm --name pf286-dev31-arm64-probe --network none --platform linux/arm64 --entrypoint uname img:arm64 -m" ]]' _ "$T/probe-args"
no 'arm64_runs：uname -m 是 x86_64（模拟没生效）→ 停' probe x86_64 0
ok 'arm64_runs：停下时说出 uname -m 的结果、binfmt 重启后会丢、怎么重新注册' bash -c '
  out=$(. "$1"; docker() { echo x86_64; }; PFX=x-; arm64_runs img 2>&1); [[ $out == *"x86_64"*"aarch64"* && $out == *binfmt* &&
    $out == *"docker run --privileged --rm tonistiigi/binfmt --install arm64"* ]]' _ "$LIB/common.sh"
no 'arm64_runs：容器起不来（exec format error）→ 停' probe 'exec /usr/bin/uname: exec format error' 1
eq 'builds_with_qemu：host、full 要（aihub 步），client 不要' 'host:y full:y client:n' \
  bash -c '. "$1"; for m in host full client; do printf "%s:%s " "$m" "$(builds_with_qemu "$m" && echo y || echo n)"; done | sed "s/ $//"' _ "$LIB/common.sh"
ok 'preflight：实跑的 arm64 运行探针与 docker buildx 都按 builds_with_qemu' bash -c '
  grep -q "^! builds_with_qemu \"\$MODE\" || verdict \"arm64 容器能运行" "$1" && grep -q "^! builds_with_qemu \"\$MODE\" || verdict .docker buildx 可用. docker buildx version" "$1"' _ "$LIB/steps/preflight.sh"
ok 'preflight（dry-run，host）：说明 arm64 运行探针与 docker buildx' bash -c '
  [[ $1 == *"arm64 运行探针"*"uname -m"* && $1 == *"docker buildx 可用"* ]]' _ "$(preflight_dry "$T/pf-data" host)"
ok 'preflight（dry-run，client）：不构建，不查 arm64 运行探针与 buildx' bash -c '
  [[ $1 != *"arm64 运行探针"* && $1 != *"docker buildx"* ]]' _ "$(preflight_dry "$T/pf-data" client)"
ok 'preflight：有 aihub 步的计划核对快照 deploy.sh 的服务器模式（aihub_deploy_ready）' bash -c '
  grep -q "^! in_plan \"\$MODE\" aihub || verdict .*aihub_deploy_ready \"\$REPO/.polyforge/deploy.sh\"" "$1"' _ "$LIB/steps/preflight.sh"
# A session Pi Web 0.1.14 started carries NODE_ENV=production (npm ci then skips devDependencies): the two entry points
# drop it before their first command — a readlink that records its environment comes first on PATH.
mkdir -p "$T/envbin"
printf '#!/bin/sh\nenv > "%s/entry-env"\numask > "%s/entry-umask"\nexec /usr/bin/readlink "$@"\n' "$T" "$T" > "$T/envbin/readlink"
chmod +x "$T/envbin/readlink"
entry_env_clean() {   # entry_env_clean SCRIPT ARGS...: the script's first command saw no NODE_ENV
  rm -f "$T/entry-env"
  NODE_ENV=production PATH=$T/envbin:$PATH bash "$@" > /dev/null 2>&1
  [[ -s $T/entry-env ]] && ! grep -q '^NODE_ENV=' "$T/entry-env"
}
ok 'dev-release.sh：NODE_ENV=production 进不了它的第一个命令' entry_env_clean "$KIT/dev-release.sh"
ok 'precheck.sh：NODE_ENV=production 进不了它的第一个命令' entry_env_clean "$KIT/precheck.sh" --help
# A kit that inherited the host shell's umask 077 made verify's fixtures (test-unit, service-test, site-test), the Mac
# ZIP and the AIHub image 0700/0600 where the gates (umask 022) had 0755/0644. The umask is the repository's
# declaration (env_umask, lib/env-settings.sh), applied before common.sh is read (the readlink that finds common.sh is
# the last one the stub records).
for e in dev-release.sh precheck.sh; do
  ok "$e：调用者 umask 077，读入 common.sh 起就是仓库声明的 umask 022" bash -c '
    rm -f "$2/entry-umask"; umask 077; PATH=$2/envbin:$PATH bash "$1" --help > /dev/null 2>&1; [[ $(cat "$2/entry-umask") == 0022 ]]' _ "$KIT/$e" "$T"
done
eq 'env-settings.sh 的 umask 就是 verify-scope.conf 的 env_umask（门禁与发布共用这一份）' \
  "$(printf '%04o' "$((8#$(bash "$REPO/tools/release/lib/env-fingerprint.sh" --setting umask "$REPO")))")" \
  bash -c 'umask 077; . "$1"; umask' _ "$LIB/env-settings.sh"
ok 'dev-release.sh、precheck.sh 不再自己写死 umask（只从 env-settings.sh 取）' bash -c '! grep -nE "^[[:space:]]*umask [0-7]" "$1" "$2"' _ "$KIT/dev-release.sh" "$KIT/precheck.sh"
ES=$T/es
mkdir -p "$ES/tools/release/lib" "$ES/.polyforge"
cp "$LIB/env-settings.sh" "$ES/tools/release/lib/" && cp "$REPO/tools/release/lib/env-fingerprint.sh" "$ES/tools/release/lib/"
echo 'stack=none' > "$ES/.polyforge/verify-scope.conf"
no 'env-settings.sh：仓库没有声明 env_umask → 停下（不按调用者的 umask 跑）' bash -c '. "$1"' _ "$ES/tools/release/lib/env-settings.sh"
echo 'env_umask=99' > "$ES/.polyforge/verify-scope.conf"
no 'env-settings.sh：声明写错 → 停下' bash -c '. "$1"' _ "$ES/tools/release/lib/env-settings.sh"
for m in host client full; do
  SD=$(DRY=1 MODE=$m DIST_CHANNEL=rc DIST_KEY_NAME=dev DIST_PUBKEY=$T/test-public.pem DIST_KEY=$T/test-private.pem W=/w L=/l \
    VERSION=0.3.0-rc.27 TAG=rc27 PFX=x SECURITY=false bash "$LIB/steps/stage.sh" 2>&1)
  case $m in
    host) ok 'stage（dry-run，host）：三个原生主机条目与共享 AIHub，不发客户端' bash -c '[[ $1 == *"native-host ×3（linux-amd64 linux-arm64 darwin-arm64）"*"aihub ×2（存档＋部署包）"* && $1 != *"mac-app"* && $1 == *"不发客户端"* ]]' _ "$SD" ;;
    client) ok 'stage（dry-run，client）：mac-app、Linux 客户端与 APK，没有主机条目' bash -c '[[ $1 == *"mac-app、linux-client"* && $1 != *"native-host"* && $1 != *"aihub ×2"* && $1 == *"android.json"* ]]' _ "$SD" ;;
    full) ok 'stage（dry-run，full）：全部' bash -c '[[ $1 == *"native-host ×3"*"aihub ×2（存档＋部署包）"*"mac-app、linux-client"* && $1 == *"android.json"* ]]' _ "$SD" ;;
  esac
done
ok 'stage：mac-app 不再带 base 配对字段；原生条目带平台与 minClient' bash -c '
  ! grep -qE "baseLevel|stage0|mac-base|bundle-envelope|kind: \"base\"|kind: \"installer\"|W/installer" "$1" && grep -q "kind: \"native-host\", platform: \$p, minClient: \$m" "$1"' _ "$LIB/steps/stage.sh"
for s in "${FP[@]}"; do
  read -r -a sc <<< "$(step_script "$s")"
  ok "步骤脚本存在：$s" test -f "$LIB/steps/${sc[0]}"
  ok "步骤有标题：$s" test "$(step_title "$s")" != '?'
done

# ---------------------------------------------------------------- verify and mac (dry-run)
VF=$(VERIFY_PARALLEL=0 DRY=1 MODE=full VERSION=0.3.0-dev.25 TAG=dev25 PFX=pf286-dev25- W=/w L=/l bash "$LIB/steps/verify.sh" 2>&1)
# the lanes of VERIFY_LANES (test-browser, segfetch-test, the other station checks, the rest) side by
# side, one hold of the heavy lock; serial above the load limit
VFP=$(VERIFY_PARALLEL_MAX_LOAD=100000 DRY=1 MODE=full VERSION=0.3.0-dev.25 TAG=dev25 PFX=pf286-dev25- W=/w L=/l bash "$LIB/steps/verify.sh" 2>&1)
ok 'verify（dry-run，分路）：test-browser（Playwright workers 4）、segfetch-test、其余 station 两项、其余 6 项各一路，一次拿重任务锁，各项不再各自 flock' bash -c '
  [[ $1 == *"4 路并行"*"一次拿重任务锁 $2：test-browser（Playwright workers 4） | segfetch-test | bundle-test site-test | typecheck test-unit test-e2e-workstation test-desktop service-typecheck service-test"* &&
     $1 == *"CLIENT_BROWSER_WORKERS=4 npm run test:browser"* && $1 == *"(cd /w/source/apps/desktop && npm run typecheck)"* &&
     $1 != *"flock $2 unshare"* ]]' _ "$VFP" "$HEAVY_LOCK"
VFPO=$(VERIFY_PARALLEL_MAX_LOAD=100000 VERIFY_BROWSER_WORKERS=3 DRY=1 MODE=full VERSION=0.3.0-dev.25 TAG=dev25 PFX=pf286-dev25- W=/w L=/l bash "$LIB/steps/verify.sh" 2>&1)
ok 'verify（dry-run，分路）：VERIFY_BROWSER_WORKERS 可覆盖默认值' bash -c '
  [[ $1 == *"test-browser（Playwright workers 3）"* && $1 == *"CLIENT_BROWSER_WORKERS=3 npm run test:browser"* ]]' _ "$VFPO"
VFS=$(VERIFY_PARALLEL_MAX_LOAD=0 DRY=1 MODE=full VERSION=0.3.0-dev.25 TAG=dev25 PFX=pf286-dev25- W=/w L=/l bash "$LIB/steps/verify.sh" 2>&1)
ok 'verify（dry-run）：负载超过上限 → 串行，每项各自 flock，不加 Playwright workers' bash -c '
  [[ $1 == *"串行跑"* && $1 == *"flock $2 unshare -n sh -c "*"npm run test:browser"* && $1 != *CLIENT_BROWSER_WORKERS* ]]' _ "$VFS" "$HEAVY_LOCK"
ok 'verify（dry-run）：说明按项复用，列出本提交每项是复用还是要跑' bash -c '[[ $1 == *"按项复用门禁记录"* && $1 == *"# typecheck"*"要跑"* ]]' _ "$VF"
ok 'verify（dry-run）：bundle、segfetch、site 测试都跑' bash -c '
  for t in segfetch-test site-test bundle-test; do [[ $1 == *"> /l/verify/$t.log"* ]] || exit 1; done' _ "$VF"
MC=$(DRY=1 MODE=full VERSION=0.3.0-rc.26 TAG=rc26 PFX=pf286-rc26- W=/w L=/l DIST_CHANNEL=rc LAST_VERSION=0.3.0-rc.25 bash "$LIB/steps/mac.sh" 2>&1)
ok 'mac（dry-run）：PF_APP_RELEASE 是本版本，只打应用本身（不带 Kiri 运行时），UPGRADE.md 的上一版是上次发布' bash -c '
  [[ $1 == *"PF_APP_RELEASE=0.3.0-rc.26 RCODESIGN="* && $1 != *KIRI* && $1 != *PF_APP_DEV* &&
     $1 == *"verify-mac.py /w polyforge-client_0.3.0_mac_arm64-adhoc.zip 0.3.0-rc.26"* &&
     $1 == *"{{PREV}}={{VIA}}=0.3.0-rc.25"* && $1 == *"Polyforge-0.3.0-rc.26-arm64.zip"* ]] || { printf "%s\n" "$1"; exit 1; }' _ "$MC"
LX=$(DRY=1 MODE=client VERSION=0.3.0-rc.26 TAG=rc26 PFX=pf286-rc26- W=/w L=/l DIST_CHANNEL=rc bash "$LIB/steps/linux-client.sh" 2>&1)
ok 'linux-client（dry-run）：package:linux，交付为 Polyforge-<版本>-linux-amd64.tar.gz' bash -c '
  [[ $1 == *"npm run package:linux"* && $1 == *"/w/delivery/Polyforge-0.3.0-rc.26-linux-amd64.tar.gz"* ]] || { printf "%s\n" "$1"; exit 1; }' _ "$LX"
HS=$(DRY=1 MODE=host VERSION=0.3.0-rc.26 TAG=rc26 PFX=pf286-rc26- W=/w L=/l MIN_CLIENT=0.3.0-rc.25 bash "$LIB/steps/host-smoke.sh" 2>&1)
ok 'host-smoke（dry-run）：本次 linux-amd64 的 pf 制品、W/web、hostop，本次前缀' bash -c '
  [[ $1 == *"host-smoke.sh --source /w/source"*"--pf-artifact /w/pf-artifact/linux-amd64"*"--web /w/web --hostop /w/bundle/hostop.mjs --version 0.3.0-rc.26 --min-client 0.3.0-rc.25"*"--prefix pf286-rc26-hs-"* ]] || { printf "%s\n" "$1"; exit 1; }
  [[ $1 == *"--tailscale "*"ARTIFACTS/tailscale"* ]] || { printf "%s\n" "$1"; exit 1; }' _ "$HS"
ok 'host-smoke：脚本、驱动与容器文件就位，语法正确（开发版本地频道，不用 dev-builds）' bash -c 'bash -n "$1/host-smoke.sh" && ! grep -v "^[[:space:]]*#" "$1/host-smoke/Dockerfile" | grep -qi "systemd" && grep -q "sshd" "$1/host-smoke/Dockerfile" && grep -q "nativeUIFlow" "$1/host-smoke.ts" && grep -q "urlBase" "$1/host-smoke.ts" && ! grep -q "dev-builds" "$1/host-smoke.sh" "$1/host-smoke.ts"' _ "$LIB/smoke"

ok 'verify-mac.py：ZIP 每一项其他用户可读（目录可进），链接除外' bash -c '
  grep -qF "zipfile.ZipFile(zip_path)" "$1" && grep -qF "0o005 if item.is_dir() else 0o004" "$1" && grep -qF "stat.S_ISLNK(mode)" "$1"' _ "$LIB/smoke/verify-mac.py"
# The shared AIHub's channel files per arch, from pf's aihub and the snapshot's deploy/Dockerfile, built by
# BuildKit like the host images (loaded + its archive in one build, never docker save); the deploy package from the snapshot.
AH=$(DRY=1 MODE=host VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l bash "$LIB/steps/aihub.sh" 2>&1)
ok 'aihub（dry-run）：每架构 pf 的 aihub + 快照的 deploy/Dockerfile，自己的 builder，载入与存档同一次构建（层不压缩），不用 docker save' bash -c '
  for a in amd64 arm64; do
    [[ $1 == *"/w/pf-artifact/linux-$a/aihub"*"/w/aihub/ctx-$a/aihub"* && $1 == *"/w/source/deploy/Dockerfile"*"/w/aihub/ctx-$a/Dockerfile"* ]] || exit 1
    [[ $1 == *"buildx build --builder pf286-dev26-builder --platform linux/$a --provenance=false --progress plain --output type=docker --output type=docker"*"dest=/w/aihub/image-$a.tar"*"compression=uncompressed"*"force-compression=true -t pf286-dev26-aihub:$a ."* ]] || exit 1
    [[ $1 == *"polyforge-aihub-0.3.0-dev.26-$a.tar.zst"* ]] || exit 1
  done
  [[ $1 != *"docker save"* && $1 != *"--load"* && $1 == *"docker buildx rm pf286-dev26-builder"* && $1 == *"rm -f /w/aihub/image-amd64.tar /w/aihub/image-arm64.tar"* ]]' _ "$AH"
ok 'aihub（dry-run）：aihub 以 0755、Dockerfile 以 0644 进构建上下文（COPY 保留上下文的模式，umask 077 下 aihub 是 0700）' bash -c '
  for a in amd64 arm64; do
    [[ $1 == *"install -m 0755 /w/pf-artifact/linux-$a/aihub /w/aihub/ctx-$a/aihub"* && $1 == *"install -m 0644 /w/source/deploy/Dockerfile /w/aihub/ctx-$a/Dockerfile"* ]] || exit 1
  done' _ "$AH"
ok 'aihub（dry-run）：核对 index.json 一个镜像、config = 镜像 ID、镜像里 /aihub 的 sha256 = pf 的 SHA256SUMS、--version = v0.3.0-dev.26、HTTP 有应答、入口 /aihub、平台；部署包取自快照' bash -c '
  [[ $1 == *"index.json"* && $1 == *SHA256SUMS* && $1 == *"v0.3.0-dev.26"* && $1 == *"HTTP"* && $1 == *"入口是 /aihub"* && $1 == *"平台 linux/arm64"* &&
     $1 == *"polyforge-aihub-deploy-0.3.0-dev.26.tar.gz"* && $1 == *"/w/source/.polyforge/deploy.sh"* ]]' _ "$AH"
AK=$T/aihub-kit
mkdir -p "$AK/src/.polyforge" "$AK/src/deploy/sql/v0.3.0" "$AK/src/deploy/sql/v0.3.1"
printf '#!/bin/sh\n# usage: deploy.sh v<version> --on-server --package <dir> (--dry-run | --confirm v<version>)\necho deploy\n' > "$AK/src/.polyforge/deploy.sh"
printf 'package sql\n' > "$AK/src/deploy/sql/embed.go"
printf 'select 1;\n' > "$AK/src/deploy/sql/v0.3.0/001.sql"
printf 'select 2;\n' > "$AK/src/deploy/sql/v0.3.1/001.sql"
printf 'services: {}\n' > "$AK/src/deploy/docker-compose.yml"
printf 'v0.3.0-dev.31\nv0.3.0-rc.1\n' > "$AK/versions"
ok 'aihub_kit：部署包 = deploy.sh（可执行）+ sql/<版本>/ + docker-compose.yml，不带 embed.go' bash -c '
  . "$1"; aihub_kit "$2/src" "$2/a.tar.gz" 1765000000 "$2/versions" || exit 1
  [[ $(tar -tzf "$2/a.tar.gz" | LC_ALL=C sort | tr "\n" " ") == "./ ./deploy.sh ./docker-compose.yml ./released-versions ./sql/ ./sql/SHA256SUMS ./sql/v0.3.0/ ./sql/v0.3.0/001.sql ./sql/v0.3.1/ ./sql/v0.3.1/001.sql " ]] || exit 1
  [[ $(tar -tvzf "$2/a.tar.gz" ./deploy.sh) == -rwxr-xr-x\ 0/0* ]]' _ "$LIB/common.sh" "$AK"
ok 'aihub_kit：同一快照两次打包字节相同（排序、属主 0、mtime 固定、gzip 不带时间）' bash -c '
  . "$1"; sleep 1; aihub_kit "$2/src" "$2/b.tar.gz" 1765000000 "$2/versions" && cmp -s "$2/a.tar.gz" "$2/b.tar.gz"' _ "$LIB/common.sh" "$AK"
# Two runs on one file system read directories in the same order, so the byte comparison above cannot see a lost
# --sort=name: the archive's own order (not re-sorted here) must be the sorted one. The 0/0 above holds because the
# names are numeric (--numeric-owner); run as root without it, tar would list root/root.
eq 'aihub_kit：包里条目按名排序（原始顺序，不靠目录读出的顺序）' './ ./deploy.sh ./docker-compose.yml ./released-versions ./sql/ ./sql/SHA256SUMS ./sql/v0.3.0/ ./sql/v0.3.0/001.sql ./sql/v0.3.1/ ./sql/v0.3.1/001.sql ./sql/v0.3.1/002.sql ./sql/v0.3.1/010.sql ./sql/v0.3.1/a.sql ./sql/v0.3.1/b.sql ./sql/v0.3.1/z.sql' \
  bash -c '. "$1"; for f in z b 010 a 002; do printf "select 3;\n" > "$2/src/deploy/sql/v0.3.1/$f.sql"; done
    aihub_kit "$2/src" "$2/o.tar.gz" 1765000000 "$2/versions" && tar -tzf "$2/o.tar.gz" | tr "\n" " " | sed "s/ $//"
    rm -f "$2"/src/deploy/sql/v0.3.1/{z,b,010,a,002}.sql' _ "$LIB/common.sh" "$AK"
# The package seals its sql/ (sql/SHA256SUMS, deploy.sh --on-server checks it) and
# lists the versions a server may run (released-versions: a running pre-release must be one).
ok 'aihub_kit：sql/SHA256SUMS 逐个文件封住 sql/（服务器模式核对），released-versions 是给的版本清单' bash -c '
  rm -rf "$2/x" && mkdir -p "$2/x" && tar -xzf "$2/a.tar.gz" -C "$2/x" || exit 1
  [[ $(cut -d " " -f3 "$2/x/sql/SHA256SUMS" | tr "\n" " ") == "v0.3.0/001.sql v0.3.1/001.sql " ]] || exit 1
  (cd "$2/x/sql" && sha256sum -c --strict --quiet SHA256SUMS) && cmp -s "$2/x/released-versions" "$2/versions"' _ "$LIB/common.sh" "$AK"
no 'aihub_kit：没有版本清单文件 → 失败' bash -c '. "$1"; aihub_kit "$2/src" "$2/e.tar.gz" 1765000000 "$2/no-such-file"' _ "$LIB/common.sh" "$AK"
# The frozen rule at release time (deploy review 1): a deploy/sql/<v> a shipped revision (a v* tag, or the commit of a
# release the kit recorded) carries must be byte for byte the one this commit ships; the retired v2.x line excepted.
FZ=$T/frozen-repo
git init -q -b main "$FZ"
fz() { git -C "$FZ" -c user.email=t@t -c user.name=t "$@"; }
mkdir -p "$FZ/deploy/sql/v1.0.0" "$FZ/deploy/sql/v2.20.6"
printf 'select 1;\n' > "$FZ/deploy/sql/v1.0.0/upgrade.sql"; printf 'select 2;\n' > "$FZ/deploy/sql/v2.20.6/upgrade.sql"
fz add -A && fz commit -q -m one && fz tag v1.0.0
mkdir -p "$FZ/deploy/sql/v1.1.0"; printf 'select 3;\n' > "$FZ/deploy/sql/v1.1.0/upgrade.sql"
fz add -A && fz commit -q -m two
FZ_REL=$(git -C "$FZ" rev-parse HEAD)   # a channel release of this commit (no tag): it shipped v1.1.0
ok 'sql_frozen：已发出的目录都没动、新目录（只在本次提交里）→ 通过' bash -c '. "$1"; sql_frozen "$2" HEAD v1.0.0 "$3"' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
printf 'select 2; -- edited\n' > "$FZ/deploy/sql/v2.20.6/upgrade.sql"; fz commit -q -am retired
ok 'sql_frozen：退役的 v2.x 目录改了不算（deploy.sh 也按名排除它们）' bash -c '. "$1"; sql_frozen "$2" HEAD v1.0.0 "$3"' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
printf 'select 3; -- edited\n' > "$FZ/deploy/sql/v1.1.0/upgrade.sql"; fz commit -q -am edited-channel
no 'sql_frozen：改了某次频道发布（记录的提交，没有 tag）发出的目录 → 拒绝' bash -c '. "$1"; sql_frozen "$2" HEAD v1.0.0 "$3"' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
ok 'sql_frozen：停下时说出目录和发出它的版本' bash -c '. "$1"; out=$(sql_frozen "$2" HEAD v1.0.0 "$3") && exit 1; [[ $out == *"deploy/sql/v1.1.0"*"${3:0:12}"* ]]' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
fz checkout -q "$FZ_REL" -- deploy/sql/v1.1.0 && fz commit -q -m restore
printf 'select 1; -- edited\n' > "$FZ/deploy/sql/v1.0.0/upgrade.sql"; fz commit -q -am edited-tag
no 'sql_frozen：改了已发版 tag 里的目录 → 拒绝' bash -c '. "$1"; sql_frozen "$2" HEAD v1.0.0 "$3"' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
no 'sql_frozen：记录的发布提交读不到（不能比对）→ 拒绝' bash -c '. "$1"; sql_frozen "$2" HEAD "$(printf 0%.0s {1..40})"' _ "$LIB/common.sh" "$FZ"
eq 'shipped_revs：仓库的 v* tag 加 releases.tsv 记的提交（第 6 列）' "v1.0.0 $FZ_REL" bash -c '
  . "$1"; mkdir -p "$3"
  printf "0.3.0-rc.2\tbundle\tt\tw\tf\t%s\n0.3.0-dev.28\tbundle\tt\tw\tf\n" "$4" > "$3/releases.tsv"
  shipped_revs "$2" "$3" | tr "\n" " " | sed "s/ $//"' _ "$LIB/common.sh" "$FZ" "$T/fz-state" "$FZ_REL"
eq 'released_versions：v* tag 加 releases.tsv 记的版本（加 v），排序去重' 'v0.3.0-dev.28 v0.3.0-rc.2 v1.0.0' bash -c '
  . "$1"; released_versions "$2" "$3" | tr "\n" " " | sed "s/ $//"' _ "$LIB/common.sh" "$FZ" "$T/fz-state"
ok 'aihub-build.sh：不读发布配置，ARCHES/aihub_kit/released_versions/sql_frozen 参数显式传入' bash -c '
  unset PF_RELEASE_CONFIG; PF_RELEASE_CONFIG=/nonexistent; export PF_RELEASE_CONFIG
  . "$1"
  [[ ${ARCHES[*]} == "arm64 amd64" ]] || exit 1
  [[ $(released_versions "$2" "$3" | tr "\n" " ") == "v0.3.0-dev.28 v0.3.0-rc.2 v1.0.0 " ]] || exit 1
  sql_frozen "$2" "$4" v1.0.0 > /dev/null || exit 1
  mkdir -p "$5/out" && aihub_kit "$5/src" "$5/out/k.tar.gz" 1765000000 "$5/versions"' _ "$LIB/aihub-build.sh" "$FZ" "$T/fz-state" "$FZ_REL" "$AK"
# A fragmented file (.polyforge/fragments.conf) ships whole: the freeze refuses a commit whose fragments still wait.
ok 'fragments_assembled：没有 fragments.conf → 通过' bash -c '. "$1"; fragments_assembled "$2" HEAD' _ "$LIB/common.sh" "$FZ"
mkdir -p "$FZ/.polyforge" "$FZ/docs/notes.d"; printf 'doc=docs/notes.md docs/notes.d\nsection=^## v\n' > "$FZ/.polyforge/fragments.conf"
printf 'h\n' > "$FZ/docs/notes.md"; fz add -A && fz commit -q -m frag-conf
ok 'fragments_assembled：声明了但没有片段 → 通过' bash -c '. "$1"; fragments_assembled "$2" HEAD' _ "$LIB/common.sh" "$FZ"
printf '## v1.1.0, x (p#1)\n' > "$FZ/docs/notes.d/1.md"; fz add -A && fz commit -q -m frag-waits
no 'fragments_assembled：有等待拼接的片段 → 拒绝' bash -c '. "$1"; fragments_assembled "$2" HEAD' _ "$LIB/common.sh" "$FZ"
ok 'fragments_assembled：停下时说出片段和 assemble 命令' bash -c '. "$1"; out=$(fragments_assembled "$2" HEAD) && exit 1; [[ $out == *"docs/notes.d/1.md"*"tools/fragments assemble"* ]]' _ "$LIB/common.sh" "$FZ"
fz rm -q -r docs/notes.d .polyforge && fz commit -q -m frag-assembled
ok 'preflight 与 freeze 都核对片段已拼接' bash -c 'grep -q "verdict .没有等待拼接的片段.* fragments_assembled \"\$REPO\" HEAD" "$1" && [[ $(grep -c "fragments_assembled \"\$REPO\" \"\$commit\"" "$2") == 2 ]]' _ "$LIB/steps/preflight.sh" "$LIB/steps/freeze.sh"
ok 'preflight：有 aihub 步的计划核对目录冻结（sql_frozen 对 HEAD 与已发版本）' bash -c '
  grep -q "^! in_plan \"\$MODE\" aihub || verdict .*sql_frozen \"\$REPO\" HEAD \$(shipped_revs \"\$REPO\" \"\$STATE_DIR\")" "$1"' _ "$LIB/steps/preflight.sh"
ok 'aihub 步：打包前再核目录冻结，部署包带上 released-versions' bash -c '
  grep -q "sql_frozen \"\$repo\" \"\$commit\" \$(shipped_revs \"\$repo\" \"\$state_dir\")" "$1" &&
  grep -q "released_versions \"\$repo\" \"\$state_dir\" > " "$1" &&
  grep -q "aihub_deploy_package" "$2"' _ "$LIB/aihub-build.sh" "$LIB/steps/aihub.sh"
no 'aihub_kit：快照的 deploy.sh 没有服务器模式（--on-server）→ 失败' bash -c '
  . "$1"; mkdir -p "$2/old/.polyforge" "$2/old/deploy/sql" && printf "#!/bin/sh\necho deploy\n" > "$2/old/.polyforge/deploy.sh" &&
  printf "services: {}\n" > "$2/old/deploy/docker-compose.yml" && aihub_kit "$2/old" "$2/d.tar.gz" 1765000000 "$2/versions"' _ "$LIB/common.sh" "$AK"
ok 'aihub_deploy_ready：停下时说缺服务器模式、Mac 应用的「升级…」装不上' bash -c '
  out=$(. "$1"; aihub_deploy_ready "$2/old/.polyforge/deploy.sh" 2>&1) && exit 1; [[ $out == *"--on-server"*"「升级…」"* ]]' _ "$LIB/common.sh" "$AK"
ok 'aihub_deploy_ready：有 --on-server 的 deploy.sh 通过' bash -c '. "$1"; aihub_deploy_ready "$2/src/.polyforge/deploy.sh"' _ "$LIB/common.sh" "$AK"
no 'aihub_kit：快照里没有 .polyforge/deploy.sh → 失败' bash -c '. "$1"; mkdir -p "$2/empty/deploy/sql"; aihub_kit "$2/empty" "$2/c.tar.gz" 1765000000 "$2/versions"' _ "$LIB/common.sh" "$AK"
mkdir -p "$AK/w/aihub"
for a in amd64 arm64; do
  printf '{"platform":"linux/%s","imageId":"sha256:%s","manifestDigest":"sha256:%s","aihub":{"sha256":"%s"}}\n' "$a" "$(printf 'a%.0s' {1..64})" \
    "$(printf 'b%.0s' {1..64})" "$(printf 'c%.0s' {1..64})" > "$AK/w/aihub/polyforge-aihub-0.3.0-dev.26-$a.json"
done
eq 'aihub_items：两个 aihub 条目（存档、部署包、imageId、manifestDigest、aihub.sha256），stage.mjs 的形状' \
  "$(for a in arm64 amd64; do printf '{"kind":"aihub","arch":"%s","file":"%s/w/aihub/polyforge-aihub-0.3.0-dev.26-%s.tar.zst","deploy":"%s/w/aihub/polyforge-aihub-deploy-0.3.0-dev.26.tar.gz","payload":{"imageId":"sha256:%s","manifestDigest":"sha256:%s","aihub":{"sha256":"%s"}}}\n' \
    "$a" "$AK" "$a" "$AK" "$(printf 'a%.0s' {1..64})" "$(printf 'b%.0s' {1..64})" "$(printf 'c%.0s' {1..64})"; done)" \
  bash -c '. "$1"; aihub_items "$2/w" 0.3.0-dev.26' _ "$LIB/common.sh" "$AK"
no 'aihub_items：描述的平台不是该架构 → 失败' bash -c '. "$1"; sed -i "s#linux/arm64#linux/amd64#" "$2/w/aihub/polyforge-aihub-0.3.0-dev.26-arm64.json"; aihub_items "$2/w" 0.3.0-dev.26' _ "$LIB/common.sh" "$AK"
# aihub.sh's checks of a built image, without Docker. aihub_image_ok ARCH VERSION TAR
# INSPECT WANT_SHA GOT_SHA GOT_VERSION HTTP_CODE prints the archive's manifest digest; each case below breaks one check.
AI=$T/aihub-image
AID=$(printf 'd%.0s' {1..64}) AMD=$(printf 'e%.0s' {1..64}) ASHA=$(printf 'f%.0s' {1..64})
mkdir -p "$AI"
mk_aihub_tar() {   # mk_aihub_tar OUT CONFIG DIGEST...: index.json names DIGEST... (none: no index.json), manifest.json's Config
  local d=$AI/x
  rm -rf "$d" && mkdir -p "$d"
  jq -n --arg c "$2" '[{Config: $c, RepoTags: ["pf286-dev26-aihub:amd64"], Layers: []}]' > "$d/manifest.json"
  if (( $# > 2 )); then
    jq -n '{schemaVersion: 2, manifests: [$ARGS.positional[] | {mediaType: "application/vnd.oci.image.manifest.v1+json", digest: .}]}' --args "${@:3}" > "$d/index.json"
    tar -cf "$1" -C "$d" index.json manifest.json
  else
    tar -cf "$1" -C "$d" manifest.json
  fi
}
mk_aihub_inspect() {   # mk_aihub_inspect OUT ENTRYPOINT CMD [ARCH [ID]]: docker image inspect's array
  jq -n --arg id "${5-sha256:$AID}" --argjson e "$2" --argjson c "$3" --arg a "${4:-amd64}" \
    '[{Id: $id, Os: "linux", Architecture: $a, Config: {Entrypoint: $e, Cmd: $c}}]' > "$1"
}
AEP='["/aihub","-data-dir","/data","-listen",":8080"]'
mk_aihub_tar "$AI/ok.tar" "blobs/sha256/$AID" "sha256:$AMD"
mk_aihub_tar "$AI/two.tar" "blobs/sha256/$AID" "sha256:$AMD" "sha256:$AID"
mk_aihub_tar "$AI/none.tar" "blobs/sha256/$AID"
mk_aihub_tar "$AI/other-config.tar" "blobs/sha256/$AMD" "sha256:$AMD"
mk_aihub_tar "$AI/empty-config.tar" "blobs/sha256/" "sha256:$AMD"   # what the config check alone would accept for an empty ID
mk_aihub_inspect "$AI/ok.json" "$AEP" null
mk_aihub_inspect "$AI/sh.json" '["/bin/sh","-c","/aihub -data-dir /data"]' null
mk_aihub_inspect "$AI/cmd.json" "$AEP" '["-dev"]'
mk_aihub_inspect "$AI/no-ep.json" null '["/aihub"]'
mk_aihub_inspect "$AI/bare.json" null null
mk_aihub_inspect "$AI/arm.json" "$AEP" null arm64
mk_aihub_inspect "$AI/no-id.json" "$AEP" null amd64 ''
aiok() {   # aiok [NAME=VALUE...]: aihub_image_ok on the good inputs, NAME (tar inspect want got version code) replaced
  local arch=amd64 tar=$AI/ok.tar inspect=$AI/ok.json want=$ASHA got=$ASHA version=v0.3.0-dev.26 code=404 kv
  for kv in "$@"; do local "$kv"; done
  bash -c '. "$1"; shift; aihub_image_ok "$@"' _ "$LIB/common.sh" "$arch" 0.3.0-dev.26 "$tar" "$inspect" "$want" "$got" "$version" "$code"
}
eq 'aihub_image_ok：都对 → 打印存档的 manifest digest' "sha256:$AMD" aiok
ai_says() {   # ai_says NAME=VALUE WANT...: aihub_image_ok with one input replaced fails and its message has WANT... in order
  local out w pat=*
  out=$(aiok "$1" 2>&1) && return 1
  for w in "${@:2}"; do pat+="$w*"; done
  # shellcheck disable=SC2053
  [[ $out == $pat ]]
}
ok 'aihub_image_ok：任何 HTTP 应答都算起来了（200、500）' bash -c '[[ $1 == sha256:* && $2 == sha256:* ]]' _ "$(aiok code=200)" "$(aiok code=500)"
no 'aihub_image_ok：存档 index.json 有两个镜像 → 失败' aiok tar="$AI/two.tar"
no 'aihub_image_ok：存档没有 index.json（docker save 的老样子）→ 失败' aiok tar="$AI/none.tar"
no 'aihub_image_ok：存档 manifest.json 的 Config 不是镜像 ID → 失败' aiok tar="$AI/other-config.tar"
no 'aihub_image_ok：镜像里 /aihub 的 sha256 与 pf 的不同 → 失败' aiok got="$AMD"
no 'aihub_image_ok：SHA256SUMS 没有这一架构（期望值为空）、镜像里也读不出 → 失败' aiok want= got=
no 'aihub_image_ok：/aihub --version 是别的版本 → 失败' aiok version=v0.3.0-dev.25
no 'aihub_image_ok：/aihub --version 带多余字样 → 失败' aiok version='v0.3.0-dev.26 (dirty)'
no 'aihub_image_ok：/aihub --version 失败（空）→ 失败' aiok version=
no 'aihub_image_ok：120 秒内没有 HTTP 应答（000）→ 失败' aiok code=000
no 'aihub_image_ok：探针没有拿到状态码（空）→ 失败' aiok code=
no 'aihub_image_ok：镜像入口不是 /aihub（sh -c 起它）→ 失败' aiok inspect="$AI/sh.json"
no 'aihub_image_ok：入口是 /aihub 但另有 Cmd → 失败' aiok inspect="$AI/cmd.json"
no 'aihub_image_ok：没有入口、Cmd 起 /aihub → 失败' aiok inspect="$AI/no-ep.json"
no 'aihub_image_ok：既没有入口也没有 Cmd（底座的默认程序）→ 失败' aiok inspect="$AI/bare.json"
no 'aihub_image_ok：镜像平台不是该架构（arm64 当 amd64）→ 失败' aiok inspect="$AI/arm.json"
no 'aihub_image_ok：inspect 没有镜像 ID → 失败' aiok inspect="$AI/no-id.json"
no 'aihub_image_ok：inspect 没有镜像 ID，存档的 Config 恰是 blobs/sha256/（只有 ID 那一项能拒）→ 失败' aiok inspect="$AI/no-id.json" tar="$AI/empty-config.tar"
ok 'aihub_image_ok：停下时说出哪一项（版本：实际与应为）' ai_says version=v0.3.0-dev.25 --version v0.3.0-dev.25 v0.3.0-dev.26
ok 'aihub_image_ok：停下时说出哪一项（入口：实际的入口）' ai_says inspect="$AI/sh.json" 入口 /bin/sh /aihub
ok 'aihub.sh：五项核对与入口、平台都交给 aihub_image_ok（inspect 存进 W/aihub），失败即停' bash -c '
  grep -q "docker image inspect \"\$tag\" > \"\$out/inspect-\$arch.json\"" "$1" &&
  grep -q "digest=\$(aihub_image_ok \"\$arch\" \"\$version\" \"\$out/image-\$arch.tar\" \"\$out/inspect-\$arch.json\" \"\$want\" \"\$got\" \"\$version_out\" \"\${answered:-000}\") ||" "$1" &&
  ! grep -q "manifests | length" "$2"' _ "$LIB/aihub-build.sh" "$LIB/steps/aihub.sh"

# ---------------------------------------------------------------- the Mac package's UPGRADE.md
UT=$T/templates
mkdir -p "$UT"
printf '# {{PREV}} → {{NEXT}}\n经 {{VIA}}；解压 {{ZIP}}\n' > "$UT/UPGRADE.md"
eq '没有本版本的模板：用通用模板' "$UT/UPGRADE.md" upgrade_template "$UT" 0.3.0-dev.25
printf '# 本版 {{NEXT}}\n' > "$UT/UPGRADE-0.3.0-dev.25.md"
eq '有本版本的模板：用它' "$UT/UPGRADE-0.3.0-dev.25.md" upgrade_template "$UT" 0.3.0-dev.25
eq '其他版本仍用通用模板' "$UT/UPGRADE.md" upgrade_template "$UT" 0.3.0-dev.26
eq '占位符全部替换' $'# 0.3.0-dev.22 → 0.3.0-dev.24\n经 0.3.0-dev.23；解压 p-dev.24-adhoc.zip' \
  render_upgrade "$UT/UPGRADE.md" 0.3.0-dev.22 0.3.0-dev.23 0.3.0-dev.24 p-dev.24-adhoc.zip
printf '{{PREV}} {{UNKNOWN}}\n' > "$UT/bad.md"
no '剩下未知占位符：失败' render_upgrade "$UT/bad.md" a b c d
ok 'dev.24 的模板只用已知占位符' render_upgrade "$LIB/templates/UPGRADE-0.3.0-dev.24.md" 0.3.0-dev.22 0.3.0-dev.23 0.3.0-dev.24 x.zip
ok '通用模板只用已知占位符' render_upgrade "$LIB/templates/UPGRADE.md" 0.3.0-dev.22 0.3.0-dev.23 0.3.0-dev.24 x.zip
# The manual step quits the installed {{PREV}} app: only the ⌘Q every version has, not a newer app's close or its box.
ok '通用模板的手动升级只写旧版也有的 ⌘Q：不写关闭窗口、不写新版退出框的标题' bash -c '
  grep -q "⌘Q" "$1" && ! grep -qE "关闭窗口|正在保存本机现场" "$1"' _ "$LIB/templates/UPGRADE.md"

# ---------------------------------------------------------------- run directories and env files
SD=$T/sessions
mkdir -p "$SD/20261201T100000Z-286-dev23-aaaa" "$SD/20261202T100000Z-286-dev23-bbbb" "$SD/20261203T100000Z-286-dev23-cccc" \
  "$SD/20261204T100000Z-286-dev24-dddd" "$SD/20261205T100000Z-286-dev23-zzzz"
touch "$SD/20261201T100000Z-286-dev23-aaaa/release.env" "$SD/20261202T100000Z-286-dev23-bbbb/release.env" \
  "$SD/20261204T100000Z-286-dev24-dddd/release.env" "$SD/20261205T100000Z-286-dev23-zzzz/release.env"
eq '最新的、带 release.env 的 dev23 运行' "$SD/20261202T100000Z-286-dev23-bbbb" find_run "$SD" dev23
no '没有 dev25 的运行' find_run "$SD" dev25
ok '新运行目录名形如 <UTC>-286-dev23-<4 hex>' bash -c '[[ $1 =~ ^[0-9]{8}T[0-9]{6}Z-286-dev23-[0-9a-f]{4}$ ]]' _ "$(new_run_name dev23)"
roundtrip() {
  local A='a b' B=$'x\'y"$z' C='' D='/p/q r'
  env_write "$T/rt.env" A B C D
  unset A B C D
  env_load "$T/rt.env"
  [[ $A == 'a b' && $B == $'x\'y"$z' && -z $C && $D == '/p/q r' ]]
}
ok 'env 文件往返（空格、引号、$）' roundtrip
printf 'X=1\nnot a line\n$(touch %s/pwned)\n' "$T" > "$T/odd.env"
ok 'env_load 只读 NAME=value 行' bash -c '. "$1"; env_load "$2"; [[ $X == 1 && ! -e $3 ]]' _ "$LIB/common.sh" "$T/odd.env" "$T/pwned"

# ---------------------------------------------------------------- guards
no '清理前缀不是 pf286-devN-：拒绝（pf286-dev-）' cleanup_prefix pf286-dev-
no '清理前缀为空：拒绝' cleanup_prefix ''
no '清理前缀 pf286-dev-bundle-http：拒绝' cleanup_prefix pf286-dev-bundle-http
no '清理前缀不带横线：拒绝' cleanup_prefix pf286-dev23
no '清理前缀不带横线：拒绝（rc）' cleanup_prefix pf286-rc1
no '清理前缀 pf286-beta1-：拒绝' cleanup_prefix pf286-beta1-
ok 'cleanup_prefix 的守卫认 pf286-rcN-（rc 版本的运行前缀）' bash -c '[[ pf286-rc1- =~ $1 ]] && [[ pf286-dev23- =~ $1 ]] && ! [[ pf286-beta1- =~ $1 ]]' _ "$(sed -n 's/^  \[\[ \$prefix =~ \(.*\) \]\] || die "拒绝清理前缀.*/\1/p' "$LIB/common.sh")"
ok 'cleanup_prefix 的守卫认演练的运行前缀 pf286-rh-<tag>-，只认本 kit 的形状' bash -c '[[ pf286-rh-rc2- =~ $1 ]] && [[ pf286-rh-dev90- =~ $1 ]] &&
  ! [[ pf286-rh- =~ $1 ]] && ! [[ pf286-rh-beta1- =~ $1 ]] && ! [[ pf286-rhrc2- =~ $1 ]] && ! [[ pf286-rh-rc2 =~ $1 ]]' _ "$(sed -n 's/^  \[\[ \$prefix =~ \(.*\) \]\] || die "拒绝清理前缀.*/\1/p' "$LIB/common.sh")"
no '清理前缀 pf286-rh-（没有版本）：拒绝' cleanup_prefix pf286-rh-
ok 'cleanup_prefix 的守卫认每种版本的 tag（RC 开发号、桥接版本、正式版及其开发号），不认 dev-bundle-http' bash -c '
  for p in pf286-rc4dev2- pf286-rc3-1- pf286-v0-3-0- pf286-v0-3-0dev1- pf286-rh-rc4dev2-; do [[ $p =~ $1 ]] || { echo "$p"; exit 1; }; done
  ! [[ pf286-dev-bundle-http =~ $1 ]] && ! [[ pf286-v0- =~ $1 ]]' _ "$(sed -n 's/^  \[\[ \$prefix =~ \(.*\) \]\] || die "拒绝清理前缀.*/\1/p' "$LIB/common.sh")"
no '清理前缀 pf286-rh-beta1-：拒绝' cleanup_prefix pf286-rh-beta1-
# (the environment fingerprint asks the engine its version: a read, never a container operation)
ok '被拒的清理前缀一次 docker 也没调' bash -c '! grep -v "^docker version " "$1" 2> /dev/null' _ "$T/docker-calls"
eq '运行上下文缺失：need_context 失败' '' bash -c '. "$1"; need_context' _ "$LIB/common.sh"
no '运行上下文缺失：need_context 退出码非 0' bash -c 'unset MODE; . "$1"; need_context' _ "$LIB/common.sh"

# Signing plumbing: the key reaches the command on stdin only; a dry run prints the key's path, never its content.
mkdir -p "$T/bin"
cat > "$T/bin/node" <<'SH'
#!/usr/bin/env bash
# fake node: records argv, the environment and the sha256 of stdin
printf '%s\n' "$@" > "$FAKE_OUT/argv"
env > "$FAKE_OUT/env"
sha256sum | cut -d ' ' -f1 > "$FAKE_OUT/stdin.sha256"
echo "packaged $3 $4"
SH
chmod +x "$T/bin/node"
printf 'MARKER-%s\n' "$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')" > "$T/fake-key.pem"
sign_real() {
  DIST_KEY=$T/fake-key.pem FAKE_OUT=$T PATH=$T/bin:$PATH
  KEY=$DIST_KEY
  export FAKE_OUT PATH
  DRY=0 sign_native "$T/sign.log" sign dev2 amd64 || return 1
  [[ $(cat "$T/stdin.sha256") == $(sha256sum "$KEY" | cut -d ' ' -f1) ]] || { echo 'stdin 不是密钥'; return 1; }
  ! grep -qF "$(cat "$KEY")" "$T/argv" "$T/env" "$T/sign.log" || { echo '密钥出现在 argv/env/日志'; return 1; }
  grep -qx 'packaged dev2 amd64' "$T/sign.log"
}
ok '签名：密钥只走 stdin，不进 argv、环境、日志' sign_real
sign_dry() {
  DIST_KEY=$T/fake-key.pem
  local out
  out=$(DRY=1 sign_native "$T/sign-dry.log" sign 0.3.0-dev.23)
  [[ $out == *"< $T/fake-key.pem"* && $out != *MARKER-* && ! -e $T/sign-dry.log ]]
}
ok '签名 dry-run：只打印密钥路径，不读不写' sign_dry
no '签名：xtrace 打开时拒绝' bash -c '. "$1"; KEY=$2; set -x; DRY=1 sign_native /dev/null x' _ "$LIB/common.sh" "$T/fake-key.pem"

# Dry-run runners print, never run.
dry_runners() {
  local out
  out=$(DRY=1; run touch "$T/never-1"; run_to "$T/never-2" touch "$T/never-3"; run_in "$T" "$T/never-4" touch never-5
        run_from "$T/never-6" "$T/never-7" touch "$T/never-8"; check 'x' false; note hi)
  [[ ! -e $T/never-1 && ! -e $T/never-2 && ! -e $T/never-3 && ! -e $T/never-4 && ! -e $T/never-5 && ! -e $T/never-7 && ! -e $T/never-8 ]] &&
    [[ $out == *'$ touch'* && $out == *'? x'* && $out == *'# hi'* ]]
}
ok 'dry-run 的 run/run_to/run_in/run_from/check 只打印' dry_runners
ok '实跑 run_to 返回命令的退出码' bash -c '. "$1"; DRY=0; run_to /dev/null false; [[ $? == 1 ]]' _ "$LIB/common.sh"

# Snapshot fingerprint: node_modules/out/.cache/test-results and the client's release/ are outside it; any other change
# is drift. The snapshot is a whole checkout (W/source): a tracked directory called release (tools/release,
# workflows/release) is part of it.
SN=$T/snap
mkdir -p "$SN/source/apps/desktop/src" "$SN/source/apps/desktop/node_modules/x" "$SN/source/apps/station" \
  "$SN/source/workflows/release" "$SN/source/node_modules/y"
echo a > "$SN/source/apps/desktop/src/a.ts"
echo b > "$SN/source/apps/station/b.ts"
echo w > "$SN/source/workflows/release/LANE.md"
echo m > "$SN/source/apps/desktop/node_modules/x/m.js"
echo y > "$SN/source/node_modules/y/y.js"
ln -s src/a.ts "$SN/source/apps/desktop/link"
fp=$(fingerprint_snapshot "$SN/source" "$SN")
eq '指纹 = 清单的 sha256' "$fp" bash -c 'sha256sum "$1" | cut -d " " -f1' _ "$SN/source-files.sha256"
eq '清单有 3 个文件（node_modules 不算，workflows/release 算）' 3 bash -c 'wc -l < "$1"' _ "$SN/source-files.sha256"
ok '清单含 workflows/release（名为 release 的跟踪目录）' grep -q '  ./workflows/release/LANE.md$' "$SN/source-files.sha256"
eq '符号链接单独记录' 'symlink ./apps/desktop/link -> src/a.ts' cat "$SN/source-symlinks.txt"
ok '未改动：快照不变' assert_snapshot "$SN"
mkdir -p "$SN/source/apps/desktop/out" "$SN/source/apps/desktop/.cache" "$SN/source/apps/desktop/release"
echo o > "$SN/source/apps/desktop/out/main.js"; echo c > "$SN/source/apps/desktop/.cache/c"; echo r > "$SN/source/apps/desktop/release/r.zip"
echo m2 > "$SN/source/apps/desktop/node_modules/x/m2.js"
ok '构建产物与依赖不算改动（client 的 release/ 也不算）' assert_snapshot "$SN"
echo changed > "$SN/source/workflows/release/LANE.md"
no 'workflows/release 被改：快照变了' assert_snapshot "$SN"
echo w > "$SN/source/workflows/release/LANE.md"
echo changed > "$SN/source/apps/desktop/src/a.ts"
no '源文件被改：快照变了' assert_snapshot "$SN"
ok '漂移清单已写出' test -s "$SN/snapshot-drift.txt"

# ---------------------------------------------------------------- run-desktop-smoke.sh's source copy (fake npm/xvfb-run)
# The snapshot is a workspaces checkout: electron in the root node_modules, the client's node_modules/electron a link
# to it (snapshot_deps), the client's tsconfig extending the root tsconfig.base.json.
RD=$T/rds
mkdir -p "$RD/bin" "$RD/src/node_modules/electron/dist" "$RD/src/apps/desktop/node_modules"
printf '#!/bin/sh\nexit 0\n' > "$RD/src/node_modules/electron/dist/electron"
ln -s ../../../node_modules/electron "$RD/src/apps/desktop/node_modules/electron"
echo '{}' > "$RD/src/apps/desktop/package.json"
echo '{}' > "$RD/src/tsconfig.base.json"
# Relative imports from the main process and the two native helpers must resolve in the build tree.
desktop_sources=(packages/contract/src/index.ts packages/kernel/index.ts apps/hostop/state/platform.ts apps/station/bundle/native-layout.mjs)
for file in "${desktop_sources[@]}"; do
  mkdir -p "$RD/src/${file%/*}"
  echo "$file" > "$RD/src/$file"
done
cat > "$RD/bin/npm" <<'SH'
#!/bin/sh
set -e
rd=$(dirname "$0")/..
echo "npm $* @ $(pwd)" >> "$rd/npm-calls"
if [ "$2" = build ]; then
  test -f ../../tsconfig.base.json
  test -x ../../node_modules/electron/dist/electron
  while IFS= read -r file; do cmp "$rd/src/$file" "../../$file"; done < "$rd/sources"
fi
SH
printf '%s\n' "${desktop_sources[@]}" > "$RD/sources"
printf '#!/bin/sh\n[ "$1" = -a ] && shift\nexec "$@"\n' > "$RD/bin/xvfb-run"
chmod +x "$RD/bin/npm" "$RD/bin/xvfb-run" "$RD/src/node_modules/electron/dist/electron"
ok 'run-desktop-smoke：源码副本保持仓库布局（根 node_modules 与 tsconfig.base.json）' \
  env PATH="$RD/bin:$PATH" bash "$LIB/run-desktop-smoke.sh" source "$RD/src/apps/desktop" "$RD/out"
ok 'run-desktop-smoke：先 build 再 test:desktop（在副本的 apps/desktop 里）' bash -c '
  [[ $(cat "$1/npm-calls") == "npm run build @ $1/out/source/apps/desktop"$'"'"'\n'"'"'"npm run test:desktop @ $1/out/source/apps/desktop" ]]' _ "$RD"
ok 'run-desktop-smoke：副本的根 node_modules、client 的 node_modules 是指向快照的链接' bash -c '
  [[ $(readlink "$1/out/source/node_modules") == "$1/src/node_modules" && $(readlink "$1/out/source/apps/desktop/node_modules") == "$1/src/apps/desktop/node_modules" ]]' _ "$RD"
ok 'run-desktop-smoke：test:desktop 在副本 client 里找到 node_modules/electron/dist/electron（经链接到根）' \
  env PATH="$RD/bin:$PATH" bash "$LIB/run-desktop-smoke.sh" source "$RD/src/apps/desktop" "$RD/out2"
RM=$T/rds-missing
mkdir -p "$RM/apps/desktop/out/main" "$RM/apps/desktop/node_modules/electron" "$RM/bin"
echo '{}' > "$RM/apps/desktop/out/main/index.js"
ok 'run-desktop-smoke：缺 Electron 二进制时说出缺的是哪个文件' bash -c '
  out=$(env PATH="$1/bin:$PATH" bash "$2" packaged "$1/apps/desktop" "$1/out" 2>&1); rc=$?
  [[ $rc != 0 && $out == *"node_modules/electron/dist/electron"* ]]' _ "$RM" "$LIB/run-desktop-smoke.sh"

# ---------------------------------------------------------------- distribution channel (vm/, steps stage rehearse publish-vm prune-vm)
for s in stage rehearse publish-vm prune-vm; do
  ok "频道步骤脚本存在：$s" test -f "$LIB/steps/$s.sh"
  ok "频道步骤有标题：$s" test "$(step_title "$s")" != '?'
  ok "三种发布计划里都有 $s" bash -c 'for m in host client full; do [[ " $(. "$1"; plan_for $m) " == *" $2 "* ]] || exit 1; done' _ "$LIB/common.sh" "$s"
done
no '频道：未知频道' dist_check prod prod "$T/test-public.pem"
ok '频道：dev 用同一把 dev 密钥' dist_check dev dev "$PUBKEY"
ok '频道：rc 用同一把 dev 密钥' dist_check rc dev "$PUBKEY"
ok '频道：release 用同一把 dev 密钥' dist_check release dev "$PUBKEY"
no '频道：rc 的密钥名不是 rc' dist_check rc rc "$PUBKEY"
no '频道：没有 stable' dist_check stable dev "$PUBKEY"
no '频道：test 不得用正式公钥' dist_check test test "$PUBKEY"
ok '频道：test 用一次性公钥' dist_check test test "$T/test-public.pem"
no '频道：缺 DIST_CHANNEL 时步骤拒绝' env -u DIST_CHANNEL DRY=1 W=/w L=/l VERSION=0.3.0-dev.26 bash "$LIB/steps/stage.sh"
eq '频道 run 名' 1 bash -c '. "$1"; [[ $(channel_run_name test 0.3.0-dev.27) =~ ^[0-9]{8}T[0-9]{6}Z-test-0-3-0-dev-27$ ]] && echo 1' _ "$LIB/common.sh"
CHD=$(DRY=1 DIST_CHANNEL=test DIST_KEY_NAME=test DIST_PUBKEY=$T/test-public.pem DIST_KEY=$T/test-private.pem W=/w L=/l \
  VERSION=0.3.0-dev.26 bash -c 'for s in stage rehearse publish-vm prune-vm; do bash "$1/steps/$s.sh"; done' _ "$LIB" 2>&1)
ok '频道步骤（dry-run）：私钥只以 stdin 交给 stage.mjs，只打印路径' bash -c '
  [[ $1 == *"stage.mjs build "*"< $2 >> /l/stage.log"* && $1 != *PRIVATE* ]]' _ "$CHD" "$T/test-private.pem"
ok '频道步骤（dry-run）：promote --confirm 版本、prune --confirm 清单 sha256' bash -c '
  [[ $1 == *"pub_ssh promote "*" --confirm 0.3.0-dev.26"* && $1 == *"pub_ssh prune test --confirm"* ]]' _ "$CHD"
DLW=$T/published-w
mkdir -p "$DLW/channel" "$DLW/l"
printf '20261210T000000Z-rc-0-3-0-rc-26\n' > "$DLW/channel/run"
printf '{"files":{}}\n' > "$DLW/channel/plan.json"
printf '20261210T000000Z-rc-0-3-0-rc-26 %s\n' "$(sha256sum < "$DLW/channel/plan.json" | cut -d ' ' -f1)" > "$DLW/channel/published"
printf '#!/bin/sh\necho "ssh $*" >> %s/ssh-calls\nexit 255\n' "$DLW" > "$T/fakebin/ssh"
chmod +x "$T/fakebin/ssh"
dl_publish() {   # dl_publish: publish-vm of the finished run in DLW
  DRY=0 DIST_CHANNEL=rc DIST_KEY_NAME=dev DIST_PUBKEY=$PUBKEY W=$DLW L=$DLW/l VERSION=0.3.0-rc.26 bash "$LIB/steps/publish-vm.sh"
}
dl_done() { rm -f "$DLW/ssh-calls"; dl_publish && [[ ! -e $DLW/ssh-calls ]]; }
dl_other() { rm -f "$DLW/ssh-calls"; printf 'x\n' > "$DLW/channel/published"; ! dl_publish && [[ -s $DLW/ssh-calls ]]; }
ok 'publish-vm 已发布过本次：直接结束，不连 VM' dl_done
ok 'publish-vm：published 标记不是本次（run 或 plan 不同）→ 照常发布（这里在 VM 处失败）' dl_other
rm -f "$T/fakebin/ssh"
# Site-only runs (SITEONLY): the plan, the stage script, the guard that keeps everything but site/ files off the VM.
eq 'site 计划' 'stage rehearse publish-vm' plan_for site
eq 'site 的 stage 脚本带 --site-only' 'stage.sh --site-only' step_script stage site
eq 'bundle/full 的 stage 脚本不带参数' 'stage.sh' step_script stage full
ok 'site 的 stage 有自己的标题' bash -c '[[ $1 == *不读私钥* && $2 != *不读私钥* ]]' _ "$(step_title stage site)" "$(step_title stage full)"
SG=$T/siteguard
site_stage() {   # site_stage DIR: a minimal valid site-only stage (one site file)
  rm -rf "$1"; mkdir -p "$1/upload/files/site/verify"
  printf 'x' > "$1/upload/files/site/verify/index.html"
  jq -n '{schema: 1, run: "r", channel: "test", version: "0.3.0-dev.26", items: [{path: "site/verify/index.html", sha256: "s", size: 1}]}' > "$1/upload/PROMOTE.json"
  jq -n '{siteOnly: true, noop: false, pointers: {"site/verify/index.html": "s"}, files: {}}' > "$1/plan.json"
}
sg_edit() { jq "$2" "$SG/$1" > "$SG/edit.json" && mv "$SG/edit.json" "$SG/$1"; }   # sg_edit FILE JQ: edit one file of the stage
site_stage "$SG"
ok 'site_only_guard：只有 site/ 文件 → 通过' site_only_guard "$SG"
site_stage "$SG"; sg_edit plan.json '.siteOnly = false'
no 'site_only_guard：不是 site-only 的 stage（常规发布的 plan）→ 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit plan.json '.noop = true'
no 'site_only_guard：noop 的 stage → 拒绝（没什么可发）' site_only_guard "$SG"
site_stage "$SG"; sg_edit plan.json '.files["dl/keys/dev.pem"] = {sha256: "s", size: 1}'
no 'site_only_guard：plan.files 不空 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit plan.json '.pointers["dl/channels/dev/index.json"] = "s"'
no 'site_only_guard：plan 里有 index 指针 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit upload/PROMOTE.json '.items[0].path = "site/../dl/channels/dev/index.json"'
no 'site_only_guard：PROMOTE.json 里 site/../ 路径 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit upload/PROMOTE.json '.items += [{path: "site/a.html", sha256: "s", size: 1}]'
no 'site_only_guard：PROMOTE.json 与 plan 的路径不同 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; mkdir -p "$SG/upload/files/dl/keys"; printf k > "$SG/upload/files/dl/keys/dev.pem"
no 'site_only_guard：upload/files 里有 dl/ 文件 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; ln -s /etc/passwd "$SG/upload/files/site/link"
no 'site_only_guard：upload 里有符号链接 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; rm "$SG/upload/PROMOTE.json"
no 'site_only_guard：没有 PROMOTE.json → 拒绝' site_only_guard "$SG"
# b8: a site-only stage may remove site files (PROMOTE.json remove = plan.json site.remove), even with nothing to upload.
site_stage "$SG"; sg_edit upload/PROMOTE.json '.remove = ["site/old.html"]'; sg_edit plan.json '.site = {remove: ["old.html"]}'
ok 'site_only_guard：带删除（remove 与 plan 的 site.remove 一致）→ 通过' site_only_guard "$SG"
rm -rf "$SG/upload/files"; sg_edit upload/PROMOTE.json '.items = []'; sg_edit plan.json '.pointers = {}'
ok 'site_only_guard：只删不传（没有 upload/files）→ 通过' site_only_guard "$SG"
site_stage "$SG"; sg_edit upload/PROMOTE.json '.remove = ["dl/channels/dev/index.json"]'; sg_edit plan.json '.site = {remove: ["../dl/channels/dev/index.json"]}'
no 'site_only_guard：remove 里有非主页路径 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit upload/PROMOTE.json '.remove = ["site/old.html", "site/other.html"]'; sg_edit plan.json '.site = {remove: ["old.html"]}'
no 'site_only_guard：PROMOTE.json 的 remove 比 plan 的 site.remove 多 → 拒绝' site_only_guard "$SG"
ok 'publish-vm：公网后检查核对删掉的主页文件答 404' grep -q "删除后答 \$code，应为 404" "$LIB/steps/publish-vm.sh"
LIR=$T/li/root   # a mirror (MIRROR=T/li) whose pf-channel root has only the dev index
mkdir -p "$LIR/dl/channels/rc"
jq -n --arg p "$(printf '{"kind":"channel-index","version":"0.3.0-dev.26"}' | base64 -w0)" '{key: "k", payload: $p, signature: "s"}' > "$LIR/dl/channels/rc/index.json"
eq 'live_index_version：线上 index 的版本' 0.3.0-dev.26 live_index_version "$LIR" rc
no 'live_index_version：频道没有 index → 失败' live_index_version "$LIR" stable
no 'dev-release.sh：--pf-artifact 已删除（pf 从发布提交编译）' env MIRROR="$T/li" bash "$KIT/dev-release.sh" site --channel rc --pf-artifact "$T" --dry-run
no 'dev-release.sh site：--version 与线上 index 不同 → 拒绝' env MIRROR="$T/li" bash "$KIT/dev-release.sh" site --channel rc --version 0.3.0-dev.27 --dry-run
ok 'dev-release.sh site：拒绝原因是版本（镜像目录可读）' bash -c 'out=$(env MIRROR="$1" bash "$2" site --channel rc --version 0.3.0-dev.27 --dry-run 2>&1); [[ $out == *"只能是线上 index 的版本 0.3.0-dev.26"* ]]' _ "$T/li" "$KIT/dev-release.sh"
no 'dev-release.sh site：没有 --channel → 拒绝' env MIRROR="$T/li" bash "$KIT/dev-release.sh" site --dry-run
no 'dev-release.sh site：拒绝 dev 频道' env MIRROR="$T/li" bash "$KIT/dev-release.sh" site --channel dev --dry-run
ok '产品版本规则：生成产物与规则源逐字节一致' node "$KIT/gen-release-order.mjs" --check
ok '产品版本规则：JS 副本和 Python 段的漂移均会被拒，检查不改文件' bash -c '
  set -e
  repo=$1; copy=$2
  files=(tools/release/gen-release-order.mjs packages/contract/src/release-order.mjs tools/release/vm/files/pf-channel
    internal/docfrag/releaseorder.go)
  for file in "${files[@]}"; do
    mkdir -p "$copy/${file%/*}"
    cp "$repo/$file" "$copy/$file"
  done
  vm=tools/release/vm/files/pf-channel
  for file in packages/contract/src/release-order.mjs "$vm"; do
    if [[ $file == "$vm" ]]; then
      sed -i "s/^MAX_PRODUCT_LENGTH = .*/MAX_PRODUCT_LENGTH = 127/" "$copy/$file"
    else
      printf "\n" >> "$copy/$file"
    fi
    before=$(sha256sum "$copy/$file")
    rc=0; node "$copy/tools/release/gen-release-order.mjs" --check > "$copy/check.log" 2>&1 || rc=$?
    [[ $rc == 1 && $before == "$(sha256sum "$copy/$file")" ]]
    grep -F "$file: generated release order is stale" "$copy/check.log"
    node "$copy/tools/release/gen-release-order.mjs" --write
    cmp "$copy/$file" "$repo/$file"
  done
  node "$copy/tools/release/gen-release-order.mjs" --check' _ "$REPO" "$T/release-order-copy"
ok 'pf-channel 单元测试（promote/prune/revert/status/purge-test/锁/ledger/latest 别名）' python3 -I -W error::ResourceWarning "$HERE/channel/test_pf_channel.py"
ok 'latest 固定地址：真 Caddy + 真 Caddyfile + pf-channel（302/no-cache/404/405、promote/revert 不 reload；netns）' \
  unshare -n sh -c 'ip link set lo up && exec "$@"' netns python3 -I -W error::ResourceWarning "$HERE/channel/test_latest_caddy.py"
ok 'pf-channel-ssh 强制命令：允许清单与拒绝清单' bash "$HERE/channel/test-pf-channel-ssh.sh"
ok 'envelope.mjs 单元测试（lib/envelope.mjs）' node --test "$HERE/envelope.test.mjs"
ok 'native-envelope.mjs 单元测试（dev/rc/release 组合、tar 摘要与 stage 引用）' node --test "$HERE/native-envelope.test.mjs"
ok 'content-digest.mjs 单元测试（主机/客户端/Mac 规范化、Mach-O 去签名与 CLI）' node --test "$HERE/content-digest.test.mjs"
ok 'stage.mjs：bundle-envelope 原样上传、组件进 blobs、site builder 用本次 mac 信封生成主页；site 子命令只上传变了的主页文件；aihub/<arch> 带部署包（含拒绝情形）' \
  bash "$HERE/channel/stage-test.sh"
ok '门 2 的共享 AIHub 检查：存档、部署包、镜像 ID、manifest digest，镜像里与同次 Bundle 内置的 aihub 同一份字节（trust-chain.py --upload）' \
  bash "$HERE/channel/aihub-trust-test.sh"
ok '频道流水线：stage → rehearse → publish-vm → prune-vm（fake VM：强制命令、覆盖拒绝、后检查失败回退 exit 10、续跑、revert、ledger）；只发主页（dry-run diff、发布、无变化、快照回退、拒绝非主页）' \
  bash "$HERE/channel/pipeline-test.sh"
ok 'dev-publish：从 5 件读版本并校验新于频道、签名、install-mac-dev.sh 渲染、假 VM 全流水线与不写发布状态' \
  bash "$HERE/channel/dev-channel-test.sh"
ok 'vm/ 的脚本语法（provision、vm-check、remote-provision、pf-channel-ssh）' bash -c '
  for f in "$1"/provision.sh "$1"/vm-check.sh "$1"/channel-e2e.sh "$1"/files/remote-provision.sh "$1"/lib/dummy-items.sh; do bash -n "$f" || exit 1; done
  sh -n "$1/files/pf-channel-ssh" && python3 -I -c "import ast,sys; ast.parse(open(sys.argv[1]).read())" "$1/files/pf-channel"
  node --check "$1/lib/stage.mjs"' _ "$VM_KIT"

# ---------------------------------------------------------------- the release's Android APK (ARTIFACTS/android/<version>/)
AA=$T/android-artifacts
apk_record() {   # apk_record VERSION [JQ-EDIT]: an APK of random bytes and its android.json
  local d=$AA/android/$1 f=polyforge-android-$1+3-arm64.apk
  mkdir -p "$d"
  head -c 512 /dev/urandom > "$d/$f"
  jq -n --arg f "$f" --arg s "$(sha256sum "$d/$f" | cut -d ' ' -f1)" --argjson n "$(stat -c %s "$d/$f")" \
    '{file:$f, sha256:$s, size:$n, versionCode:3, versionName:"0.3.0-dev.26", minSdk:26, abi:"arm64-v8a", signing:"debug",
      certSha256:"9097144f68c7155c0da5c63069dcbe150bff0e39ed9a2ce7ccc1f5e2fb2eecf1", source:"lanes/AND3/apk/x.apk"}' |
    jq "${2:-.}" > "$d/android.json"
}
eq 'android：没有本版本的 APK → 没有 item' '' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.40' _ "$LIB/common.sh"
apk_record 0.3.0-dev.26
eq 'android：item = android-apk、频道文件名、payload 只含 APK 的字段' \
  "android-apk $AA/android/0.3.0-dev.26/polyforge-android-0.3.0-dev.26+3-arm64.apk polyforge-android-0.3.0-dev.26+3-arm64.apk abi,certSha256,minSdk,signing,versionCode,versionName 3 0.3.0-dev.26" \
  env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.26 | jq -r "[.kind, .file, .name, (.payload | keys | join(\",\")), .payload.versionCode, .payload.versionName] | map(tostring) | join(\" \")"' _ "$LIB/common.sh"
eq 'android：别的版本看不到它' '' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.27' _ "$LIB/common.sh"
apk_record 0.3.0-dev.31 '.sha256 = ("0" * 64)'
no 'android：sha256 与记录不同时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.31' _ "$LIB/common.sh"
apk_record 0.3.0-dev.32 '.size = 1'
no 'android：大小与记录不同时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.32' _ "$LIB/common.sh"
apk_record 0.3.0-dev.33 '.versionCode = "3"'
no 'android：versionCode 不是正整数时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.33' _ "$LIB/common.sh"
apk_record 0.3.0-dev.34 '.file = "../x.apk"'
no 'android：文件名不合规时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.34' _ "$LIB/common.sh"
apk_record 0.3.0-dev.35 '.abi = "x86_64"'
no 'android：只发 arm64-v8a' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.35' _ "$LIB/common.sh"
ok 'stage（dry-run）：说明 android item 的来源' bash -c '
  DRY=1 MODE=full DIST_CHANNEL=rc DIST_KEY_NAME=dev DIST_PUBKEY=$2 DIST_KEY=$3 W=/w L=/l VERSION=0.3.0-dev.26 TAG=dev26 PFX=x \
    bash "$1/steps/stage.sh" 2>&1 | grep -F "android/0.3.0-dev.26/android.json"' _ "$LIB" "$PUBKEY" "$T/test-private.pem"

# ---------------------------------------------------------------- TESTA: Android cold-start smoke, test-knob audit
# TESTA: android-smoke runs the x86_64 build of the released APK's source on a fresh
# Redroid; knob-audit proves every test knob registered (lib/knobs.tsv) and inert in the release artefacts.
for s in android-smoke knob-audit; do
  ok "full 有 $s" test "$(idx "$s" "${FP[@]}")" -ge 0
  for before in images installer mac; do
    ok "full：$s 在 $before 之后（要用它的制品）" test "$(idx "$before" "${FP[@]}")" -lt "$(idx "$s" "${FP[@]}")"
  done
  ok "full：$s 在 stage 之前（失败就不签名、不上传）" test "$(idx "$s" "${FP[@]}")" -lt "$(idx stage "${FP[@]}")"
done
# The app plan (SEEDLESS: bundle/app/image release types) ships the Mac app and the APK: both gates must be in it too.
if AP=$(plan_for app 2> /dev/null); then
  read -r -a AP <<< "$AP"
  for s in android-smoke knob-audit; do
    ok "app 有 $s，且在 stage 之前" test "$(idx "$s" "${AP[@]}")" -ge 0 -a "$(idx "$s" "${AP[@]}")" -lt "$(idx stage "${AP[@]}")"
  done
fi
ok 'knob-audit.py 自检（扫描、env/启动参数、NSC/manifest 解析、发布包）' python3 -I "$LIB/knob-audit.py" --self-test
ok 'android-smoke.py 自检（badging、证书、APK 条目比较、logcat 崩溃、界面查找、station 启动命令）' python3 -I "$LIB/smoke/android-smoke.py" --self-test
# dev.29 Bundles run station/station.mjs (station/src.ts is a placeholder): the smoke's host starts it the self-tested way.
ok 'android-smoke：主机用 station_argv 启动（station.mjs），不再起 src.ts' bash -c '
  grep -q "subprocess.Popen(station_argv(self.a.station, state)," "$1" && ! grep -q "\"src.ts\")" "$1"' _ "$LIB/smoke/android-smoke.py"
ok 'android-cdp.mjs 语法' node --check "$LIB/smoke/android-cdp.mjs"
ok '指纹不算 SwiftPM 构建产物（.build、.swiftpm）' bash -c '[[ " ${0} " == *" .build "* && " ${0} " == *" .swiftpm "* ]]' "${PRUNE_NAMES[*]}"
ok 'knobs.tsv 覆盖 V 当前产品源码里的全部测试开关（desktop、pf、station、hostop、site、android、ios、packages）' \
  python3 -I "$LIB/knob-audit.py" inventory --registry "$LIB/knobs.tsv" client="$APPS/desktop" pf="$APPS/pf" station="$APPS/station" hostop="$APPS/hostop" \
  site="$APPS/site" android="$APPS/android" ios="$APPS/ios" packages="$REPO/packages"
KT=$T/knobs
mkdir -p "$KT/ws/src/test" "$KT/ws/hub"
printf 'const a = process.env.PF_NEW_TEST_KNOB;\n' > "$KT/ws/src/x.ts"
printf 'const a = process.env.PF_ONLY_IN_TESTS_TEST;\n' > "$KT/ws/src/test/y.test.ts"
printf 'const b = process.env.PF_ONLY_IN_TESTS_TEST;\n' > "$KT/ws/src/z.test.ts"
printf '# name\tkind\tclass\treach\twhere\tnote\n' > "$KT/empty.tsv"
printf 'PF_NEW_TEST_KNOB\tenv\ttest\tenv\tstation/src/x.ts\tfixture\n' > "$KT/reg.tsv"
no 'inventory：产品代码读未登记的测试开关 → 失败' python3 -I "$LIB/knob-audit.py" inventory --registry "$KT/empty.tsv" station="$KT/ws"
ok 'inventory：登记后通过（测试文件里的开关不算）' python3 -I "$LIB/knob-audit.py" inventory --registry "$KT/reg.tsv" station="$KT/ws"
printf '// Test knob: tune me\nconst x = 1;\n' > "$KT/ws/hub/new.mjs"
no 'inventory：新文件有测试专用标记而 knobs.tsv 没覆盖 → 失败' python3 -I "$LIB/knob-audit.py" inventory --registry "$KT/reg.tsv" station="$KT/ws"
printf 'PF_X_TEST\tenv\tnope\tenv\tw/x\tbad class\n' > "$KT/bad.tsv"
no 'knobs.tsv：未知 class → 拒绝' python3 -I "$LIB/knob-audit.py" inventory --registry "$KT/bad.tsv" station="$KT/ws"
jq -n '[{Config: {Env: ["PATH=/bin", "SEGFETCH_STALL_SECONDS=1"], Cmd: ["/x"], Entrypoint: null}}]' > "$KT/inspect-bad.json"
jq -n '[{Config: {Env: ["PATH=/bin", "NODE_ENV=production"], Cmd: ["/opt/polyforge/station/station.mjs"], Entrypoint: ["/e.sh"]}}]' > "$KT/inspect-ok.json"
no 'image-inspect：镜像 Env 设了 SEGFETCH_STALL_SECONDS → 失败' python3 -I "$LIB/knob-audit.py" image-inspect --registry "$LIB/knobs.tsv" "$KT/inspect-bad.json"
ok 'image-inspect：干净的镜像通过' python3 -I "$LIB/knob-audit.py" image-inspect --registry "$LIB/knobs.tsv" "$KT/inspect-ok.json"
mk_image_tar() {   # mk_image_tar OUT ENV-JSON: a docker-save tar (manifest.json + config), zstd
  local d=$T/imgtar
  rm -rf "$d" && mkdir -p "$d"
  jq -n --argjson e "$2" '{config: {Env: $e, Cmd: ["/boot.sh"]}}' > "$d/abc.json"
  jq -n '[{Config: "abc.json", RepoTags: ["x:y"], Layers: []}]' > "$d/manifest.json"
  tar -cf - -C "$d" manifest.json abc.json | zstd -q -o "$1"
}
mk_image_tar "$KT/bad.tar.zst" '["PATH=/bin","SEGFETCH_BACKOFF=0"]'
mk_image_tar "$KT/ok.tar.zst" '["PATH=/bin","PF_STATION_STATE=/var/lib/polyforge/station"]'
no 'image-tar：发布的镜像 tar 的 config 设了 SEGFETCH_BACKOFF → 失败' python3 -I "$LIB/knob-audit.py" image-tar --registry "$LIB/knobs.tsv" "$KT/bad.tar.zst"
ok 'image-tar：干净的镜像 tar 通过' python3 -I "$LIB/knob-audit.py" image-tar --registry "$LIB/knobs.tsv" "$KT/ok.tar.zst"
# android_snapshot: what android-pin.sh archives and android-smoke builds from.
AS=$T/android-tree
mkdir -p "$AS/app/build/outputs" "$AS/.gradle" "$AS/build/tsbridge" "$AS/build/reports" "$AS/e2e/__pycache__"
printf 'android {}\n' > "$AS/app/build.gradle.kts"
printf 'aar' > "$AS/build/tsbridge/tsbridge.aar"; printf '{}' > "$AS/build/tsbridge/licenses-go.json"
printf 'x' > "$AS/app/build/outputs/old.apk"; printf 'x' > "$AS/.gradle/cache"; printf 'x' > "$AS/e2e/__pycache__/a.pyc"
android_snapshot "$AS" "$T/android-snap"
ok 'android_snapshot：带 tsbridge.aar，不带 app/build、.gradle、build/reports、__pycache__' bash -c '
  [[ -f $1/app/build.gradle.kts && -f $1/build/tsbridge/tsbridge.aar && -f $1/build/tsbridge/licenses-go.json &&
     ! -e $1/app/build && ! -e $1/.gradle && ! -e $1/build/reports && ! -e $1/e2e/__pycache__ ]]' _ "$T/android-snap"
no 'android_snapshot：没有 tsbridge.aar 的目录 → 拒绝' android_snapshot "$T/android-snap/app" "$T/android-snap2"
no 'android-pin.sh：多余参数 → 用法错误' bash "$LIB/android-pin.sh" a b c d e
# minHost (lane SITE6): the oldest host Bundle the APK pairs with, the single `val minHost = "<version>"` line of the
# source tree's app/build.gradle.kts; android-pin.sh records it, android_item signs it into the envelope, the home page
# shows 「主机需 <minHost> 或更新」 only when it is there.
MH=$T/minhost
mh_tree() {   # mh_tree NAME BUILD.GRADLE.KTS-BODY: a V/android-like tree
  mkdir -p "$MH/$1/app" "$MH/$1/build/tsbridge"
  printf '%b' "$2" > "$MH/$1/app/build.gradle.kts"
  printf 'aar' > "$MH/$1/build/tsbridge/tsbridge.aar"; printf '{}' > "$MH/$1/build/tsbridge/licenses-go.json"
}
mh_tree good 'plugins {}\n// oldest host\nval minHost = "0.3.0-dev.26"\nandroid {}\n'
mh_tree stable 'val minHost = "0.4.0"   // a release\n'
mh_tree none 'android {}\n'
mh_tree two 'val minHost = "0.3.0-dev.26"\nval minHost = "0.3.0-dev.27"\n'
mh_tree bad 'val minHost = "dev.26"\n'
mh_tree indented 'android {\n    val minHost = "0.3.0-dev.26"\n}\n'
eq 'android_min_host：读 build.gradle.kts 里唯一一行 val minHost' 0.3.0-dev.26 android_min_host "$MH/good"
eq 'android_min_host：正式版号也行，可带行尾注释' 0.4.0 android_min_host "$MH/stable"
for c in none two bad indented; do no "android_min_host：$c → 拒绝" android_min_host "$MH/$c"; done
no 'android_min_host：没有 build.gradle.kts → 拒绝' android_min_host "$MH/nowhere"
apk_record 0.3.0-dev.36 '.minHost = "0.3.0-dev.26"'
eq 'android：记录有 minHost → payload 带上它' 'abi,certSha256,minHost,minSdk,signing,versionCode,versionName 0.3.0-dev.26' \
  env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.36 | jq -r "[(.payload | keys | join(\",\")), .payload.minHost] | join(\" \")"' _ "$LIB/common.sh"
apk_record 0.3.0-dev.37 '.minHost = "dev.26"'
no 'android：minHost 不是版本号时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.37' _ "$LIB/common.sh"
apk_record 0.3.0-dev.38 '.minHost = 26'
no 'android：minHost 不是字符串时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.38' _ "$LIB/common.sh"
# android-pin.sh end to end with fake aapt2/apksigner (ANDROID_BUILD_TOOLS): the APK's own fields plus the tree's minHost.
FBT=$T/fake-build-tools
mkdir -p "$FBT"
printf '#!/bin/sh\necho "package: name='"'"'dev.polyforge.android'"'"' versionCode='"'"'4'"'"' versionName='"'"'0.3.0-dev.27'"'"'"\necho "minSdkVersion:'"'"'26'"'"'"\necho "native-code: '"'"'arm64-v8a'"'"'"\n' > "$FBT/aapt2"
printf '#!/bin/sh\necho "Signer #1 certificate DN: C=US, O=Android, CN=Android Debug"\necho "Signer #1 certificate SHA-256 digest: %s"\n' "$(printf 'c%.0s' {1..64})" > "$FBT/apksigner"
chmod +x "$FBT/aapt2" "$FBT/apksigner"
head -c 700 /dev/urandom > "$MH/app.apk"
MHSHA=$(sha256sum "$MH/app.apk" | cut -d ' ' -f1)
PIN=(env RELEASE_ARTIFACTS="$MH/art" ANDROID_BUILD_TOOLS="$FBT" bash "$LIB/android-pin.sh")
ok 'android-pin.sh：带源码目录 → android.json 记 minHost（来自 build.gradle.kts）' bash -c '
  "${@:2}" > /dev/null && [[ $(jq -r .minHost "$1/art/android/0.3.0-dev.27/android.json") == 0.3.0-dev.26 ]]' _ "$MH" "${PIN[@]}" "$MH/app.apk" 0.3.0-dev.27 "$MHSHA" "$MH/good"
eq 'android-pin.sh → android_item 的 payload 带 minHost' 0.3.0-dev.26 \
  env RELEASE_ARTIFACTS="$MH/art" bash -c '. "$1"; android_item 0.3.0-dev.27 | jq -r .payload.minHost' _ "$LIB/common.sh"
ok 'android-pin.sh：同一 APK 再 pin（不带源码）→ 保留原记录与 minHost' bash -c '
  "${@:2}" > /dev/null && [[ $(jq -r .minHost "$1/art/android/0.3.0-dev.27/android.json") == 0.3.0-dev.26 ]]' _ "$MH" "${PIN[@]}" "$MH/app.apk" 0.3.0-dev.27 "$MHSHA"
AR_SHA=$(sha256sum "$MH/art/android/0.3.0-dev.27/android-src.tar.gz" | cut -d' ' -f1)
AR_INODE=$(stat -c %i "$MH/art/android/0.3.0-dev.27/android-src.tar.gz")
ok 'android-pin.sh：同一 APK 与源码再 pin（--resume stage 重入）→ 保留已有源码存档' env AR_SHA="$AR_SHA" AR_INODE="$AR_INODE" bash -c '
  "${@:2}" > /dev/null && f=$1/art/android/0.3.0-dev.27/android-src.tar.gz &&
  [[ $(sha256sum "$f" | cut -d " " -f1) == "$AR_SHA" && $(stat -c %i "$f") == "$AR_INODE" &&
     $(jq -r .sourceSha256 "$1/art/android/0.3.0-dev.27/android.json") == "$AR_SHA" ]]' _ "$MH" "${PIN[@]}" "$MH/app.apk" 0.3.0-dev.27 "$MHSHA" "$MH/good"
no 'android-pin.sh：源码目录没有 val minHost → 拒绝' "${PIN[@]}" "$MH/app.apk" 0.3.0-dev.28 "$MHSHA" "$MH/none"
ok 'android-pin.sh：minHost 读不出时什么都不写' test ! -e "$MH/art/android/0.3.0-dev.28"
ok 'android-pin.sh：不带源码目录 → 没有 minHost（主页不显示主机要求）' bash -c '
  "${@:2}" > /dev/null && [[ $(jq -r "has(\"minHost\")" "$1/art/android/0.3.0-dev.29/android.json") == false ]]' _ "$MH" "${PIN[@]}" "$MH/app.apk" 0.3.0-dev.29 "$MHSHA"
ok 'android-pin.sh：rc 版本（0.3.0-rc.1）照常存档' bash -c '
  "${@:2}" > /dev/null && [[ -f $1/art/android/0.3.0-rc.1/android.json ]]' _ "$MH" "${PIN[@]}" "$MH/app.apk" 0.3.0-rc.1 "$MHSHA"
no 'android-pin.sh：beta 版本号 → 版本无效' "${PIN[@]}" "$MH/app.apk" 0.3.0-beta.1 "$MHSHA"
ok 'V/android/app/build.gradle.kts 有且只有一行 val minHost（发布用的真实来源）' android_min_host "$APPS/android"
eq 'android-smoke（dry-run）：本版本没有 APK → 不跑' "本版本没有 APK（$AA/android/0.3.0-dev.40/android.json 不存在）：不跑安卓冒烟" \
  env RELEASE_ARTIFACTS="$AA" DRY=0 MODE=full VERSION=0.3.0-dev.40 TAG=dev40 PFX=pf286-dev40- W="$T/w40" L="$T/l40" bash "$LIB/steps/android-smoke.sh"
ASM=$(env RELEASE_ARTIFACTS="$AA" DRY=1 MODE=full VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l bash "$LIB/steps/android-smoke.sh" 2>&1)
ok 'android-smoke（dry-run）：说明发布的是 arm64、Redroid 不能原生运行（只能经原生桥翻译），主跑同一源码的 x86_64 构建' bash -c '[[ $1 == *"arm64-v8a"*"x86_64"*"不能在 Redroid 上原生运行"*"二进制翻译"* ]]' _ "$ASM"
ok 'android-smoke（dry-run）：从源码同时构建 arm64 debug 与 x86_64 redroid，先核对同一源码' bash -c '
  [[ $1 == *"./gradlew --offline --no-daemon --console=plain -q :app:assembleDebug :app:assembleRedroid"* &&
     $1 == *"android-smoke.py same-source --release $2/android/0.3.0-dev.26/polyforge-android-0.3.0-dev.26+3-arm64.apk --rebuilt /w/android-src/app/build/outputs/apk/debug/app-debug.apk --smoke /w/android-src/app/build/outputs/apk/redroid/app-redroid.apk"* ]]' _ "$ASM" "$AA"
# The budget left is 600 s minus the dry run's own seconds so far: on a loaded machine that is 599 or less.
ok 'android-smoke（dry-run）：本次 linux-amd64 原生 tar 的 station/web、自己的 Redroid 前缀、10 分钟预算' bash -c '
  [[ $1 =~ "timeout -k 30 "(600|59[0-9])" python3 -I " ]] && [[ $1 == *"tar -xf /w/bundle/linux-amd64/polyforge-host-0.3.0-dev.26-linux-amd64.tar -C /w/android-smoke station web"* &&
     $1 == *"timeout -k 30 "*" python3 -I "*"android-smoke.py run --apk /w/android-src/app/build/outputs/apk/redroid/app-redroid.apk --release-apk $2/android/0.3.0-dev.26/polyforge-android-0.3.0-dev.26+3-arm64.apk --station /w/android-smoke/station --web /w/android-smoke/web --work /w/android-smoke --prefix pf286-smoke-redroid-dev26 --deadline "* ]]' _ "$ASM" "$AA"
KAD=$(env RELEASE_ARTIFACTS="$AA" DRY=1 MODE=full VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l bash "$LIB/steps/knob-audit.sh" 2>&1)
ok 'knob-audit（dry-run）：清单扫冻结快照，两个 AIHub 镜像、三个原生 tar 的解包、Mac 的 app.asar、APK 都查' bash -c '
  for want in "inventory --registry $2/knobs.tsv client=/w/source/apps/desktop pf=/w/source/apps/pf station=/w/source/apps/station hostop=/w/source/apps/hostop site=/w/source/apps/site" \
    "packages=/w/source/packages" "/w/aihub/polyforge-aihub-0.3.0-dev.26-arm64.tar.zst" "/w/aihub/polyforge-aihub-0.3.0-dev.26-amd64.tar.zst" \
    "/w/bundle-check/darwin-arm64/bin /w/bundle-check/darwin-arm64/web /w/bundle-check/darwin-arm64/station /w/bundle-check/darwin-arm64/hostop" \
    "/w/mac-verify-asar/out" "apk --registry $2/knobs.tsv $3/android/0.3.0-dev.26/"; do [[ $1 == *"$want"* ]] || { echo "缺：$want"; exit 1; }; done
  [[ $1 != *installer* && $1 != *image-inspect* && $1 != *polyforge-base* && $1 != *start.mjs* ]] || { echo "还在查镜像、安装包或启动文件"; exit 1; }' _ "$KAD" "$LIB" "$AA"
# A real knob-audit run (bundle) on a frozen snapshot of its own: the TS pf's packages/ are product sources too, and the
# Bundle's pf component (bin/pf, one node script without an extension) is shipped JS like web and station.
KW=$T/knob-run
X=$KW/w/bundle-check/linux-amd64
mkdir -p "$KW/w/source/apps/pf" "$KW/w/source/apps/station" "$KW/w/source/apps/hostop" "$KW/w/source/packages/pf-x/src" "$KW/w/source/packages/pf-x/test" "$X/bin" "$X/web" "$X/station" "$X/hostop"
printf 'export const x = 1;\n' > "$KW/w/source/packages/pf-x/src/x.ts"
printf 'const t = process.env.PF_PKG_ONLY_IN_TESTS_TEST;\n' > "$KW/w/source/packages/pf-x/test/x.test.ts"
printf '<!doctype html>\n' > "$X/web/index.html"; printf 'export const s = 1;\n' > "$X/station/station.mjs"; printf 'export {};\n' > "$X/hostop/hostop.mjs"
printf 'console.log(1);\n' > "$X/bin/pf.mjs"
knob_run() {   # knob-audit.sh, a real host run on $KW/w (only linux-amd64 unpacked: the others are FAIL lines): its output and exit code
  env RELEASE_ARTIFACTS="$KW/artifacts" MODE=host VERSION=0.3.0-dev.30 TAG=dev30 PFX=pf286-dev30- W="$KW/w" L="$KW/l" \
    bash "$LIB/steps/knob-audit.sh" 2>&1
  echo "rc=$?"
}
mkdir -p "$KW/w/aihub"
for a in amd64 arm64; do mk_image_tar "$KW/w/aihub/polyforge-aihub-0.3.0-dev.30-$a.tar.zst" '["PATH=/bin"]'; done
KR=$(knob_run)
ok 'knob-audit（实跑，host）：干净的快照与解包通过，packages/ 与 pf 都查到；没解包的平台是 FAIL' bash -c '
  [[ $1 == *"PASS inventory"* && $1 == *"主机 Bundle linux-amd64 pf+web+station+hostop: 4 个脚本文件"* && $1 == *"FAIL 缺 主机 Bundle linux-arm64 的解包"* ]]' _ "$KR"
ok 'knob-audit（实跑，host）：两个 AIHub 镜像 tar 都查（发布的字节）' bash -c '
  [[ $1 == *"PASS AIHub 镜像 tar（aihub/arm64，发布的字节） Env"* && $1 == *"PASS AIHub 镜像 tar（aihub/amd64，发布的字节） Env"* ]]' _ "$KR"
printf 'export const k = process.env.PF_PKG_NEW_TEST_KNOB;\n' > "$KW/w/source/packages/pf-x/src/knob.ts"
KR=$(knob_run)
ok 'knob-audit（实跑）：packages/ 里读未登记的测试开关 → 失败并指名' bash -c '
  [[ $1 != *"rc=0" && $1 == *"FAIL inventory: packages/pf-x/src/knob.ts 读未登记的测试开关 PF_PKG_NEW_TEST_KNOB"* ]]' _ "$KR"
rm "$KW/w/source/packages/pf-x/src/knob.ts"
printf 'const k = process.env.PF_PF_NEW_TEST_KNOB;\n' > "$X/bin/pf.mjs"
KR=$(knob_run)
ok 'knob-audit（实跑）：Bundle 的 bin/pf.mjs 含未登记的测试开关名 → 失败并指名' bash -c '
  [[ $1 != *"rc=0" && $1 == *"FAIL 主机 Bundle linux-amd64 pf+web+station+hostop: pf.mjs 含未登记的测试开关名 PF_PF_NEW_TEST_KNOB"* ]]' _ "$KR"
# knob-audit apk (REL2's report wording): a registered component the manifest declares but does not export (S0Activity,
# exported="false") is in the package; only other apps cannot start it, nor reach the bare extras it reads. A fake
# aapt2/apksigner (ANDROID_BUILD_TOOLS) answers for a debuggable arm64 APK whose manifest has MainActivity exported and
# S0Activity not; a registry of three rows (the component, its bare extra, a component the manifest lacks).
KA=$T/knob-apk
mkdir -p "$KA/bt" "$KA/apk/lib/arm64-v8a"
cat > "$KA/bt/aapt2" <<'AAPT'
#!/bin/sh
case "$*" in
  "dump badging "*) echo "package: name='dev.polyforge.android' versionCode='5' versionName='0.3.0-dev.31'"; echo application-debuggable ;;
  "dump xmltree --file AndroidManifest.xml "*) cat <<'XML'
N: android=http://schemas.android.com/apk/res/android (line=2)
  E: manifest (line=2)
    E: application (line=11)
      E: activity (line=20)
        A: http://schemas.android.com/apk/res/android:name(0x01010003)="dev.polyforge.android.MainActivity" (Raw: "dev.polyforge.android.MainActivity")
        A: http://schemas.android.com/apk/res/android:exported(0x01010010)=true
      E: activity (line=30)
        A: http://schemas.android.com/apk/res/android:name(0x01010003)="dev.polyforge.android.S0Activity" (Raw: "dev.polyforge.android.S0Activity")
        A: http://schemas.android.com/apk/res/android:exported(0x01010010)=false
XML
  ;;
  *) exit 1 ;;
esac
AAPT
printf '#!/bin/sh\necho "Signer #1 certificate DN: CN=Android Debug, O=Android, C=US"\n' > "$KA/bt/apksigner"
chmod +x "$KA/bt/aapt2" "$KA/bt/apksigner"
printf 'dex\n' > "$KA/apk/classes.dex"; printf 'so' > "$KA/apk/lib/arm64-v8a/libx.so"
(cd "$KA/apk" && python3 -I -m zipfile -c "$KA/app.apk" classes.dex lib)
printf '%s\n' "S0Activity	android-component	debug	run-as	android/app/src/s0/S0Activity.kt	the S0 screen" \
  "url	android-extra	debug	run-as	android/app/src/s0/S0Activity.kt	S0Activity extra" \
  "GoneActivity	android-component	debug	run-as	android/app/src/gone/GoneActivity.kt	not in this build" > "$KA/knobs.tsv"
KAO=$(ANDROID_BUILD_TOOLS=$KA/bt python3 -I "$LIB/knob-audit.py" apk --registry "$KA/knobs.tsv" "$KA/app.apk" 2>&1)
ok 'knob-audit apk：清单里有但未导出的组件报「在包里、未导出」，不再报「不在包里」' bash -c '
  [[ $1 == *"PASS apk: S0Activity（debug）在包里，未导出（exported=false）：其他 App 不能经 intent 触发"* && $1 != *"S0Activity（debug）不在包里"* ]]' _ "$KAO"
ok 'knob-audit apk：未导出组件读的裸 extra 报「在包里，只经未导出的组件」' bash -c '
  [[ $1 == *"PASS apk: url（debug）在包里，只经未导出的组件 S0Activity 读取：其他 App 不能经 intent 触发"* ]]' _ "$KAO"
ok 'knob-audit apk：清单里没有的组件仍报「不在包里」' bash -c '[[ $1 == *"PASS apk: GoneActivity（debug）不在包里"* ]]' _ "$KAO"

# ---------------------------------------------------------------- RELFLOW, RELFLOW2: environment outside the kit
# The kit lives in the monorepo: no private key path, VM host or account, mirror, origin or local path of this
# machine; they come from the release config (lib/config.sh). plan-repo §9 P2, every file (docs too, which use
# placeholders): no root-home, workspace or ssh key path. Synthetic values exercise the fixed-string check below.
p2_hits() {   # p2_hits KIT VALUE...: the P2 grep over KIT, the release config's values as fixed strings
  local kit=$1 v
  shift
  : > "$T/p2-values"
  for v; do v=${v%%/*}; v=${v%%:*}; [[ -z $v ]] || printf '%s\n' "$v" >> "$T/p2-values"; done
  (cd "$kit" && grep -rnIE '/roo[t]/|osp-w[s]|\.ss[h]/' --exclude-dir=state --exclude-dir=__pycache__ .
   [[ ! -s $T/p2-values ]] || grep -rnIF -f "$T/p2-values" --exclude-dir=state --exclude-dir=__pycache__ .)
}
p2_clean() { local hits; hits=$(p2_hits "$@"); [[ -z $hits ]] || { printf '%s\n' "$hits"; return 1; }; }
ok 'P2：kit 里（文档也算）没有本机路径、ssh 密钥路径' p2_clean "$KIT"
# The VM helpers are installed byte for byte (the VM, the mirror and the rehearsal run the same file): their comments
# name neither the publishing account nor the hosts, which the release config gives (lib/config.sh).
ok 'VM 的 pf-channel、pf-channel-ssh 注释里没有发布账号名与域名（中性占位）' bash -c '! grep -nE "pfpub|silgrid|polyforge\.[a-z]" "$@"' \
  _ "$VM_KIT/files/pf-channel" "$VM_KIT/files/pf-channel-ssh"

# ---------------------------------------------------------------- B7: the VM's daily self-check
# pf-vm-selfcheck against a temp channel root, in a network namespace of its own where a TLS server on 127.0.0.1:443
# serves site.test with a certificate from a test CA (SSL_CERT_FILE: OpenSSL's own variable, honoured under -I); stub
# systemctl (caddy active) and lsattr (the ledger append-only), as the VM would answer.
SC=$T/selfcheck
SCR=$SC/chan   # the temp channel root
mkdir -p "$SCR/dl/channels" "$SC/bin"
printf '# path\tsha256\tkind\tversion\tpublished\tpruned\trun\n' > "$SCR/ledger.tsv"
printf '#!/bin/sh\necho active\n' > "$SC/bin/systemctl"
printf '#!/bin/sh\nfor a; do last=$a; done\necho "-----a--------e------- $last"\n' > "$SC/bin/lsattr"
chmod +x "$SC/bin/"*
sc_ssl() { openssl "$@" 2> /dev/null; }
sc_ssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$SC/ca.key" -out "$SC/ca.pem" -days 30 \
  -subj '/CN=selfcheck test CA' -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign'
sc_ssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$SC/site.key" -out "$SC/site.csr" -subj '/CN=site.test'
printf 'subjectAltName=DNS:site.test\nextendedKeyUsage=serverAuth\n' > "$SC/ext.cnf"
sc_ssl x509 -req -in "$SC/site.csr" -CA "$SC/ca.pem" -CAkey "$SC/ca.key" -set_serial 0x5c -out "$SC/site.pem" -days 30 -extfile "$SC/ext.cnf"
cat > "$SC/serve.py" <<'PY'
import http.server, ssl, sys
class H(http.server.BaseHTTPRequestHandler):
    def reply(self, body):
        self.send_response(200)
        self.send_header('Content-Length', '2')
        self.end_headers()
        if body:
            self.wfile.write(b'ok')
    def do_GET(self): self.reply(True)
    def do_HEAD(self): self.reply(False)
    def log_message(self, *args): pass
srv = http.server.HTTPServer(('127.0.0.1', 443), H)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(f'{sys.argv[1]}/site.pem', f'{sys.argv[1]}/site.key')
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
srv.serve_forever()
PY
sc_run() {   # sc_run SITE_HOST: pf-vm-selfcheck beside the TLS server (own netns); its output, then rc=N
  unshare -n sh -c 'ip link set lo up && exec "$@"' netns bash -c '
    python3 -I "$1/serve.py" "$1" & srv=$!
    for _ in $(seq 100); do (exec 3<> /dev/tcp/127.0.0.1/443) 2> /dev/null && break; sleep 0.05; done
    env PATH="$1/bin:$PATH" SSL_CERT_FILE="$1/ca.pem" SITE_HOST="$4" DL_ENABLED=0 MAX_DISK_PCT=100 PF_CHANNEL_ROOT="$1/chan" \
      PF_CHANNEL="$2" PF_VM_CHECK_STATE="$1/last.json" python3 -I "$3"
    rc=$?; kill "$srv"; echo "rc=$rc"' _ "$SC" "$PF_CHANNEL" "$VM_KIT/files/pf-vm-selfcheck" "$1"
}
SCO=$(sc_run site.test 2>&1)
ok 'pf-vm-selfcheck：磁盘、caddy、site.test 的证书（≥14 天）与主页 200、ledger append-only、频道文件 = ledger → 全 PASS，exit 0' bash -c '
  [[ $1 == *"PASS  disk"* && $1 == *"PASS  caddy: active"* && $1 == *"PASS  site site.test: certificate valid "*"GET /: HTTP/1.0 200"* &&
     $1 == *"PASS  ledger"* && $1 == *"PASS  channel files: 0 published files = the ledger"* && $1 == *"rc=0" ]]' _ "$SCO"
ok 'pf-vm-selfcheck：结果整份写进 last.json（schema 1、ok、每项一条）' bash -c 'jq -e ".schema == 1 and .ok == true and (.checks | length) == 5" "$1/last.json"' _ "$SC"
SCO=$(sc_run other.test 2>&1)
ok 'pf-vm-selfcheck：证书不是这个名字 → FAIL 行带 <3>（journal err），exit 1，last.json ok false' bash -c '
  [[ $1 == *"<3>FAIL  site other.test: TLS or request failed"* && $1 == *"rc=1" ]] && jq -e ".ok == false" "$2/last.json"' _ "$SCO" "$SC"
eq 'pf-channel status --json 带上最后一次自检（失败的项名）' '{"failed":["site other.test"],"ok":false,"time":"x"}' bash -c '
  PF_VM_CHECK_STATE=$1/last.json PF_CHANNEL_ROOT=$1/chan python3 -I "$2" status --json | jq -cS ".selfcheck | .time = \"x\""' _ "$SC" "$PF_CHANNEL"
# vm-check.sh's line on it (selfcheck_verdict, from the script itself)
scv() { bash -c 'eval "$(sed -n "/^selfcheck_verdict() {/,/^}/p" "$1")"; selfcheck_verdict "$2" "$3"' _ "$VM_KIT/vm-check.sh" "$@"; }
NOW=$(date -d 2026-12-05T12:00:00Z +%s)
ok 'vm-check：自检 ok 且 26 小时内 → PASS' scv '{"time":"2026-12-05T02:31:00Z","ok":true,"failed":[]}' "$NOW"
eq 'vm-check：自检失败 → FAIL，说出失败项与 journalctl' 'daily self-check failed at 2026-12-05T02:31:00Z: site a, ledger (on the VM: journalctl -u pf-vm-check -p err)' \
  scv '{"time":"2026-12-05T02:31:00Z","ok":false,"failed":["site a","ledger"]}' "$NOW"
no 'vm-check：自检失败 → FAIL' scv '{"time":"2026-12-05T02:31:00Z","ok":false,"failed":["site a"]}' "$NOW"
no 'vm-check：最后一次自检是 3 天前 → FAIL（timer 没在跑）' scv '{"time":"2026-12-02T02:31:00Z","ok":true,"failed":[]}' "$NOW"
no 'vm-check：VM 上还没有自检结果 → FAIL（先 vm/provision.sh）' scv '' "$NOW"
no 'vm-check：自检结果读不了 → FAIL' scv '{"error":"x: bad"}' "$NOW"
ok 'vm-check：查 pf-vm-selfcheck 与 kit 相同，并打一行每日自检' bash -c 'grep -q "pf-vm-selfcheck installed = kit" "$1" && grep -q "selfcheck_verdict \"\$(jq -c" "$1"' _ "$VM_KIT/vm-check.sh"
ok 'systemd：pf-vm-check.service 以发布账号只读跑 pf-vm-selfcheck（StateDirectory、ProtectSystem=strict），timer 每天一次且补跑' bash -c '
  grep -qx "User=__PUB_USER__" "$1" && grep -qx "ExecStart=/usr/local/bin/pf-vm-selfcheck" "$1" && grep -qx "StateDirectory=pf-vm-check" "$1" &&
  grep -qx "ProtectSystem=strict" "$1" && grep -qx "EnvironmentFile=/etc/pf-vm-check.env" "$1" && grep -qx "Type=oneshot" "$1" &&
  grep -qx "OnCalendar=\*-\*-\* 02:30:00 UTC" "$2" && grep -qx "Persistent=true" "$2" && grep -qx "WantedBy=timers.target" "$2"' \
  _ "$VM_KIT/files/pf-vm-check.service.tmpl" "$VM_KIT/files/pf-vm-check.timer"
ok 'remote-provision.sh：装 pf-vm-selfcheck、按发布账号渲染 unit、写 env、enable --now timer、立即跑一次（失败不中断 provision）' bash -c '
  grep -q "install -m 0755 \"\$STAGE_DIR/pf-vm-selfcheck\" /usr/local/bin/pf-vm-selfcheck" "$1" && grep -q "s/__PUB_USER__/\$PUB_USER/" "$1" &&
  grep -q "/etc/pf-vm-check.env" "$1" && grep -q "systemctl enable --now pf-vm-check.timer" "$1" && grep -q "systemctl start pf-vm-check.service ||" "$1"' _ "$VM_KIT/files/remote-provision.sh"
ok 'provision.sh：三个 helper（含 pf-vm-selfcheck）装好后与 kit 逐字节比对' grep -q '^for f in pf-channel pf-channel-ssh pf-vm-selfcheck; do' "$VM_KIT/provision.sh"
# can_hardlink (rehearse's choice between cp -al and a full copy): a probe link, not st_dev; two
# mounts of one filesystem (a bind mount) share st_dev and still refuse link() with EXDEV.
HL=$T/hardlink
mkdir -p "$HL/src/d" "$HL/dst" "$HL/empty" "$HL/bind"
printf x > "$HL/src/d/f"
hl_same() { can_hardlink "$HL/src" "$HL/dst" && [[ -z $(ls -A "$HL/dst") ]]; }
ok 'can_hardlink：同一挂载点 → 能链（探针链接已删）' hl_same
no 'can_hardlink：源目录没有文件 → 不链（无从探测）' can_hardlink "$HL/empty" "$HL/dst"
ok 'can_hardlink：bind mount 造的另一挂载点（同 st_dev）→ 不链，目标目录不留探针' unshare -m bash -c '
  . "$1"; mount --bind "$2/bind" "$2/bind" || exit 1
  [[ $(stat -c %d "$2/src") == "$(stat -c %d "$2/bind")" ]] && ! can_hardlink "$2/src" "$2/bind" && [[ -z $(ls -A "$2/bind") ]]' _ "$LIB/common.sh" "$HL"
# provision's dl decision: only "dig answered and the answer is not VM_IP" turns dl off; no dig, a
# failed query or no answer stops before anything reaches the VM (a new host had no dig: dl was silently dropped from
# the Caddyfile). PATH is a copy of the system's without dig plus fakes: ssh-keyscan/ssh-keygen pass the host key pin,
# ssh logs and fails (no case reaches a VM); dig, when a case puts one in, answers as told.
PV=$T/provision
mkdir -p "$PV/sys" "$PV/fake"
for f in /usr/local/bin/* /usr/bin/* /bin/*; do [[ ${f##*/} == dig || -e $PV/sys/${f##*/} ]] || ln -s "$f" "$PV/sys/${f##*/}"; done
printf '#!/bin/sh\nexit 0\n' > "$PV/fake/ssh-keyscan"
printf '#!/bin/sh\necho "256 SHA256:pvtest x (ED25519)"\n' > "$PV/fake/ssh-keygen"
printf '#!/bin/sh\necho "ssh $*" >> "%s/ssh-calls"\nexit 1\n' "$PV" > "$PV/fake/ssh"
chmod +x "$PV/fake/"*
: > "$PV/pub-key"
: > "$PV/devlist-key"
pv() {   # pv DIG-SCRIPT|-: provision.sh's output (rc on the last line); - = no dig on PATH
  rm -rf "$PV/dig" "$PV/ssh-calls"; mkdir -p "$PV/dig"
  [[ $1 == - ]] || { printf '#!/bin/sh\n%s\n' "$1" > "$PV/dig/dig"; chmod +x "$PV/dig/dig"; }
  env -i PATH="$PV/fake:$PV/dig:$PV/sys" HOME="$PV" PF_RELEASE_CONFIG="$PF_RELEASE_CONFIG" SSH_ALLOW_FROM=198.51.100.0/24 \
    VM_HOSTKEY=SHA256:pvtest ROOT_KEY_FILE="$PV/root-key" PUB_KEY_FILE="$PV/pub-key" DEVLIST_KEY_FILE="$PV/devlist-key" DL_HOST=dl.example.test \
    bash "$VM_KIT/provision.sh" 2>&1
  echo "rc=$?"
}
pv_stops() {   # pv_stops DIG-SCRIPT|- WORD: provision stops, says WORD, never prints a dl decision, never runs ssh
  local out
  out=$(pv "$1")
  [[ $out != *rc=0 && $out == *"$2"* && $out != *"dl enabled"* && ! -e $PV/ssh-calls ]] || { printf '%s\n' "$out"; return 1; }
}
pv_dl() {   # pv_dl DIG-SCRIPT 0|1: provision decides "dl enabled: N" (then the fake ssh stops it)
  local out
  out=$(pv "$1")
  [[ $out == *"dl enabled: $2"* ]] || { printf '%s\n' "$out"; return 1; }
}
ok 'provision.sh：PATH 里没有 dig → 停下并说明，不判 dl 不可用、不连 VM' pv_stops - dig
ok 'provision.sh：dig 查询失败（非 0 退出）→ 停下，不判 dl 不可用' pv_stops 'exit 9' dig
ok 'provision.sh：dig 没有回答 → 停下，不判 dl 不可用' pv_stops 'exit 0' dl.example.test
ok 'provision.sh：dig 答的不是 VM_IP → dl enabled: 0' pv_dl 'echo 203.0.113.9' 0
ok 'provision.sh：dig 答 VM_IP（CNAME 之后的最后一行）→ dl enabled: 1' pv_dl 'echo edge.example.test.; echo 192.0.2.10' 1
# ---------------------------------------------------------------- B6: rebuild a VM from the mirror
ok 'root-ssh.sh：root 的 ssh 只信钉住的主机公钥（自己的 known_hosts、不读用户 ssh 配置与 agent）' bash -c '
  grep -q -- "-F /dev/null" "$1" && grep -q "UserKnownHostsFile=\$VM_KNOWN_HOSTS" "$1" && grep -q "StrictHostKeyChecking=yes" "$1" &&
  grep -q "IdentityAgent=none" "$1" && grep -q "\[ \"\$got\" = \"\$VM_HOSTKEY\" \]" "$1"' _ "$VM_KIT/lib/root-ssh.sh"
ok 'provision.sh 与 restore-from-mirror.sh 都先 vm_root_ssh 再用 ssh_root' bash -c '
  for f; do a=$(grep -n "^vm_root_ssh$" "$f" | cut -d: -f1); b=$(grep -n "\"\${ssh_root\[@\]}\"" "$f" | head -n 1 | cut -d: -f1)
    [[ -n $a && -n $b ]] && (( a < b )) || exit 1; done' _ "$VM_KIT/provision.sh" "$VM_KIT/restore-from-mirror.sh"
RR=$T/rr
rr_root() {   # rr_root DIR: what provision leaves on a new VM (ledger header, empty channel directories, the placeholder page)
  mkdir -p "$1/dl/channels" "$1/pointers" "$1/latest" "$1/site" "$1/incoming"
  printf '# path\tsha256\tkind\tversion\tpublished\tpruned\trun\n' > "$1/ledger.tsv"
  printf 'placeholder\n' > "$1/site/index.html"
}
rr_check() { PF_CHANNEL_ROOT=$1 PUB_USER=pfpub MODE=check bash "$VM_KIT/files/remote-restore.sh"; }
rr_root "$RR/fresh"
ok 'remote-restore.sh check：刚 provision 的 VM（空 ledger、没有频道文件）→ fresh' rr_check "$RR/fresh"
rr_root "$RR/rows"; printf 'dl/x\t%s\tblob\t-\tt\t-\tr\n' "$(printf 'a%.0s' {1..64})" >> "$RR/rows/ledger.tsv"
no 'remote-restore.sh check：ledger 有行 → 拒绝（重建从不覆盖频道）' rr_check "$RR/rows"
rr_root "$RR/files"; mkdir -p "$RR/files/dl/channels/dev/mac"; printf x > "$RR/files/dl/channels/dev/mac/a.zip"
no 'remote-restore.sh check：dl/channels 有文件 → 拒绝' rr_check "$RR/files"
no 'remote-restore.sh check：没有 ledger（没 provision）→ 拒绝' rr_check "$RR/nothing"
no 'remote-restore.sh：坏的发布账号名 → 拒绝' env PF_CHANNEL_ROOT="$RR/fresh" PUB_USER='x;y' MODE=check bash "$VM_KIT/files/remote-restore.sh"
mkdir -p "$T/p2-probe/lib"
printf 'stage=%s/pf-provision\n' "/roo""t" > "$T/p2-probe/lib/a.sh"; printf 'host 192.0.2.77\n' > "$T/p2-probe/lib/b.md"
eq 'P2 的检查能查出本机路径与配置里的地址（探针）' 2 bash -c 'wc -l <<< "$1"' _ "$(p2_hits "$T/p2-probe" 192.0.2.77/32)"
# The code (docs and the two VM-side programs aside: their bytes must equal the VM's installed copies, vm-check and
# preflight compare them) names no publishing account, key file or channel host either.
ok 'kit 代码里没有发布账号、发布私钥文件名、频道域名（取自发布配置）' bash -c '
  printf "%s\n" "${@:3}" | grep . > "$2/code-values"
  hits=$(cd "$1" && grep -rnIF -f "$2/code-values" --exclude-dir=state --exclude-dir=__pycache__ --exclude="*.md" \
    --exclude=SOURCES.txt --exclude=pf-channel --exclude=pf-channel-ssh --exclude=run-tests.sh .)
  [[ -z $hits ]] || { printf "%s\n" "$hits"; exit 1; }' _ "$KIT" "$T" "$PUB_USER" "${PUB_SSH_KEY##*/}" "${DL_ORIGIN#https://}" "${SITE_ORIGIN#https://}"
ok '配置模板与 config.sh 的键一致（必需 + 可选，每个一次，没有别的）' bash -c '. "$1"
  [[ $(sed -n "s/^\(PF_RELEASE_[A-Z0-9_]*\)=.*/\1/p" "$2" | LC_ALL=C sort) == "$(printf "%s\n" "${RELEASE_CONFIG_REQUIRED[@]}" "${RELEASE_CONFIG_OPTIONAL[@]}" | LC_ALL=C sort)" ]]' \
  _ "$LIB/config.sh" "$KIT/config/release.env.example"
ok '配置模板只有占位符（每个值都是 <…>，读它会报占位符）' bash -c '
  ! grep -vE "^(#|$)" "$1/config/release.env.example" | grep -vE "^PF_RELEASE_[A-Z0-9_]+=<[^<>]+>$" | grep -q . &&
  ! PF_RELEASE_CONFIG=$1/config/release.env.example bash -c ". \"\$1\"; release_config_load" _ "$1/lib/config.sh" 2> /dev/null' _ "$KIT"
cfg_case() {   # cfg_case FILE-CONTENT [MODE]: release_config_load on a temp file with that content; its stderr on stdout
  local f=$T/cfg-case.env
  printf '%s\n' "$1" > "$f"
  chmod "${2:-600}" "$f"
  PF_RELEASE_CONFIG=$f bash -c '. "$1"; release_config_load' _ "$LIB/config.sh" 2>&1
}
CFG_OK=$(cat "$T/release.env")
ok '配置：本测试用的配置能读' cfg_case "$CFG_OK"
no '配置：文件不存在 → 报错并给出模板路径' bash -c 'PF_RELEASE_CONFIG=$1/none.env bash -c ". \"\$1\"; release_config_load" _ "$2"' _ "$T" "$LIB/config.sh"
ok '配置：文件不存在的报错写出 install -D 命令与模板' bash -c 'out=$(PF_RELEASE_CONFIG=$1/none.env bash -c ". \"\$1\"; release_config_load" _ "$2" 2>&1); [[ $out == *"install -D -m 600 "*"/config/release.env.example $1/none.env"* ]]' _ "$T" "$LIB/config.sh"
no '配置：缺必需的键' cfg_case "$(grep -v '^PF_RELEASE_VM_HOST=' <<< "$CFG_OK")"
CFG_OUT=$(cfg_case "$(grep -vE '^PF_RELEASE_(VM_HOST|MIRROR)=' <<< "$CFG_OK")")
ok '配置：缺键时一次列出全部缺的键' bash -c '[[ $1 == *"缺 PF_RELEASE_MIRROR"* && $1 == *"缺 PF_RELEASE_VM_HOST"* ]]' _ "$CFG_OUT"
no '配置：未知的键（拼错）' cfg_case "$CFG_OK"$'\nPF_RELEASE_VM_HOTS=1.2.3.4'
no '配置：重复的键' cfg_case "$CFG_OK"$'\nPF_RELEASE_VM_HOST=192.0.2.11'
cfg_with() { grep -v "^${1%%=*}=" <<< "$CFG_OK"; printf '%s\n' "$1"; }   # cfg_with KEY=VALUE: the test config with that line instead
no '配置：占位符没换' cfg_case "$(cfg_with 'PF_RELEASE_MIRROR=<absolute path>')"
# shellcheck disable=SC2016  # a literal $HOME is the case
no '配置：值里有 $（不展开变量）' cfg_case "$(cfg_with 'PF_RELEASE_MIRROR=$HOME/m')"
no '配置：路径不是绝对路径' cfg_case "$(cfg_with PF_RELEASE_MIRROR=mirror)"
no '配置：origin 带路径' cfg_case "$(cfg_with PF_RELEASE_DL_ORIGIN=https://dl.example/channels)"
no '配置：组可写的文件' cfg_case "$CFG_OK" 664
eq '配置：~/ 展开成 HOME，引号去掉一层' "$HOME/m x" bash -c 'printf "%s\n" "$1" | sed "s#^PF_RELEASE_MIRROR=.*#PF_RELEASE_MIRROR=\"~/m x\"#" > "$2/q.env"; chmod 600 "$2/q.env"
  PF_RELEASE_CONFIG=$2/q.env bash -c ". \"\$1\"; release_config_load && printf %s \"\$PF_RELEASE_MIRROR\"" _ "$3"' _ "$CFG_OK" "$T" "$LIB/config.sh"
CFG_NOLEGACY=$(grep -v '^PF_RELEASE_LEGACY_ORIGIN=' <<< "$CFG_OK")
ok '配置：没有 PF_RELEASE_LEGACY_ORIGIN 也能读（旧频道退役）' cfg_case "$CFG_NOLEGACY"
ok '配置：还写着 PF_RELEASE_LEGACY_ORIGIN 不报错，也不读进变量（同一份配置还给 dev.31 的发布工具用）' bash -c '
  printf "%s\nPF_RELEASE_LEGACY_ORIGIN=http://192.0.2.66:8080\n" "$1" > "$2/legacy.env"; chmod 600 "$2/legacy.env"
  PF_RELEASE_CONFIG=$2/legacy.env bash -c ". \"\$1\"; release_config_load && [[ -z \${PF_RELEASE_LEGACY_ORIGIN:-} ]]" _ "$3"' \
  _ "$CFG_NOLEGACY" "$T" "$LIB/config.sh"
eq '配置：common.sh 的 VM、账号、私钥、镜像目录都来自配置' "192.0.2.10 pubtest $T/no-pub-key $T/no-signing-key.pem $T/no-mirror $T/no-state" \
  bash -c '. "$1"; echo "$VM_IP $PUB_USER $PUB_SSH_KEY $KEY $MIRROR $STATE_DIR"' _ "$LIB/common.sh"
eq '配置：pub_ssh 用配置的账号与主机' "pubtest@192.0.2.10 ping" bash -c '. "$1"; ssh() { for a; do :; done; printf "%s %s\n" "${@: -2:1}" "${@: -1}"; }; pub_ssh ping' _ "$LIB/common.sh"
no '配置有错时 common.sh 停下（不带默认值继续）' bash -c 'PF_RELEASE_CONFIG=$1/none.env; export PF_RELEASE_CONFIG; . "$2"; echo reached' _ "$T" "$LIB/common.sh"

# ---------------------------------------------------------------- RELFLOW A+B: the six security gates as one step
ok '门 1 扫描器自测：临时密钥藏在 zip>gzip>zstd>tar 与全零大文件里能查出，另一把查不出；缓存只按自己的密钥回放' \
  python3 -I "$LIB/gates/secret-scan.py" --self-test
ok '门 1 扫描器病态输入：8 MiB 的换行、空白、CRLF、长串、随机、无 END 的 PEM 头、Bearer/sk 洪水，每类规则 < 0.5 s CPU' \
  python3 -I "$LIB/gates/secret-scan.py" --fuzz 0.5
ok '门 1 白名单格式正确（类别、sha:16 位、理由）' bash -c '. "$1"; printf x > "$2/allow-probe"; openssl genpkey -algorithm ed25519 -out "$2/allow-k.pem" 2> /dev/null
  python3 -I "$3" --allow "$4" "$2/allow-probe" < "$2/allow-k.pem" > /dev/null' _ "$LIB/common.sh" "$T" "$LIB/gates/secret-scan.py" "$LIB/gates/secret-allow.tsv"
# scan_with_key: the key on stdin only (as sign_bundle)
cat > "$T/bin/python3" <<'SH'
#!/usr/bin/env bash
# fake python3: records argv, the environment and the sha256 of stdin
printf '%s\n' "$@" > "$FAKE_OUT/scan-argv"
env > "$FAKE_OUT/scan-env"
sha256sum | cut -d ' ' -f1 > "$FAKE_OUT/scan-stdin.sha256"
echo "summary: fake"
SH
chmod +x "$T/bin/python3"
scan_real() {
  DIST_KEY=$T/fake-key.pem FAKE_OUT=$T PATH=$T/bin:$PATH
  export FAKE_OUT PATH
  DRY=0 scan_with_key "$T/scan.log" --cache /c some-file || return 1
  [[ $(cat "$T/scan-stdin.sha256") == $(sha256sum "$DIST_KEY" | cut -d ' ' -f1) ]] || { echo 'stdin 不是密钥'; return 1; }
  ! grep -qF "$(cat "$DIST_KEY")" "$T/scan-argv" "$T/scan-env" "$T/scan.log" || { echo '密钥出现在 argv/env/日志'; return 1; }
  grep -qx -- '--cache' "$T/scan-argv"
}
ok '门 1：私钥只经 stdin 给扫描器，不进 argv、环境、日志' scan_real
no '门 1：xtrace 打开时拒绝读私钥' bash -c '. "$1"; DIST_KEY=$2; set -x; DRY=1 scan_with_key /dev/null x' _ "$LIB/common.sh" "$T/fake-key.pem"
GD=$(DRY=1 MODE=full VERSION=0.3.0-dev.28 TAG=dev28 PFX=pf286-dev28- W=/w L=/l DIST_CHANNEL=rc DIST_KEY_NAME=dev \
  RELEASE_ARTIFACTS="$T/ga" bash "$LIB/steps/gates.sh" 2>&1)
ok 'gates（dry-run，full）：自测 → 扫描（缓存、白名单、key id、私钥只走 stdin）→ 信封 → app.asar、install-mac.sh、共享 AIHub → APK → vm-check' bash -c '
  for want in "secret-scan.py --self-test" "secret-scan.py --cache $3/scan-cache --allow $2/gates/secret-allow.tsv --expect-key-id $4 --jobs" \
    "< $5 >> /w/gates/gate1-scan.log" "envelopes.mjs /w/source/tools/release/lib/envelope.mjs" \
    "--mac-zip /w/channel/upload/files/dl/channels/rc/mac/Polyforge-0.3.0-dev.28-arm64.zip" "--install-mac /w/channel/upload/files/site/install-mac.sh" \
    "--upload /w/channel/upload/files" "check_apk_hooks.py --owner" "vm-check.sh" "门 3 测试开关"; do
    [[ $1 == *"$want"* ]] || { echo "缺：$want"; exit 1; }; done
  [[ $1 != *PRIVATE* && $1 != *--linux-image* && $1 != *--stage0* && $1 != *"门 6"* ]]' _ "$GD" "$LIB" "$STATE_DIR" "$(key_id "$PUBKEY" dev)" "$KEY"
GDB=$(DRY=1 MODE=host VERSION=0.3.0-dev.28 TAG=dev28 PFX=pf286-dev28- W=/w L=/l DIST_CHANNEL=rc DIST_KEY_NAME=dev bash "$LIB/steps/gates.sh" 2>&1)
ok 'gates（dry-run，host）：没有 Mac 包和 APK 要查，门 2 照查共享 AIHub 与同次 Bundle 同源' bash -c '[[ $1 != *"--mac-zip"* && $1 != *check_apk_hooks* && $1 == *"secret-scan.py --cache"* && $1 == *"trust-chain.py"*"--upload /w/channel/upload/files"* ]]' _ "$GDB"
# A real gates run on a fake upload: the test channel, a throwaway key pair as the signing key, a stub vm-check.
GT=$T/gates
GTM=$GT/mirror/root   # the fake mirror's pf-channel root (common.sh MIRROR_ROOT of GT/release.env)
mkdir -p "$GT/keys" "$GTM/dl/keys" "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64" "$GT/w/channel/upload/files/dl/channels/test/blobs/sha256" "$GT/w/knob-audit" "$GT/w/source/tools/release/lib" "$GT/l"
openssl genpkey -algorithm ed25519 -out "$GT/keys/private.pem" 2> /dev/null && chmod 600 "$GT/keys/private.pem"
openssl pkey -in "$GT/keys/private.pem" -pubout -out "$GT/keys/public.pem" 2> /dev/null
cp "$GT/keys/public.pem" "$GTM/dl/keys/test.pem"
cp "$LIB/envelope.mjs" "$GT/w/source/tools/release/lib/"
mkdir -p "$GT/w/source/packages/contract" && cp -a "$REPO/packages/contract/src" "$GT/w/source/packages/contract/"
sed -e "s#^PF_RELEASE_STATE_DIR=.*#PF_RELEASE_STATE_DIR=$GT/state#" -e "s#^PF_RELEASE_MIRROR=.*#PF_RELEASE_MIRROR=$GT/mirror#" "$T/release.env" > "$GT/release.env"
chmod 600 "$GT/release.env"
printf '#!/bin/sh\necho "PASS  stub vm-check"\nexit "${STUB_VM_RC:-0}"\n' > "$GT/vm-check.sh"
python3 -I -c 'import zipfile, sys; z = zipfile.ZipFile(sys.argv[1], "w"); z.writestr("station/app.js", "console.log(1)\n" * 5000); z.close()' "$GT/w/channel/upload/files/dl/channels/test/blobs/sha256/blob.zip"
printf '{"schema":1,"kind":"bundle","channel":"test","version":"0.0.1-dev.1","published":"2026-12-03T00:00:00Z"}' > "$GT/payload.json"
node "$LIB/envelope.mjs" sign --name test "$GT/payload.json" "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64/manifest.json" < "$GT/keys/private.pem" > /dev/null
printf '{"items":[]}\n' > "$GT/w/channel/upload/PROMOTE.json"
printf 'PASS inventory\nWARN apk debug\n' > "$GT/w/knob-audit/report.txt"
printf '# step\trc\tstarted\tended\tlog\nknob-audit\t0\tx\tx\t-\n' > "$GT/w/steps.tsv"
gates_run() {   # gates_run: the gates step on GT/w (env as dev-release.sh exports it)
  env PF_RELEASE_CONFIG="$GT/release.env" RELEASE_VM_CHECK="$GT/vm-check.sh" DRY=0 MODE=host VERSION=0.0.1-dev.1 TAG=dev1 PFX=pf286-dev1- \
    W="$GT/w" L="$GT/l" DIST_CHANNEL=test DIST_KEY_NAME=test DIST_KEY="$GT/keys/private.pem" DIST_PUBKEY="$GT/keys/public.pem" \
    bash "$LIB/steps/gates.sh"
}
gates_run > "$GT/run1.out" 2>&1
GT_RC=$?
# The two real runs keep their output in T (gone after the run): a failure prints its last 40 lines (GATESPEED: they
# went red once at load 31 with nothing to tell why).
ok 'gates：干净的上传 → 0；报告每门一行（4 本次没有 → SKIP；没有门 6）' bash -c '[[ $1 == 0 ]] && grep -q "^PASS  门 1" "$2" && grep -q "^PASS  门 2" "$2" &&
  grep -q "^PASS  门 3" "$2" && grep -q "^SKIP  门 4" "$2" && grep -q "^PASS  门 5" "$2" && ! grep -q "门 6" "$2" ||
  { echo "gates 退出码 $1；run1.out 末尾："; tail -n 40 "$3"; exit 1; }' _ "$GT_RC" "$GT/w/gates/report.txt" "$GT/run1.out"
gates_run > "$GT/run2.out" 2>&1
GT_RC=$?
ok 'gates：再跑一次，内容没变 → 扫描从缓存回放' bash -c '[[ $1 == 0 ]] && grep -Eq "cache [1-9][0-9]* archives" "$2/w/gates/gate1-scan.log" ||
  { echo "gates 退出码 $1；run2.out 末尾："; tail -n 40 "$2/run2.out"; exit 1; }' _ "$GT_RC" "$GT"
python3 -I -c '
import base64, sys, zipfile
der = base64.b64decode(b"".join(l for l in open(sys.argv[1], "rb").read().splitlines() if not l.startswith(b"-----")))
z = zipfile.ZipFile(sys.argv[2], "w"); z.writestr("station/leak.bin", b"x" * 100 + der[16:] + b"y" * 100); z.close()' "$GT/keys/private.pem" "$GT/w/channel/upload/files/dl/channels/test/blobs/sha256/leak.zip"
gates_run > "$GT/run3.out" 2>&1
GT_RC=$?
ok 'gates：上传里藏着签名私钥的 seed → 失败，门 1 FAIL，命中写出路径' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 1" "$2/report.txt" &&
  grep -q "BLOCK	devkey-seed-raw	.*leak.zip!station/leak.bin" "$2/secret-hits.tsv"' _ "$GT_RC" "$GT/w/gates"
ok 'gates：报告、日志、输出里都没有私钥正文' bash -c '! grep -rqF -f <(grep -v -- "-----" "$1/keys/private.pem") "$1/w/gates" "$1/run3.out"' _ "$GT"
rm -f "$GT/w/channel/upload/files/dl/channels/test/blobs/sha256/leak.zip"
printf 'FAIL knob\n' >> "$GT/w/knob-audit/report.txt"
gates_run > "$GT/run4.out" 2>&1
GT_RC=$?
ok 'gates：knob-audit 报告有 FAIL → 门 3 失败' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 3" "$2"' _ "$GT_RC" "$GT/w/gates/report.txt"
sed -i '/^FAIL knob$/d' "$GT/w/knob-audit/report.txt"
STUB_VM_RC=1 gates_run > "$GT/run5.out" 2>&1
GT_RC=$?
ok 'gates：vm-check 不过 → 门 5 失败' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 5" "$2"' _ "$GT_RC" "$GT/w/gates/report.txt"
cp "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64/manifest.json" "$GT/manifest.good"
jq -c '.payload = (.payload | @base64d | fromjson | .version = "9.9.9" | tojson | @base64)' "$GT/manifest.good" > "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64/manifest.json"
gates_run > "$GT/run6.out" 2>&1
GT_RC=$?
ok 'gates：信封被改 → 门 2 失败' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 2" "$2"' _ "$GT_RC" "$GT/w/gates/report.txt"
cp "$GT/manifest.good" "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64/manifest.json"
cp "$T/test-public.pem" "$GTM/dl/keys/test.pem"
gates_run > "$GT/run7.out" 2>&1
GT_RC=$?
ok 'gates：镜像目录的线上公钥不是本次的 → 门 2 失败' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 2" "$2"' _ "$GT_RC" "$GT/w/gates/report.txt"
cp "$GT/keys/public.pem" "$GTM/dl/keys/test.pem"
# A rehearsal: no live key in the mirror (pf-channel serves none for test), the run's own key as the anchor, no VM.
mv "$GTM/dl/keys/test.pem" "$GT/test.pem.kept"
install -d -m 0700 "$GT/w/rehearsal-key" && cp "$GT/keys/private.pem" "$GT/keys/public.pem" "$GT/w/rehearsal-key/"
STUB_VM_RC=1 REHEARSAL=1 gates_run > "$GT/run8.out" 2>&1
GT_RC=$?
ok 'gates（演练）：镜像目录没有 test 公钥，锚点是本次的一次性公钥 → 门 2 PASS；不连 VM → 门 5 SKIP' bash -c '
  [[ $1 == 0 ]] && grep -q "^PASS  门 2" "$2" && grep -q "^SKIP  门 5" "$2" ||
  { echo "gates 退出码 $1；run8.out 末尾："; tail -n 40 "$3"; exit 1; }' _ "$GT_RC" "$GT/w/gates/report.txt" "$GT/run8.out"
rm -r "$GT/w/rehearsal-key"
mv "$GT/test.pem.kept" "$GTM/dl/keys/test.pem"
TCK=$(key_id "$GT/keys/public.pem" test)
tc_mac_zip() {   # tc_mac_zip OUT KEYPEM [other-id]: a Polyforge.app zip whose app.asar embeds the key and its id (+ another id)
  python3 -I - "$@" <<'PY2'
import base64, hashlib, sys, zipfile
out, pem = sys.argv[1], open(sys.argv[2]).read()
spki = base64.b64decode("".join(l for l in pem.splitlines() if not l.startswith("-----")))
kid = "test-" + hashlib.sha256(spki).hexdigest()[:16]
with zipfile.ZipFile(out, "w") as z:
    other = "; const old = 'test-0000000000000000';" if len(sys.argv) > 3 else ""
    z.writestr("Polyforge.app/Contents/Resources/app.asar", f"const key = {pem!r}; const id = {kid!r}{other}")
    z.writestr("Polyforge.app/Contents/Resources/release.json", '{"version":"0.0.1-dev.1"}')
PY2
}
tc_mac_zip "$GT/mac.zip" "$GT/keys/public.pem"
tc_mac_zip "$GT/mac-other.zip" "$GT/keys/public.pem" other-id
ok 'trust-chain.py：Mac 应用的 app.asar 只嵌本次公钥与它的 key id → 0' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.1 --mac-zip "$GT/mac.zip"
no 'trust-chain.py：app.asar 还嵌着别的 key id → 失败' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.1 --mac-zip "$GT/mac-other.zip"

# ---------------------------------------------------------------- RELFLOW C: keep-going and the pre-freeze checks
for s in host-smoke android-smoke; do ok "keep-going：$s 是可以接着跑的检查步骤" keep_going_step "$s"; done
for s in preflight verify package bundle-check mac linux-client knob-audit stage gates rehearse publish-vm handoff; do no "keep-going：$s 失败就停" keep_going_step "$s"; done
# dev-release.sh itself on a fake kit: the real dev-release.sh, common.sh, config.sh and verify-items.sh at tools/release of a git
# checkout of its own (FKR: a release ships its kit's checkout's HEAD), every step a stub whose exit code (FK/rc/<step>)
# or sleep (FK/sleep/<step>) the case sets (freeze also records HEAD as the frozen commit, verify prints VERIFY_ONLY);
# its own sessions, logs, state and lock.
FK=$T/fk
FKR=$FK/repo
FKK=$FKR/tools/release
mkdir -p "$FKK/lib/steps" "$FK/rc" "$FK/sleep" "$FKR/apps"
cp "$KIT/dev-release.sh" "$FKK/" && cp "$LIB/common.sh" "$LIB/config.sh" "$LIB/verify-items.sh" "$LIB/env-settings.sh" "$LIB/entry.sh" "$LIB/aihub-build.sh" "$LIB/release-version.mjs" "$LIB/android-source.sh" "$FKK/lib/"
mkdir -p "$FKR/packages/contract/src" && cp "$REPO/packages/contract/src/release-order.mjs" "$FKR/packages/contract/src/"
mkdir -p "$FKR/tools/release/lib" "$FKR/.polyforge" && cp "$REPO/tools/release/lib/env-fingerprint.sh" "$FKR/tools/release/lib/"
echo 'env_umask=022' > "$FKR/.polyforge/verify-scope.conf"
sed -i 's/^step_limits() {$/step_limits() {\n  [[ -z ${FK_LIMITS:-} || $1 != "${FK_LIMITS%% *}" ]] || { echo "${FK_LIMITS#* }"; return 0; }/' "$FKK/lib/common.sh"
for s in $(plan_for full) handoff; do   # one stub per script
  read -r script _ <<< "$(step_script "$s")"
  printf '#!/usr/bin/env bash\nstep=%s\necho "stub $step keep=${SMOKE_KEEP_GOING:-unset} only=${VERIFY_ONLY:-} umask=$(umask)"\n[[ $step != freeze ]] || git -C %s rev-parse HEAD > "$W/source-commit.txt"\n[[ ! -f %s/sleep/$step ]] || sleep 30\nexit "$(cat %s/rc/$step 2> /dev/null || echo 0)"\n' \
    "${script%.sh}" "$FKR" "$FK" "$FK" > "$FKK/lib/steps/$script"
done
echo one > "$FKR/apps/x"
fk_git() { git -C "$FKR" -c user.name=t -c user.email=t@example.invalid "$@"; }
fk_git init -q && fk_git add -A && fk_git commit -qm one
fk_run() {   # fk_run NAME ARGS...: the fake kit's dev-release.sh ${FK_MODE:-host} 0.3.0-dev.90; output FK/NAME.out, rc echoed
  local -a min=(--min-client 0.3.0-rc.1)
  [[ ${FK_MODE:-host} != client && " ${*:2} " != *" --resume "* ]] || min=()
  env RELEASE_SESSIONS="$FK/s-$1" RELEASE_RAW="$FK/r-$1" RELEASE_STATE_DIR="$FK/state" RELEASE_RUN_LOCK="$FK/lock" RELEASE_WATCH_TICK=0.1 \
    RELEASE_WATCH_GRACE=1 bash "$FKK/dev-release.sh" "${FK_MODE:-host}" --version 0.3.0-dev.90 --channel rc "${min[@]}" "${@:2}" > "$FK/$1.out" 2>&1
  echo $?
}
echo 1 > "$FK/rc/host-smoke"; echo 1 > "$FK/rc/android-smoke"   # the two checks of the full plan
FK_RC=$(FK_MODE=full fk_run stop)
ok 'dev-release.sh（假 kit）：没有 --keep-going 时第一个失败的检查就停' bash -c '[[ $1 == 1 ]] && grep -q "stub host-smoke" "$2"/r-stop/*/steps/*-host-smoke.log &&
  ! ls "$2"/r-stop/*/steps/*-mac.log > /dev/null 2>&1' _ "$FK_RC" "$FK"
FK_RC=$(FK_MODE=full fk_run kg --keep-going)
ok 'dev-release.sh --keep-going：失败的检查记下，到下一个不是检查的步骤前停，列出失败' bash -c '
  [[ $1 == 1 ]] && grep -q "host-smoke" "$2/kg.out" && grep -q "keep-going" "$2/kg.out" &&
  ! ls "$2"/r-kg/*/steps/*-mac.log > /dev/null 2>&1 && grep -q -- "--resume host-smoke" "$2/kg.out" &&
  [[ $(grep -cE "^host-smoke[[:space:]]" "$2"/s-kg/*/steps.tsv) == 1 ]]' _ "$FK_RC" "$FK"
ok 'dev-release.sh --keep-going：步骤拿到 SMOKE_KEEP_GOING=1（没有该参数时为 0）' bash -c '
  grep -q "keep=1" "$1"/r-kg/*/steps/*-host-smoke.log && grep -q "keep=0" "$1"/r-stop/*/steps/*-host-smoke.log' _ "$FK"
rm -f "$FK/rc/"*
touch "$FK/sleep/host-smoke"
FK_RC=$(FK_LIMITS='host-smoke 30 1' fk_run wd)
ok 'dev-release.sh（假 kit）：卡住的步骤被看门狗停下（125），打印原因与续跑命令' bash -c '
  [[ $1 == 125 ]] && grep -q "看门狗：停滞" "$2/wd.out" && grep -q -- "--resume host-smoke" "$2/wd.out" &&
  grep -q "^host-smoke	125	" "$2"/s-wd/*/steps.tsv' _ "$FK_RC" "$FK"
rm -f "$FK/sleep/"*
FK_RC=$(fk_run ok)
ok 'dev-release.sh（假 kit）：全部 0 → 0' test "$FK_RC" = 0
FK_RC=$(umask 077; fk_run um)
ok 'dev-release.sh（假 kit）：调用者 umask 077 → 每个步骤 umask 0022，W 与 L 仍是 0700' bash -c '
  [[ $1 == 0 ]] && ! grep -L "umask=0022" "$2"/r-um/*/steps/*.log | grep -q . && [[ $(grep -l "umask=0022" "$2"/r-um/*/steps/*.log | wc -l) -gt 5 ]] &&
  [[ $(stat -c %a "$2"/s-um/*/) == 700 && $(stat -c %a "$2"/r-um/*/) == 700 ]]' _ "$FK_RC" "$FK"
# RELFLOW2: --commit, --resume verify --only, a resume after HEAD moved.
FK_C1=$(git -C "$FKR" rev-parse HEAD)
eq 'dev-release.sh（假 kit）：冻结的提交 = kit 所在 checkout 的 HEAD' "$FK_C1" bash -c 'cat "$1"/s-ok/*/source-commit.txt' _ "$FK"
FK_RC=$(fk_run cm --commit "${FK_C1:0:12}")
ok 'dev-release.sh --commit（HEAD 的短 sha）→ 跑通，运行上下文记完整 sha' bash -c '[[ $1 == 0 ]] && grep -qx "WANT_COMMIT=$3" "$2"/s-cm/*/release.env' _ "$FK_RC" "$FK" "$FK_C1"
echo two > "$FKR/apps/x" && fk_git commit -qam two
FK_RC=$(fk_run cm2 --commit "$FK_C1")
ok 'dev-release.sh --commit 不是 HEAD → 拒绝，什么都不建' bash -c '[[ $1 != 0 ]] && grep -q "但 HEAD 是" "$2/cm2.out" && [[ ! -e $2/s-cm2 ]]' _ "$FK_RC" "$FK"
FK_RC=$(fk_run cm3 --commit no-such-ref)
ok 'dev-release.sh --commit 找不到 → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "没有提交 no-such-ref" "$2/cm3.out"' _ "$FK_RC" "$FK"
FK_RC=$(fk_run only1 --only test-browser)
ok 'dev-release.sh --only 不带 --resume verify → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "只与 --resume verify 一起用" "$2/only1.out"' _ "$FK_RC" "$FK"
echo 1 > "$FK/rc/verify"
FK_RC=$(fk_run vr)
ok 'dev-release.sh（假 kit）：verify 失败 → 停在 verify' bash -c '[[ $1 == 1 ]] && grep -q "^verify	1	" "$2"/s-vr/*/steps.tsv' _ "$FK_RC" "$FK"
FK_RC=$(fk_run vr --resume verify --only nope)
ok 'dev-release.sh --resume verify --only 未知子项 → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "未知的 verify 子项 nope" "$2/vr.out"' _ "$FK_RC" "$FK"
rm -f "$FK/rc/verify"
FK_RC=$(fk_run vr --resume verify --only test-browser,build-web)
ok 'dev-release.sh --resume verify --only a,b：verify 拿到 VERIFY_ONLY，之后照常跑完' bash -c '
  [[ $1 == 0 ]] && grep -q "stub verify keep=0 only=test-browser,build-web" "$2"/r-vr/*/steps/*-verify.log &&
  grep -q "stub package keep=0 only=test-browser,build-web" "$2"/r-vr/*/steps/*-package.log' _ "$FK_RC" "$FK"
echo three > "$FKR/apps/x" && fk_git commit -qam three
FK_RC=$(fk_run vr --resume package)
ok '续跑：HEAD 已离开冻结的提交且改了 tools/release/ 以外 → 拒绝，提示从 freeze 重跑' bash -c '
  [[ $1 != 0 ]] && grep -q "tools/release/ 以外" "$2/vr.out" && grep -q -- "--resume freeze" "$2/vr.out"' _ "$FK_RC" "$FK"
FK_RC=$(fk_run vr --resume freeze)
ok '续跑：从 freeze 重跑 → 冻结新的 HEAD' bash -c '[[ $1 == 0 && $(cat "$2"/s-vr/*/source-commit.txt) == "$(git -C "$2/repo" rev-parse HEAD)" ]]' _ "$FK_RC" "$FK"
echo '# kit fix' >> "$FKK/dev-release.sh" && fk_git commit -qam 'kit fix'
FK_RC=$(fk_run vr --resume package)
ok '续跑：HEAD 与冻结的提交只差 tools/release/** → 允许，说明快照仍是冻结的提交' bash -c '
  [[ $1 == 0 ]] && grep -q "差异只在 tools/release/\*\*" "$2/vr.out"' _ "$FK_RC" "$FK"
echo dirty > "$FKR/apps/untracked"
FK_RC=$(fk_run vr --resume package)
ok '续跑：发布 worktree 不干净 → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "工作树不干净" "$2/vr.out"' _ "$FK_RC" "$FK"
rm -f "$FKR/apps/untracked"
cp "$LIB/content-digest.mjs" "$LIB/client-package-check.mjs" "$FKK/lib/"
mkdir -p "$FK/from" "$FK/dmgtools"
printf '#!/bin/sh\ncp "$2" "$3"\n' > "$FK/dmgtools/dmg"
printf '#!/bin/sh\nimage=$2; for last; do :; done\ntar -xf "$image" -C "$last"\n' > "$FK/dmgtools/hfsplus"
chmod +x "$FK/dmgtools/"*
v90=0.3.0-dev.20261217.90
ht=$(mktemp -d)
printf '{"version":"%s","platform":"linux/amd64","commit":"%s","minClient":"0.3.0"}\n' "$v90" "$(printf 'a%.0s' {1..40})" > "$ht/.release.json"
for p in linux-amd64 linux-arm64 darwin-arm64; do
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$ht" -cf "$FK/from/polyforge-host-$v90-$p.tar" .release.json
done
lt=$(mktemp -d); mkdir -p "$lt/0.3.0-dev/resources"; printf 'asar\n' > "$lt/0.3.0-dev/resources/app.asar"
tar -czf "$FK/from/Polyforge-$v90-linux-amd64.tar.gz" -C "$lt" 0.3.0-dev
mt=$(mktemp -d); mkdir -p "$mt/Polyforge Dev.app/Contents/Resources"
printf '<plist/>\n' > "$mt/Polyforge Dev.app/Contents/Info.plist"; printf 'asar\n' > "$mt/Polyforge Dev.app/Contents/Resources/app.asar"
tar -cf "$FK/from/Polyforge-$v90-arm64.dmg" -C "$mt" "Polyforge Dev.app"
printf 'apk\n' > "$FK/from/polyforge-android-$v90-arm64.apk"
at=$(mktemp -d); mkdir -p "$at/android/app" "$at/android/build/tsbridge"
printf 'val minHost = "0.3.0-dev.26"\n' > "$at/android/app/build.gradle.kts"
printf 'aar\n' > "$at/android/build/tsbridge/tsbridge.aar"; printf '{}\n' > "$at/android/build/tsbridge/licenses-go.json"
tar -czf "$FK/from/polyforge-android-$v90-src.tar.gz" -C "$at" android
rm -rf "$ht" "$lt" "$mt" "$at"
for f in $(dev_input_files "$v90"); do
  (cd "$FK/from" && sha256sum "$f") > "$FK/from/$f.sha256"
  case $f in
    polyforge-host-*.tar) d=$(node "$LIB/content-digest.mjs" native-host "$FK/from/$f") ;;
    Polyforge-*.dmg) d=$(node "$LIB/content-digest.mjs" mac-app "$FK/from/$f" --dmg-tools "$FK/dmgtools") ;;
    polyforge-android-*.apk) d=$(ANDROID_BUILD_TOOLS="$DBA/bt" node "$LIB/content-digest.mjs" android "$FK/from/$f" "$FK/from/polyforge-android-$v90-src.tar.gz") ;;
    *) d=$(node "$LIB/content-digest.mjs" linux-client "$FK/from/$f") ;;
  esac
  printf '%s  %s\n' "$d" "$f" > "$FK/from/$f.content-digest"
done
echo 1 > "$FK/rc/stage"
FK_RC=$(env PF_DMG_TOOLS="$FK/dmgtools" ANDROID_BUILD_TOOLS="$DBA/bt" RELEASE_SESSIONS="$FK/s-dp" RELEASE_RAW="$FK/r-dp" RELEASE_STATE_DIR="$FK/state" RELEASE_RUN_LOCK="$FK/lock" \
  RELEASE_WATCH_TICK=0.1 RELEASE_WATCH_GRACE=1 bash "$FKK/dev-release.sh" dev-publish --from "$FK/from" > "$FK/dp.out" 2>&1; echo $?)
ok 'dev-release.sh（假 kit）：dev-publish 失败后的续跑命令用 --from 与 --resume，不带 --version' bash -c '
  [[ $1 == 1 ]] && grep -q -- "--from $2/from --resume stage" "$2/dp.out" && ! grep -q -- "--version" "$2/dp.out"' _ "$FK_RC" "$FK"
rm -f "$FK/rc/stage"
# ---------------------------------------------------------------- the rehearsal: dev-release.sh full --rehearsal, .polyforge/rehearse.sh
ok 'rehearsal_plan full：full 的计划到 rehearse 为止（不发 VM、不修剪、不 handoff），再 docker-restore、secret-scan' bash -c '
  . "$1"; r=$(rehearsal_plan full) f=$(plan_for full); [[ $r == "${f%% publish-vm *} docker-restore secret-scan" ]] &&
  [[ " $r " != *" publish-vm "* && " $r " != *" prune-vm "* && " $r " != *" handoff "* ]]' _ "$LIB/common.sh"
eq 'rehearsal_version：rc.1 之后演练 rc.2' 0.3.0-rc.2 rehearsal_version 0.3.0-rc.1
eq 'rehearsal_version：dev.31 之后演练 dev.32' 0.3.0-dev.32 rehearsal_version 0.3.0-dev.31
eq 'rehearsal_version：RC 开发号之后演练下一个开发号' 0.3.0-rc.4.dev.3 rehearsal_version 0.3.0-rc.4.dev.2
no 'rehearsal_version：正式版之后没有本线的下一个号' rehearsal_version 0.3.0
no 'rehearsal_version：没有上一次发布 → 失败' rehearsal_version ''
eq 'dist_key_id：dev 是钉住的 DEV_KEY_ID' "$DEV_KEY_ID" bash -c '. "$1"; DIST_KEY_NAME=dev; dist_key_id' _ "$LIB/common.sh"
eq 'dist_key_id：test 是一次性公钥自己的 key id' "$(key_id "$T/test-public.pem" test)" \
  bash -c '. "$1"; DIST_KEY_NAME=test DIST_PUBKEY=$2; dist_key_id' _ "$LIB/common.sh" "$T/test-public.pem"
ok 'rehearsal_context：test 频道、W 里的一次性密钥，发布状态与制品读 W 里的副本' bash -c '
  W=/w/run REHEARSAL=1; . "$1"; [[ $DIST_CHANNEL == test && $DIST_KEY_NAME == test && $DIST_KEY == /w/run/rehearsal-key/private.pem &&
    $DIST_PUBKEY == /w/run/rehearsal-key/public.pem && $STATE_DIR == /w/run/state && $ARTIFACTS == /w/run/artifacts ]]' _ "$LIB/common.sh"
RH_DRY=$(RELEASE_STATE_DIR=$T/state-empty RELEASE_SESSIONS=$T/s RELEASE_RAW=$T/r bash "$KIT/dev-release.sh" full --rehearsal --version 0.3.0-rc.2 --min-client 0.3.0-rc.2 --dry-run 2>&1)
ok 'dev-release.sh full --rehearsal（dry-run）：test 频道、前缀 pf286-rh-rc2-，签名读运行目录里的一次性密钥，从不读发布私钥' bash -c '
  [[ $1 == *"Polyforge 发布演练"* && $1 == *"Docker 前缀 pf286-rh-rc2-"* && $1 == *"-286-rh-rc2-"* && $1 == *"rehearsal-key/private.pem"* ]] &&
  [[ $1 != *"$2"* && $1 != *"该步的计划打印失败"* ]]' _ "$RH_DRY" "$T/no-signing-key.pem"
ok 'dev-release.sh full --rehearsal（dry-run）：停在 rehearse，再 docker-restore、secret-scan；不问 VM（preflight、门 5）' bash -c '
  [[ $1 == *"] rehearse —"* && $1 == *"] docker-restore —"* && $1 == *"] secret-scan —"* ]] &&
  [[ $1 != *"] publish-vm —"* && $1 != *"] prune-vm —"* && $1 != *"] handoff —"* && $1 != *pub_ssh* && $1 != *vm-check.sh* ]] &&
  [[ $1 == *"演练：不连 VM、不查线上证书"* && $1 == *"门 5 VM 暴露面：演练不连 VM"* ]]' _ "$RH_DRY"
ok 'dev-release.sh full --rehearsal（dry-run）：原生信封签 test 频道，Mac 应用照旧核对 dev 公钥' bash -c '
  [[ $1 == *"native-envelope.mjs sign"*"--channel test "* ]] &&
  [[ $1 == *"trust-chain.py --pubkey $2 --key-id $3 --channel rc"*"--mac-zip"* ]]' _ "$RH_DRY" "$PUBKEY" "$DEV_KEY_ID"
ok 'dev-release.sh full --channel rc（dry-run）：发布不带演练的东西（门 5 照跑、签名读发布私钥）' bash -c '
  out=$(RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" full --version 0.3.0-rc.2 --channel rc --min-client 0.3.0-rc.2 --dry-run 2>&1)
  [[ $out != *rehearsal-key* && $out == *"vm-check.sh"* && $out == *"< $3 "* && $out == *"] publish-vm —"* ]]' \
  _ "$KIT" "$T" "$T/no-signing-key.pem"
for bad in 'host --rehearsal --version 0.3.0-rc.2 --min-client 0.3.0-rc.2' 'full --rehearsal --version 0.3.0-rc.2 --min-client 0.3.0-rc.2 --channel rc' \
  'full --rehearsal --version 0.3.0-rc.2 --resume verify' 'full --rehearsal --version 0.3.0-rc.2 --min-client 0.3.0-rc.2 --until publish-vm' \
  'full --rehearsal --version 0.3.0-rc.2'; do
  # shellcheck disable=SC2086  # the arguments are words
  no "dev-release.sh $bad → 拒绝" env RELEASE_STATE_DIR="$T/state-empty" RELEASE_SESSIONS="$T/s" RELEASE_RAW="$T/r" bash "$KIT/dev-release.sh" $bad --dry-run
done
# The real dev-release.sh and common.sh on a fake kit whose every step of the full plan is a stub (as FK above): what a
# rehearsal run makes, hands its steps and leaves behind.
RK=$T/rk
RKR=$RK/repo
RKK=$RKR/tools/release
mkdir -p "$RKK/lib/steps" "$RK/rc" "$RK/state" "$RK/artifacts/base" "$RKR/apps" "$RKR/.polyforge"
cp "$KIT/dev-release.sh" "$RKK/" && cp "$LIB/common.sh" "$LIB/config.sh" "$LIB/verify-items.sh" "$LIB/entry.sh" "$LIB/aihub-build.sh" "$LIB/release-version.mjs" "$LIB/android-source.sh" "$RKK/lib/"
mkdir -p "$RKR/packages/contract/src" && cp "$REPO/packages/contract/src/release-order.mjs" "$RKR/packages/contract/src/"
cp "$KIT/../../.polyforge/rehearse.sh" "$RKR/.polyforge/"
printf 'LAST_VERSION=0.3.0-dev.89\n' > "$RK/state/last-release.env"
echo base > "$RK/artifacts/base/b"
for s in $(plan_for full) handoff; do
  read -r script _ <<< "$(step_script "$s")"
  cat > "$RKK/lib/steps/$script" <<STUB
#!/usr/bin/env bash
step=${script%.sh}
. "\$(dirname -- "\$0")/../common.sh"
echo "stub \$step rehearsal=\$REHEARSAL ch=\$DIST_CHANNEL key=\$DIST_KEY mode=\$(stat -c %a "\$DIST_KEY" 2> /dev/null) state=\$STATE_DIR art=\$ARTIFACTS"
[[ \$step != baseline ]] || : > "\$W/baseline-containers.txt"
[[ \$step != freeze ]] || git -C "\$REPO" rev-parse HEAD > "\$W/source-commit.txt"
if [[ \$step == verify ]]; then
  mkdir -p "\$L/verify"
  printf 'test-unit\t%s\ta\tb\t%s\trun\n' "\$(cat "$RK/rc/verify-unit" 2> /dev/null || echo 0)" "\$L/verify/test-unit.log" > "\$L/verify/exit-codes.tsv"
fi
exit "\$(cat "$RK/rc/\$step" 2> /dev/null || echo 0)"
STUB
done
rk_git() { git -C "$RKR" -c user.name=t -c user.email=t@example.invalid "$@"; }
echo one > "$RKR/apps/x"
rk_git init -q && rk_git add -A && rk_git commit -qm one
rk_env=(env RELEASE_STATE_DIR="$RK/state" RELEASE_ARTIFACTS="$RK/artifacts" RELEASE_RUN_LOCK="$RK/lock" RELEASE_WATCH_TICK=0.1
  RELEASE_WATCH_GRACE=1)
rk_run() {   # rk_run NAME ARGS...: the fake kit's dev-release.sh full --rehearsal 0.3.0-dev.90; output RK/NAME.out, rc echoed
  "${rk_env[@]}" RELEASE_SESSIONS="$RK/s-$1" RELEASE_RAW="$RK/r-$1" bash "$RKK/dev-release.sh" full --rehearsal --version 0.3.0-dev.90 --min-client 0.3.0-dev.90 \
    "${@:2}" > "$RK/$1.out" 2>&1
  echo $?
}
RK_RC=$(rk_run ok)
ok 'dev-release.sh --rehearsal（假 kit）：全部 0 → 0，steps.tsv 正是演练计划，没有 handoff' bash -c '
  [[ $1 == 0 ]] && [[ $(awk -F "\t" "!/^#/ { print \$1 }" "$2"/s-ok/*/steps.tsv | paste -sd " ") == "$3" ]] && ! ls "$2"/r-ok/*/steps/*handoff* > /dev/null 2>&1 &&
  grep -q "演练完成" "$2/ok.out"' _ "$RK_RC" "$RK" "$(rehearsal_plan full)"
ok 'dev-release.sh --rehearsal（假 kit）：运行目录 <UTC>-286-rh-dev90-<hex>，发布的 --resume 找不到它' bash -c '
  . "$1"; d=$(find_run "$2/s-ok" rh-dev90) && [[ $d == *-286-rh-dev90-???? ]] && [[ -z $(find_run "$2/s-ok" dev90) ]]' _ "$LIB/common.sh" "$RK"
ok 'dev-release.sh --rehearsal（假 kit）：步骤拿到 REHEARSAL=1、test 频道、W 里 0600 的一次性私钥、发布状态与制品的副本' bash -c '
  w=$(ls -d "$1"/s-ok/*/); w=${w%/}; grep -q "stub package rehearsal=1 ch=test key=$w/rehearsal-key/private.pem mode=600 state=$w/state art=$w/artifacts" "$1"/r-ok/*/steps/*-package.log' _ "$RK"
ok 'dev-release.sh --rehearsal（假 kit）：结束后一次性私钥已删；发布状态与制品是硬链接副本（原件不动）' bash -c '
  w=$(ls -d "$1"/s-ok/*/); [[ ! -e $w/rehearsal-key ]] && [[ $(stat -c %i "$w/artifacts/base/b") == $(stat -c %i "$1/artifacts/base/b") ]] &&
  cmp -s "$w/state/last-release.env" "$1/state/last-release.env" && [[ $(stat -c %a "$w/state") == 700 ]]' _ "$RK"
echo 1 > "$RK/rc/host-smoke"
RK_RC=$(rk_run red --keep-going)
ok 'dev-release.sh --rehearsal（假 kit）：检查失败 → 停下，不提示续跑；收尾照样跑 docker-restore、删私钥' bash -c '
  w=$(ls -d "$2"/s-red/*/); [[ $1 == 1 ]] && grep -q "演练不续跑" "$2/red.out" && ! grep -q -- "--resume" "$2/red.out" &&
  grep -q "stub docker-restore rehearsal=1" "$2"/r-red/*/steps/rehearsal-restore.log && [[ ! -e $w/rehearsal-key ]] &&
  ! grep -q "^handoff" "$w/steps.tsv"' _ "$RK_RC" "$RK"
rm -f "$RK/rc/"*
RK_RC=$(rk_run until --until verify)
ok 'dev-release.sh --rehearsal --until verify（假 kit）：停在 verify，收尾跑 docker-restore' bash -c '
  [[ $1 == 0 ]] && ! grep -q "^pf	" "$2"/s-until/*/steps.tsv && grep -q "stub docker-restore" "$2"/r-until/*/steps/rehearsal-restore.log' _ "$RK_RC" "$RK"
exec 8> "$RK/lock"
flock 8
RK_RC=$(RELEASE_RUN_LOCK_WAIT=1 rk_run lock)
ok 'dev-release.sh：RELEASE_RUN_LOCK_WAIT 秒内等不到发布锁 → 拒绝，什么都不建' bash -c '[[ $1 != 0 ]] && grep -q "秒内没有结束" "$2/lock.out" && [[ ! -e $2/s-lock ]]' _ "$RK_RC" "$RK"
exec 8>&-
RK_RC=$(RELEASE_RUN_LOCK_WAIT=x rk_run lockx)
ok 'dev-release.sh：RELEASE_RUN_LOCK_WAIT 不是秒数 → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "要是秒数" "$2/lockx.out"' _ "$RK_RC" "$RK"
# .polyforge/rehearse.sh on the fake repo: its worktree, the fragments a release assembles, the result and exit code.
mkdir -p "$RK/bin" "$RK/work"
printf '#!/bin/sh\n[ "$*" = "run ./tools/fragments assemble" ] || exit 2\ncat docs/upgrade.d/*.md >> docs/upgrade.md && rm -r docs/upgrade.d\n' > "$RK/bin/go"
chmod +x "$RK/bin/go"
rk_reh() {   # rk_reh NAME ARGS...: the fake repo's .polyforge/rehearse.sh; result RK/NAME.json, stdout+stderr RK/NAME.log, rc echoed
  "${rk_env[@]}" PATH="$RK/bin:$PATH" PF_REHEARSAL_WORK="$RK/work" RELEASE_SESSIONS="$RK/rs" RELEASE_RAW="$RK/rr" \
    bash "$RKR/.polyforge/rehearse.sh" --out "$RK/$1.json" "${@:2}" > "$RK/$1.log" 2>&1
  echo $?
}
RK_C1=$(git -C "$RKR" rev-parse HEAD)
RK_RC=$(rk_reh green)
ok 'rehearse.sh：全部通过 → 0，结果 green、记下提交与版本、每项 pass，临时 worktree 已删' bash -c '
  [[ $1 == 0 ]] && jq -e --arg c "$3" ".status == \"green\" and .commit == \$c and .assembled_commit == \$c and .version == \"0.3.0-dev.90\"
    and ([.checks[] | select(.status != \"pass\")] | length == 0) and ([.checks[].name] | index(\"rehearse\") != null)
    and ([.checks[].name] | index(\"verify:test-unit\") != null)" "$2/green.json" > /dev/null &&
  [[ $(git -C "$2/repo" worktree list | wc -l) == 1 && -z $(ls -A "$2/work") ]]' _ "$RK_RC" "$RK" "$RK_C1"
ok 'rehearse.sh：运行目录只留步骤表、运行上下文、冻结的提交（构建产物删掉），日志留着' bash -c '
  w=$(jq -r .run_dir "$1/green.json"); [[ $(ls "$w" | paste -sd " ") == "release.env source-commit.txt steps.tsv" ]] &&
  [[ -f $(jq -r .log_dir "$1/green.json")/rehearse-kit.out ]]' _ "$RK"
mkdir -p "$RKR/docs/upgrade.d" && echo head > "$RKR/docs/upgrade.md" && echo frag > "$RKR/docs/upgrade.d/1.md"
printf 'doc=docs/upgrade.md docs/upgrade.d\n' > "$RKR/.polyforge/fragments.conf"
rk_git add -A && rk_git commit -qm fragments
RK_C2=$(git -C "$RKR" rev-parse HEAD)
RK_RC=$(rk_reh frag)
ok 'rehearse.sh：有等待拼接的片段 → 在 worktree 里拼接并提交（不推送），冻结的是拼接后的提交' bash -c '
  [[ $1 == 0 ]] && a=$(jq -r .assembled_commit "$2/frag.json") && [[ $(jq -r .commit "$2/frag.json") == "$3" && $a != "$3" ]] &&
  [[ $(cat "$(jq -r .run_dir "$2/frag.json")/source-commit.txt") == "$a" ]] && [[ $(git -C "$2/repo" rev-parse HEAD) == "$3" ]]' _ "$RK_RC" "$RK" "$RK_C2"
echo 1 > "$RK/rc/host-smoke"
RK_RC=$(rk_reh red)
ok 'rehearse.sh：一项检查失败 → 1，结果 red，列出失败的检查' bash -c '
  [[ $1 == 1 ]] && jq -e ".status == \"red\" and ([.checks[] | select(.status == \"fail\") | .name] == [\"host-smoke\"])" "$2/red.json" > /dev/null' _ "$RK_RC" "$RK"
echo 1 > "$RK/rc/verify"; echo 1 > "$RK/rc/verify-unit"
RK_RC=$(rk_reh vred)
ok 'rehearse.sh：verify 的子项失败 → red，结果里有 verify:<子项>' bash -c '
  [[ $1 == 1 ]] && jq -e "[.checks[] | select(.status == \"fail\") | .name] == [\"verify\", \"verify:test-unit\"]" "$2/vred.json" > /dev/null' _ "$RK_RC" "$RK"
rm -f "$RK/rc/verify" "$RK/rc/verify-unit"
RK_RC=$(rk_reh rerun --rerun verify)
ok 'rehearse.sh --rerun verify：跑到 verify 为止，只报 verify（后面失败的 host-smoke 没跑到）→ green' bash -c '
  [[ $1 == 0 ]] && jq -e "[.checks[].name] == [\"verify\"] and .status == \"green\"" "$2/rerun.json" > /dev/null' _ "$RK_RC" "$RK"
RK_RC=$(rk_reh rerunbad --rerun publish-vm)
ok 'rehearse.sh --rerun 演练计划以外的检查 → 2' test "$RK_RC" = 2
rm -f "$RK/rc/"*
echo 1 > "$RK/rc/preflight"
RK_RC=$(rk_reh env)
ok 'rehearse.sh：preflight 失败（环境）→ 2，结果 error' bash -c '[[ $1 == 2 ]] && jq -e ".status == \"error\"" "$2/env.json" > /dev/null' _ "$RK_RC" "$RK"
rm -f "$RK/rc/"*
RK_RC=$(rk_reh nocommit --commit no-such-ref)
ok 'rehearse.sh：提交不存在 → 2，结果 error 并写明原因' bash -c '[[ $1 == 2 ]] && jq -e ".status == \"error\" and (.reason | test(\"no-such-ref\"))" "$2/nocommit.json" > /dev/null' _ "$RK_RC" "$RK"
# unmatched_release_paths ROOT: the release_paths globs of ROOT's rehearsal.json no tracked file matches. A glob inside a
# fragment directory .polyforge/fragments.conf declares (doc=<file> <dir>) is exempt: a release assembles the fragments
# into their file and empties the directory, and the glob must hold on both sides of that.
unmatched_release_paths() {
  local root=$1 g dirs=() line rest
  while IFS= read -r line; do
    [[ $line == doc=* ]] || continue
    read -r _ rest <<< "${line#doc=}"
    [[ -n $rest ]] && dirs+=("${rest%/}/")
  done < <(cat "$root/.polyforge/fragments.conf" 2> /dev/null)
  while IFS= read -r g; do
    [[ -n $(git -C "$root" ls-files -- ":(glob)$g") ]] && continue
    local exempt=0 d
    for d in "${dirs[@]}"; do [[ $g == "$d"* ]] && exempt=1; done
    (( exempt )) || echo "$g"
  done < <(jq -r ".release_paths[]" "$root/.polyforge/rehearsal.json")
}
RP=$T/release-paths
mkdir -p "$RP/.polyforge" "$RP/tools" && git -C "$RP" init -q && echo x > "$RP/tools/a.sh"
printf 'doc=docs/upgrade.md docs/upgrade.d\n' > "$RP/.polyforge/fragments.conf"
printf '{"release_paths": ["tools/**", "docs/upgrade.d/**", "gone/**"]}\n' > "$RP/.polyforge/rehearsal.json"
git -C "$RP" add -A
eq 'release_paths：片段目录拼接后为空也不算没匹配（fragments.conf 声明的目录），别的空 glob 照报' 'gone/**' unmatched_release_paths "$RP"
rehearsal_json_ok() {   # rehearsal_json_ok ROOT: ROOT's rehearsal.json names the procedure, the kit and real paths
  local f=$1/.polyforge/rehearsal.json left
  jq -e '.contract == 1 and .run.command == ["bash", ".polyforge/rehearse.sh"] and .rerun.command[1] == ".polyforge/rehearse.sh"
    and (.release_paths | index("tools/release/**") != null and index(".polyforge/rehearse.sh") != null)
    and (.daily_after | test("^[0-2][0-9]:[0-5][0-9]$"))' "$f" > /dev/null || return 1
  left=$(unmatched_release_paths "$1")
  [[ -z $left ]] || { echo "没有文件匹配：$left"; return 1; }
}
ok '.polyforge/rehearsal.json：契约 1，命令是 rehearse.sh，每条 release_paths 都匹配到仓库里的文件（片段目录除外），发布工具与 rehearse.sh 在内' rehearsal_json_ok "$KIT/../.."
# The smokes' own keep-going: lib/smoke/keepgoing.mjs (ui-check)
ok 'keepgoing.mjs：SMOKE_KEEP_GOING=1 时失败的段记下，后面的段照跑，最后一次报全部' node --input-type=module -e '
  const { checklist } = await import(process.argv[1]);
  const ran = [];
  const c = checklist({ keepGoing: true, log: () => {} });
  await c.section("a", async () => ran.push("a"));
  await c.section("b", async () => { ran.push("b"); throw new Error("stale literal"); });
  await c.section("c", async () => ran.push("c"));
  if (ran.join() !== "a,b,c") process.exit(1);
  try { c.finish(); process.exit(1); } catch (e) { if (!/1 段检查失败：b/.test(e.message)) process.exit(1); }' "$LIB/smoke/keepgoing.mjs"
ok 'keepgoing.mjs：默认（不 keep-going）第一处失败就抛，后面的段不跑；必需段总是抛' node --input-type=module -e '
  const { checklist } = await import(process.argv[1]);
  const ran = [];
  const c = checklist({ keepGoing: false, log: () => {} });
  try { await c.section("b", async () => { throw new Error("x"); }); process.exit(1); } catch {}
  const k = checklist({ keepGoing: true, log: () => {} });
  try { await k.section("login", async () => { throw new Error("y"); }, { required: true }); process.exit(1); } catch {}
  k.finish();' "$LIB/smoke/keepgoing.mjs"
ok 'ui-check.mjs：语法正确，每段检查都经 section()，登录是必需段，最后 finish()' bash -c '
  node --check "$1" && grep -q "checklist" "$1" && [[ $(grep -c "await section(" "$1") -ge 9 ]] && grep -q "required: true" "$1" && grep -q "finish()" "$1"' _ "$LIB/smoke/ui-check.mjs"
# verify-mac.py --static: the client build's checks alone (INTEG, before the freeze), every failure at once
VMS=$T/vms
mkdir -p "$VMS/out/main" "$VMS/out/preload" "$VMS/out/renderer"
python3 -I - "$LIB/smoke/verify-mac.py" "$VMS" <<'PY'
import ast, sys
# a client build with every marker client_build_checks looks for: the strings it tests `in main`, directly or in a loop
src, d = open(sys.argv[1], encoding="utf8").read(), sys.argv[2]
fn = next(n for n in ast.walk(ast.parse(src)) if isinstance(n, ast.FunctionDef) and n.name == "client_build_checks")
needles = set()
for node in ast.walk(fn):
    if isinstance(node, ast.Compare) and isinstance(node.ops[0], ast.In) and isinstance(node.comparators[0], ast.Name) and node.comparators[0].id == "main":
        if isinstance(node.left, ast.Constant):
            needles.add(node.left.value)
    if isinstance(node, ast.For) and isinstance(node.target, ast.Name) and node.target.id == "needle" and isinstance(node.iter, ast.Tuple):
        needles.update(e.value for e in node.iter.elts if isinstance(e, ast.Constant))
needles.update(["TRAFFIC_LIGHT_ROW_HEIGHT = 48;", "const BUTTON = { width: 16, height: 16, gap: 8 };",
                "TRAFFIC_LIGHT_POSITION = { x: 12, y: (TRAFFIC_LIGHT_ROW_HEIGHT - BUTTON.height) / 2 }"])
open(f"{d}/out/main/index.js", "w").write("\n".join(sorted(needles)))
open(f"{d}/out/main/ssh-session-X.js", "w").write('require("cpu-features") sshcrypto.node ssh-ed25519')
open(f"{d}/package.json", "w").write('{"name": "polyforge-client", "version": "0.3.0"}')
PY
ok 'verify-mac.py --static：客户端构建带齐全部标记 → 0' python3 -I "$LIB/smoke/verify-mac.py" --static "$VMS/out" "$VMS/package.json"
# The local dev client: Polyforge Dev.app and dev.polyforge.client.dev, and its packaged package.json names it.
eq 'verify-mac.py --identity：开发版 app 名与 bundle id' 'Polyforge Dev dev.polyforge.client.dev' \
  python3 -I "$LIB/smoke/verify-mac.py" --identity 0.3.0-dev.20261217.1
eq 'verify-mac.py --identity：频道包 app 名与 bundle id' 'Polyforge dev.polyforge.client' \
  python3 -I "$LIB/smoke/verify-mac.py" --identity 0.3.0-rc.26
VMD=$T/vmd
cp -a "$VMS" "$VMD"
printf '{"name": "polyforge-client", "productName": "Polyforge Dev", "version": "0.3.0"}\n' > "$VMD/package.json"
ok 'verify-mac.py --static --dev：开发版 package.json（productName Polyforge Dev）→ 0' \
  python3 -I "$LIB/smoke/verify-mac.py" --static --dev "$VMD/out" "$VMD/package.json"
no 'verify-mac.py --static：频道包不认顶层 productName → 失败' \
  python3 -I "$LIB/smoke/verify-mac.py" --static "$VMD/out" "$VMD/package.json"
sed -i 's/检查更新…//; $ a autoUpdater' "$VMS/out/main/index.js"
VMS_OUT=$(python3 -I "$LIB/smoke/verify-mac.py" --static "$VMS/out" "$VMS/package.json" 2>&1)
VMS_RC=$?
ok 'verify-mac.py --static：缺一个标记、多一个已删的标记 → 失败，两处一次列出' bash -c '[[ $1 != 0 && $2 == *"检查更新…"* && $2 == *autoUpdater* ]]' _ "$VMS_RC" "$VMS_OUT"
# PREVIEW: a host's /preview/<port>/ in a BrowserWindow of its own (main/index.ts openPreview, the build's text
# here): the host page's session, no preload, every navigation, redirect and new window kept to that origin's /preview/;
# PORTS: where else it may go is previewExit's — the host's own page to its window (showHost), a new
# window for another site to the system browser at most once a second. verify-mac lets that one window be a
# BrowserWindow, locked so, and no other; and a subframe of a host page goes only to the 网页 tab's pages on the host's
# preview origin (another origin than the page, whose window holds the app's bridges).
VMP=$T/vmp
cp -a "$VMS" "$VMP"
# VMS's build with the marker the case above took out back in and the one it added gone: it passes as it is.
sed -i '/^autoUpdater$/d' "$VMP/out/main/index.js"
printf '检查更新…\n' >> "$VMP/out/main/index.js"
cat >> "$VMP/out/main/index.js" <<'JS'
const previewPath = (url) => /^\/preview\/[1-9][0-9]{0,4}\//.test(url.pathname) && Number(url.pathname.split("/")[2]) <= 65535 && !/%(?:2f|5c)/i.test(url.pathname);
const filesPath = (url) => /^\/files\/[^/]+\//.test(url.pathname) && !/%(?:2f|5c)/i.test(url.pathname);
function isPreviewPage(origin, address) {
  const url = URL.parse(address);
  return !!url && onHostName(origin, url) && (previewPath(url) || filesPath(url));
}
const isolatedPreferences = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webviewTag: false,
  webSecurity: true,
  navigateOnDragDrop: false
};
function isExternalWebPage(origin, address) {
  const url = URL.parse(address);
  if (!url || url.username || url.password || url.protocol !== "https:" && url.protocol !== "http:") return false;
  return url.origin !== origin;
}
function previewExit(origin, address, how) {
  if (isPreviewPage(origin, address)) return "preview";
  if (allowsAppNavigation(origin, address)) return "host";
  return how === "window" && isExternalWebPage(origin, address) ? "browser" : "refuse";
}
function openPreview(origin, profile, url, showHost) {
  const window = new electron.BrowserWindow({
    width: 1200,
    height: 800,
    title: "端口",
    autoHideMenuBar: true,
    webPreferences: { ...isolatedPreferences, session: profile }
  });
  const contents = window.webContents;
  let handedOut = 0;
  const leave = (next, how) => {
    const where = previewExit(origin, next, how);
    if (where === "host") showHost();
    if (where === "browser" && Date.now() - handedOut >= 1e3) {
      handedOut = Date.now();
      void electron.shell.openExternal(next);
    }
    return where;
  };
  contents.setWindowOpenHandler(({ url: next }) => {
    if (leave(next, "window") === "preview") openPreview(origin, profile, next, showHost);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event) => {
    if (leave(event.url, "navigate") !== "preview") event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame && !isPreviewPage(origin, event.url)) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  void window.loadURL(url);
}
    if (isPreviewPage(origin, url)) openPreview(origin, contents.session, url, showHost);
JS
ok 'verify-mac.py --static：预览窗口（openPreview：主机页的会话、无 preload、只留在同源 /preview/）是唯一另一个 BrowserWindow → 0' \
  python3 -I "$LIB/smoke/verify-mac.py" --static "$VMP/out" "$VMS/package.json"
vmp_variant() {   # vmp_variant NAME SED: a copy of VMP's build with one edit; verify-mac --static's exit code and output
  rm -rf "$T/vmp-$1" && cp -a "$VMP" "$T/vmp-$1" && sed -i "$2" "$T/vmp-$1/out/main/index.js"
  python3 -I "$LIB/smoke/verify-mac.py" --static "$T/vmp-$1/out" "$VMS/package.json"
}
no 'verify-mac.py --static：预览窗口带 preload → 失败' vmp_variant preload 's|webPreferences: { ...isolatedPreferences, session: profile }|webPreferences: { ...isolatedPreferences, session: profile, preload: "/x.js" }|'
no 'verify-mac.py --static：预览窗口的导航不再限于同源 /preview/ → 失败' vmp_variant navigate 's|    if (leave(event.url, "navigate") !== "preview") event.preventDefault();|    leave(event.url, "navigate");|'
no 'verify-mac.py --static：页面自己跳到别的网站也交给系统浏览器 → 失败' vmp_variant navigate-out 's|  return how === "window" \&\& isExternalWebPage(origin, address)|  return isExternalWebPage(origin, address)|'
no 'verify-mac.py --static：交给系统浏览器不再限速 → 失败' vmp_variant unthrottled 's| \&\& Date.now() - handedOut >= 1e3||'
no 'verify-mac.py --static：isExternalWebPage 放行带账号密码的地址 → 失败' vmp_variant credentials 's/url.username || url.password || url.protocol/url.protocol/'
no 'verify-mac.py --static：主机页的子框架任意导航（开发页挨着应用桥）→ 失败' vmp_variant subframe 's#: isWebTabFrame(origin, event.url))) event.preventDefault();#: true)) event.preventDefault();#'
no 'verify-mac.py --static：主机页的子框架可以重定向到任意地址 → 失败' vmp_variant subframe-redirect 's#    if (event.isMainFrame ? allowsAppNavigation(origin, event.url) : isWebTabFrame(origin, event.url)) return;#    if (!event.isMainFrame || allowsAppNavigation(origin, event.url)) return;#'
no 'verify-mac.py --static：网页标签的框架可以是主机页自己的源（同源 iframe 碰得到应用桥）→ 失败' vmp_variant same-origin-frame 's#return !!url \&\& url.origin !== origin \&\& onHostName#return !!url \&\& onHostName#'
no 'verify-mac.py --static：onHostName 不再比主机名 → 失败' vmp_variant hostname 's#url.hostname === home.hostname \&\& ##'
no 'verify-mac.py --static：预览窗口放行任意新窗口 → 失败' vmp_variant open 's|    return { action: "deny" };|    return { action: "allow" };|'
no 'verify-mac.py --static：isPreviewPage 不再限于主机名 → 失败' vmp_variant origin 's/return !!url \&\& onHostName(origin, url) \&\& (previewPath(url) || filesPath(url));/return !!url \&\& (previewPath(url) || filesPath(url));/'
no 'verify-mac.py --static：/files/ 页面不再限于 /files/<工作空间>/ → 失败' vmp_variant files 's|^const filesPath = (url) => /^\\/files\\/\[^/\]+\\//.test(url.pathname)|const filesPath = (url) => /^\\//.test(url.pathname)|'
no 'verify-mac.py --static：主机页不经 isPreviewPage 就开预览 → 失败' vmp_variant caller 's|    if (isPreviewPage(origin, url)) openPreview(origin, contents.session, url, showHost);|    openPreview(origin, contents.session, url, showHost);|'
no 'verify-mac.py --static：openPreview 之外还有 BrowserWindow → 失败' vmp_variant other '$ a const extra = new electron.BrowserWindow({});'
no 'verify-mac.py --static：隔离选项不再 sandbox → 失败' vmp_variant sandbox 's|  sandbox: true,|  sandbox: false,|'
# precheck.sh: R's release checks against V before the freeze (INTEG); here on a fake V
PV=$T/pv
mkdir -p "$T/packages/ui/src" "$PV/desktop/src/renderer" "$PV/desktop/out" "$PV/pf" "$PV/station" "$PV/hostop" "$PV/site" "$PV/android" "$PV/ios"
cp -a "$VMS/out/." "$PV/desktop/out/" && cp "$VMS/package.json" "$PV/desktop/package.json"
sed -i '/^autoUpdater$/d; $ a 检查更新…' "$PV/desktop/out/main/index.js"
# A probe beside ui-check.mjs: a literal held in a constant and used as hasText (ui-literals.py's ASSIGNED case).
printf 'const wanted = `旧版镜像（${seed}）`;\nawait row.locator("code").filter({ hasText: wanted }).waitFor();\n' > "$T/ui-probe.mjs"
python3 -I "$LIB/smoke/ui-literals.py" --list "$LIB/smoke/ui-check.mjs" "$T/ui-probe.mjs" > "$T/pv-literals.txt"
awk '{ print "export const t = \"" $0 "\";" }' "$T/pv-literals.txt" > "$PV/desktop/src/renderer/all.ts"
ok 'ui-literals.py：ui-check 与探针的界面字面量都在客户端源码里 → 0' python3 -I "$LIB/smoke/ui-literals.py" --root "$PV/desktop/src" "$LIB/smoke/ui-check.mjs" "$T/ui-probe.mjs"
sed -i '/Bundle 版本/d; /旧版镜像/d' "$PV/desktop/src/renderer/all.ts"
UL_OUT=$(python3 -I "$LIB/smoke/ui-literals.py" --root "$PV/desktop/src" "$LIB/smoke/ui-check.mjs" "$T/ui-probe.mjs" 2>&1)
UL_RC=$?
ok 'ui-literals.py：改名后的按钮与常量（dev.27 的「主机版本」→「Bundle 版本」那类）一次全列出来 → 1' bash -c '[[ $1 == 1 && $2 == *"Bundle 版本"* && $2 == *"旧版镜像（"* ]]' _ "$UL_RC" "$UL_OUT"
printf 'await page.getByText(`Bundle 版本 0.3.0-rc.1`).waitFor();\n' > "$T/ui-rc.mjs"
eq 'ui-literals.py：rc 版本号与 dev 版本号一样是数据，不是界面文字' 'Bundle 版本' python3 -I "$LIB/smoke/ui-literals.py" --list "$T/ui-rc.mjs"
ok 'ui-literals.py：真 V 的客户端源码里能找到全部字面量（冻结前的状态）' python3 -I "$LIB/smoke/ui-literals.py" --root "$APPS/desktop/src" --root "$(dirname -- "$APPS")/packages/ui/src" "$LIB/smoke/ui-check.mjs"
PC_OUT=$(env PF_RELEASE_CONFIG="$T/release.env" bash "$KIT/precheck.sh" --product-root "$PV" --work "$T/pc" 2>&1)
PC_RC=$?
ok 'precheck.sh：冻结前对 V 跑 R 的检查（verify-mac 静态、界面字面量、开关清单、冒烟脚本语法），失败一次全列出，退出码 1' bash -c '
  [[ $1 == 1 ]] && [[ $2 == *"verify-mac 静态"* && $2 == *"界面字面量"* && $2 == *"开关清单"* && $2 == *"冒烟脚本"* ]] &&
  [[ $2 == *"FAIL"*"界面字面量"* ]]' _ "$PC_RC" "$PC_OUT"
ok 'precheck.sh：报告写进 --work 目录' test -s "$T/pc/report.txt"
ok 'precheck.sh --help：用法' bash -c 'PF_RELEASE_CONFIG=$1 bash "$2" --help 2>&1 | grep -q -- "--ui-host"' _ "$T/release.env" "$KIT/precheck.sh"

# ---------------------------------------------------------------- RELFLOW D: per-step timeout and stall detection
# run_watched (lib/common.sh) runs each step in a session of its own: a step that works too long (124) or shows no
# progress (125: no log growth, no progress-file change, no read/write by its processes) is stopped as a whole and says
# why; waiting for a lock is neither. Tiny limits and a 0.1 s tick here.
WD=$T/wd
mkdir -p "$WD"
wd() {   # wd NAME TIMEOUT STALL CMD...: run_watched into WD/NAME.log; prints "rc <seconds>"
  local name=$1 t0 rc
  shift
  t0=$SECONDS
  RELEASE_WATCH_TICK=0.1 RELEASE_WATCH_GRACE=1 run_watched "$WD/$name.log" "$@"
  rc=$?
  echo "$rc $((SECONDS - t0))"
}
eq '看门狗：正常结束 → 命令自己的退出码，输出进日志' '3 out' bash -c '. "$1"; RELEASE_WATCH_TICK=0.1 run_watched "$2/ok.log" 10 5 bash -c "echo out; exit 3"; echo "$? $(cat "$2/ok.log")"' _ "$LIB/common.sh" "$WD"
read -r WD_RC WD_S <<< "$(wd timeout 1 30 sleep 30)"
ok '看门狗：超时 → 124，不等命令自己结束' test "$WD_RC" = 124 -a "$WD_S" -le 5
ok '看门狗：超时的原因写进 .watchdog 与日志（含当时的进程）' bash -c 'grep -q "超时" "$1.watchdog" && grep -q "看门狗" "$1" && grep -q "sleep 30" "$1"' _ "$WD/timeout.log"
read -r WD_RC WD_S <<< "$(wd stall 30 1 sleep 30)"
ok '看门狗：没有任何进展 → 125（停滞）' test "$WD_RC" = 125 -a "$WD_S" -le 5
ok '看门狗：停滞的原因写进 .watchdog' grep -q '停滞' "$WD/stall.log.watchdog"
read -r WD_RC _ <<< "$(wd cpu 30 1 python3 -I -c 'while True: pass')"
ok '看门狗：只耗 CPU、不读不写也不输出（正则回溯那种卡住）→ 125' test "$WD_RC" = 125
read -r WD_RC _ <<< "$(wd logging 30 1 bash -c 'for i in 1 2 3 4 5 6 7 8; do echo "line $i"; sleep 0.3; done')"
ok '看门狗：日志在长 → 不算停滞（总时长超过停滞阈值仍然 0）' test "$WD_RC" = 0
head -c 1048576 /dev/urandom > "$WD/blob"
read -r WD_RC _ <<< "$(wd reading 30 1 python3 -I -c '
import sys, time
t = time.time()
while time.time() - t < 2.5:
    open(sys.argv[1], "rb").read(); time.sleep(0.2)' "$WD/blob")"
ok '看门狗：不输出但在读文件（rchar）→ 不算停滞' test "$WD_RC" = 0
read -r WD_RC _ <<< "$(wd marker 30 1 python3 -I -c '
import os, time
t = time.time()
while time.time() - t < 2.5:
    os.utime(os.environ["RELEASE_PROGRESS_FILE"]) if os.path.exists(os.environ["RELEASE_PROGRESS_FILE"]) else open(os.environ["RELEASE_PROGRESS_FILE"], "w").close(); time.sleep(0.3)')"
ok '看门狗：显式进度标记（RELEASE_PROGRESS_FILE 的修改时间）→ 不算停滞' test "$WD_RC" = 0
( flock 9; sleep 3 ) 9> "$WD/lock" &
WD_HOLDER=$!
sleep 0.3
read -r WD_RC _ <<< "$(wd lockwait 2 1 flock "$WD/lock" true)"
wait "$WD_HOLDER"
ok '看门狗：等锁（flock 还没有子进程）既不算停滞也不计入超时' test "$WD_RC" = 0
ok '看门狗：等锁的时间写进日志' grep -q '等锁' "$WD/lockwait.log"
read -r WD_RC _ <<< "$(wd tree 1 30 bash -c 'sleep 301 & sleep 302 & wait')"
ok '看门狗：超时后整个会话都停了（孙进程也不留）' bash -c '[[ $1 == 124 ]] && ! pgrep -f "^sleep 30[12]$" > /dev/null' _ "$WD_RC"
ok '看门狗：每个计划的每一步都有超时与停滞阈值（超时 > 停滞 > 0）' bash -c '. "$1"
  for m in bundle app image full site; do for s in $(plan_for "$m"); do
    read -r t st <<< "$(step_limits "$s")"; [[ $t =~ ^[0-9]+$ && $st =~ ^[0-9]+$ && $t -gt $st && $st -gt 0 ]] || { echo "$m $s: $t $st"; exit 1; }
  done; done' _ "$LIB/common.sh"
ok '看门狗：阈值高于 dev.27 每步最长耗时的 2 倍（steps.tsv）' bash -c '. "$1"
  while IFS=$'"'"'\t'"'"' read -r s rc b e _; do
    [[ $s == \#* ]] && continue
    step_limits "$s" > /dev/null || continue   # a dev.27 step since deleted
    d=$(( $(date -d "$e" +%s) - $(date -d "$b" +%s) )); read -r t _ <<< "$(step_limits "$s")"
    (( t >= 2 * d )) || { echo "$s 用了 $d 秒，超时只有 $t"; exit 1; }
  done < "$2"' _ "$LIB/common.sh" "$HERE/fixtures/dev27-steps.tsv"
ok 'dev-release.sh 经看门狗跑每一步，失败时打印看门狗的原因' bash -c '
  grep -q "run_watched \"\$log\" \"\$limit_t\" \"\$limit_s\"" "$1" && grep -q "看门狗：" "$1"' _ "$KIT/dev-release.sh"

# ---------------------------------------------------------------- RELFLOW2: release a commit, reuse the gate, rerun failed checks
# A fake checkout FR with this kit at tools/release (as in the monorepo): the real freeze, verify, precheck and
# handoff on it (provenance-ok: handoff is the kit's own step name), no network, no Docker; npm, node, unshare and xvfb-run are stubs (VS) that log, build a page, install
# a node_modules and fail the checks VS/fail names.
FR=$T/frepo
mkdir -p "$FR/tools" "$FR/apps/desktop/src" "$FR/apps/station" "$FR/apps/site/test" "$FR/workflows/release"
mkdir -p "$FR/tools/release" && tar -C "$KIT" --exclude=./state --exclude=__pycache__ -cf - . | tar -x -C "$FR/tools/release"
printf '{"name": "polyforge", "workspaces": ["apps/desktop"]}\n' > "$FR/package.json"
printf '{"lockfileVersion": 3, "packages": {"": {}}}\n' > "$FR/package-lock.json"
echo '{}' > "$FR/tsconfig.base.json"
printf 'node_modules/\n' > "$FR/.gitignore"
printf '{"name": "polyforge-client", "version": "0.3.0"}\n' > "$FR/apps/desktop/package.json"
printf '{"name": "polyforge-station"}\n' > "$FR/apps/station/package.json"
echo 'export const x = 1;' > "$FR/apps/desktop/src/a.ts"
printf '#!/bin/sh\nexit 0\n' > "$FR/apps/site/test/segfetch.test.sh"
printf '#!/bin/sh\nexit 0\n' > "$FR/apps/site/test/install-mac.test.sh"
chmod +x "$FR/apps/site/test/segfetch.test.sh" "$FR/apps/site/test/install-mac.test.sh"
echo 'name: release' > "$FR/workflows/release/LANE.md"
mkdir -p "$FR/tools/release/lib" "$FR/.polyforge" && cp "$REPO/tools/release/lib/env-fingerprint.sh" "$FR/tools/release/lib/"
printf 'env_umask=022\nenv_tool=bash\n' > "$FR/.polyforge/verify-scope.conf"
ln -s ../desktop/src/a.ts "$FR/apps/station/link.ts"
fr_git() { git -C "$FR" -c user.name=t -c user.email=t@example.invalid "$@"; }
fr_git init -q -b main && fr_git add -A && fr_git commit -qm 'first'
FR_C1=$(git -C "$FR" rev-parse HEAD)
echo 'export const x = 2;' > "$FR/apps/desktop/src/a.ts"
fr_git commit -qam 'second'
FR_C2=$(git -C "$FR" rev-parse HEAD)
mkdir -p "$FR/node_modules/ignored"   # ignored: a checkout with an install is still clean
FRK=$FR/tools/release
FW=$T/fw
frz() {   # frz [VAR=value...]: the fake checkout's real freeze step into FW (its context as dev-release.sh exports it)
  rm -rf "$FW" && mkdir -p "$FW/l"
  env DRY=0 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=pf286-dev29- W="$FW/w" L="$FW/l" "$@" bash "$FRK/lib/steps/freeze.sh"
}
no 'freeze：HEAD 在分支上（不是专用的 detached 发布 worktree）→ 拒绝' frz
ok 'freeze：拒绝的原因是分支' bash -c 'out=$(env DRY=0 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=x W="$1/w" L="$1/l" bash "$2/lib/steps/freeze.sh" 2>&1); [[ $out == *"在分支 main 上"* ]]' _ "$T/fw-branch" "$FRK"
fr_git checkout -q --detach
echo x > "$FR/apps/stray"
no 'freeze：工作树有未跟踪文件 → 拒绝' frz
rm "$FR/apps/stray"
no 'freeze：HEAD 不是 --commit → 拒绝' frz WANT_COMMIT="$FR_C1"
ok 'freeze：干净、detached、HEAD = --commit → 整仓 git archive 成快照' frz WANT_COMMIT="$FR_C2" LAST_COMMIT="$FR_C1" LAST_VERSION=0.3.0-dev.28
eq 'freeze：W/source-commit.txt 是 HEAD' "$FR_C2" cat "$FW/w/source-commit.txt"
ok 'freeze：快照是整个提交（apps、根锁文件、tools/release、workflows/release、符号链接），不带被忽略的 node_modules' bash -c '
  [[ -f $1/source/apps/desktop/package.json && -f $1/source/package-lock.json && -f $1/source/tools/release/dev-release.sh &&
     -f $1/source/workflows/release/LANE.md && -L $1/source/apps/station/link.ts && ! -e $1/source/node_modules && -s $1/source.tar ]]' _ "$FW/w"
ok 'freeze：指纹清单含 tools/release 与 workflows/release，符号链接单独记' bash -c '
  grep -q "  ./tools/release/dev-release.sh$" "$1/source-files.sha256" && grep -q "  ./workflows/release/LANE.md$" "$1/source-files.sha256" &&
  grep -qx "symlink ./apps/station/link.ts -> ../desktop/src/a.ts" "$1/source-symlinks.txt"' _ "$FW/w"
eq 'freeze：与上次发布的提交比（git diff --name-status）' $'M\tapps/desktop/src/a.ts' cat "$FW/w/source-changes-vs-last.txt"
ok 'freeze：没有上次的提交（dev.28 及以前）→ 说明不比较' bash -c 'frz_out=$(env DRY=0 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=x W="$1/w2" L="$1/l" bash "$2/lib/steps/freeze.sh" 2>&1) &&
  [[ $frz_out == *"没有记录提交号"* && ! -e $1/w2/source-changes-vs-last.txt ]]' _ "$FW" "$FRK"
eq 'resume_source_ok：同一个提交' '' bash -c '. "$1"; resume_source_ok "$2" "$2"' _ "$FRK/lib/common.sh" "$FR_C2"
no 'resume_source_ok：改了 tools/release/ 以外 → 拒绝' bash -c '. "$1"; resume_source_ok "$2" "$3"' _ "$FRK/lib/common.sh" "$FR_C1" "$FR_C2"
FRD=$(DRY=1 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=x W=/w L=/l bash "$LIB/steps/freeze.sh" 2>&1)
ok 'freeze（dry-run）：git archive 本 checkout 的 HEAD → /w/source.tar → /w/source，不再 rsync 产品树' bash -c '
  [[ $1 == *"git -C $2 archive --format=tar -o /w/source.tar $3"* && $1 == *"tar -x -C /w/source -f /w/source.tar"* && $1 != *rsync* ]]' _ "$FRD" "$REPO" "$(release_head)"
DPD=$(DRY=1 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=x W=/w L=/l bash "$LIB/steps/deps.sh" 2>&1)
ok 'deps（dry-run）：仓库根 npm ci（不跑安装脚本），client 的 node_modules/electron 链到根，再装 Electron 二进制' bash -c '
  [[ $1 == *"(cd /w/source && flock "*" npm ci --include=dev --ignore-scripts --no-audit --no-fund) > /l/deps-npm-ci.log"* &&
     $1 == *"ln -s ../../../node_modules/electron /w/source/apps/desktop/node_modules/electron"* &&
     $1 == *"(cd /w/source/apps/desktop && node node_modules/electron/install.js)"* && $1 != *"npm --prefix"* ]]' _ "$DPD"
# A release shell's umask 077 would leave node_modules 0700/0600, and images' in-image tests (node, 1000:1000, the
# snapshot's node_modules mounted) could not resolve @polyforge/session; a deps re-run kept the 0700 directory (npm ci
# empties node_modules, it does not recreate it). The kit runs under umask 022 now (dev-release.sh, precheck.sh: the
# entry cases below); snapshot_deps still starts from a clean tree. The stub npm ci writes as npm does (umask, an existing directory
# kept); the stub node is electron's install.js (the binary under the root's node_modules/electron, through the link).
SD=$T/sdeps
mkdir -p "$SD/bin" "$SD/src/apps/desktop" "$SD/src/packages/session"
echo '{"packages": {"": {}, "apps/desktop": {}, "packages/session": {}, "node_modules/electron": {}}}' > "$SD/src/package-lock.json"
printf '#!/bin/sh\nmkdir -p node_modules/@polyforge/session node_modules/electron && echo {} > node_modules/@polyforge/session/package.json\n' > "$SD/bin/npm"
printf '#!/bin/sh\nmkdir -p node_modules/electron/dist && printf "#!/bin/sh\\n" > node_modules/electron/dist/electron && chmod +x node_modules/electron/dist/electron\n' > "$SD/bin/node"
chmod +x "$SD/bin/npm" "$SD/bin/node"
# an earlier install under umask 077: the root's, a workspace's and the client's node_modules 0700, a stale entry
(umask 077; mkdir -p "$SD/src/node_modules/stale" "$SD/src/packages/session/node_modules/x" "$SD/src/apps/desktop/node_modules" &&
  ln -s ../../../node_modules/electron "$SD/src/apps/desktop/node_modules/electron")
ok 'snapshot_deps：之前 077 装过（node_modules 0700），在发布工具的 umask 022 下重装成其他用户可读' bash -c '
  . "$1"; umask 022; PATH="$2/bin:$PATH" DRY=0 snapshot_deps "$2/src" "$2/deps" || exit 1
  [[ -z $(find "$2/src/node_modules" "$2/src/apps/desktop/node_modules" \( -type d ! -perm -o=rx -o ! -type d ! -type l ! -perm -o=r \) -print -quit) &&
     $(stat -c %a "$2/src/node_modules") == 755 && $(stat -c %a "$2/src/node_modules/@polyforge/session/package.json") == 644 ]]' _ "$LIB/common.sh" "$SD"
ok 'snapshot_deps：重装前清掉旧的 node_modules（根与各 workspace 的），Electron 二进制经 client 的链接就位' bash -c '
  [[ ! -e $1/src/node_modules/stale && ! -e $1/src/packages/session/node_modules && -L $1/src/apps/desktop/node_modules/electron &&
     -x $1/src/apps/desktop/node_modules/electron/dist/electron ]]' _ "$SD"
ok 'deps（dry-run）：先删掉 node_modules 再 npm ci' bash -c '[[ $1 == *"$ rm -rf /w/source/node_modules"*"npm ci --include=dev"* ]]' _ "$DPD"
ok 'verify（dry-run）：不再复制 pi-web 夹具（整仓快照里本来就有），service 在 apps/ 下，先说明复用门禁记录' bash -c '
  [[ $1 != *"pi-web"* && $1 == *"(cd /w/source/apps/station && flock "* && $1 == *"按项复用门禁记录"* && $1 == *"build:web -- --outDir /w/web"* ]]' _ "$VF"
eq 'VERIFY_ITEMS：verify 的 10 项' 10 bash -c '. "$1"; echo "${#VERIFY_ITEMS[@]}"' _ "$LIB/common.sh"
ok 'verify-items.sh：每个 VERIFY_ITEMS 都有命令，未知子项报错' bash -c '. "$1"; . "$2"; DRY=1 VERIFY_OUT=/o
  for n in "${VERIFY_ITEMS[@]}"; do [[ $(verify_item "$n" /s /w) == *"> /o/$n.log"* ]] || exit 1; done; ! verify_item nope /s /w 2> /dev/null' _ "$LIB/common.sh" "$LIB/verify-items.sh"

# verify on FW/w (frozen above), with stubs: npm and node log every call (VS/calls) and fail the tokens of VS/fail
VS=$T/vs
mkdir -p "$VS/bin"
cat > "$VS/bin/npm" <<'SH'
#!/usr/bin/env bash
# fake npm: --version; ci installs a node_modules (electron, playwright); build:web writes a page; VS/fail names failures
[[ $1 == --version ]] && { echo 11.0.0; exit 0; }
echo "npm $* @ $PWD" >> "$VS/calls"
if [[ $1 == ci ]]; then
  mkdir -p node_modules/electron/dist node_modules/playwright node_modules/playwright-core
  printf '#!/bin/sh\n' > node_modules/electron/dist/electron && chmod +x node_modules/electron/dist/electron
  echo '{"version": "1.61.1"}' > node_modules/playwright-core/package.json
fi
if [[ $2 == build:web ]]; then
  for ((i = 1; i <= $#; i++)); do [[ ${!i} == --outDir ]] && { j=$((i + 1)); out=${!j}; }; done
  mkdir -p "$out/assets" && echo '<html>' > "$out/index.html" && cat "$VS/page.js" > "$out/assets/index.js" 2> /dev/null
fi
! grep -qxF -- "${2:-$1}" "$VS/fail" 2> /dev/null
SH
cat > "$VS/bin/node" <<'SH'
#!/usr/bin/env bash
# fake node: --version; --test runs log their files and fail when VS/fail names one of their words
[[ $1 == --version ]] && { echo v24.99.0; exit 0; }
echo "node $* @ $PWD" >> "$VS/calls"
while read -r t; do [[ -n $t && " $* " == *"$t"* ]] && exit 1; done < <(cat "$VS/fail" 2> /dev/null)
exit 0
SH
printf '#!/bin/sh\nwhile [ "$1" != netns ]; do shift; done\nshift\nexec "$@"\n' > "$VS/bin/unshare"
printf '#!/bin/sh\n[ "$1" = -a ] && shift\nexec "$@"\n' > "$VS/bin/xvfb-run"
chmod +x "$VS/bin/"*
: > "$VS/fail"
# the frozen snapshot installed as the deps step leaves it (snapshot_deps with the stub npm)
(cd "$FW/w/source" && env VS="$VS" "$VS/bin/npm" ci > /dev/null)
mkdir -p "$FW/w/source/apps/desktop/node_modules" && ln -s ../../../node_modules/electron "$FW/w/source/apps/desktop/node_modules/electron"
vrf() {   # vrf [VAR=value...]: the real verify step on FW/w with the stubs (its lanes whatever the load); its output on stdout
  env PATH="$VS/bin:$PATH" VS="$VS" DRY=0 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=pf286-dev29- W="$FW/w" L="$FW/l" \
    VERIFY_PARALLEL_MAX_LOAD=100000 "$@" bash "$FRK/lib/steps/verify.sh"
}
VRF_OUT=$(vrf 2>&1)
ok 'verify：没有门禁记录 → 10 项与 build:web 全跑（分路并行），全 0' bash -c '[[ $1 == *"核心验证 4 路并行"*"核心验证全部 0"* ]]' _ "$VRF_OUT"
ok 'verify：exit-codes 有 11 项，都是本次运行（run）' bash -c '[[ $(wc -l < "$1/exit-codes.tsv") == 11 && $(cut -f6 "$1/exit-codes.tsv" | sort -u) == run ]] && test -s "$2/web/index.html"' _ "$FW/l/verify" "$FW/w"
cut -f1,2 "$FW/l/verify/exit-codes.tsv" | sort > "$T/codes-parallel"
VRF_OUT=$(vrf VERIFY_PARALLEL=0 2>&1)
ok 'verify：VERIFY_PARALLEL=0 → 串行，各项与退出码同分路并行时一样' bash -c '
  [[ $1 == *"核心验证串行"* ]] && cmp -s "$2" <(cut -f1,2 "$3/exit-codes.tsv" | sort)' _ "$VRF_OUT" "$T/codes-parallel" "$FW/l/verify"
eq 'verify：本次的门禁指纹（提交、锁文件、Node、npm、Go、Playwright、环境）' "commit lock node npm go playwright env.umask env.user env.home env.engine env.tool.bash" bash -c 'cut -f1 "$1" | tr "\n" " " | sed "s/ $//"' _ "$FW/l/verify/fingerprint.txt"
echo test:browser > "$VS/fail"
VRF_OUT=$(vrf 2>&1)
VRF_RC=$?
ok 'verify：test-browser 失败 → 步骤失败，提示只重跑它' bash -c '[[ $1 != 0 && $2 == *"--resume verify --only test-browser"* ]]' _ "$VRF_RC" "$VRF_OUT"
: > "$VS/calls"
no 'verify --only test-unit（失败的 test-browser 沿用本次结果）→ 仍失败' vrf VERIFY_ONLY=test-unit
ok 'verify --only test-unit：只跑了 test:unit' bash -c '[[ $(cat "$1") == "npm run test:unit @ "*"/apps/desktop" ]]' _ "$VS/calls"
: > "$VS/fail"; : > "$VS/calls"
ok 'verify --only test-browser（修好后）→ 只重跑它，全部 0 才通过' vrf VERIFY_ONLY=test-browser
ok 'verify --only：只调用了 test:browser，其余沿用' bash -c '[[ $(wc -l < "$1") == 1 ]] && grep -q "npm run test:browser" "$1"' _ "$VS/calls"
ok 'verify --only：每项最后一行都是 0' bash -c '[[ -z $(awk -F "\t" "{ rc[\$1] = \$2 } END { for (n in rc) if (rc[n] != 0) print n }" "$1") ]]' _ "$FW/l/verify/exit-codes.tsv"
no 'verify --only 未知子项 → 拒绝' vrf VERIFY_ONLY=nope
cp "$FW/l/verify/snapshot.txt" "$T/snapshot.keep"; echo other > "$FW/l/verify/snapshot.txt"
no 'verify --only：快照与上次结果不同 → 拒绝（去掉 --only 全量跑）' vrf VERIFY_ONLY=test-browser
cp "$T/snapshot.keep" "$FW/l/verify/snapshot.txt"
vrf_um() { umask "$1"; shift; vrf "$@"; }   # vrf_um MASK [VAR=value...]: vrf under another umask
VO_OTHER=0022; [[ $(umask) != 0022 ]] || VO_OTHER=0077
no 'verify --only：umask 与本次运行那时不同（环境变了）→ 拒绝（去掉 --only 全量跑）' vrf_um "$VO_OTHER" VERIFY_ONLY=test-browser
ok 'verify --only：拒绝时说出哪一行环境不同' bash -c '[[ $1 == *"工具链或环境与那次不同（env.umask"* ]]' _ "$(vrf_um "$VO_OTHER" VERIFY_ONLY=test-browser 2>&1)"
# the gate record: as the local gate writes it (tools/gate/lib/record.sh), here from a passing run's codes, the 11 under
# GATE_VERIFY_GROUP
vrf > /dev/null 2>&1
REC=$RELEASE_GATE_RECORDS/$FR_C2.txt
grep -v '^build-web	' "$FW/l/verify/exit-codes.tsv" | awk -F '\t' -v g="$GATE_VERIFY_GROUP" '{ printf "%s.%s\t%s\t%s\trun\n", g, $1, $2, $5 }' > "$T/codes14"
printf '%s\tfp\trun\n' "$GATE_VERIFY_GROUP" > "$T/groups14"
rec_write() { bash -c '. "$1"; utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }; gate_record_write "$2" "$3" "$4" "$5" /gate-work 0' _ "$REPO/tools/gate/lib/record.sh" "$1" "$FW/l/verify/fingerprint.txt" "$T/codes14" "$T/groups14"; }
rec_write "$REC"
ok 'gate_record_write（tools/gate）：每项一行 G8.<项>，带来源（run）' bash -c '[[ $(grep -c "^item	G8\.[a-z0-9-]*	0	.*	run$" "$1") == 10 ]]' _ "$REC"
eq 'toolchain-fingerprint.sh：锁文件、Node、npm、Go、Playwright，再接环境（gate_fingerprint 在提交之后接它）' "lock node npm go playwright env.umask env.user env.home env.engine env.tool.bash" \
  bash -c 'bash "$1" "$2" | cut -f1 | tr "\n" " " | sed "s/ $//"' _ "$LIB/toolchain-fingerprint.sh" "$FW/w/source"
# Per-check reuse: what a changed path is an input of (lib/verify-items.sh)
vh() { bash -c '. "$1"; . "$2"; verify_hits "$3"' _ "$LIB/common.sh" "$LIB/verify-items.sh" "$1"; }
eq 'verify_hits：test-desktop 自己的测试文件只是 test-desktop 的输入' test-desktop vh apps/desktop/test/desktop-smoke.mjs
eq 'verify_hits：别的客户端测试只属于各自的项（.test.ts 另算进 typecheck）' 'typecheck test-unit' vh apps/desktop/test/app-menu.test.ts
ok 'verify_hits：apps/desktop/src 的文件是全部 5 个客户端项的输入' bash -c '
  for n in typecheck test-unit test-browser test-e2e-workstation test-desktop; do [[ " $1 " == *" $n "* ]] || exit 1; done' _ "$(vh apps/desktop/src/main/index.ts)"
ok 'verify_hits：锁文件与 kit 的 verify-items.sh 是每一项的输入' bash -c '[[ $(wc -w <<< "$1") == 10 && $(wc -w <<< "$2") == 10 ]]' _ \
  "$(vh package-lock.json)" "$(vh tools/release/lib/verify-items.sh)"
eq 'verify_hits：docs/ 只是 site-test 的输入（首页链到文档的标题），kit 的别的文件不是任何项的输入' 'site-test -' bash -c 'echo "$1 $2"' _ "$(vh docs/install.md)" "$(vh tools/release/lib/smoke/verify-mac.py)"
eq 'verify_hits：site 测试读取的 VM stage 和 Caddy 模板只触发 site-test' 'site-test site-test' bash -c 'echo "$1 $2"' _ \
  "$(vh tools/release/vm/lib/stage.mjs)" "$(vh tools/release/vm/files/Caddyfile.tmpl)"
eq 'verify_hits：归不了类的路径 → ?（全量）' '?' vh somewhere/new-top-level.txt
eq 'verify_hits：service 的测试只属于 service 两项' 'service-typecheck service-test' vh apps/station/test/station.test.ts
eq 'verify_hits：GitHub 夹具只供桌面类型检查和浏览器测试' 'typecheck test-browser' vh test/ts/github-fixture.mts
eq 'verify_hits：记录请求的 hub 夹具只供 service 两项' 'service-typecheck service-test' vh test/ts/hub.mts
eq 'verify_hits：不把整个 test/ts 算作发布检查输入' '-' vh test/ts/http-hub.mts
# What the checks' tests read beyond their own directory (GATESPEED): the shells' sources the client's shims read, the
# native host packer and host operator sources the client's unit tests read, the transcripts the
# service's adapter tests replay; the gates' runners (tools/test-station.sh, tools/netns-run.sh) for the checks they run.
has() { [[ " $1 " == *" $2 "* ]] && echo yes; }
eq 'verify_hits：安卓外壳的 ShellPolicy.kt 是 test-browser 的输入（android-shim.ts 读它）' yes has \
  "$(vh apps/android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt)" test-browser
eq 'verify_hits：iOS 的 Bridge.swift 是 test-browser 的输入（ios-shim.ts、两个 spec 读它）' yes has \
  "$(vh apps/ios/PolyforgeCore/Sources/PolyforgeCore/Bridge.swift)" test-browser
eq 'verify_hits：apps/hostop/ 是 test-unit 的输入（客户端的原生主机测试读它）' yes has "$(vh apps/hostop/linux.ts)" test-unit
for file in "${desktop_sources[@]}"; do
  eq "verify_hits：桌面源码构建读取 $file" yes has "$(vh "$file")" test-desktop
done
eq 'verify_hits：apps/brand/ 的图标是 test-unit、test-browser、site-test 的输入' 'yes yes yes' bash -c 'echo $(for n in test-unit test-browser site-test; do [[ " $1 " == *" $n "* ]] && echo yes; done)' \
  _ "$(vh apps/brand/icon-master.svg)"
eq 'verify_hits：仓库 test/fixtures/transcripts 是 service-test 的输入（adapter 测试回放它）' service-test vh test/fixtures/transcripts/claude-2.1.319/x.jsonl
eq 'verify_hits：tools/test-station.sh 是 station 三项的输入（门禁的 G8 用它跑这三项）' \
  'bundle-test segfetch-test site-test' vh tools/test-station.sh
eq 'verify_hits：tools/netns-run.sh 是经它跑的 browser、e2e 与 station 三项的输入' \
  'test-browser test-e2e-workstation bundle-test segfetch-test site-test' vh tools/netns-run.sh
eq 'verify_hits：playwright.config.ts 也是 test-unit 的输入（playwright-slots.test.ts 读它的 SLOT_PORTS）' yes has \
  "$(vh apps/desktop/playwright.config.ts)" test-unit
# The guard: every existing path a check's tests name by a relative path (followed through the apps/ modules they reach)
# is one of its inputs (test/inputs-reach.mjs; it reads the globs verify_inputs prints).
for n in "${VERIFY_ITEMS[@]}"; do verify_inputs "$n" | sed "s|^|$n\t|"; done > "$T/inputs.tsv"
# tools/test-station.sh (npm run test:station: the gates' G8, CI) runs the station-side checks by the same commands
ts_cmds() {   # ts_cmds: "name<TAB>wrapper<TAB>command" of each of test-station.sh's suites: what precedes its bash -c
  # ("${netns[@]}" or nothing: whether it runs without a network) and the bash -c '…' argument
  sed -n "s/^ *suite \([a-z-]*\) \(.*\)bash -c '\(.*\)'\$/\1\t\2\t\3/p" "$REPO/tools/test-station.sh"
}
vi_cmds() {   # vi_cmds: the same for verify-items.sh's three station checks (name without -test)
  sed -n "s/^ *sub \(bundle\|segfetch\|site\)-test \"\$apps\" \(.*\)bash -c '\(.*\)' ;;\$/\1\t\2\t\3/p" "$LIB/verify-items.sh"
}
ok 'test-station.sh：三段的命令（含是否经 netns）与 verify-items.sh 的 station 三项逐字相同' bash -c '[[ $(wc -l <<< "$1") == 3 && "$1" == "$2" ]]' _ "$(ts_cmds)" "$(vi_cmds)"
ok 'test-station.sh：未知的段名 → 退出码 2，一段都不跑' bash -c '
  out=$(timeout 20 bash "$1" bundle nope 2>&1); rc=$?; [[ $rc == 2 && $out == *"nope"* && $out != *"== test:station"* ]]' _ "$REPO/tools/test-station.sh"
# test-station.sh's two lanes on a fake tree (TS): the script, a netns-run.sh that only runs its command, the scripts the
# suites run, a getconf that says TS_CPUS CPUs (16 unless set), and a node on PATH that logs "start/end <suite>" and
# "pid <suite> <its pid>" to TS_LOG and sleeps (segfetch TS_SEGFETCH_SECS, 2 unless set; the others 0.3 s; the sleep's
# argument ends in .0<its pid>, to find it later); TS_FAIL names suites whose node fails
TS=$T/station
mkdir -p "$TS/tools" "$TS/apps/site/test" "$TS/bin"
cp "$REPO/tools/test-station.sh" "$TS/tools/"
printf '#!/usr/bin/env bash\nexec "$@"\n' > "$TS/tools/netns-run.sh"
printf '#!/usr/bin/env bash\nexec node segfetch\n' > "$TS/apps/site/test/segfetch.test.sh"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TS/apps/site/test/install-mac.test.sh"
printf '#!/usr/bin/env bash\necho "${TS_CPUS:-16}"\n' > "$TS/bin/getconf"
cat > "$TS/bin/node" <<'EOF_NODE'
#!/usr/bin/env bash
case "$*" in
  *segfetch*) s=segfetch d=${TS_SEGFETCH_SECS:-2} ;; *bundle*) s=bundle d=0.3 ;; *) s=site d=0.3 ;;
esac
printf 'start %s\npid %s %s\n' "$s" "$s" "$$" >> "$TS_LOG"; echo "output of $s"
case $d in *.*) arg=${d}0$$ ;; *) arg=$d.0$$ ;; esac
sleep "$arg"
echo "output of $s, end"; echo "end $s" >> "$TS_LOG"
[[ " ${TS_FAIL:-} " != *" $s "* ]]
EOF_NODE
chmod +x "$TS/tools/test-station.sh" "$TS/tools/netns-run.sh" "$TS/apps/site/test/segfetch.test.sh" \
  "$TS/apps/site/test/install-mac.test.sh" "$TS/bin/node" "$TS/bin/getconf"
# $TS/run.sh ARGS...: the fake tree's test-station.sh (stdout and stderr), TMPDIR $TS/tmp; its log in $TS/station.log.
# Its timeout runs in the foreground (no process group of its own), so a timeout around run.sh reaches every process.
mkdir -p "$TS/tmp"
printf '%s\n' '#!/usr/bin/env bash' 'here=$(dirname "$0"); : > "$here/station.log"' \
  'PATH="$here/bin:$PATH" TS_LOG=$here/station.log TMPDIR=$here/tmp exec timeout --foreground 60 bash "$here/tools/test-station.sh" "$@" 2>&1' > "$TS/run.sh"
chmod +x "$TS/run.sh"
# ts_alive LOG: the fake node processes (and their sleeps) of LOG's pid lines still running, one per line
ts_alive() {
  local pid
  for pid in $(sed -n 's/^pid [a-z-]* //p' "$1"); do
    kill -0 "$pid" 2> /dev/null && echo "node $pid"
    pgrep -f "^sleep [0-9]*\.[0-9]*0$pid\$" > /dev/null && echo "sleep of $pid"
  done
  return 0
}
export -f ts_alive
ok 'test-station.sh：两路——segfetch 与其余两段同时跑，segfetch 开跑时 bundle 还没跑完' bash -c '
  "$1" > /dev/null || exit 1
  first=$(grep "^start \|^end " "$2" | grep -n "^end bundle$" | cut -d: -f1)
  for s in segfetch; do (( $(grep "^start \|^end " "$2" | grep -n "^start $s$" | cut -d: -f1) < first )) || exit 1; done' \
  _ "$TS/run.sh" "$TS/station.log"
eq 'test-station.sh：两路时汇总仍按固定顺序列三段' 'bundle segfetch site' bash -c '
  tsr_out=$("$1"); sed -n "/^== test:station exit codes$/,\$p" <<< "$tsr_out" | tail -n +2 | cut -d" " -f1 | tr "\n" " " | sed "s/ $//"' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：两路时先说日志目录，每段跑完才整段打印，段头写退出码和秒数，各路的输出不交错' bash -c '
  out=$("$1") || exit 1
  [[ $(head -n 1 <<< "$out") == "== test:station: each suite'"'"'s output also goes to "*"/<suite>.log as it runs" ]] || exit 1
  for s in bundle segfetch site; do
    grep -A2 "^== test:station $s (exit 0, [0-9]*s)$" <<< "$out" | tail -n 2 | tr "\n" "|" | grep -qx "output of $s|output of $s, end|" || exit 1
  done' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：两路时某段失败（site）→ 退出码 1，汇总里它是 1，其余各段照跑' bash -c '
  out=$(TS_FAIL=site "$1"); rc=$?
  [[ $rc == 1 && $out == *$'"'"'\nsite         1   '"'"'* && $(grep -c "^end " "$2") == 3 ]]' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：TEST_STATION_SERIAL=1 → 依次跑，顺序同三段' bash -c '
  TEST_STATION_SERIAL=1 "$1" > /dev/null || exit 1
  [[ $(grep "^start " "$2" | cut -d" " -f2 | tr "\n" " ") == "bundle segfetch site " ]] &&
    [[ $(grep "^end " "$2" | sed -n "1,2p" | tr "\n" " ") == "end bundle end segfetch " ]]' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：不到 8 个 CPU → 依次跑' bash -c '
  TS_CPUS=4 "$1" > /dev/null || exit 1
  [[ $(grep "^start " "$2" | cut -d" " -f2 | tr "\n" " ") == "bundle segfetch site " ]]' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：只要 segfetch → 不分路，输出照常实时打印' bash -c '
  out=$("$1" segfetch) || exit 1; [[ $(head -n 2 <<< "$out" | tr "\n" "|") == "== test:station segfetch|output of segfetch|" ]]' _ "$TS/run.sh" "$TS/station.log"
for sig in TERM INT; do
  ok "test-station.sh：两路时被超时（$sig）结束 → 没跑完的 segfetch 的输出照样打出（interrupted），没有遗留进程和临时目录" bash -c '
    out=$(TS_SEGFETCH_SECS=30 timeout -s "$3" 3 "$1"); rc=$?; sleep 1.5
    left=$(ts_alive "$2")
    [[ $rc == 124 && -z $left && $out == *"== test:station segfetch (interrupted)"$'"'"'\n'"'"'"output of segfetch"* &&
      $out != *"output of segfetch, end"* && -z $(ls "$4") ]] || { echo "rc=$rc left=$left"; echo "$out"; ls "$4"; exit 1; }' \
    _ "$TS/run.sh" "$TS/station.log" "$sig" "$TS/tmp"
done
ok 'test-station.sh：两路时整组被 SIGKILL → 各路的进程都不剩，日志留在开头说的目录里' bash -c '
  out=$(TS_SEGFETCH_SECS=30 timeout -s KILL 3 "$1"); rc=$?; sleep 1.5
  left=$(ts_alive "$2") dir=$(sed -n "1s|^== test:station: each suite.s output also goes to \(.*\)/<suite>.log as it runs\$|\1|p" <<< "$out")
  [[ $rc == 137 && -z $left && -n $dir ]] && grep -qx "output of segfetch" "$dir/segfetch.log" ||
    { echo "rc=$rc left=$left dir=$dir"; echo "$out"; exit 1; }
  rm -rf "$dir"' _ "$TS/run.sh" "$TS/station.log"
ok 'verify-items：各项测试经相对路径读到的文件都是该项的输入（inputs-reach.mjs）' node "$HERE/inputs-reach.mjs" "$REPO" "$T/inputs.tsv"
ok 'inputs-reach.mjs：拿掉 site-test 的两个 VM 文件输入会逐一报出漏项' bash -c '
  grep -vE "^site-test[[:space:]]tools/release/vm/(lib/stage.mjs|files/Caddyfile.tmpl)\$" "$2" > "$3"
  (( $(wc -l < "$2") - $(wc -l < "$3") == 2 )) || exit 3
  out=$(node "$1" "$4" "$3"); rc=$?
  [[ $rc == 1 && $out == *"site-test: tools/release/vm/lib/stage.mjs (named in apps/site/test/build.test.mjs)"* &&
    $out == *"site-test: tools/release/vm/files/Caddyfile.tmpl (named in apps/site/test/build.test.mjs)"* ]]' \
  _ "$HERE/inputs-reach.mjs" "$T/inputs.tsv" "$T/inputs-site-missing.tsv" "$REPO"
no 'inputs-reach.mjs：输入表里多一个守护不认识的项（VERIFY_ITEMS 加了项、守护没跟上）就报出来' bash -c '
  { cat "$2"; printf "new-check\tapps/new/*\n"; } > "$3"; out=$(node "$1" "$4" "$3"); rc=$?
  [[ $rc == 1 && $out == *"new-check: a check of"* ]] || exit 0; exit 1' _ "$HERE/inputs-reach.mjs" "$T/inputs.tsv" "$T/inputs-extra.tsv" "$REPO"
IR=$T/ir   # a tree whose site test names a file by join(here, …) only
mkdir -p "$IR/apps/site/test" "$IR/apps/site/data"
printf "const x = join(here, '..', 'data', 'x.json');\n" > "$IR/apps/site/test/build.test.mjs"
echo '{}' > "$IR/apps/site/data/x.json"
printf 'site-test\tapps/site/test/*\n' > "$T/inputs-joined.tsv"
ok 'inputs-reach.mjs：拼出来的路径（join(here, "..", …)）也认：没列进输入就报出来' bash -c '
  out=$(node "$1" "$2" "$3"); rc=$?
  [[ $rc == 1 && $out == *"site-test: apps/site/data/x.json (named in apps/site/test/build.test.mjs)"* ]]' \
  _ "$HERE/inputs-reach.mjs" "$IR" "$T/inputs-joined.tsv"
# verify_plan on FR: commits made from C2's tree (plumbing; HEAD stays), the record of C2 (11 × 0) as the earlier result
fr_commit() {   # fr_commit PATH CONTENT: a commit on top of C2 that writes PATH; prints it
  local idx=$T/fr-idx blob tree
  rm -f "$idx"
  GIT_INDEX_FILE=$idx git -C "$FR" read-tree "$FR_C2" && blob=$(printf '%s\n' "$2" | git -C "$FR" hash-object -w --stdin) &&
    GIT_INDEX_FILE=$idx git -C "$FR" update-index --add --cacheinfo "100644,$blob,$1" && tree=$(GIT_INDEX_FILE=$idx git -C "$FR" write-tree) &&
    fr_git commit-tree "$tree" -p "$FR_C2" -m "change $1"
}
vp() {   # vp COMMIT [SRC]: verify_plan's lines for COMMIT (records in RELEASE_GATE_RECORDS) as "name what" pairs; the stub toolchain
  PATH="$VS/bin:$PATH" bash -c '. "$1"; . "$2"; verify_plan "$3" "$4" "$5" && cut -f1,2 "$5" | tr "\t\n" ": " | sed "s/ $//"' _ "$FRK/lib/common.sh" "$FRK/lib/verify-items.sh" "$1" "${2:-$FW/w/source}" "$T/vp.tsv"
}
fr_move() {   # fr_move FROM TO: a commit on top of C2 that moves FROM to TO (same bytes: git's rename detection pairs them)
  local idx=$T/fr-idx tree
  rm -f "$idx"
  GIT_INDEX_FILE=$idx git -C "$FR" read-tree "$FR_C2" &&
    GIT_INDEX_FILE=$idx git -C "$FR" update-index --add --cacheinfo "100644,$(git -C "$FR" rev-parse "$FR_C2:$1"),$2" &&
    GIT_INDEX_FILE=$idx git -C "$FR" update-index --force-remove "$1" && tree=$(GIT_INDEX_FILE=$idx git -C "$FR" write-tree) &&
    fr_git commit-tree "$tree" -p "$FR_C2" -m "move $1"
}
FR_MOVE=$(fr_move apps/desktop/src/a.ts docs/a.ts)
FR_DOC=$(fr_commit docs/x.md 'docs only')
FR_GO=$(fr_commit internal/x.go 'package x')   # a path no check reads
FR_DESKTOPTEST=$(fr_commit apps/desktop/test/desktop-smoke.mjs '// changed smoke')
FR_SRC=$(fr_commit apps/desktop/src/b.ts 'export const b = 1;')
FR_ODD=$(fr_commit somewhere/new.txt 'what is this')
ok 'verify_plan：同一提交、同一工具链、10 项全 0 → 10 项复用' bash -c '[[ $(grep -o ":reuse" <<< "$1" | wc -l) == 10 ]]' _ "$(vp "$FR_C2")"
# The environment is part of the fingerprint: a record made under another umask (gates under 022, a kit under 077:
# reuse would call the kit's reds green), or one from before the environment was recorded, is reused for nothing.
VP_OTHER=0022; [[ $(umask) != 0022 ]] || VP_OTHER=0077
ok 'verify_plan：同一提交、同一工具链，但现在的 umask 与记录不同 → 10 项全跑，原因写明 env.umask' bash -c '
  [[ $(grep -o ":run" <<< "$1" | wc -l) == 10 ]] && grep -q "的环境不同：env.umask $3 ≠ $4" "$2"' _ "$(umask "$VP_OTHER"; vp "$FR_C2")" "$T/vp.tsv" "$(umask)" "$VP_OTHER"
cp "$REC" "$T/rec-env.keep"
grep -v '^env\.' "$T/rec-env.keep" > "$REC"
ok 'verify_plan：记录没有环境行（加环境指纹之前写的）→ 10 项全跑，不复用' bash -c '
  [[ $(grep -o ":run" <<< "$1" | wc -l) == 10 ]] && grep -q "的环境不同：env.umask （没有）" "$2"' _ "$(vp "$FR_C2")" "$T/vp.tsv"
cp "$T/rec-env.keep" "$REC"
ok 'verify_plan：只改 docs/ → site-test 跑，其余 9 项复用自 C2 的记录' bash -c '[[ $(grep -o ":reuse" <<< "$1" | wc -l) == 9 && " $1 " == *" site-test:run "* ]] &&
  [[ $(grep -v "^site-test" "$2" | cut -f4 | sort -u) == "$3" ]]' _ "$(vp "$FR_DOC")" "$T/vp.tsv" "$FR_C2"
eq 'verify_plan：只改 test-desktop 的测试 → 9 项复用、只跑 test-desktop' 'test-desktop:run' bash -c 'tr " " "\n" <<< "$1" | grep ":run$"' _ "$(vp "$FR_DESKTOPTEST")"
eq 'verify_plan：改 apps/desktop/src → 5 个客户端项与 import 它的 service 都跑' \
  'typecheck:run test-unit:run test-browser:run test-e2e-workstation:run test-desktop:run service-typecheck:run service-test:run' \
  bash -c 'tr " " "\n" <<< "$1" | grep ":run$" | tr "\n" " " | sed "s/ $//"' _ "$(vp "$FR_SRC")"
ok 'verify_plan：把客户端源码挪进 docs/（git 会认作改名）→ 原路径也算改动，客户端各项都跑' bash -c '
  for n in typecheck test-unit test-browser test-desktop; do [[ " $1 " == *" $n:run "* ]] || exit 1; done' _ "$(vp "$FR_MOVE")"
ok 'verify_plan：改了归不了类的文件 → 10 项全跑，说出是哪个文件' bash -c '[[ $(grep -o ":run" <<< "$1" | wc -l) == 10 ]] && grep -q "判断不了的 somewhere/new.txt" "$2"' _ "$(vp "$FR_ODD")" "$T/vp.tsv"
cp -a "$FW/w/source/package-lock.json" "$T/lock.keep"; echo '{"changed": true}' > "$FW/w/source/package-lock.json"
ok 'verify_plan：锁文件不同（工具链指纹不同）→ 10 项全跑' bash -c '[[ $(grep -o ":run" <<< "$1" | wc -l) == 10 ]] && grep -q "工具链不同" "$2"' _ "$(vp "$FR_DOC")" "$T/vp.tsv"
cp -a "$T/lock.keep" "$FW/w/source/package-lock.json"
ok 'verify_plan：VERIFY_REUSE=0 → 10 项全跑' bash -c '[[ $(grep -o ":run" <<< "$1" | wc -l) == 10 ]] && grep -q "VERIFY_REUSE=0" "$2"' _ "$(VERIFY_REUSE=0 vp "$FR_DOC")" "$T/vp.tsv"
ok 'verify_plan：门禁台的 GATE_REUSE=0 与发布工具无关（不读它，照常复用）' bash -c '[[ $(grep -o ":reuse" <<< "$1" | wc -l) == 10 ]]' _ "$(GATE_REUSE=0 vp "$FR_GO")"
eq 'verify_plan：判法什么都没输出 → 10 项全跑（不是都复用）' 10 bash -c 'grep -o ":run" <<< "$1" | wc -l' _ "$(PATH="$VS/bin:$PATH" bash -c '
  . "$1"; . "$2"; verify_diff_hits() { :; }; verify_plan "$3" "$4" "$5" && cut -f1,2 "$5" | tr "\t\n" ": "' \
  _ "$FRK/lib/common.sh" "$FRK/lib/verify-items.sh" "$FR_GO" "$FW/w/source" "$T/vp.tsv")"
sed 's/^\(item\tG8\.test-desktop\t\)0/\11/' "$REC" > "$T/rec-fail.txt"
cp "$T/rec-fail.txt" "$REC"
eq 'verify_plan：那次失败的项（test-desktop=1）重跑，其余复用' 'test-desktop:run' bash -c 'tr " " "\n" <<< "$1" | grep ":run$"' _ "$(vp "$FR_GO")"
# The repository's release_check= lines (a work item's light verification runs one when its paths change): each names one
# of verify's checks run by lib/run-check.sh, every path it lists is an input of that check (what L1 ran for a path is what
# the release reuses or reruns for it), or it is the kit's own self-test.
rc_drift() {   # rc_drift CONF: the release_check lines of CONF that drift from verify's checks (nothing: none)
  bash -c '. "$1"; . "$2"
    while IFS="|" read -r name globs cmd; do
      name=${name#release_check=}
      if [[ $name == release-selftest ]]; then [[ $cmd == "bash tools/release/test/run-tests.sh" ]] || echo "$name: $cmd"; continue; fi
      [[ " ${VERIFY_ITEMS[*]} " == *" $name "* ]] || { echo "$name: not a check of verify"; continue; }
      [[ $cmd == "bash tools/release/lib/run-check.sh $name" ]] || echo "$name: $cmd"
      IFS=, read -r -a gs <<< "$globs"
      for g in "${gs[@]}"; do [[ " $(verify_hits "${g//\*/x}") " == *" $name "* ]] || echo "$name: $g is not one of its inputs"; done
    done < <(grep "^release_check=" "$3")' _ "$LIB/common.sh" "$LIB/verify-items.sh" "$1"
}
eq 'release_check：仓库的每一条都对得上 verify 的一项（名字、命令、路径都是它的输入）或发布工具自测' '' rc_drift "$REPO/.polyforge/verify-scope.conf"
eq 'release_check：仓库声明了桌面冒烟、发布工具自测' 'test-desktop release-selftest' \
  bash -c 'sed -n "s/^release_check=\([^|]*\)|.*/\1/p" "$1" | tr "\n" " " | sed "s/ $//"' _ "$REPO/.polyforge/verify-scope.conf"
printf 'release_check=test-desktop|apps/site/src/*|bash tools/release/lib/run-check.sh test-desktop\nrelease_check=nope|a/*|bash tools/release/lib/run-check.sh nope\n' > "$T/rc-drift.conf"
ok 'release_check：路径不是那一项的输入、名字不是 verify 的项 → 都报出来' bash -c '
  [[ $1 == *"test-desktop: apps/site/src/* is not one of its inputs"* && $1 == *"nope: not a check of verify"* ]]' _ "$(rc_drift "$T/rc-drift.conf")"
: > "$VS/calls"; : > "$VS/fail"
ok 'run-check.sh test-unit：在 checkout 上跑 verify 的同一条命令（npm run test:unit），退出码是它的' env PATH="$VS/bin:$PATH" VS="$VS" bash "$FRK/lib/run-check.sh" test-unit
ok 'run-check.sh：只跑了那一项' bash -c '[[ $(cat "$1") == "npm run test:unit @ $2/apps/desktop" ]]' _ "$VS/calls" "$FR"
echo test:unit > "$VS/fail"
eq 'run-check.sh：那一项红 → 退出码 1' 1 bash -c 'env PATH="$1/bin:$PATH" VS="$1" bash "$2" test-unit > /dev/null 2>&1; echo $?' _ "$VS" "$FRK/lib/run-check.sh"
: > "$VS/fail"
eq 'run-check.sh：未知的子项 → 退出码 2' 2 bash -c 'bash "$1" nope > /dev/null 2>&1; echo $?' _ "$FRK/lib/run-check.sh"
: > "$VS/calls"; : > "$VS/fail"
touch "$FR/node_modules/sentinel"
find "$FR/node_modules" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort > "$T/fr-node_modules.before"
ok 'run-check.sh test-desktop：在 HEAD 导出的副本里装依赖并运行' \
  env PATH="$VS/bin:$PATH" VS="$VS" bash "$FRK/lib/run-check.sh" test-desktop
ok 'run-check.sh test-desktop：不读写检出里的 node_modules' bash -c '
  grep -q "^npm ci .* @ .*/run-check-.*/source$" "$1" &&
  grep -q "^npm run build @ .*/run-check-.*/desktop/source/apps/desktop$" "$1" &&
  grep -q "^npm run test:desktop @ .*/run-check-.*/desktop/source/apps/desktop$" "$1" &&
  ! grep -q " @ $2" "$1" &&
  [[ -f "$2/node_modules/sentinel" && ! -e "$2/apps/desktop/node_modules" ]] &&
  cmp -s "$3" <(find "$2/node_modules" -mindepth 1 -maxdepth 1 -printf "%f\n" | sort)' _ "$VS/calls" "$FR" "$T/fr-node_modules.before"
rm -f "$FR/node_modules/sentinel"
# a judgement that fails runs every check, never keeps one: verify_plan beside a verify-items.sh with a fault appended
FR_SEGFETCH=$(fr_commit apps/site/segfetch.sh '# x')
eq 'verify_plan：某项的输入表读不出（引用了没设的变量）→ 10 项都跑，那一项不会因此被复用' 10 bash -c 'grep -o ":run" <<< "$1" | wc -l' _ "$(PATH="$VS/bin:$PATH" bash -c '
  set -u; . "$1"; . "$2"; eval "orig_$(declare -f verify_inputs)"; verify_inputs() { [[ $1 != segfetch-test ]] || : "$NOPE_UNSET"; orig_verify_inputs "$@"; }
  verify_plan "$3" "$4" "$5" 2> /dev/null && cut -f1,2 "$5" | tr "\t\n" ": "' _ "$FRK/lib/common.sh" "$FRK/lib/verify-items.sh" "$FR_SEGFETCH" "$FW/w/source" "$T/vp.tsv")"
rec_write "$REC"
: > "$VS/calls"
VRF_OUT=$(vrf 2>&1)
ok 'verify：同一提交的门禁记录 10 项全 0 → 按项全部复用，只跑 build:web' bash -c '[[ $2 == *"复用自 ${3:0:12}"* && $(cat "$1") == "npm run build:web"* && $(wc -l < "$1") == 1 ]]' _ "$VS/calls" "$VRF_OUT" "$FR_C2"
ok 'verify：复用时 exit-codes 的 10 项来自记录，reused-from.txt 每项一行（名字、提交、记录）' bash -c '
  [[ $(grep -c "	$2\$" "$1/exit-codes.tsv") == 10 && $(wc -l < "$1/reused-from.txt") == 10 && $(cut -f2,3 "$1/reused-from.txt" | sort -u) == "$3	$2" ]]' \
  _ "$FW/l/verify" "$REC" "$FR_C2"
cp "$T/rec-fail.txt" "$REC"
: > "$VS/calls"
VRF_OUT=$(vrf 2>&1)
ok 'verify：门禁记录里 test-desktop 是 1 → 只重跑 test-desktop，其余 9 项复用' bash -c '
  [[ $2 == *"test-desktop"*"要跑"*"退出码是 1"* && $(grep -c "test:desktop" "$1") -ge 1 && $(grep -c "test:browser\|test:unit" "$1") == 0 &&
     $(wc -l < "$3/reused-from.txt") == 9 ]]' _ "$VS/calls" "$VRF_OUT" "$FW/l/verify"
# handoff on FW: the commit in BUILD-INFO and handoff.md, releases.tsv's commit column, LAST_COMMIT for the next freeze (provenance-ok: handoff is the kit's own step and artifact name)
printf '# step\trc\tstarted\tended\tlog\n' > "$FW/w/steps.tsv"
for s in $(plan_for host); do [[ $s == handoff ]] || steps_record "$FW/w/steps.tsv" "$s" 0 2026-12-04T00:00:00Z 2026-12-04T00:00:01Z "$FW/l/x.log"; done
rec_write "$REC" && vrf > /dev/null 2>&1
(env RELEASE_STATE_DIR="$T/ho-state" DRY=0 MODE=host VERSION=0.3.0-dev.29 TAG=dev29 PFX=pf286-dev29- W="$FW/w" L="$FW/l" DIST_CHANNEL=rc MIN_CLIENT=0.3.0-dev.28 \
  CREATED=2026-12-04T00:00:00Z PUBLISHED=2026-12-04T00:00:00Z LAST_VERSION=0.3.0-dev.28 LAST_COMMIT="$FR_C1" bash "$FRK/lib/steps/handoff.sh") > "$T/ho.out" 2>&1
ok 'handoff：BUILD-INFO 与 handoff.md 写出提交、主题与相对上次提交的改动，核心验证写明复用的记录' bash -c '
  grep -qx "commit=$2" "$1/BUILD-INFO" && grep -q "提交 \`$2\`（second）" "$1/handoff.md" && grep -q "提交 $3）：1 个文件（M 1" "$1/handoff.md" &&
  grep -q "10 项：10 项复用自 \`${2:0:12}\`" "$1/handoff.md"' _ "$FW/w" "$FR_C2" "$FR_C1"
ok 'handoff：releases.tsv 第 6 列是提交，last-release.env 记 LAST_COMMIT（不再记 pf 制品）' bash -c '
  [[ $(tail -n 1 "$1/releases.tsv" | cut -f6) == "$2" ]] && grep -qx "LAST_COMMIT=$2" "$1/last-release.env" && ! grep -q LAST_PF "$1/last-release.env"' _ "$T/ho-state" "$FR_C2"
ok 'handoff：BUILD-INFO 的 channel 是分发频道，三个平台的 Bundle 行与 minClient；没有镜像与安装包' bash -c '
  grep -q "^bundle=0.3.0-dev.29 channel=rc mode=host$" "$1/BUILD-INFO" && grep -q "^bundle\.darwin-arm64=" "$1/BUILD-INFO" && grep -q "min-client=0.3.0-dev.28" "$1/BUILD-INFO" &&
  ! grep -q "^base\.\|^image\.\|^installer=\|^caddy=" "$1/BUILD-INFO" && grep -q "^| 主机 Bundle linux-arm64 | .*/channels/rc/bundle/linux-arm64/0.3.0-dev.29/polyforge-host-0.3.0-dev.29-linux-arm64.tar" "$1/handoff.md"' _ "$FW/w"
ok 'handoff：host 列出共享 AIHub 的两个镜像存档与部署包（aihub/<arch>）' bash -c '
  grep -q "^| 共享 AIHub 镜像 amd64（.*/channels/rc/aihub/amd64/polyforge-aihub-0.3.0-dev.29-amd64.tar.zst" "$1/handoff.md" &&
  grep -q "^| 共享 AIHub 镜像 arm64（.*/channels/rc/aihub/arm64/polyforge-aihub-0.3.0-dev.29-arm64.tar.zst" "$1/handoff.md" &&
  grep -q "^| 共享 AIHub 部署包 | .*/channels/rc/aihub/{amd64,arm64}/polyforge-aihub-deploy-0.3.0-dev.29.tar.gz" "$1/handoff.md"' _ "$FW/w"

# precheck.sh on the fake checkout: check 6 builds the page and scans it
printf 'const s = "主机";\n' > "$VS/page.js"
PCG_OUT=$(env PATH="$VS/bin:$PATH" VS="$VS" bash "$FRK/precheck.sh" --work "$T/pcg" 2>&1)
ok 'precheck：第 6 项构建页面后扫禁用字样（干净的页面通过）' bash -c '[[ $1 == *"PASS  6 页面禁用字样"* ]]' _ "$PCG_OUT"
printf 'const s = "工作站"; crypto.randomUUID();\n' > "$VS/page.js"
PCG_OUT=$(env PATH="$VS/bin:$PATH" VS="$VS" bash "$FRK/precheck.sh" --work "$T/pcg2" 2>&1)
ok 'precheck：页面 JS 含禁用字样 → 第 6 项 FAIL，列出每个字样（冻结前就拦住）' bash -c '
  [[ $1 == *"FAIL  6 页面禁用字样"* ]] && grep -q "含「工作站」" "$2/6.log" && grep -q "含「randomUUID」" "$2/6.log"' _ "$PCG_OUT" "$T/pcg2"
# preflight's gate result (gate_result_check): the local gate's signed result of the frozen commit, verified with the
# pinned key; here a throwaway pair stands in for it
GR=$T/gate-result
mkdir -p "$GR/records"
openssl genpkey -algorithm ed25519 -out "$GR/key.pem" 2> /dev/null && openssl pkey -in "$GR/key.pem" -pubout -out "$GR/pub.pem" 2> /dev/null
openssl genpkey -algorithm ed25519 2> /dev/null | openssl pkey -pubout -out "$GR/other.pem" 2> /dev/null
gr_record() {   # gr_record COMMIT RC: a release run's record of COMMIT, every group of the repository's groups.tsv, one item each
  { printf 'commit\t%s\nlock\tx\nnode\tv24\nnpm\t11\ngo\tgo version go1.26 linux/amd64\nplaywright\t1 -\nenv.umask\t0022\n' "$1"
    printf 'recorded\t2026-12-10T00:00:00Z\nwork\t/gate-work\nrelease\tyes\n'
    awk -F '\t' '$1 == "group" && $2 != "prep" { print $2 }' "$REPO/tools/gate/groups.tsv" > "$GR/groups"
    while read -r g; do printf 'group\t%s\tfp\trun\n' "$g"; done < "$GR/groups"
    while read -r g; do printf 'item\t%s.x\t%s\t/l\trun\n' "$g" "$2"; done < "$GR/groups"; } > "$GR/records/$1.txt"
}
gr_sign() { rm -f "$GR/records/$1.result"; node "$REPO/tools/gate/result.mjs" sign "$GR/records/$1.txt" "$GR/records/$1.result" < "$GR/key.pem"; }
grc() { RELEASE_GATE_RECORDS=$GR/records bash -c '. "$1"; GATE_RECORDS=$RELEASE_GATE_RECORDS gate_result_check "$2" "$3"' _ "$LIB/common.sh" "$@"; }
no 'gate_result_check：没有签名结果 → 拒绝' grc "$FR_C2" "$GR/pub.pem"
ok 'gate_result_check：没有结果时说出要跑 tools/gate/gate.sh --release' bash -c '[[ $1 == *"tools/gate/gate.sh --release"* ]]' _ "$(grc "$FR_C2" "$GR/pub.pem" 2>&1)"
gr_record "$FR_C2" 0 && gr_sign "$FR_C2"
ok 'gate_result_check：本提交的签名结果、全部组、全部 0 → 通过' grc "$FR_C2" "$GR/pub.pem"
no 'gate_result_check：别的钥匙的公钥 → 拒绝' grc "$FR_C2" "$GR/other.pem"
sed -i 's/^item G8\.x 0 run$/item G8.x 1 run/' "$GR/records/$FR_C2.result"
no 'gate_result_check：结果改过（一项改成 1）→ 拒绝（签名不对）' grc "$FR_C2" "$GR/pub.pem"
cp "$GR/records/$FR_C2.txt" "$GR/c1.txt" && sed -i "s/^commit\t.*/commit\t$FR_C1/" "$GR/c1.txt" && rm -f "$GR/records/$FR_C2.result" &&
  node "$REPO/tools/gate/result.mjs" sign "$GR/c1.txt" "$GR/records/$FR_C2.result" < "$GR/key.pem"
no 'gate_result_check：别的提交的结果放在本提交名下 → 拒绝' grc "$FR_C2" "$GR/pub.pem"
gr_record "$FR_C2" 1 && gr_sign "$FR_C2"
no 'gate_result_check：签名对，但有失败项 → 拒绝' grc "$FR_C2" "$GR/pub.pem"
ok 'preflight：发布（非演练）要求本地门禁的签名结果，钉住的公钥是发版签名公钥' bash -c '
  grep -q "verdict .提交有本地门禁的有效签名结果" "$1" && grep -q "pinned_gate_key" "$1"' _ "$LIB/steps/preflight.sh"
eq '只发主页（stage --site-only）：实跑与 dry-run 都核对本地门禁的签名结果' 2 grep -cF 'gate_result_check "$(release_head)" "$GATE_PUBKEY"' "$LIB/steps/stage.sh"
eq 'tools/gate/release-public.pem 的 key id 是 DEV_KEY_ID' "$DEV_KEY_ID" key_id "$REPO/tools/gate/release-public.pem" dev
mkdir -p "$T/page/assets"; echo 'ok' > "$T/page/assets/a.js"
ok 'page_text_scan：干净的页面 JS → 通过' page_text_scan "$T/page"
no 'page_text_scan：没有 assets → 失败（页面没构建）' page_text_scan "$T/nowhere"
ok 'bundle-check 用同一个页面扫描（precheck 冻结前已跑过）' grep -q 'page_text_scan "$x/web"' "$LIB/steps/bundle-check.sh"
ok 'preflight：检查发布 worktree 干净、detached、HEAD = --commit；不再有 pf 输入' bash -c '
  grep -q "verdict .发布 worktree 干净" "$1" && grep -q "checkout_detached" "$1" && grep -q "head_is \"\$WANT_COMMIT\"" "$1" && ! grep -q "pf_input\|PF_KIND" "$1"' _ "$LIB/steps/preflight.sh"
ok 'verify-mac.py：发布包在冻结提交的 apps/desktop/release，asar 取自根 node_modules（workspaces 安装）' bash -c '
  grep -qF "{APPS}/desktop/release" "$1" && grep -qF "{W}/source/node_modules/.bin/asar" "$1" && ! grep -q "source/client" "$1"' _ "$LIB/smoke/verify-mac.py"
ok '运行上下文不再有 pf 输入（PF_KIND、PF_ARG、LAST_PF_*），有 WANT_COMMIT 与 LAST_COMMIT' bash -c '
  [[ " ${0} " != *" PF_KIND "* && " ${0} " != *" LAST_PF_DIR "* && " ${0} " == *" WANT_COMMIT "* && " ${0} " == *" LAST_COMMIT "* ]]' "${CONTEXT_VARS[*]}"
ok '发布工具不再引用 $V、PF_REPO、FREEZE_DIRS（P = W/source/apps，APPS = 本 checkout 的 apps/）' bash -c '
  ! grep -rnE "\\\$V\b|\\\$\{V\}|PF_REPO|FREEZE_DIRS" "$1" --include="*.sh" --exclude=run-tests.sh --exclude-dir=state' _ "$KIT"

printf '\n通过 %d，失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
