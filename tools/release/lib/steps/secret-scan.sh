#!/usr/bin/env bash
# secret-scan: the run's logs, scripts and outputs for the signing key, any PEM private key, a GitHub token or a password value; then
# the shipped artifacts' contents for the signing key's body and a GitHub token. Only file names are printed, never a match.
# The key's body reaches grep -F only as its pattern list through a process substitution: no copy on disk, never printed.
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

note "删 W、L 下测试夹具的一次性 TLS 私钥（test-results、desktop-smoke、W/tmp 下的 key.pem、ca-key.pem）"
note "日志与脚本：grep -rl 签名私钥正文行与 'PRIVATE KEY-----'、gh[opsu]_/github_pat_ token、PF_STATION_PASSWORD= 与 \"password\": 值（只列文件名）"
note "制品：W/bundle/*/*.tar、W/delivery/*.zip、W/delivery/*.tar.gz、W/aihub/*.tar.zst 的内容里找私钥正文与 token"
if dry; then exit 0; fi
find "$W" "$L" \( -path '*/test-results/*' -o -path '*/desktop-smoke/*' -o -path "$W/tmp/*" \) \( -name key.pem -o -name ca-key.pem \) -delete
key_body() { grep -v -- '-----' "$DIST_KEY"; }
key_patterns() { key_body; echo 'PRIVATE KEY-----'; }
# Skipped like bundle/: station/ (android-smoke's copy, whose code carries the PEM armor as a regex; the artifact pass scans the
# component itself) and Playwright's raw trace resources (the page tests' fixture passwords). rehearsal-key/ is a throwaway key.
exclude=(--exclude-dir=source --exclude-dir=web --exclude-dir=release --exclude-dir=node_modules --exclude-dir=bundle
  --exclude-dir=bundle-check --exclude-dir=pf-artifact --exclude-dir=pf-src --exclude-dir=aihub --exclude-dir=desktop
  --exclude-dir=desktop-mac --exclude-dir=mac-verify --exclude-dir=mac-verify-asar --exclude-dir=station
  --exclude-dir='.playwright-artifacts-*' --exclude-dir=rehearsal-key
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
tar_key() { tar -xOf "$1" | grep -acF -f <(key_body); }
tar_token() { tar -xOf "$1" | grep -acE 'gh[opsu]_[A-Za-z0-9]{30,}'; }
zst_key() { zstd -dcq "$1" | grep -acF -f <(key_body); }
art=()
shopt -s nullglob
for zip in "$W"/delivery/*.zip; do
  [[ $(count zip_key "$zip") == 0 ]] || art+=("$zip:key")
  [[ $(count zip_token "$zip") == 0 ]] || art+=("$zip:token")
done
for tarball in "$W"/bundle/*/*.tar "$W"/delivery/*.tar.gz; do
  [[ $(count tar_key "$tarball") == 0 ]] || art+=("$tarball:key")
  [[ $(count tar_token "$tarball") == 0 ]] || art+=("$tarball:token")
done
for image in "$W"/aihub/*.tar.zst; do
  [[ $(count zst_key "$image") == 0 ]] || art+=("$image:key")
done
say "制品命中：${art[*]:-无}"
[[ -z $key && -z $token && -z $pw && ${#art[@]} -eq 0 ]] || die 'secret-scan 有命中'
say 'secret-scan 0'
