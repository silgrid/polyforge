#!/usr/bin/env bash
# Linux tests for the generated install-mac.sh, with stubs for the macOS-only commands (uname, sw_vers, sysctl,
# ditto, codesign, pgrep, osascript, open, xattr) and the segfetch test server as the download site.
# Network namespace only:
#   unshare -n sh -c 'ip link set lo up && exec "$@"' netns site/test/install-mac.test.sh
# Runs the script under dash (as /bin/sh would be on Linux) and bash --posix (macOS /bin/sh is bash in POSIX mode).
# What this cannot show (real Mac only): see site/README.md "只能在真 Mac 上验证".
# shellcheck disable=SC2016,SC2034,SC2086,SC2010 # check() evals single-quoted assertions; $sh may be "bash --posix"
set -u
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
site=$here/..
server=$site/../workstation/channel/test/test-server.mjs
[ -z "$(ip route show default 2>/dev/null)" ] || { echo 'run inside unshare -n (see header)' >&2; exit 2; }
work=$(mktemp -d)
server_pid=
cleanup() { [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null; rm -rf "$work"; }
trap cleanup EXIT
pass=0 fail=0
ok() { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf '  FAIL %s\n' "$1"; sed 's/^/       | /' "$work/log" | tail -n 12; }
check() { if eval "$2"; then ok "$1"; else bad "$1 [$2]"; fi; }

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout "$work/key.pem" -out "$work/cert.pem" \
  -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 2>/dev/null || exit 2
chmod 644 "$work/cert.pem"
export CURL_CA_BUNDLE=$work/cert.pem
mac=$work/srv/channels/dev/mac
mkdir -p "$mac" "$work/srv/keys"

# app ZIP: Polyforge.app with a marker; > 4 MiB so the download is segmented.
mkzip() { # out marker [extra-top-level-file]
  python3 - "$@" <<'PY'
import os, sys, zipfile
out, marker = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_STORED) as z:
    z.writestr('Polyforge.app/Contents/Info.plist', '<plist><dict><key>CFBundleExecutable</key><string>Polyforge</string></dict></plist>')
    z.writestr('Polyforge.app/Contents/MacOS/Polyforge', os.urandom(6 * 1024 * 1024))
    z.writestr('Polyforge.app/Contents/Resources/marker', marker)
    if len(sys.argv) > 3:
        z.writestr(sys.argv[3], 'x')
PY
}
sha() { sha256sum "$1" | cut -d' ' -f1; }
size() { wc -c < "$1" | tr -d ' '; }

node "$server" --dir "$work/srv" --cert "$work/cert.pem" --key "$work/key.pem" --log "$work/requests.log" > "$work/port" &
server_pid=$!
for _ in $(seq 50); do [ -s "$work/port" ] && break; sleep 0.1; done
port=$(cat "$work/port"); [ -n "$port" ] || exit 2
DL=https://127.0.0.1:$port/-

# release: version zip-marker [extra] → site in $work/site-<version>, fixture key in $work/fx-<version>
release() {
  local v=$1 f=Polyforge-$1-arm64.zip
  mkzip "$mac/$f" "$2" ${3:+"$3"}
  node "$here/fixture.mjs" "$work/fx-$v" "$f" "$(size "$mac/$f")" "$(sha "$mac/$f")" "$v" > /dev/null
  cp "$work/fx-$v/manifest.json" "$mac/manifest-$v.json"
  node "$site/build.mjs" --mac-envelope "dev=$work/fx-$v/manifest.json" --primary dev --public-key "$work/fx-$v/dev.pem" \
    --out "$work/site-$v" --dl-origin "$DL" > /dev/null || { echo "build $v failed" >&2; exit 2; }
}
release 0.3.0-dev.25 new
release 0.3.0-dev.90 evil extra.txt
script=$work/site-0.3.0-dev.25/install-mac.sh
F=Polyforge-0.3.0-dev.25-arm64.zip

