#!/usr/bin/env bash
# package: one native host tar per platform (PLATFORMS) from the snapshot's workstation/bundle/native-package.mjs, out of
# W/web (the page), the snapshot's service (the packer builds the station from it), W/pf-artifact/<platform> (pf, the
# AIHub, darwin's pf-pty, skills, workflows), the runtime (common.sh runtime_dir: the Node the snapshot's
# bundle/runtime.json pins, checked against its sha256) and the snapshot's hostop (hostop/build.mjs), with
# .release.json {version, platform, commit, minClient = MIN_CLIENT}; then each tar's envelope, signed by
# native-envelope.mjs (the signing key on its stdin only, sign_native):
#   W/bundle/<platform>/polyforge-host-<v>-<platform>.tar (+ .sha256)   the channel's bundle/<platform>/<v>/ file
#   W/bundle/<platform>/manifest-<v>.json                               its signed envelope, uploaded as is
# One --published for the whole run (PUBLISHED): a rerun signs the same bytes. The snapshot must still have its freeze
# fingerprint (no test or build changed it).
# --official-history: the channel's live Bundle's workflows/_official.json (live_official), so the new set's history
# keeps every official hash released before; none when the channel has no live Bundle.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
need_channel_context

check "快照指纹未变（$W/source-fingerprint.txt）" assert_snapshot "$W"
check '页面已构建（W/web/index.html）' test -s "$W/web/index.html"
# shellcheck disable=SC2016  # $1 is bash -c's
check "PUBLISHED 是本次运行的 UTC 时间（$PUBLISHED）" bash -c '[[ $1 =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]' _ "$PUBLISHED"
check "MIN_CLIENT 是发布版本（--min-client：$MIN_CLIENT）" version_valid "$MIN_CLIENT"
run rm -rf "$W/bundle"
run mkdir -p "$W/bundle"
dry || : > "$L/package.log"
run_to "$L/hostop-build.log" node "$P/workstation/hostop/build.mjs" "$W/bundle/hostop.mjs" || die "hostop 构建失败（见 $L/hostop-build.log）"
for platform in "${PLATFORMS[@]}"; do
  os=${platform%-*} arch=${platform#*-}
  history=()
  # A rehearsal's test channel has no release history to carry.
  if (( ! REHEARSAL )); then
    if dry; then note "频道 $DIST_CHANNEL 上线 $platform Bundle 的 workflows/_official.json → W/official-history-$platform.json，有就传 --official-history"
    else
      live_official "$MIRROR_ROOT" "$DIST_CHANNEL" "$platform" "$W/official-history-$platform.json" ||
        die "读不出频道 $DIST_CHANNEL 上线 $platform Bundle 的官方车道表"
      [[ ! -f $W/official-history-$platform.json ]] || history=(--official-history "$W/official-history-$platform.json")
    fi
  fi
  runtime=$(dryval "<ARTIFACTS/node/<runtime.json 的版本>/$platform>" runtime_dir "$platform") || die "准备不了 $platform 的 Node（runtime.json 钉值，见上）"
  out=$W/bundle/$platform
  tar=$out/polyforge-host-$VERSION-$platform.tar
  run_to "$L/package-$platform.log" flock "$HEAVY_LOCK" node "$P/workstation/bundle/native-package.mjs" --unsigned --os "$os" \
    --arch "$arch" --version "$VERSION" --min-client "$MIN_CLIENT" --pf-artifact "$W/pf-artifact/$platform" --runtime "$runtime" \
    --web "$W/web" --hostop "$W/bundle/hostop.mjs" --out "$out" "${history[@]}" || die "native-package.mjs $platform 失败（见 $L/package-$platform.log）"
  sha=$(dryval '<tar 的 sha256>' cut -d ' ' -f1 "$tar.sha256")
  sign_native "$L/package.log" sign --tar "$tar" --channel "$DIST_CHANNEL" --version "$VERSION" --platform "$os/$arch" \
    --min-client "$MIN_CLIENT" --public-key "$DIST_PUBKEY" --sha256 "$sha" --published "$PUBLISHED" --out "$out/manifest-$VERSION.json" ||
    die "$platform 的信封签名失败（见 $L/package.log）"
  dry || printf '%s\t%s\t%s\n' "$platform" "$(stat -c %s "$tar")" "$sha"
done
