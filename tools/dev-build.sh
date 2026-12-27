#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: tools/dev-build.sh host --min-client VERSION [--version VERSION] [--base-version VERSION] [--os linux|darwin] [--arch amd64|arm64]' >&2
  echo '       [--runtime-tarball FILE] [--hostop FILE] (Darwin requires --arch arm64 --runtime-tarball FILE --pf-pty FILE)' >&2
  echo '       tools/dev-build.sh client [--os linux|darwin] [--app-release VERSION] [--rcodesign FILE] [--dmg-tools DIR]' >&2
  echo '       (client: the local dev client; --os defaults to this machine;' >&2
  echo '        off macOS a darwin build needs --rcodesign/--dmg-tools or the RCODESIGN/PF_DMG_TOOLS variables)' >&2
  echo '       tools/dev-build.sh android [--version X.Y.Z-dev.YYYYMMDD.N]' >&2
  echo '       tools/dev-build.sh aihub [--version X.Y.Z-dev.YYYYMMDD.N]' >&2
  exit 2
}

[[ ${1:-} == host || ${1:-} == client || ${1:-} == android || ${1:-} == aihub ]] || usage
mode=$1
shift
if [[ $mode == android ]]; then
  fixed_version=''
  while (( $# )); do
    [[ $# -ge 2 && -n $2 && $2 != --* ]] || usage
    case $1 in
      --version) fixed_version=$2 ;;
      *) usage ;;
    esac
    shift 2
  done
  repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
  cd "$repo"
  unset NODE_ENV TAR_OPTIONS
  android_env=${ANDROID_ENV:-$HOME/.local/pf286-android-env.sh}
  if [[ -z ${ANDROID_HOME:-} && -f $android_env ]]; then
    # shellcheck source=/dev/null
    . "$android_env"
  fi
  if [[ -n $fixed_version ]]; then
    version=$(node --input-type=module -e '
      import { parseReleasePayloadVersion } from "./packages/contract/src/release-order.mjs";
      if (parseReleasePayloadVersion(process.argv[1])?.kind !== "dev") throw new Error(`not a dev version: ${process.argv[1]}`);
      console.log(process.argv[1]);' "$fixed_version")
  else
    base=$(node --input-type=module -e '
      import { readFileSync } from "node:fs"; import { parseReleasePayloadVersion } from "./packages/contract/src/release-order.mjs";
      const m = /versionName = devBuild\?\.versionName \?: "([^"]+)"/.exec(readFileSync("apps/android/app/build.gradle.kts", "utf8"));
      const p = m && parseReleasePayloadVersion(m[1]);
      if (!p) throw new Error("apps/android/app/build.gradle.kts has no default versionName");
      console.log(p.anchor.split("-")[0]);')
    version=$(node "$repo/tools/release/lib/dev-channel-version.mjs" "$base" "$(date -u +%Y%m%d)")
  fi
  # shellcheck source=tools/release/lib/android-source.sh
  . "$repo/tools/release/lib/android-source.sh"
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  (cd apps/android && ./build-aar.sh)
  android_snapshot apps/android "$work/android" || { printf '安卓源码快照失败\n' >&2; exit 1; }
  out=$HOME/.polyforge/dev-builds/android
  apk=polyforge-android-$version-arm64.apk
  snap=polyforge-android-$version-src.tar.gz
  tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C "$work" -cf - android | gzip -n > "$work/$snap"
  (cd apps/android && ./gradlew --offline --no-daemon --console=plain -Ppf.devVersion="$version" :app:testDebugUnitTest :app:assembleDebug)
  install -m 0644 apps/android/app/build/outputs/apk/debug/app-debug.apk "$work/$apk"
  (cd "$work" && sha256sum "$apk") > "$work/$apk.sha256"
  digest=$(node "$repo/tools/release/lib/content-digest.mjs" android "$work/$apk" "$work/$snap")
  printf '%s  %s\n' "$digest" "$apk" > "$work/$apk.content-digest"
  mkdir -p "$out"
  install -m 0644 "$work/$apk" "$work/$snap" "$work/$apk.sha256" "$work/$apk.content-digest" "$out/"
  echo "$out/$apk"
  echo "安卓开发版 $version（未上频道）"
  exit 0
fi
if [[ $mode == aihub ]]; then
  fixed_version=''
  while (( $# )); do
    [[ $# -ge 2 && -n $2 && $2 != --* ]] || usage
    case $1 in
      --version) fixed_version=$2 ;;
      *) usage ;;
    esac
    shift 2
  done
  repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
  cd "$repo"
  unset NODE_ENV TAR_OPTIONS
  # shellcheck source=tools/release/lib/aihub-build.sh
  . "$repo/tools/release/lib/aihub-build.sh"
  if [[ -n $fixed_version ]]; then
    version=$(node --input-type=module -e '
      import { parseReleasePayloadVersion } from "./packages/contract/src/release-order.mjs";
      if (parseReleasePayloadVersion(process.argv[1])?.kind !== "dev") throw new Error(`not a dev version: ${process.argv[1]}`);
      console.log(process.argv[1]);' "$fixed_version")
  else
    version=$(node "$repo/tools/release/lib/dev-channel-version.mjs" "$LINE" "$(date -u +%Y%m%d)")
  fi
  commit=$(git rev-parse HEAD)
  dirty=$(git status --porcelain -- deploy .polyforge/deploy.sh) || die '读不了工作树里 deploy/ 的改动'; [[ -z $dirty ]] || die 'deploy/ 或 .polyforge/deploy.sh 有未提交改动：sql_frozen 核对的是提交，先提交或还原再打包'
  out=$HOME/.polyforge/dev-builds/aihub
  work=$(mktemp -d)
  pfx="pf286-devbuild-aihub-$version-"
  builder="pf286-devbuild-aihub-$version-builder"
  cleanup_aihub() {
    docker image rm "${pfx}aihub:arm64" "${pfx}aihub:amd64" > /dev/null 2>&1 || true
    rm -rf -- "$work"
  }
  trap cleanup_aihub EXIT
  staged=$work/out
  artifacts=$work/pf-artifact
  logs=$work/logs
  mkdir -p "$staged" "$artifacts" "$logs"
  sums=()
  for arch in "${ARCHES[@]}"; do
    mkdir -p "$artifacts/linux-$arch"
    env CGO_ENABLED=0 GOOS=linux GOARCH="$arch" make -C "$repo" dev-build \
      VERSION="v$version" COMMIT="$commit" OUT="$artifacts/linux-$arch/aihub" > "$logs/aihub-build-linux-$arch.log" 2>&1 ||
      die "aihub linux-$arch 编译失败（见 $logs/aihub-build-linux-$arch.log）"
    sums+=("linux-$arch/aihub")
  done
  (cd "$artifacts" && sha256sum "${sums[@]}" > SHA256SUMS)
  aihub_deploy_package "$repo" "$staged" "$version" "$repo" "$commit" "${RELEASE_STATE_DIR:-}" "$work/aihub-released-versions"
  aihub_build_images "$repo" "$staged" "$version" "$artifacts" "$logs" "$pfx" "$builder" "${RELEASE_HEAVY_LOCK:-/tmp/pf286-release-heavy.lock}"
  digest=$(node "$repo/tools/release/lib/content-digest.mjs" aihub "$staged/polyforge-aihub-deploy-$version.tar.gz" --source "$repo")
  files=("polyforge-aihub-deploy-$version.tar.gz")
  for arch in "${ARCHES[@]}"; do
    files+=("polyforge-aihub-$version-$arch.tar.zst" "polyforge-aihub-$version-$arch.json")
  done
  for f in "${files[@]}"; do
    (cd "$staged" && sha256sum "$f" > "$f.sha256")
    printf '%s  %s\n' "$digest" "$f" > "$staged/$f.content-digest"
  done
  mkdir -p "$out"
  for f in "${files[@]}"; do
    install -m 0644 "$staged/$f" "$staged/$f.sha256" "$staged/$f.content-digest" "$out/"
  done
  echo "$out/polyforge-aihub-deploy-$version.tar.gz"
  for arch in "${ARCHES[@]}"; do echo "$out/polyforge-aihub-$version-$arch.tar.zst"; done
  echo "共享 AIHub 开发版 $version（未上频道）"
  exit 0
fi
if [[ $mode == client ]]; then
  os='' rcodesign='' dmg_tools='' app_release=''
  while (( $# )); do
    [[ $# -ge 2 && -n $2 && $2 != --* ]] || usage
    case $1 in
      --os) os=$2 ;;
      --rcodesign) rcodesign=$(realpath -- "$2") ;;
      --dmg-tools) dmg_tools=$(realpath -- "$2") ;;
      --app-release) app_release=$2 ;;
      *) usage ;;
    esac
    shift 2
  done
  repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
  cd "$repo"
  unset NODE_ENV TAR_OPTIONS
  # The app's release name (menu 检查更新… compares it): the dev version.
  client_version=$(node -p 'require("./apps/desktop/package.json").version')
  out=$HOME/.polyforge/dev-builds/client
  if [[ -n $app_release ]]; then
    app_release=$(node --input-type=module -e '
      import { parseReleasePayloadVersion } from "./packages/contract/src/release-order.mjs";
      const version = process.argv[1];
      if (parseReleasePayloadVersion(version)?.kind !== "dev") throw new Error(`not a dev version: ${version}`);
      console.log(version);
    ' "$app_release")
  else
    app_release=$(node "$repo/tools/release/lib/dev-channel-version.mjs" "$client_version" "$(date -u +%Y%m%d)")
  fi
  case ${os:-$(uname -s)} in
    Darwin|darwin) os=darwin ;;
    Linux|linux) os=linux ;;
    *) usage ;;
  esac
  # The local dev client has its own appId, productName and Electron userData directory, so it runs beside the
  # channel client.
  pkg_env=(env -u PF_CLIENT_SIGN_IDENTITY -u APPLE_KEYCHAIN_PROFILE "PF_APP_RELEASE=$app_release" "PF_CLIENT_DEV=1")
  rcodesign=${rcodesign:-${RCODESIGN:-}}
  dmg_tools=${dmg_tools:-${PF_DMG_TOOLS:-}}
  if [[ $os == darwin && $(uname -s) == Linux ]]; then
    [[ -n $rcodesign && -n $dmg_tools ]] ||
      { printf 'Linux 上出 Mac 客户端需要 --rcodesign 与 --dmg-tools（或 RCODESIGN/PF_DMG_TOOLS，见 apps/desktop/README.md）\n' >&2; exit 1; }
  fi
  [[ -z $rcodesign ]] || pkg_env+=("RCODESIGN=$rcodesign")
  [[ -z $dmg_tools ]] || pkg_env+=("PF_DMG_TOOLS=$dmg_tools")
  # Build in a throwaway tree: the developer's node_modules may carry native .node builds from install scripts, which
  # electron-vite would bundle into the app; clean deps as snapshot_deps does, leaving the source tree untouched.
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  tree=$work/tree
  mkdir -p "$tree"
  tar -C "$repo" --exclude='./.git' --exclude='node_modules' --exclude='./apps/desktop/release' \
    --exclude='./apps/desktop/.cache' --exclude='./apps/desktop/out' --exclude='./test-results' -cf - . | tar -xf - -C "$tree"
  (cd "$tree" && npm ci --include=dev --ignore-scripts --no-audit --no-fund)
  if [[ ! -e $tree/apps/desktop/node_modules/electron ]]; then
    mkdir -p "$tree/apps/desktop/node_modules"
    ln -s ../../../node_modules/electron "$tree/apps/desktop/node_modules/electron"
  fi
  (cd "$tree/apps/desktop" && node node_modules/electron/install.js)
  check=(node "$tree/tools/release/lib/client-package-check.mjs")
  [[ -z $dmg_tools ]] || check+=(--dmg-tools "$dmg_tools")
  case $os in
    darwin)
      (cd "$tree/apps/desktop" && "${pkg_env[@]}" npm run package:mac)
      built=$tree/apps/desktop/release/polyforge-client_${client_version}_mac_arm64-adhoc
      delivered=Polyforge-$app_release-arm64
      "${check[@]}" "$built.dmg"
      mkdir -p -- "$out"
      cp -- "$built.dmg" "$out/$delivered.dmg"
      (cd "$out" && sha256sum "$delivered.dmg") > "$out/$delivered.dmg.sha256"
      if [[ -n $dmg_tools ]]; then
        digest=$(node "$repo/tools/release/lib/content-digest.mjs" mac-app "$out/$delivered.dmg" --dmg-tools "$dmg_tools")
      else
        digest=$(node "$repo/tools/release/lib/content-digest.mjs" mac-app "$out/$delivered.dmg")
      fi
      printf '%s  %s\n' "$digest" "$delivered.dmg" > "$out/$delivered.dmg.content-digest"
      rm -f -- "$built.zip" "$built.zip.blockmap" "$built.dmg" "$built.dmg.sha256"
      ;;
    linux)
      [[ $(uname -s) == Linux ]] || usage
      (cd "$tree/apps/desktop" && "${pkg_env[@]}" npm run package:linux)
      built=$tree/apps/desktop/release/polyforge-client_${client_version}_amd64.tar.gz
      delivered=Polyforge-$app_release-linux-amd64.tar.gz
      "${check[@]}" "$built"
      mkdir -p -- "$out"
      cp -- "$built" "$out/$delivered"
      (cd "$out" && sha256sum "$delivered") > "$out/$delivered.sha256"
      digest=$(node "$repo/tools/release/lib/content-digest.mjs" linux-client "$out/$delivered")
      printf '%s  %s\n' "$digest" "$delivered" > "$out/$delivered.content-digest"
      rm -f -- "$built"
      ;;
  esac
  echo "$out/$delivered"
  echo "客户端开发版 $app_release（未上频道）"
  exit 0
