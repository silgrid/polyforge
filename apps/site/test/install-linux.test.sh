#!/usr/bin/env bash
# Tests for the generated install-linux-<channel>.sh, run the way the home page's line runs it (curl … | bash -s --):
# a stub curl serves a fixture installer package whose install-workstation.sh records its arguments and stdin.
#   bash site/test/install-linux.test.sh
# shellcheck disable=SC2016,SC2034 # check() evals single-quoted assertions, which read rc
set -u
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
site=$here/..
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
pass=0 fail=0
ok() { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf '  FAIL %s\n' "$1"; sed 's/^/       | /' "$work/log" | tail -n 12; }
check() { if eval "$2"; then ok "$1"; else bad "$1 [$2]"; fi; }

# The package: polyforge-host-installer/install-workstation.sh writing what it was given next to the test.
pkg=$work/pkg/polyforge-host-installer
mkdir -p "$pkg"
cat > "$pkg/install-workstation.sh" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$work/args"
if [[ " \$* " == *' --key-stdin '* ]]; then IFS= read -r line; printf '%s' "\$line" > "$work/stdin"; fi
EOF
chmod 755 "$pkg/install-workstation.sh"
file=polyforge-host-installer-v0.3.0-rc.5.dev.1.tar.gz
tar -czf "$work/$file" -C "$work/pkg" polyforge-host-installer
size=$(stat -c %s "$work/$file")
sha=$(sha256sum < "$work/$file" | cut -c1-64)

# A stub curl: `-o FILE URL` copies the package when URL is the pinned one, records the URL, fails for anything else.
mkdir -p "$work/bin"
cat > "$work/bin/curl" <<EOF
#!/usr/bin/env bash
out='' url=''
while ((\$#)); do case \$1 in -o) out=\$2; shift 2 ;; https://*) url=\$1; shift ;; *) shift ;; esac; done
printf '%s\n' "\$url" >> "$work/urls"
[[ \$url == https://dl.example.test/channels/dev/installer/$file ]] || exit 22
cp "\${PF_TEST_PACKAGE:-$work/$file}" "\$out"
EOF
chmod 755 "$work/bin/curl"

render() { # SHA256 → the script on stdout
  node --input-type=module -e '
    const { renderLinuxInstaller } = await import(process.argv[1]);
    process.stdout.write(renderLinuxInstaller({ dl: "https://dl.example.test", channel: "dev",
      installer: { version: "0.3.0-rc.5.dev.1", file: process.argv[2], size: Number(process.argv[3]), sha256: process.argv[4] } }));
  ' "$site/build.mjs" "$file" "$size" "$1"
}
render "$sha" > "$work/install-linux-dev.sh"
# run ARGS…: the script piped into bash -s, with no terminal to ask on.
mkdir -p "$work/tmp"
run() {
  rm -f "$work/args" "$work/stdin"
  PATH="$work/bin:$PATH" TMPDIR=$work/tmp setsid bash -s -- "$@" < "$work/install-linux-dev.sh" > "$work/log" 2>&1
  rc=$?
}

run --dev --scheme https --host h.example --key K
check 'the arguments reach install-workstation.sh unchanged, --dev included' \
  '[[ $rc == 0 && $(cat "$work/args") == $(printf "%s\n" --dev --scheme https --host h.example --key K) ]]'
check 'the pinned package is downloaded from its channel' \
  '[[ $(tail -n1 "$work/urls") == https://dl.example.test/channels/dev/installer/$file ]]'
check 'no temporary directory is left behind' '[[ -z $(ls -A "$work/tmp") ]]'
printf 'pf-key\n' > "$work/key"
rm -f "$work/args"
PATH="$work/bin:$PATH" setsid bash -c 'bash "$1" --dev --key-stdin < "$2"' _ "$work/install-linux-dev.sh" "$work/key" > "$work/log" 2>&1
check 'a saved script with --key-stdin hands its stdin on' '[[ $(cat "$work/stdin") == pf-key ]]'
run --dev --scheme https
check 'without a key and without a terminal it stops before the installer runs' \
  '[[ $rc != 0 && ! -e $work/args ]] && grep -q "主机密钥" "$work/log"'

printf 'x' >> "$work/$file.bad"
cat "$work/$file" >> "$work/$file.bad"
PF_TEST_PACKAGE=$work/$file.bad run --key K
check 'a package of another size is refused before it is unpacked' '[[ ! -e $work/args ]] && grep -q "大小" "$work/log"'
render "$(printf '0%.0s' {1..64})" > "$work/install-linux-dev.sh"
run --key K
check 'a package of another sha256 is refused before it is unpacked' '[[ ! -e $work/args ]] && grep -q "sha256" "$work/log"'
head -c 200 "$work/install-linux-dev.sh" > "$work/cut.sh"
PATH="$work/bin:$PATH" bash -s -- --key K < "$work/cut.sh" > "$work/log" 2>&1
check 'a script cut short runs nothing' '[[ ! -e $work/args ]]'

printf '%d passed, %d failed\n' "$pass" "$fail"
((fail == 0))
