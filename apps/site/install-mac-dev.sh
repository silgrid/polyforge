#!/bin/sh
# Polyforge Dev installer for macOS on Apple silicon.
# Generated from apps/site/install-mac-dev.sh: the PF_* values below are pinned from the dev mac envelope of the channel.
# Review it before running:
#   curl -fsSLo install-mac-dev.sh https://polyforge.silgrid.ai/install-mac-dev.sh && less install-mac-dev.sh && sh install-mac-dev.sh
# Usage: sh install-mac-dev.sh [--dry-run]        curl -fsSL https://polyforge.silgrid.ai/install-mac-dev.sh | sh -s -- --dry-run
# PF_APP_DIR=~/Applications installs somewhere else than /Applications. Never needs sudo.
set -u
PF_VERSION='@@VERSION@@'
PF_FILE='@@FILE@@'
PF_SIZE='@@SIZE@@'
PF_SHA256='@@SHA256@@'
PF_DL='@@DL@@'
PF_CHANNEL='@@CHANNEL@@'
PF_MIN_MACOS='@@MIN_MACOS@@'
PF_KEY_ID='@@KEY_ID@@'
pf_public_key() {
  cat <<'PEM'
@@PUBLIC_KEY_PEM@@
PEM
}

# @@SEGFETCH-LIB@@

say() { printf '%s\n' "$*"; }
die() { printf 'Polyforge 开发版安装失败：%s\n' "$*" >&2; exit 1; }

pf_field() { printf '%s' "$env_line" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p"; }

pf_envelope() {
  curl --proto =https -fsS --max-filesize 65536 -o "$pf_tmp/env.json" "$1" < /dev/null || die "取不到签名清单 $1"
  env_line=$(tr -d '\r\n' < "$pf_tmp/env.json")
  env_key=$(pf_field key) env_payload=$(pf_field payload) env_signature=$(pf_field signature)
  if [ -z "$env_key" ] || [ -z "$env_payload" ] || [ -z "$env_signature" ]; then die '签名清单格式不对'; fi
  [ "$env_key" = "$PF_KEY_ID" ] || die "签名清单的密钥 $env_key 不是 $PF_KEY_ID"
  printf '%s' "$env_payload" | openssl base64 -d -A > "$pf_tmp/payload" 2>/dev/null || die '签名清单的 payload 不是 base64'
  printf '%s' "$env_signature" | openssl base64 -d -A > "$pf_tmp/sig" 2>/dev/null || die '签名清单的 signature 不是 base64'
  pf_public_key > "$pf_tmp/key.pem"
  out=$(openssl pkeyutl -verify -pubin -inkey "$pf_tmp/key.pem" -rawin -in "$pf_tmp/payload" -sigfile "$pf_tmp/sig" 2>&1 < /dev/null)
  case $out in
    *'Signature Verified Successfully'*) pf_sig=verified ;;
    *'Signature Verification Failure'*) die '签名清单的 Ed25519 签名无效' ;;
    *) pf_sig=unverified ;;
  esac
  payload=$(tr -d ' \t\r\n' < "$pf_tmp/payload")
  for want in '"kind":"mac-app"' "\"channel\":\"$PF_CHANNEL\"" "\"version\":\"$PF_VERSION\"" "\"file\":\"$PF_FILE\"" \
      "\"size\":$PF_SIZE" "\"sha256\":\"$PF_SHA256\"" "\"minMacOS\":\"$PF_MIN_MACOS\""; do
    case $payload in *"$want",* | *"$want"'}'*) ;; *) die "签名清单与脚本里的值不一致（${want}）" ;; esac
  done
}

pf_cleanup() {
  if [ -n "${pf_mnt:-}" ] && [ -d "$pf_mnt" ] && [ -n "${pf_mounted:-}" ]; then
    hdiutil detach -quiet "$pf_mnt" > /dev/null 2>&1 || true
  fi
  if [ -n "${pf_old:-}" ] && [ -e "$pf_old" ] && [ ! -e "$pf_target" ]; then
    mv "$pf_old" "$pf_target" && printf '已恢复原来的 %s\n' "$pf_target" >&2
  fi
  [ -n "${pf_tmp:-}" ] && rm -rf "$pf_tmp"
  [ -n "${pf_mnt:-}" ] && rmdir "$pf_mnt" 2>/dev/null || true
}

