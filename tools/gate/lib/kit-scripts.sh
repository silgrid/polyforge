#!/usr/bin/env bash
# The release kit's scripts on this tree: they compile, and the secret scanner's self-test passes.
set -uo pipefail
lib=tools/release/lib bad=0
for f in "$lib"/smoke/*.py "$lib"/gates/*.py; do
  python3 -I -c 'import sys; compile(open(sys.argv[1], encoding="utf8").read(), sys.argv[1], "exec")' "$f" || { echo "FAIL $f"; bad=1; }
done
for f in "$lib"/smoke/*.mjs "$lib"/gates/*.mjs; do node --check "$f" || { echo "FAIL $f"; bad=1; }; done
python3 -I "$lib/gates/secret-scan.py" --self-test || bad=1
[ "$bad" = 0 ] && echo 'kit scripts: syntax ok, scanner self-test ok'
exit "$bad"
