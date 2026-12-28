#!/bin/sh
# Copies one backup of a shared AIHub off its server and checks the copy; it deletes nothing on either side.
# usage: tools/aihub-backup.sh <ssh target>:<backup dir> <local dir>
set -eu

if [ $# != 2 ] || [ "${1#?*:/}" = "$1" ]; then echo "usage: tools/aihub-backup.sh <ssh target>:<backup dir> <local dir>" >&2; exit 2; fi
host="${1%%:*}"; dir="${1#*:}"; dir="${dir%/}"
copy="$2/$(basename "$dir")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
sums='import hashlib, os, sys
for d, _, names in os.walk(sys.argv[1]):
    for n in names:
        p, h = os.path.join(d, n), hashlib.sha256()
        with open(p, "rb") as f:
            for b in iter(lambda: f.read(1 << 20), b""):
                h.update(b)
        print(h.hexdigest(), os.path.relpath(p, sys.argv[1]))'
check='import sqlite3, sys
print(sqlite3.connect("file:" + sys.argv[1] + "?mode=ro&immutable=1", uri=True).execute("pragma integrity_check").fetchone()[0])'

mkdir -p "$copy"
rsync -ac "$host:$dir/" "$copy/"
printf '%s\n' "$sums" | ssh "$host" python3 -I - "$dir" >"$work/server"
printf '%s\n' "$sums" | python3 -I - "$copy" >"$work/local"
cat "$work/server" "$work/local" | LC_ALL=C sort | uniq -u | cut -d' ' -f2- | LC_ALL=C sort -u >"$work/differ"
if [ -s "$work/differ" ]; then
  echo "FAILED: $copy differs from $1 in: $(tr '\n' ' ' <"$work/differ")" >&2
  exit 1
fi
state="$(python3 -I -c "$check" "$copy/aihub.db" 2>&1)" || true
[ "$state" = ok ] || { echo "FAILED: $copy/aihub.db is damaged: $state" >&2; exit 1; }
echo "ok: $copy: $(wc -l <"$work/local" | tr -d ' ') files equal $1, aihub.db is intact"
