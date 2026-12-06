#!/usr/bin/env bash
# carries: client/src/renderer/migration/*, client/src/shared/migration-copy.ts, workstation/service/migrations.ts
# The 「数据迁移」 page in Chromium against a real host (browser/: host.mjs, panel.spec.ts): builds the page from this
# tree (vite, apps/client), then runs Playwright inside `unshare -n -m -p -f` — loopback only; an /etc/passwd whose
# root home is a throwaway directory (the machine's sshd and the one-line command touch only that .ssh); the engine's
# own /etc mounts of a container this runs in (Docker's or Kiri's, what selfContainerId reads) unmounted and the docker
# CLI hidden (the machine has no docker: the package is in its own directory). Needs root, Node 24, sshd, Pi, Chromium.
# Usage: browser.sh [--output DIR] [--web DIR]: Playwright's evidence (default /tmp/pw-migx-e2e); a page already built
# (vite.web.config.ts's output, e.g. the release's W/web) instead of building one. Exit: Playwright's.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd -- "$here/../../../../.." && pwd -P)
output=/tmp/pw-migx-e2e web=''
while (($#)); do
  case $1 in
    --output) output=$2; shift 2 ;; --web) web=$2; shift 2 ;;
    *) sed -n '3,9p' "$0" >&2; exit 2 ;;
  esac
done
pi=$(readlink -f "$(command -v pi)")
work=$(mktemp -d /tmp/migx-e2e-browser.XXXX)
trap 'rm -rf "$work"' EXIT
mkdir -m 700 "$work/machine" "$work/host"
if [[ -z $web ]]; then
  web=$work/web
  (cd "$repo/apps/client" && npx vite build --config vite.web.config.ts --outDir "$web" --emptyOutDir) > "$work/host/web-build.log" 2>&1 ||
    { cat "$work/host/web-build.log" >&2; exit 1; }
fi
[[ -s $web/index.html ]] || { echo "browser.sh: no page at $web" >&2; exit 2; }
sed "s#^root:\([^:]*\):0:0:\([^:]*\):[^:]*:#root:\1:0:0:\2:$work/machine:#" /etc/passwd > "$work/passwd"
grep -q "^root:[^:]*:0:0:[^:]*:$work/machine:" "$work/passwd" || { echo 'browser.sh: no root entry in /etc/passwd' >&2; exit 1; }
printf '127.0.0.1 localhost\n::1 localhost\n' > "$work/hosts"
# shellcheck disable=SC2016
setup='for m in $(awk '"'"'$5 ~ /^\/etc\/(hostname|hosts|resolv\.conf)$/ && $4 ~ /\/(containers|kiri)\/[0-9a-f]{64}\// {print $5}'"'"' /proc/self/mountinfo); do umount "$m" || exit 1; done
mount --bind "$1" /etc/hosts && mount --bind "$2" /etc/passwd && ip link set lo up || exit 1
d=$(command -v docker) && { mount --bind /dev/null "$d" || exit 1; }
shift 2
exec "$@"'
rc=0
PF_MIGX_WORK=$work/host PF_MIGX_MACHINE=$work/machine PF_MIGX_WEB=$web PF_MIGX_PI_BIN=$pi \
  unshare -n -m -p -f --mount-proc sh -c "$setup" sh "$work/hosts" "$work/passwd" \
  node "$repo/node_modules/@playwright/test/cli.js" test --config "$here/browser/playwright.config.mjs" --output "$output" || rc=$?
((rc == 0)) || { echo "browser.sh: the host's logs:" >&2; tail -n 20 "$work"/host/*.log >&2; }
exit "$rc"
