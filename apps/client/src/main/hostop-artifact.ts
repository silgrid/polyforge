import { posix } from 'node:path';
import { parseHostVersion, parseReleasePayloadVersion, releaseVersion } from '@polyforge/shared';
import { hostOpPath, isHostOpSource, isHostVersion } from './hostop-paths.ts';
import type { HostOpTransport } from './hostop-transport.ts';

// The main process supplies channel descriptors only after envelope verification; dev inputs come from the trusted host.
export type HostOpArtifact = {
  version: string; sha256: string; platform: 'linux/amd64' | 'linux/arm64';
  source: { type: 'channel'; url: string; proxy?: string } | { type: 'dev'; path: string };
};

function urlArg(text: string, proxy: boolean): string {
  try {
    const url = new URL(text);
    if ((url.protocol === 'https:' || (proxy && url.protocol === 'http:')) && url.hostname &&
        !url.username && !url.password && !url.hash && !url.search && !/[\x00-\x20\x7f]/.test(text) &&
        (!proxy || url.pathname === '/')) return url.href;
  } catch { /* rejected below */ }
  throw new Error(proxy ? 'invalid download proxy' : 'invalid artifact URL');
}

const stamp = `
const fs = require('node:fs');
const [version, platform, type, sha256, versionPattern, minClient] = process.argv.slice(1);
function readMeta(path) {
  const stat = fs.lstatSync(path);
  if (!stat.isFile() || stat.size > 8192) process.exit(1);
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}
const meta = readMeta('.release.json');
const manifest = readMeta('manifest.json');
if (meta?.version !== version || meta.platform !== platform ||
    (minClient ? meta.minClient !== minClient : typeof meta.minClient !== 'string' ||
      meta.minClient.length > 64 || /\\s/.test(meta.minClient) || !new RegExp(versionPattern).test(meta.minClient)) ||
    typeof meta.commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(meta.commit) ||
    manifest?.algorithm !== 'pf-tree-v1' || !Number.isSafeInteger(manifest.files) || manifest.files < 1 ||
    !Number.isSafeInteger(manifest.expanded) || manifest.expanded < 1 ||
    typeof manifest.tree !== 'string' || manifest.tree.length !== 64 || !/^[a-f0-9]+$/.test(manifest.tree)) process.exit(1);
meta.source = { type, sha256 };
fs.writeFileSync('.release-install.json', JSON.stringify(meta) + '\\n', { flag: 'wx' });
fs.renameSync('.release-install.json', '.release.json');`;

const prepare = `set -eu
umask 077
root=$1 version=$2 platform=$3 digest=$4 source=$5 location=$6 proxy=$7 stamp=$8 version_pattern=$9 min_client=\${10} uid=\${11} verify_dev_bytes=\${12-}
if [ -n "$uid" ]; then
  [ "$(/usr/bin/id -u)" = "$uid" ] && [ "$(/usr/bin/id -ru)" = "$uid" ] || exit 45
fi
if [ -n "$verify_dev_bytes" ] && [ "$root" = /opt/polyforge/releases ]; then
  [ "$(/usr/bin/id -u)" = 0 ] && [ "$(/usr/bin/id -ru)" = 0 ] || exit 45
fi
final="$root/$version"
usable() {
  for item in . runtime runtime/bin runtime/bin/node hostop hostop/hostop.mjs .release.json manifest.json; do
    [ ! -L "$1/$item" ] && [ -e "$1/$item" ] || return 1
  done
  [ -f "$1/.release.json" ] && [ -f "$1/manifest.json" ] && [ -f "$1/runtime/bin/node" ] &&
    [ -x "$1/runtime/bin/node" ] && [ -f "$1/hostop/hostop.mjs" ]
}
installedMetadata() {
  [ ! -L "$final" ] && [ "$(realpath -e -- "$final")" = "$final" ] &&
    usable "$final" && cat -- "$final/.release.json" || exit 45
}
[ "$(realpath -m -- "$root")" = "$root" ] && [ ! -L "$root/.dl" ] || exit 45
if [ "$(id -u)" -eq 0 ] && [ "$root" = /opt/polyforge/releases ]; then
  # The bundled runtime must not start from a directory another account can replace.
  for path in / /opt /opt/polyforge "$root" "$root/.dl"; do
    [ -e "$path" ] || continue
    [ -d "$path" ] && [ "$(stat -c %u -- "$path")" = 0 ] || exit 45
    mode=$(stat -c %a -- "$path") || exit 45
    [ "$((0$mode & 022))" -eq 0 ] || exit 45
  done
fi
if [ -e "$final" ] || [ -L "$final" ]; then
  [ -z "$min_client" ] || exit 45
  # A new notification cannot use cached metadata as proof of the current developer archive bytes.
  if [ -z "$verify_dev_bytes" ]; then installedMetadata; exit 0; fi
fi
mkdir -p -- "$root/.dl"
[ "$(realpath -e -- "$root/.dl")" = "$root/.dl" ] || exit 45
stage=$(mktemp -d -- "$root/.dl/hostop.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
if [ "$source" = channel ]; then
  curl -q --fail --silent --show-error --location --retry 3 --retry-max-time 300 --max-time 300 --proto '=https' --proto-redir '=https' --globoff \\
    --proxy "$proxy" --noproxy '' --max-filesize 536870912 --output "$stage/archive.partial" -- "$location" || exit 46
else
  [ "$(realpath -e -- "$location")" = "$location" ] && [ -f "$location" ] &&
    [ "$(stat -c %s -- "$location")" -le 536870912 ] && cp -- "$location" "$stage/archive.partial" || exit 46
fi
[ "$(stat -c %s -- "$stage/archive.partial")" -le 536870912 ] || exit 46
(cd -- "$stage" && printf '%s  archive.partial\\n' "$digest" | sha256sum --check --status) || exit 47
if [ -n "$verify_dev_bytes" ] && { [ -e "$final" ] || [ -L "$final" ]; }; then installedMetadata; exit 0; fi
mkdir -- "$stage/release"
env -u TAR_OPTIONS tar -xf "$stage/archive.partial" --keep-old-files --no-same-owner --no-same-permissions -C "$stage/release" || exit 48
usable "$stage/release" || exit 48
(cd -- "$stage/release" && env -u NODE_OPTIONS -u NODE_PATH ./runtime/bin/node --input-type=commonjs -e "$stamp" -- \\
  "$version" "$platform" "$source" "$digest" "$version_pattern" "$min_client") || exit 48
# A visible release must not outlive its contents after power loss.
sync -f -- "$stage/release" || exit 45
mv -Tn -- "$stage/release" "$final" || exit 45
if [ -n "$min_client" ]; then [ ! -e "$stage/release" ] || exit 45; fi
sync -f -- "$root" || exit 45
installedMetadata`;