# stubs
stub=$work/stub; mkdir -p "$stub"
calls=$work/calls
cat > "$stub/uname" <<'EOF'
#!/bin/sh
echo "$*" >> "$STUB_CALLS"
case $1 in -s) echo "${STUB_OS:-Darwin}" ;; -m) echo "${STUB_ARCH:-arm64}" ;; *) /usr/bin/uname "$@" ;; esac
EOF
cat > "$stub/sw_vers" <<'EOF'
#!/bin/sh
[ "$1" = -productVersion ] && echo "${STUB_MACOS:-14.5}"
EOF
cat > "$stub/sysctl" <<'EOF'
#!/bin/sh
[ "$*" = '-n hw.optional.arm64' ] && echo "${STUB_ARM64:-1}"
EOF
cat > "$stub/ditto" <<'EOF'
#!/bin/sh
echo "ditto $*" >> "$STUB_CALLS"
[ "$1 $2" = '-x -k' ] || exit 64
exec python3 -m zipfile -e "$3" "$4"
EOF
cat > "$stub/codesign" <<'EOF'
#!/bin/sh
echo "codesign $*" >> "$STUB_CALLS"
exit "${STUB_CODESIGN_RC:-0}"
EOF
cat > "$stub/pgrep" <<'EOF'
#!/bin/sh
echo "pgrep $*" >> "$STUB_CALLS"
n=$(grep -c '^pgrep' "$STUB_CALLS")
[ "$n" -le "${STUB_RUNNING:-0}" ]
EOF
for t in osascript open xattr; do printf '#!/bin/sh\necho "%s $*" >> "$STUB_CALLS"\n' "$t" > "$stub/$t"; done
mkdir -p "$work/stub-sleep" "$work/stub-mv" "$work/stub-openssl"
printf '#!/bin/sh\nexit 0\n' > "$work/stub-sleep/sleep"
cat > "$work/stub-mv/mv" <<'EOF'
#!/bin/sh
for last; do :; done
case $1 in */unpack.*) [ "$last" = "$STUB_MV_FAIL_TARGET" ] && { echo 'mv: injected failure' >&2; exit 1; } ;; esac
exec /bin/mv "$@"
EOF
cat > "$work/stub-openssl/openssl" <<'EOF'
#!/bin/sh
# LibreSSL 3.3 on macOS: no Ed25519, pkeyutl has no -rawin.
[ "$1" = pkeyutl ] && { echo 'pkeyutl: Unknown option -rawin' >&2; exit 1; }
exec /usr/bin/openssl "$@"
EOF
chmod +x "$stub"/* "$work"/stub-*/*

# inst NAME SHELL [args...]: run the script with a fresh HOME and app dir (unless KEEP=1); sets rc.
# Extra env: EXTRA_PATH (stub dir before the others), PIPE=1 (script on stdin like curl | sh).
inst() {
  local name=$1 sh=$2; shift 2
  H=$work/case-$name/home A=$work/case-$name/Applications T=$A/Polyforge.app
  if [ "${KEEP:-0}" != 1 ]; then rm -rf "$work/case-$name"; mkdir -p "$H" "$A"; fi
  : > "$calls"
  if [ "${PIPE:-0}" = 1 ]; then
    env HOME="$H" PF_APP_DIR="$A" STUB_CALLS="$calls" PATH="${EXTRA_PATH:+$EXTRA_PATH:}$stub:$PATH" $sh -s -- "$@" < "$script" > "$work/log" 2>&1
  else
    env HOME="$H" PF_APP_DIR="$A" STUB_CALLS="$calls" PATH="${EXTRA_PATH:+$EXTRA_PATH:}$stub:$PATH" $sh "$script" "$@" > "$work/log" 2>&1
  fi
  rc=$?
}
old_app() { mkdir -p "$T/Contents/Resources" && echo old > "$T/Contents/Resources/marker"; }
marker() { cat "$T/Contents/Resources/marker" 2>/dev/null; }
leftovers() { ls -A "$A" | grep -v '^Polyforge.app$' | grep -q .; }
cache() { echo "$H/Library/Caches/Polyforge/install"; }

