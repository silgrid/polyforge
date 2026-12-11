#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: tools/dev-build.sh host --min-client VERSION [--base-version VERSION] [--arch amd64|arm64]' >&2
  echo '       [--runtime-tarball FILE] [--hostop FILE]' >&2
  exit 2
}

[[ ${1:-} == host ]] || usage
shift
arch='' base='' min_client='' runtime_tarball='' hostop=''
while (( $# )); do
  [[ $# -ge 2 && -n $2 && $2 != --* ]] || usage
  case $1 in
    --arch) arch=$2 ;;
    --base-version) base=$2 ;;
    --min-client) min_client=$2 ;;
    --runtime-tarball) runtime_tarball=$(realpath -- "$2") ;;
    --hostop) hostop=$(realpath -- "$2") ;;
    *) usage ;;
  esac
  shift 2
done
[[ -n $min_client && $(uname -s) == Linux ]] || usage
if [[ -z $arch ]]; then
  case $(uname -m) in
    x86_64) arch=amd64 ;;
    aarch64) arch=arm64 ;;
    *) usage ;;
  esac
fi
case $arch in
  amd64) node_arch=x64 ;;
  arm64) node_arch=arm64 ;;
  *) usage ;;
esac
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo"
unset NODE_ENV TAR_OPTIONS
[[ -s webui/dist/index.html ]] || { echo 'Build the embedded AIHub console first: make webui-build' >&2; exit 1; }
commit=$(git rev-parse HEAD)
if [[ -z $base ]]; then
  tag=$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$commit")
  base=${tag#v}
fi
version=$(node --input-type=module -e '
  import { localHostVersion, parseReleasePayloadVersion } from "./packages/shared/src/versions.ts";
  if (!parseReleasePayloadVersion(process.argv[2])) throw new Error("Invalid --min-client version");
  console.log(localHostVersion(process.argv[1], new Date()));
' "$base" "$min_client")
out=$HOME/.polyforge/dev-builds/host
archive=$out/polyforge-host-$version-linux-$arch.tar
if [[ -e $archive || -L $archive ]]; then
  printf 'Native archive already exists: %s\n' "$archive" >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
artifact=$work/pf-artifact
runtime=$work/runtime
mkdir -p -- "$artifact" "$runtime/bin"
if [[ -z $hostop ]]; then
  hostop=$work/hostop.mjs
  node apps/workstation/hostop/build.mjs "$hostop"
fi
node_version=$(node -p 'require("./apps/workstation/bundle/runtime.json").version')
node_sha=$(node -p 'require("./apps/workstation/bundle/runtime.json").sha256[process.argv[1]]' "$arch")
node_dir=node-v$node_version-linux-$node_arch
if [[ -z $runtime_tarball ]]; then
  runtime_tarball=$work/$node_dir.tar.xz
  curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    -o "$runtime_tarball" "https://nodejs.org/dist/v$node_version/$node_dir.tar.xz"
fi
actual_sha=$(sha256sum < "$runtime_tarball")
[[ ${actual_sha%% *} == "$node_sha" ]] || { printf 'Node archive SHA-256 mismatch (%s)\n' "$arch" >&2; exit 1; }
tar --extract --xz --file "$runtime_tarball" -C "$runtime" --strip-components=1 -- "$node_dir/bin/node" "$node_dir/LICENSE"

node packages/pf-cli/scripts/build.mjs --outfile "$artifact/pf" --version "$version" --commit "$commit"
GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -o "$artifact/aihub" ./cmd/aihub
aihub_sha=$(sha256sum < "$artifact/aihub")
git archive "$commit" workflows skills/polyforge skills/output-format | tar -x -C "$artifact"
npm run build:web -w polyforge-client -- --outDir "$work/web"
node apps/workstation/bundle/native-package.mjs --unsigned --arch "$arch" --version "$version" --min-client "$min_client" \
  --pf-artifact "$artifact" --aihub-sha256 "${aihub_sha%% *}" --runtime "$runtime" --web "$work/web" \
  --hostop "$hostop" --out "$out" --prune-dev
