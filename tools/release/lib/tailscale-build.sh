# shellcheck shell=bash
# The build module takes over tailscale.com's own go.mod and go.sum. ts_omit_logtail: the shipped node sends no logs.
tailscale_build() {
  local version=$1 out=$2 work src rc=0
  rm -rf -- "$out" && mkdir -p -- "$out" || return 1
  work=$(mktemp -d "${TMPDIR:-/tmp}/pf-tailscale-build.XXXXXX") || return 1
  (
    set -e
    cd "$work"
    GOWORK=off go mod download "tailscale.com@v$version"
    src=$(GOWORK=off go list -m -f {{.Dir}} "tailscale.com@v$version")
    cp -- "$src/go.mod" go.mod && sed -i '1s/module tailscale.com/module pf.tailscale.build/' go.mod
    printf '\nrequire tailscale.com v%s\n' "$version" >> go.mod
    : > go.sum
    GOWORK=off go mod download tailscale.com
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