for shname in ${INSTALL_TEST_SHELLS:-dash bash}; do
  sh=$shname; [ "$shname" = bash ] && sh='bash --posix'
  echo "== install-mac.sh under $sh"

  : > "$work/requests.log"
  PIPE=1 inst dry "$sh" --dry-run
  check 'I1 dry-run (curl | sh -s -- --dry-run): exit 0' '[ $rc = 0 ]'
  check 'I1 envelope signature verified with OpenSSL 3' 'grep -q "Ed25519 签名有效" "$work/log"'
  check 'I1 nothing installed, nothing downloaded' '[ -z "$(ls -A "$A")" ] && [ ! -e "$(cache)" ] && ! grep -q "/mac/$F" "$work/requests.log"'
  check 'I1 plan printed' 'grep -q "演练模式" "$work/log" && grep -q "装入 $T" "$work/log"'

  : > "$work/requests.log"
  PIPE=1 inst fresh "$sh"
  check 'I2 fresh install via curl | sh: exit 0' '[ $rc = 0 ]'
  check 'I2 new app in place, no leftovers' '[ "$(marker)" = new ] && ! leftovers'
  check 'I2 segmented download (10 range requests)' '[ "$(grep -c "\"range\":\"bytes=[1-9]" "$work/requests.log")" -ge 5 ]'
  check 'I2 codesign --verify --deep --strict on the unpacked app' 'grep -q "^codesign --verify --deep --strict .*/unpack\..*/Polyforge.app$" "$calls"'
  check 'I2 xattr never called, app opened' '! grep -q "^xattr" "$calls" && grep -q "^open $T$" "$calls"'
  check 'I2 cache zip and unpack dir removed' '[ ! -e "$(cache)/$F" ] && [ -z "$(ls -A "$(cache)")" ]'
  check 'I2 Gatekeeper sentence printed' 'grep -q "不带隔离标记" "$work/log"'

  rm -rf "$work/case-replace"; mkdir -p "$work/case-replace/home" "$work/case-replace/Applications"
  T=$work/case-replace/Applications/Polyforge.app; old_app
  KEEP=1 STUB_RUNNING=3 inst replace "$sh"
  check 'I3 replace a running app: exit 0, quit asked, new app, old removed' '[ $rc = 0 ] && grep -q "^osascript -e quit app \"Polyforge\"" "$calls" && [ "$(marker)" = new ] && ! leftovers'

  # I4..I6 reuse a cached ZIP (no download) so that sleep can be stubbed.
  seed() { rm -rf "$work/case-$1"; mkdir -p "$work/case-$1/home/Library/Caches/Polyforge/install" "$work/case-$1/Applications"
    cp "$mac/$F" "$work/case-$1/home/Library/Caches/Polyforge/install/"; T=$work/case-$1/Applications/Polyforge.app; old_app; }
  # The app stops the local host for up to 90 s before it quits (MCL): the script waits 120 s.
  seed slowquit; KEEP=1 STUB_RUNNING=100 EXTRA_PATH=$work/stub-sleep inst slowquit "$sh"
  check 'I3b app quits after 100 s (stopping the local host): exit 0, new app' '[ $rc = 0 ] && [ "$(marker)" = new ] && ! leftovers'
  seed noquit; KEEP=1 STUB_RUNNING=999 EXTRA_PATH=$work/stub-sleep inst noquit "$sh"
  check 'I4 app does not quit: exit 1, old app untouched, no leftovers' '[ $rc = 1 ] && [ "$(marker)" = old ] && ! leftovers && grep -q "120 秒内没有退出" "$work/log"'
  check 'I4 cached ZIP reused (no download)' 'grep -q "已下载过" "$work/log"'

  seed badsign; KEEP=1 STUB_CODESIGN_RC=1 inst badsign "$sh"
  check 'I5 codesign fails: exit 1, old app untouched' '[ $rc = 1 ] && [ "$(marker)" = old ] && ! leftovers'

  seed mvfail; KEEP=1 STUB_MV_FAIL_TARGET=$T EXTRA_PATH=$work/stub-mv inst mvfail "$sh"
  check 'I6 moving the new app in fails: exit 1, old app restored' '[ $rc = 1 ] && [ "$(marker)" = old ] && ! leftovers && grep -q "已恢复原来的" "$work/log"'

  STUB_ARCH=x86_64 STUB_ARM64=0 inst intel "$sh" --dry-run
  check 'I7 Intel Mac refused' '[ $rc = 1 ] && grep -q "Apple 芯片" "$work/log"'
  STUB_ARCH=x86_64 STUB_ARM64=1 inst rosetta "$sh" --dry-run
  check 'I7b shell under Rosetta on Apple silicon accepted' '[ $rc = 0 ]'
  STUB_MACOS=13.6.1 inst old "$sh" --dry-run
  check 'I7c macOS 13 refused' '[ $rc = 1 ] && grep -q "需要 macOS 14.0" "$work/log"'
  STUB_OS=Linux inst linux "$sh" --dry-run
  check 'I7d Linux refused' '[ $rc = 1 ] && grep -q "只支持 macOS" "$work/log"'
  inst nodir "$sh" --dry-run; rm -rf "$A"; inst_rc=0
  env HOME="$H" PF_APP_DIR="$work/missing" STUB_CALLS="$calls" PATH="$stub:$PATH" $sh "$script" > "$work/log" 2>&1 || inst_rc=$?
  check 'I7e missing PF_APP_DIR refused with the hint' '[ $inst_rc = 1 ] && grep -q "PF_APP_DIR=~/Applications" "$work/log"'

  cp "$mac/manifest-0.3.0-dev.25.json" "$work/manifest.good"
  node -e 'const fs=require("fs"),p=process.argv[1],e=JSON.parse(fs.readFileSync(p));const s=Buffer.from(e.signature,"base64");s[0]^=1;e.signature=s.toString("base64");fs.writeFileSync(p,JSON.stringify(e))' "$mac/manifest-0.3.0-dev.25.json"
  : > "$work/requests.log"
  inst badenv "$sh"
  check 'I8 tampered envelope signature: exit 1, nothing downloaded or installed' '[ $rc = 1 ] && grep -q "签名无效" "$work/log" && [ -z "$(ls -A "$A")" ] && ! grep -q "\"path\":\"/-/channels/dev/mac/$F\"" "$work/requests.log"'
  cp "$work/manifest.good" "$mac/manifest-0.3.0-dev.25.json"

  sed "s/^PF_SHA256='[0-9a-f]*'/PF_SHA256='$(printf '0%.0s' $(seq 64))'/" "$script" > "$work/pinned-other.sh"
  saved=$script; script=$work/pinned-other.sh; inst pin "$sh" --dry-run; script=$saved
  check 'I9 envelope differs from the pinned values: exit 1' '[ $rc = 1 ] && grep -q "不一致" "$work/log"'

  EXTRA_PATH=$work/stub-openssl inst libressl "$sh"
  check 'I10 openssl without Ed25519 (LibreSSL): says unverified, still installs via pinned sha256' '[ $rc = 0 ] && grep -q "未校验签名" "$work/log" && [ "$(marker)" = new ]'

  saved=$script; script=$work/site-0.3.0-dev.90/install-mac.sh; inst extra "$sh"; script=$saved
  check 'I11 ZIP with more than Polyforge.app: exit 1, nothing installed' '[ $rc = 1 ] && grep -q "只有 Polyforge.app" "$work/log" && [ -z "$(ls -A "$A")" ]'

  cp "$mac/$F" "$work/zip.good"; printf 'X' | dd of="$mac/$F" bs=1 seek=5000000 conv=notrunc 2>/dev/null
  SEGFETCH_BACKOFF='0 0 0 0 0 0' inst corrupt "$sh"
  check 'I12 corrupted ZIP on the server: exit 1 digest mismatch, nothing installed, no partial ZIP' '[ $rc = 1 ] && grep -q "download-digest-mismatch" "$work/log" && [ -z "$(ls -A "$A")" ] && [ -z "$(ls -A "$(cache)")" ]'
  cp "$work/zip.good" "$mac/$F"

  rm -rf "$work/case-ro"; mkdir -p "$work/case-ro/home" "$work/case-ro/Applications"; chmod 755 "$work/case-ro/Applications"
  chown -R 65534:65534 "$work/case-ro/home"; chmod 755 "$work" "$work/case-ro"; : > "$calls"; chmod 666 "$calls"
  if ! setpriv --reuid=65534 --regid=65534 --clear-groups $sh -c : 2>/dev/null; then
    echo "  skip I13 ($sh is not executable by uid 65534)"; continue
  fi
  setpriv --reuid=65534 --regid=65534 --clear-groups env HOME="$work/case-ro/home" PF_APP_DIR="$work/case-ro/Applications" STUB_CALLS="$calls" \
    PATH="$stub:$PATH" $sh "$script" > "$work/log" 2>&1; rc=$?
  check 'I13 /Applications not writable (non-root user): exit 1 with the PF_APP_DIR hint, no sudo' '[ $rc = 1 ] && grep -q "不可写" "$work/log" && ! grep -q sudo "$calls"'
done

check 'S1 generated script passes shellcheck -s sh' 'shellcheck -s sh "$script" > "$work/log" 2>&1'
check 'S2 generated script has no unreplaced pins' '! grep -q "@@" "$script"'
# macOS /bin/sh is bash 3.2: in a UTF-8 locale it takes a non-ASCII byte right after $NAME as part of the name
# ("$PF_VERSION（" → unbound variable PF_VERSION（). Every expansion next to non-ASCII text must be braced.
check 'S3 no bare $NAME directly followed by non-ASCII text (bash 3.2 UTF-8 locale)' 'perl -ne '"'"'exit 1 if /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/'"'"' "$script"'
echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
