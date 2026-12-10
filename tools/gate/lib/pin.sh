#!/usr/bin/env bash
# pin.sh pi|govulncheck: the tool on PATH against the version .polyforge/Dockerfile.verify pins (the one place both
# pins are written): govulncheck exactly that version (the dependency audit's verdict depends on it); pi that version
# or newer (the acceptance harness's production subagent proof drives the real pi the host's steps run).
set -uo pipefail
df=.polyforge/Dockerfile.verify
case ${1:-} in
  pi) want=$(sed -nE 's#.*@earendil-works/pi-coding-agent@([0-9][0-9A-Za-z.+-]*).*#\1#p' "$df" | head -n 1)
      have=$(pi --version 2> /dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*' | head -n 1) ;;
  govulncheck) want=$(sed -nE 's#.*golang\.org/x/vuln/cmd/govulncheck@(v[0-9][0-9A-Za-z.+-]*).*#\1#p' "$df" | head -n 1)
      have=$(govulncheck -version 2> /dev/null | sed -nE 's/^Scanner: govulncheck@(v[^ ]+).*/\1/p' | head -n 1) ;;
  *) echo 'usage: pin.sh pi|govulncheck' >&2; exit 2 ;;
esac
[ -n "$want" ] || { echo "pin.sh: no $1 pin in $df"; exit 1; }
[ -n "$have" ] || { echo "pin.sh: no $1 on PATH ($df pins $want)"; exit 1; }
if [ "$1" = pi ]; then
  [ "$(printf '%s\n%s\n' "$want" "$have" | sort -V | head -n 1)" = "$want" ] || { echo "pin.sh: pi $have is older than $want ($df)"; exit 1; }
else
  [ "$have" = "$want" ] || { echo "pin.sh: $1 on PATH is $have, $df pins $want: install $1 $want"; exit 1; }
fi
echo "$1 $have (pinned by $df)"