export function ordinaryDevArchive(home: string, version: string, platform: HostOpArtifact['platform']): string {
  return `${home}/.polyforge/dev-builds/host/polyforge-host-${version}-${platform.replace('/', '-')}.tar`;
}

type OrdinaryPreparation = Readonly<{ uid: string; home: string } & ({ minClient: string } | { upgrade: true })>;

/** Stages bytes on the trusted Linux host. Nothing is executed from an archive before its expected digest matches. */
export async function prepareHostOpRelease(transport: HostOpTransport, releasesDir: string, artifact: HostOpArtifact,
  ordinary?: OrdinaryPreparation, verifyDevBytes?: 'verify-dev-bytes'): Promise<string> {
  const root = hostOpPath(releasesDir, 'releases directory');
  if (posix.basename(root) !== 'releases') throw new Error('invalid releases directory');
  if (!isHostVersion(artifact.version)) throw new Error('invalid artifact version');
  if (artifact.platform !== 'linux/amd64' && artifact.platform !== 'linux/arm64') throw new Error('invalid artifact platform');
  const source = artifact.source;
  const upgrade = !!ordinary && 'upgrade' in ordinary;
  const minClient = ordinary && 'minClient' in ordinary ? ordinary.minClient : undefined;
  if ((verifyDevBytes && (source.type !== 'dev' || ordinary)) || (upgrade && source.type !== 'dev')) {
    throw new Error('byte recheck requires a developer upgrade archive');
  }
  if (upgrade) verifyDevBytes = 'verify-dev-bytes';
  if (ordinary) {
    const { uid, home } = ordinary;
    const kind = parseReleasePayloadVersion(artifact.version)?.kind;
    if (!/^[1-9][0-9]{0,9}(?![\s\S])/.test(uid) || Number(uid) >= 0xffffffff || (!upgrade && !parseReleasePayloadVersion(minClient)) ||
        !/^\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*(?![\s\S])/.test(home) ||
        root !== `${home}/.local/lib/polyforge/releases` ||
        (source.type === 'dev' ? !parseHostVersion(artifact.version)?.local || source.path !== ordinaryDevArchive(home, artifact.version, artifact.platform) :
          kind !== 'stable' && kind !== 'rc')) throw new Error('invalid ordinary install artifact');
  }
  if (!isHostOpSource({ type: source?.type, sha256: artifact.sha256 })) throw new Error('invalid artifact digest or source');
  const filename = `polyforge-host-${artifact.version}-${artifact.platform.replace('/', '-')}.tar`;
  const location = source.type === 'dev' ? hostOpPath(source.path, 'developer archive path') : urlArg(source.url, false);
  if (source.type === 'dev' && !location.endsWith(`/.polyforge/dev-builds/host/${filename}`)) throw new Error('invalid developer archive path');
  if (source.type === 'channel' && !new URL(location).pathname.endsWith(`/${filename}`)) throw new Error('invalid artifact URL');
  const proxy = source.type === 'channel' && source.proxy !== undefined ? urlArg(source.proxy, true) : '';
  const r = await transport.exec(['sh', '-c', prepare, 'hostop-prepare', root, artifact.version, artifact.platform, artifact.sha256,
    source.type, location, proxy, stamp, releaseVersion.source, minClient ?? '', ordinary?.uid ?? '',
    ...(verifyDevBytes ? [verifyDevBytes] : [])], null);
  if (r.code === 45) throw new Error('native release already exists with different or unrecognized provenance, or cannot be published');
  if (r.code === 46) throw new Error('could not fetch native host archive');
  if (r.code === 47) throw new Error('native host archive digest mismatch');
  if (r.code === 48) throw new Error('invalid native host archive layout or metadata');
  if (r.code !== 0) throw new Error(`native host release preparation exited with ${r.code}`);
  let meta;
  try { if (!(minClient || verifyDevBytes) || r.stderr === '') meta = JSON.parse(r.stdout); } catch { /* rejected below */ }
  if (meta?.version !== artifact.version || meta.platform !== artifact.platform ||
      (minClient === undefined ? !isHostVersion(meta.minClient) : meta.minClient !== minClient) ||
      typeof meta.commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(meta.commit) ||
      !isHostOpSource(meta.source) || meta.source.type !== source.type || meta.source.sha256 !== artifact.sha256) {
    throw new Error('native release already exists with different or unrecognized provenance');
  }
  return posix.join(root, artifact.version);
}
