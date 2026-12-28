#!/usr/bin/env bash
# secret-scan: the run's logs and scripts for the signing key, any PEM private key, a GitHub token or a password value. The files that
# ship were scanned before the upload (lib/gates/secret-scan.py). Only file names are printed, never a match.
# The key's body reaches grep -F only as its pattern list through a process substitution: no copy on disk, never printed.
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

note "删 W、L 下测试夹具的一次性 TLS 私钥（test-results、desktop-smoke、W/tmp 下的 key.pem、ca-key.pem）"
note "日志与脚本：grep -rl 签名私钥正文行与 'PRIVATE KEY-----'、gh[opsu]_/github_pat_ token、PF_STATION_PASSWORD= 与 \"password\": 值（只列文件名）"
if dry; then exit 0; fi
find "$W" "$L" \( -path '*/test-results/*' -o -path '*/desktop-smoke/*' -o -path "$W/tmp/*" \) \( -name key.pem -o -name ca-key.pem \) -delete
key_patterns() { grep -v -- '-----' "$DIST_KEY"; echo 'PRIVATE KEY-----'; }
# Skipped like bundle/: station/ (android-smoke's copy, whose code carries the PEM armor as a regex) and Playwright's raw trace resources (the page tests' fixture passwords). rehearsal-key/ is a throwaway key.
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
[[ -z $key && -z $token && -z $pw ]] || die 'secret-scan 有命中'
say 'secret-scan 0'