main() {
  pf_dry=0 pf_old='' pf_tmp='' pf_mnt='' pf_mounted=''
  for arg in "$@"; do
    case $arg in --dry-run) pf_dry=1 ;; *) die "不认识的参数 ${arg}（只支持 --dry-run）" ;; esac
  done
  [ "$(uname -s)" = Darwin ] || die '只支持 macOS'
  [ "$(uname -m)" = arm64 ] || [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] || die '只支持 Apple 芯片（arm64）的 Mac'
  pf_os=$(sw_vers -productVersion)
  [ "${pf_os%%.*}" -ge "${PF_MIN_MACOS%%.*}" ] 2>/dev/null || die "需要 macOS $PF_MIN_MACOS 或更新（这台是 ${pf_os}）"
  for tool in curl shasum ditto hdiutil codesign openssl pgrep osascript; do
    command -v "$tool" > /dev/null 2>&1 || die "缺少系统命令 $tool"
  done
  pf_app_dir=${PF_APP_DIR:-/Applications}
  pf_app='Polyforge Dev.app' pf_target=$pf_app_dir/'Polyforge Dev.app'
  { [ -d "$pf_app_dir" ] && [ -w "$pf_app_dir" ]; } || die "$pf_app_dir 不可写。可以先 mkdir -p ~/Applications，再用 PF_APP_DIR=~/Applications 重跑（不要用 sudo）"
  [ ! -e "$pf_target" ] || [ -w "$pf_target" ] || die "$pf_target 属于其他用户，无法替换"
  pf_cache=$HOME/Library/Caches/Polyforge/install
  pf_dmg=$pf_cache/$PF_FILE
  pf_base=$PF_DL/channels/$PF_CHANNEL/mac
  trap pf_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  pf_tmp=$(mktemp -d "${TMPDIR:-/tmp}/polyforge-install.XXXXXX") || die '无法创建临时目录'

  say "Polyforge 开发版 ${PF_VERSION}（$PF_CHANNEL 频道，$PF_SIZE 字节）"
  pf_envelope "$pf_base/manifest-$PF_VERSION.json"
  if [ "$pf_sig" = verified ]; then
    say "签名清单：Ed25519 签名有效（密钥 ${PF_KEY_ID}）"
  else
    say "签名清单：与脚本一致；本机 openssl 不能校验 Ed25519，未校验签名，信任依据是 HTTPS 和脚本里钉住的 sha256"
  fi
  if [ "$pf_dry" = 1 ]; then
    say '演练模式（--dry-run），不下载、不改动任何文件。将会：'
    say "  1. 用 10 条连接下载 $pf_base/$PF_FILE 到 $pf_dmg"
    say "  2. 核对大小 $PF_SIZE 和 sha256 $PF_SHA256"
    say "  3. 用 hdiutil 只读挂载 DMG，确认 ${pf_app}，并通过 codesign --verify --deep --strict"
    if pgrep -x 'Polyforge Dev' > /dev/null 2>&1; then say '  4. 退出正在运行的 Polyforge Dev（最多等 120 秒）'; else say '  4. （Polyforge Dev 没有在运行）'; fi
    if [ -e "$pf_target" ]; then say "  5. 把现有的 $pf_target 移到一旁，装入新版本，成功后删除旧版本"; else say "  5. 装入 $pf_target"; fi
    say '  6. 打开 Polyforge Dev'
    exit 0
  fi

  mkdir -p "$pf_cache" || die "无法创建 $pf_cache"
  if [ -f "$pf_dmg" ] && [ "$(shasum -a 256 "$pf_dmg" | cut -d' ' -f1)" = "$PF_SHA256" ]; then
    say "已下载过：$pf_dmg"
  else
    say "下载 $pf_base/$PF_FILE"
    SF_SIZE=$PF_SIZE SF_SHA=$PF_SHA256 SF_DEST=$pf_dmg SF_URLS="$pf_base/$PF_FILE" SF_N=10 SF_MAX=1073741824 SF_QUIET=0
    sf_fetch < /dev/null || die "下载失败（${SF_REASON}）。重新运行这条命令会从断点继续。"
    trap 'exit 130' INT
    trap 'exit 143' TERM
  fi
  [ "$(shasum -a 256 "$pf_dmg" | cut -d' ' -f1)" = "$PF_SHA256" ] || die 'sha256 不符'
  say "sha256 正确：$PF_SHA256"

  pf_mnt=$(mktemp -d "${TMPDIR:-/tmp}/polyforge-mnt.XXXXXX") || die '无法创建挂载点'
  hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$pf_mnt" "$pf_dmg" < /dev/null || die 'DMG 挂载失败'
  pf_mounted=1
  { [ -d "$pf_mnt/$pf_app" ] && [ ! -e "$pf_mnt/Polyforge.app" ]; } || die "安装包里应当有且只有 $pf_app"
  codesign --verify --deep --strict "$pf_mnt/$pf_app" < /dev/null || die '应用签名校验失败'
  say '应用签名完整（codesign --verify --deep --strict）'

  if pgrep -x 'Polyforge Dev' > /dev/null 2>&1; then
    say '正在退出 Polyforge Dev（本机主机正在运行时，应用先停止它，最多约 90 秒）…'
    osascript -e 'quit app "Polyforge Dev"' > /dev/null 2>&1 < /dev/null || true
    pf_i=0
    while pgrep -x 'Polyforge Dev' > /dev/null 2>&1; do
      pf_i=$((pf_i + 1)); [ "$pf_i" -le 120 ] || die 'Polyforge Dev 120 秒内没有退出，请手动退出后重跑'
      sleep 1
    done
  fi
  if [ -e "$pf_target" ]; then
    pf_old=$pf_target.previous-$(date -u +%Y%m%dT%H%M%SZ)
    mv "$pf_target" "$pf_old" || { pf_old=''; die "无法移开现有的 $pf_target"; }
  fi
  ditto "$pf_mnt/$pf_app" "$pf_target" < /dev/null || die "无法装入 $pf_target"
  hdiutil detach -quiet "$pf_mnt" > /dev/null 2>&1 || true
  pf_mounted=''
  if [ -n "$pf_old" ]; then rm -rf "$pf_old"; pf_old=''; fi
  rm -f "$pf_dmg"

  say "已安装 Polyforge 开发版 ${PF_VERSION}：$pf_target"
  say "sha256 $PF_SHA256"
  say '此脚本下载的应用不带隔离标记，macOS 不会再弹出 Gatekeeper 确认。'
  open "$pf_target" < /dev/null || say "请手动打开 $pf_target"
}

main "$@"
