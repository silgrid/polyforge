#!/usr/bin/env bash
# secret-scan: the run's logs (L), scripts and outputs (W) for the signing key (body lines and the PEM armor), any PEM
# private key armor, a GitHub token or a password value; then the shipped artifacts' contents (the component ZIPs;
# full: the Mac ZIP, the installer package, the zstd host images for Linux and the Mac) for the signing key's body and
# a GitHub token. Only file
# names are printed, never a match. The test fixtures' throwaway TLS keys (test-results, desktop smoke scratch) are
# deleted first. Exit 1 on any hit.
# The key is the channel's signing key DIST_KEY (dev: KEY; a rehearsal's throwaway one, the release's never read).
# The key's body reaches grep -F only as its pattern list through a pipe (process substitution <(...)): no copy on
# disk, never printed. Logs and scripts: grep -rlF (file names only). Artifact streams (unzip -p, tar -O): grep -cF, a
# count read to the end (-l or -q would stop early, SIGPIPE the producer and, under pipefail, hide a hit); the script
# prints only the artifact's name. The zstd images: zstd -dc into grep -acF. This and sign_bundle/sign_channel are the
# key's only readers.
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

note "删 W、L 下测试夹具的一次性 TLS 私钥（test-results、desktop-smoke、W/tmp 下的 key.pem、ca-key.pem）"
note "日志与脚本：grep -rl 签名私钥正文行与 'PRIVATE KEY-----'、gh[opsu]_/github_pat_ token、PF_STATION_PASSWORD= 与 \"password\": 值（只列文件名）"
note "制品：W/bundle/*/components/*.zip$( [[ $MODE == full ]] && printf '、W/delivery/*.zip、W/installer/*.tar.gz、W/host/*.tar.zst（amd64、arm64）') 的内容里找私钥正文与 token"
if dry; then exit 0; fi
find "$W" "$L" \( -path '*/test-results/*' -o -path '*/desktop-smoke/*' -o -path "$W/tmp/*" \) \( -name key.pem -o -name ca-key.pem \) -delete
key_body() { grep -v -- '-----' "$DIST_KEY"; }
key_patterns() { key_body; echo 'PRIVATE KEY-----'; }
# Unpacked copies of what ships are skipped like bundle/ and host/: station/ (android-smoke's and migrate-e2e's copy of
# the station component, byte for byte the Bundle's, whose code carries the PEM armor as a regex; the artifact pass
# scans the component itself), and Playwright's raw trace resources (.playwright-artifacts-*: the page tests' fixture
# passwords). dev.30: both appeared once android-smoke ran for real and a failed page test kept its trace.
exclude=(--exclude-dir=source --exclude-dir=web --exclude-dir=release --exclude-dir=node_modules --exclude-dir=bundle
  --exclude-dir=bundle-check --exclude-dir=pf-artifact --exclude-dir=pf-src --exclude-dir='image-*' --exclude-dir=desktop
  --exclude-dir=desktop-mac --exclude-dir=mac-verify --exclude-dir=mac-verify-asar --exclude-dir=installer-x
  --exclude-dir=smoke-pkg --exclude-dir=host
  --exclude-dir=host-arm64 --exclude-dir=caddy --exclude-dir=launcher-broken --exclude-dir=pf-broken
  --exclude-dir=gsrc --exclude-dir=v024src --exclude='fakepi-*' --exclude-dir=station --exclude-dir='.playwright-artifacts-*'
  --exclude='*.zip' --exclude='*.dmg' --exclude='*.tar' --exclude='*.tar.gz' --exclude='*.tar.zst' --exclude='*.png' --exclude='*.blockmap')
key=$(grep -rlF -f <(key_patterns) "${exclude[@]}" "$L" "$W" 2> /dev/null)
say "私钥命中（日志、脚本）：${key:-无}"
token=$(grep -rlE 'gh[opsu]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}' "${exclude[@]}" "$L" "$W" 2> /dev/null)
say "token 命中（日志、脚本）：${token:-无}"
pw=$(grep -rlE 'PF_STATION_PASSWORD=[0-9A-Za-z]{8,}|"password" *: *"[^"]{8,}"' "${exclude[@]}" "$L" "$W" 2> /dev/null)
say "密码命中（日志、脚本）：${pw:-无}"
# grep -c reads the whole stream: -q would stop early, SIGPIPE the producer and, under pipefail, hide a hit.
count() { local n; n=$("$@" 2> /dev/null || true); printf '%s' "${n:-0}"; }
zip_key() { unzip -p "$1" | grep -acF -f <(key_body); }
zip_token() { unzip -p "$1" | grep -acE 'gh[opsu]_[A-Za-z0-9]{30,}'; }
tar_key() { tar -xzOf "$1" | grep -acF -f <(key_body); }
zst_key() { zstd -dcq "$1" | grep -acF -f <(key_body); }
art=()
shopt -s nullglob
for zip in "$W"/bundle/*/components/*.zip "$W"/delivery/*.zip; do
  [[ $(count zip_key "$zip") == 0 ]] || art+=("$zip:key")
  [[ $(count zip_token "$zip") == 0 ]] || art+=("$zip:token")
done
for tarball in "$W"/installer/*.tar.gz; do
  [[ $(count tar_key "$tarball") == 0 ]] || art+=("$tarball:key")
done
for image in "$W"/host/*.tar.zst; do
  [[ $(count zst_key "$image") == 0 ]] || art+=("$image:key")
done
say "制品命中：${art[*]:-无}"
[[ -z $key && -z $token && -z $pw && ${#art[@]} -eq 0 ]] || die 'secret-scan 有命中'
say 'secret-scan 0'