fi
os=linux arch='' base='' min_client='' runtime_tarball='' hostop='' pf_pty='' fixed_version=''
while (( $# )); do
  [[ $# -ge 2 && -n $2 && $2 != --* ]] || usage
  case $1 in
    --os) os=$2 ;;
    --arch) arch=$2 ;;
    --pf-pty) pf_pty=$(realpath -- "$2") ;;
    --base-version) base=$2 ;;
    --min-client) min_client=$2 ;;
    --version) fixed_version=$2 ;;
    --runtime-tarball) runtime_tarball=$(realpath -- "$2") ;;
    --hostop) hostop=$(realpath -- "$2") ;;
    *) usage ;;
  esac
  shift 2
done
[[ -n $min_client && $(uname -s) == Linux ]] || usage
case $os in
  linux)
    [[ -z $pf_pty ]] || usage
    if [[ -z $arch ]]; then
      case $(uname -m) in
        x86_64) arch=amd64 ;;
        aarch64) arch=arm64 ;;
        *) usage ;;
      esac
    fi ;;
  darwin) [[ $arch == arm64 && -f $pf_pty && -n $runtime_tarball ]] || usage ;;
  *) usage ;;
esac
case $arch in
  amd64) node_arch=x64 ;;
  arm64) node_arch=arm64 ;;
  *) usage ;;
