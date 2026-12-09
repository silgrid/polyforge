import { createHash, createPublicKey } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseReleasePayloadVersion } from './release-order.mjs';

export function developmentVersion(version) {
  return parseReleasePayloadVersion(version)?.kind === 'development';
}

/** Optional image pin, never read from the state volume or from an update request. */
export function readDevChannel(dir, publicChannel) {
  let fd;
  try {
    fd = openSync(join(dir, 'dev-channel.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return;
    const p = JSON.parse(readFileSync(fd, 'utf8'));
    if (Object.keys(p).sort().join() !== 'channel,keyId,origins,publicKeyPem,root' || p.channel !== 'dev' ||
        typeof p.root !== 'string' || !/^\/channels\/[a-z0-9][a-z0-9_-]*$/.test(p.root) ||
        p.root === '/channels/dev' || p.root === publicChannel.root || !Array.isArray(p.origins) ||
        p.origins.length < 1 || p.origins.length > 8 || new Set(p.origins).size !== p.origins.length ||
        !p.origins.every(o => typeof o === 'string' && new URL(o).protocol === 'https:' && new URL(o).origin === o)) return;
    const key = createPublicKey(p.publicKeyPem);
    const fingerprint = k => createHash('sha256').update(k.export({ type: 'spki', format: 'der' })).digest('hex');
    if (key.asymmetricKeyType !== 'ed25519' || fingerprint(key) === fingerprint(publicChannel.key) ||
        p.keyId !== `devbundle-${fingerprint(key).slice(0, 16)}`) return;
    return { channel: 'dev', development: true, root: p.root, origins: p.origins, keyId: p.keyId, key, arch: publicChannel.arch };
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}
