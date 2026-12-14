import { posix } from 'node:path';
import { hostOpPath, isHostVersion } from './hostop-paths.ts';
import { isHostOpSource } from '@polyforge/host';
import type { HostOpTransport } from './hostop-transport.ts';

// A channel digest comes from an envelope the main process verified; a dev digest from the trusted host's .sha256 file.
export type HostOpArtifact = {
  version: string; sha256: string;
  source: { type: 'channel'; url: string } | { type: 'dev'; path: string };
};

// Each line first checks whether its result is already there, so a rerun after any interruption is safe. A channel
// archive stays in .dl/: an ordinary account's root setup copies it from there.
const prepare = `set -eu
umask 077
root=$1 version=$2 digest=$3 source=$4 location=$5
mkdir -p -- "$root/.dl"
cd -- "$root"
if [ "$source" = channel ]; then
  archive=.dl/$version.tar
  [ -f "$archive" ] || { curl -fsSL --retry 3 -o "$archive.partial" -- "$location" || exit 46
    printf '%s  %s\\n' "$digest" "$archive.partial" | sha256sum -c --status - || { rm -f -- "$archive.partial"; exit 47; }
    mv -f -- "$archive.partial" "$archive"; }
else
  archive=$location
  printf '%s  %s\\n' "$digest" "$archive" | sha256sum -c --status - || exit 47
fi
[ -f "$version/.release.json" ] || {
  rm -rf -- "$version.partial" && mkdir -- "$version.partial"
  tar -xf "$archive" --no-same-owner -C "$version.partial" || exit 48
  "$version.partial/runtime/bin/node" -e 'const fs = require("fs"), [file, version, type, sha256] = process.argv.slice(1);
const meta = JSON.parse(fs.readFileSync(file, "utf8"));
if (meta.version !== version) process.exit(1);
meta.source = { type, sha256 };
fs.writeFileSync(file, JSON.stringify(meta) + "\\n");' "$version.partial/.release.json" "$version" "$source" "$digest" || exit 48
  # A visible release must not outlive its contents after power loss.
  sync -f -- "$version.partial"
  mv -T -- "$version.partial" "$version"
  sync -f -- .
}
cat -- "$version/.release.json"`;

/** Fetches (channel) or checks (dev) the archive on the host and unpacks it into <releases>/<version>; returns that path. */
export async function prepareHostOpRelease(transport: HostOpTransport, releasesDir: string, artifact: HostOpArtifact): Promise<string> {
  const root = hostOpPath(releasesDir, 'releases directory');
  if (posix.basename(root) !== 'releases') throw new Error('invalid releases directory');
  if (!isHostVersion(artifact.version)) throw new Error('invalid artifact version');
  const { source } = artifact;
  if (!isHostOpSource({ type: source.type, sha256: artifact.sha256 })) throw new Error('invalid artifact digest or source');
  const location = source.type === 'dev' ? hostOpPath(source.path, 'developer archive path') : source.url;
  const r = await transport.exec(['sh', '-c', prepare, 'hostop-prepare', root, artifact.version, artifact.sha256, source.type, location], null);
  if (r.code === 46) throw new Error('could not fetch native host archive');
  if (r.code === 47) throw new Error('native host archive digest mismatch');
  if (r.code === 48) throw new Error('invalid native host archive layout or metadata');
  if (r.code !== 0) throw new Error(`native host release preparation exited with ${r.code}`);
  let meta;
  try { meta = JSON.parse(r.stdout); } catch { /* rejected below */ }
  if (meta?.version !== artifact.version || !isHostOpSource(meta.source) || meta.source.type !== source.type || meta.source.sha256 !== artifact.sha256) {
    throw new Error('native release already exists with a different source');
  }
  return posix.join(root, artifact.version);
}