esac
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo"
unset NODE_ENV TAR_OPTIONS
pin=$arch
[[ $os == linux ]] || pin=$os-$arch
node_sha=$(node -p 'require("./apps/station/bundle/runtime.json").sha256[process.argv[1]]' "$pin")
[[ $node_sha =~ ^[0-9a-f]{64}$ ]] || { printf 'Missing pinned Node archive SHA-256 (%s)\n' "$pin" >&2; exit 1; }
commit=$(git rev-parse HEAD)
if [[ -z $base ]]; then
  tag=$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$commit")
  base=${tag#v}
fi
out=$HOME/.polyforge/dev-builds/host
base=$(node --input-type=module -e '
  import { parseReleasePayloadVersion } from "./packages/contract/src/release-order.mjs";
  const [baseInput, minClient] = process.argv.slice(1);
  const baseParsed = parseReleasePayloadVersion(baseInput);
  if (!baseParsed) throw new Error(`Invalid --base-version: ${baseInput}`);
  if (!parseReleasePayloadVersion(minClient)) throw new Error("Invalid --min-client version");
  console.log(baseParsed.anchor.split("-")[0]);
' "$base" "$min_client")
if [[ -n $fixed_version ]]; then
  version=$(node --input-type=module -e '
    import { parseReleasePayloadVersion } from "./packages/contract/src/release-order.mjs";
    const version = process.argv[1];
    if (parseReleasePayloadVersion(version)?.kind !== "dev") throw new Error(`not a dev version: ${version}`);
    console.log(version);
  ' "$fixed_version")
else
  version=$(node "$repo/tools/release/lib/dev-channel-version.mjs" "$base" "$(date -u +%Y%m%d)")
fi

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
artifact=$work/pf-artifact
runtime=$work/runtime
mkdir -p -- "$artifact" "$runtime/bin"
if [[ -z $hostop ]]; then
  hostop=$work/hostop.mjs
  node apps/hostop/build.mjs "$hostop"
fi
node_version=$(node -p 'require("./apps/station/bundle/runtime.json").version')
node_dir=node-v$node_version-$os-$node_arch
if [[ -z $runtime_tarball ]]; then
  runtime_tarball=$work/$node_dir.tar.xz
  curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    -o "$runtime_tarball" "https://nodejs.org/dist/v$node_version/$node_dir.tar.xz"
fi
actual_sha=$(sha256sum < "$runtime_tarball")
[[ ${actual_sha%% *} == "$node_sha" ]] || { printf 'Node archive SHA-256 mismatch (%s)\n' "$arch" >&2; exit 1; }
compression=--xz
if [[ $os == darwin ]]; then
  compression=--gzip
  cp -- "$pf_pty" "$artifact/pf-pty"
fi
tar --extract "$compression" --file "$runtime_tarball" -C "$runtime" --strip-components=1 -- "$node_dir/bin/node" "$node_dir/LICENSE"

# The host tar's embedded Tailscale node: Linux downloads the release apps/station/bundle/tailscale.json pins (the
# same pkgs.tailscale.com archive and LICENSE at that tag common.sh's tailscale_dir verifies against); darwin
# cross-builds tailscale and tailscaled from that version's own module source (tailscale_build, the same build
# common.sh's tailscale_source_dir runs; ts_omit_logtail drops the logtail dependency), the LICENSE coming from
# the same module. Both unpack into the three files the packer takes.
tailscale=$work/tailscale
mkdir -p -- "$tailscale"
if [[ $os == linux ]]; then
  ts_version=$(node -p 'require("./apps/station/bundle/tailscale.json").version')
  ts_name=tailscale_${ts_version}_${arch}
  ts_sha=$(node -p 'require("./apps/station/bundle/tailscale.json").sha256[process.argv[1]]' "$arch")
  ts_license_sha=$(node -p 'require("./apps/station/bundle/tailscale.json").sha256.license')
  [[ $ts_sha =~ ^[0-9a-f]{64}$ && $ts_license_sha =~ ^[0-9a-f]{64}$ ]] || { printf 'Missing pinned Tailscale SHA-256 (%s)\n' "$arch" >&2; exit 1; }
  curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    -o "$work/$ts_name.tgz" "https://pkgs.tailscale.com/stable/$ts_name.tgz"
  actual_sha=$(sha256sum < "$work/$ts_name.tgz")
  [[ ${actual_sha%% *} == "$ts_sha" ]] || { printf 'Tailscale archive SHA-256 mismatch (%s)\n' "$arch" >&2; exit 1; }
  curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    -o "$tailscale/LICENSE" "https://raw.githubusercontent.com/tailscale/tailscale/v$ts_version/LICENSE"
  actual_sha=$(sha256sum < "$tailscale/LICENSE")
  [[ ${actual_sha%% *} == "$ts_license_sha" ]] || { printf 'Tailscale LICENSE SHA-256 mismatch\n' >&2; exit 1; }
  tar --extract --gzip --file "$work/$ts_name.tgz" -C "$tailscale" --strip-components=1 -- "$ts_name/tailscale" "$ts_name/tailscaled"
else
  ts_version=$(node -p 'require("./apps/station/bundle/tailscale.json").version')
  # The same build the kit's tailscale_source_dir runs (tools/release/lib/tailscale-build.sh, one function).
  # shellcheck source=tools/release/lib/tailscale-build.sh
  . "$repo/tools/release/lib/tailscale-build.sh"
  tailscale_build "$ts_version" "$tailscale"
  chmod 0755 -- "$tailscale/tailscale" "$tailscale/tailscaled" && chmod 0644 -- "$tailscale/LICENSE"
fi

node apps/pf/scripts/build.mjs --outfile "$artifact/pf" --version "$version" --commit "$commit"
GOWORK=off CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -buildvcs=false -o "$artifact/aihub" ./cmd/aihub
git archive "$commit" workflows skills/polyforge skills/output-format skills/lane-authoring skills/ticket-talk skills/polyforge-feedback skills/project-onboarding | tar -x -C "$artifact"
npm run build:web -w polyforge-client -- --outDir "$work/web"
node apps/station/bundle/native-package.mjs --unsigned --os "$os" --arch "$arch" --version "$version" --min-client "$min_client" \
  --pf-artifact "$artifact" --runtime "$runtime" --tailscale "$tailscale" --web "$work/web" \
  --hostop "$hostop" --out "$out"
host_tar=polyforge-host-$version-$os-$arch.tar
digest=$(node "$repo/tools/release/lib/content-digest.mjs" native-host "$out/$host_tar")
printf '%s  %s\n' "$digest" "$host_tar" > "$out/$host_tar.content-digest"
node --input-type=module -e '
  import { existsSync, readdirSync, rmSync } from "node:fs";
  import { join } from "node:path";
  import { compareReleaseVersions, parseReleasePayloadVersion } from "./packages/contract/src/release-order.mjs";
  const [out, os] = process.argv.slice(1);
  if (!existsSync(out)) process.exit(0);
  const re = new RegExp(`^polyforge-host-(.+)-${os}-(?:amd64|arm64)\\.tar$`);
  const found = [];
  for (const file of readdirSync(out)) {
    const m = re.exec(file);
    if (!m || !existsSync(join(out, `${file}.sha256`))) continue;
    const p = parseReleasePayloadVersion(m[1]);
    if (p?.kind === "dev") found.push({ file, version: m[1] });
  }
  found.sort((a, b) => compareReleaseVersions(b.version, a.version) || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
  for (const { file } of found.slice(3)) {
    rmSync(join(out, file), { force: true });
    rmSync(join(out, `${file}.sha256`), { force: true });
    rmSync(join(out, `${file}.content-digest`), { force: true });
  }
' "$out" "$os"
