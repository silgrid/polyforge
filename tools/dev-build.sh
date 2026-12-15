#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: tools/dev-build.sh host --min-client VERSION [--base-version VERSION] [--os linux|darwin] [--arch amd64|arm64]' >&2
  echo '       [--runtime-tarball FILE] [--hostop FILE] (Darwin requires --arch arm64 --runtime-tarball FILE --pf-pty FILE)' >&2
  exit 2
}

[[ ${1:-} == host ]] || usage
shift
os=linux arch='' base='' min_client='' runtime_tarball='' hostop='' pf_pty=''
while (( $# )); do
  [[ $# -ge 2 && -n $2 && $2 != --* ]] || usage
  case $1 in
    --os) os=$2 ;;
    --arch) arch=$2 ;;
    --pf-pty) pf_pty=$(realpath -- "$2") ;;
    --base-version) base=$2 ;;
    --min-client) min_client=$2 ;;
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
version=$(node --input-type=module -e '
  import { parseHostVersion, parseReleasePayloadVersion } from "./packages/contract/src/versions.ts";
  if (!parseReleasePayloadVersion(process.argv[2])) throw new Error("Invalid --min-client version");
  const version = `${process.argv[1]}-local.${new Date().toISOString().replace(/[-:]/g, "").slice(0, 13)}`;
  if (!parseHostVersion(version)) throw new Error(`not a host version: ${version}`);
  console.log(version);
' "$base" "$min_client")
out=$HOME/.polyforge/dev-builds/host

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

# The host tar's embedded Tailscale node on Linux: the release apps/station/bundle/tailscale.json pins (the same
# pkgs.tailscale.com archive and LICENSE at that tag common.sh's tailscale_dir verifies against), unpacked into the
# three files the packer takes.
tailscale=''
if [[ $os == linux ]]; then
  ts_version=$(node -p 'require("./apps/station/bundle/tailscale.json").version')
  ts_name=tailscale_${ts_version}_${arch}
  ts_sha=$(node -p 'require("./apps/station/bundle/tailscale.json").sha256[process.argv[1]]' "$arch")
  ts_license_sha=$(node -p 'require("./apps/station/bundle/tailscale.json").sha256.license')
  [[ $ts_sha =~ ^[0-9a-f]{64}$ && $ts_license_sha =~ ^[0-9a-f]{64}$ ]] || { printf 'Missing pinned Tailscale SHA-256 (%s)\n' "$arch" >&2; exit 1; }
  tailscale=$work/tailscale
  mkdir -p -- "$tailscale"
  curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    -o "$work/$ts_name.tgz" "https://pkgs.tailscale.com/stable/$ts_name.tgz"
  actual_sha=$(sha256sum < "$work/$ts_name.tgz")
  [[ ${actual_sha%% *} == "$ts_sha" ]] || { printf 'Tailscale archive SHA-256 mismatch (%s)\n' "$arch" >&2; exit 1; }
  curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    -o "$tailscale/LICENSE" "https://raw.githubusercontent.com/tailscale/tailscale/v$ts_version/LICENSE"
  actual_sha=$(sha256sum < "$tailscale/LICENSE")
  [[ ${actual_sha%% *} == "$ts_license_sha" ]] || { printf 'Tailscale LICENSE SHA-256 mismatch\n' >&2; exit 1; }
  tar --extract --gzip --file "$work/$ts_name.tgz" -C "$tailscale" --strip-components=1 -- "$ts_name/tailscale" "$ts_name/tailscaled"
fi

node apps/pf/scripts/build.mjs --outfile "$artifact/pf" --version "$version" --commit "$commit"
GOWORK=off CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -o "$artifact/aihub" ./cmd/aihub
git archive "$commit" workflows skills/polyforge skills/output-format skills/lane-authoring | tar -x -C "$artifact"
npm run build:web -w polyforge-client -- --outDir "$work/web"
ts_args=()
[[ -z $tailscale ]] || ts_args=(--tailscale "$tailscale")
node apps/station/bundle/native-package.mjs --unsigned --os "$os" --arch "$arch" --version "$version" --min-client "$min_client" \
  --pf-artifact "$artifact" --runtime "$runtime" "${ts_args[@]}" --web "$work/web" \
  --hostop "$hostop" --out "$out" --prune-dev
