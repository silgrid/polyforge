# Same-machine direct write (migration-samehost.ts; lanes/D29/MIGX-DESIGN/design.md §4.2), as root on the machine.
#   run  <id> <W> <container> <package path> <pkg8> <name> <uid:gid>: copies the package into W/.part-<id>
#        (`docker cp`, or `cp` when the container is empty: the machine's own file), moves it to W/<pkg8>/package/<name>,
#        checks its sha256 against the package's .sha256 and hands it to <uid:gid>. Started by `setsid -w`, so its
#        pidfile names the whole process group. Exit 7: the sha256 differs (the copy is removed); 8: no .sha256.
#   stop <id> <W> <pkg8> <name> <uid:gid>: kills an earlier run's process group and removes what it left: the
#        half-written .part, a copy not yet handed to <uid:gid>, the package directories if they stayed empty.
# W is the machine's path of the target workspace's v02-import directory.
mode=$1 id=$2 W=$3
pid=/tmp/pf-migx-$id.pid
if [ "$mode" = stop ]; then
  p8=$4 name=$5 owner=$6
  p=$(cat "$pid" 2>/dev/null) || p=
  if [ -n "$p" ]; then
    env kill -s TERM -- "-$p" 2>/dev/null
    i=0
    while env kill -s 0 -- "-$p" 2>/dev/null && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
    env kill -s KILL -- "-$p" 2>/dev/null
  fi
  rm -f "$pid" "$W/.part-$id"
  F="$W/$p8/package/$name"
  if [ -e "$F" ] && [ "$(stat -c '%u:%g' "$F")" != "$owner" ]; then rm -f "$F"; fi
  rmdir "$W/$p8/package" "$W/$p8" 2>/dev/null
  exit 0
fi
set -e
c=$4 src=$5 p8=$6 name=$7 owner=$8
echo $$ > "$pid"
if [ -n "$c" ]; then docker cp "$c:$src" "$W/.part-$id"; else cp -- "$src" "$W/.part-$id"; fi
mkdir -p "$W/$p8/package"
mv "$W/.part-$id" "$W/$p8/package/$name"
if [ -n "$c" ]; then want=$(docker cp "$c:$src.sha256" - | tar -xOf - | cut -d' ' -f1); else want=$(cut -d' ' -f1 < "$src.sha256"); fi
[ -n "$want" ] || { rm -f "$W/$p8/package/$name" "$pid"; exit 8; }
got=$(sha256sum "$W/$p8/package/$name" | cut -d' ' -f1)
[ "$got" = "$want" ] || { rm -f "$W/$p8/package/$name" "$pid"; exit 7; }
chown "$owner" "$W/$p8" "$W/$p8/package" "$W/$p8/package/$name"
rm -f "$pid"
echo "ok $got"
