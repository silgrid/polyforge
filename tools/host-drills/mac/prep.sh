#!/bin/bash
# In the prep container, once: from the two release directories (/old, /new) and their versions, fills /work with
#   client-old, client-new   the DMG's own app.asar on the same release's Linux Electron
#   pkg/<version>.tar        the darwin-arm64 host package with only its Mach-O programs taken from the linux-amd64 one
#   pkg/<BROKEN>, <NEXT>, <LAST>  the new package renamed: BROKEN's station ends at once, the other two are the new one unchanged
#   pkg/app-<NEW>.dmg        the new client as the Mac app the old one replaces itself with (drill main)
#   pkg/app-<NEXT>.dmg       the new client as a Mac app of version NEXT, in a tar the rig's hdiutil "mounts"
#   the test channel's key and certificate
set -euo pipefail
OLD=$1 NEW=$2 BROKEN=0.3.0-dev.20991231.8 NEXT=0.3.0-dev.20991231.9 LAST=0.3.0-dev.20991231.10
mkdir -p /work/pkg /work/tmp; cd /work/tmp
client() { # <out dir> <name>
  mkdir -p "$2"; tar -xzf "$1"/Polyforge-*-linux-amd64.tar.gz -C "$2" --strip-components=1
  /dmg/dmg extract "$1"/Polyforge-*-arm64.dmg "$2.hfs" > /dev/null
  local app; app=$(/dmg/hfsplus "$2.hfs" ls / | grep -o 'Polyforge.*\.app')
  for f in app.asar release.json; do /dmg/hfsplus "$2.hfs" extract "/$app/Contents/Resources/$f" "$2.$f" > /dev/null; done
  rm "$2/resources/app.asar"; mv "$2.app.asar" "$2/resources/client.asar"; mv "$2.release.json" "$2/resources/release.json"
  mkdir "$2/resources/app"; cp /rig/app/main.cjs "$2/resources/app/"
  python3 -I /rig/asar.py "$2/resources/client.asar" "$2.x"
  python3 -I - "$2.x/package.json" "$2/resources/app/package.json" <<'P'
import json,sys; p=json.load(open(sys.argv[1])); p['main']='main.cjs'; json.dump(p,open(sys.argv[2],'w'))
P
  mv "$2" /work/; rm -rf "$2.hfs" "$2.x"
}
host() { # <out dir> <version>
  mkdir -p "$2"; tar -xf "$1/polyforge-host-$2-darwin-arm64.tar" -C "$2"
  mkdir "$2.l"; tar -xf "$1/polyforge-host-$2-linux-amd64.tar" -C "$2.l"
  # Everything that is not a program must be the same file in both packages.
  diff -rq "$2" "$2.l" | sed "s/^/  $2 darwin≠linux: /" || true
  local f; for f in runtime/bin/node station/aihub/aihub tailscale/tailscale tailscale/tailscaled; do cp "$2.l/$f" "$2/$f"; done
  rm -rf "$2.l"; pack "$2"
}
pack() { (cd "$1" && tar --sort=name --owner=0 --group=0 --numeric-owner -cf "/work/pkg/$1.tar" .release.json $(ls)); }
renamed() { # <version>
  cp -r "$NEW" "$1"; sed -i "s/${NEW//./\\.}/$1/g" "$1/.release.json" "$1/bin/pf.mjs" "$1/station/station.mjs"
  sed -i "s/\"minClient\":\"[^\"]*\"/\"minClient\":\"$NEW\"/" "$1/.release.json"
}
client /old client-old & client /new client-new & host /old "$OLD" & [[ $OLD == "$NEW" ]] || host /new "$NEW" & wait
renamed "$NEXT"; pack "$NEXT" &
renamed "$LAST"; pack "$LAST" &
{ mkdir -p "dmg/Polyforge Dev.app/Contents"; cp -r /work/client-new "dmg/Polyforge Dev.app/Contents/MacOS"
  printf '{"version":"%s"}\n' "$NEXT" > "dmg/Polyforge Dev.app/Contents/MacOS/resources/release.json"; tar -cf "/work/pkg/app-$NEXT.dmg" -C dmg "Polyforge Dev.app"; } &
{ mkdir -p "dmgnew/Polyforge Dev.app/Contents"; cp -r /work/client-new "dmgnew/Polyforge Dev.app/Contents/MacOS"; tar -cf "/work/pkg/app-$NEW.dmg" -C dmgnew "Polyforge Dev.app"; } &
renamed "$BROKEN"; printf 'console.error("pf daemon: rehearsal: this version never comes up"); process.exit(1);\n' > "$BROKEN/station/station.mjs"; pack "$BROKEN" & wait
openssl genpkey -algorithm ed25519 -out /work/channel.key 2> /dev/null; openssl pkey -in /work/channel.key -pubout -out /work/channel.pub
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=dl.polyforge.silgrid.ai -addext subjectAltName=DNS:dl.polyforge.silgrid.ai -keyout /work/tls.key -out /work/tls.crt 2> /dev/null
gcc -shared -fPIC -o /work/preload.so /rig/fake/preload.c
rm -rf /work/tmp; chmod -R a+rX /work; ls -la /work/pkg
