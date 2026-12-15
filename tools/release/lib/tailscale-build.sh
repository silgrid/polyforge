# shellcheck shell=bash
# lib/tailscale-build.sh: the darwin Tailscale build, sourced by lib/common.sh and by tools/dev-build.sh (the dev
# host build ships the same node the kit's tailscale_source_dir does; a dev checkout keeps this file beside both).
# tailscale_build VERSION DIR: cross-build the darwin/arm64 tailscale and tailscaled from the tailscale.com module
# VERSION, plus that module source's LICENSE, into DIR (the caller moves it into place; nothing half-built is kept).
# The build module copies the tailscale.com module's own go.mod/go.sum — so its release's own requirements, verified
# against its go.sum, are the inputs — and builds with the ts_omit_logtail tag the shipped node uses (no logtail).
tailscale_build() {
  local version=$1 out=$2 work src rc=0
  rm -rf -- "$out" && mkdir -p -- "$out" || return 1
  work=$(mktemp -d "${TMPDIR:-/tmp}/pf-tailscale-build.XXXXXX") || return 1
  (
    set -e
    cd "$work"
    GOWORK=off go mod download "tailscale.com@v$version"   # module-less: fills the module cache
    src=$(GOWORK=off go list -m -f {{.Dir}} "tailscale.com@v$version")
    cp -- "$src/go.mod" go.mod && sed -i '1s/module tailscale.com/module pf.tailscale.build/' go.mod
    printf '\nrequire tailscale.com v%s\n' "$version" >> go.mod
    : > go.sum
    GOWORK=off go mod download tailscale.com                 # in the module: records the module's own .mod/.zip hashes
    cp go.sum own.sum
    cp -- "$src/go.sum" go.sum && cat own.sum >> go.sum && sort -u go.sum -o go.sum
    cp -- "$src/LICENSE" "$out/LICENSE"
    for cmd in tailscale tailscaled; do
      GOWORK=off GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -tags ts_omit_logtail -trimpath \
        -o "$out/$cmd" "tailscale.com/cmd/$cmd"
    done
  ) || rc=$?
  rm -rf -- "$work"
  return "$rc"
}
