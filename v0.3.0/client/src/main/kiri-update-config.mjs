import { createPublicKey } from 'node:crypto';

function parseVersion(value) {
  const match = typeof value === 'string' && value.length <= 128 &&
    /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match || match[0] !== value) throw new Error('Expected a Kiri SemVer.');
  const prerelease = match[4]?.split('.');
  if (prerelease?.some(part => /^0[0-9]+$/.test(part))) throw new Error('Invalid Kiri prerelease version.');
  return { core: match.slice(1, 4).map(BigInt), prerelease };
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  const order = (x, y) => x < y ? -1 : x > y ? 1 : 0;
  for (const [i, part] of a.core.entries()) {
    const cmp = order(part, b.core[i]);
    if (cmp) return cmp;
  }
  if (!a.prerelease || !b.prerelease) return order(!a.prerelease, !b.prerelease);
  for (const [i, part] of a.prerelease.entries()) {
    const other = b.prerelease[i];
    if (other === undefined) return 1;
    const numeric = /^[0-9]+$/.test(part);
    const otherNumeric = /^[0-9]+$/.test(other);
    const cmp = numeric && otherNumeric ? order(BigInt(part), BigInt(other)) :
      numeric !== otherNumeric ? order(otherNumeric, numeric) : order(part, other);
    if (cmp) return cmp;
  }
  return order(a.prerelease.length, b.prerelease.length);
}

export function updateConfig(config) {
  const { origin, manifestPath, signaturePath, publicKeyPem, seedVersion } = config;
  if (Object.keys(config).length !== 5) throw new Error('Unexpected Kiri update configuration fields.');
  parseVersion(seedVersion);
  const url = new URL(origin);
  if (url.protocol !== 'https:' || origin !== url.origin) throw new Error('Expected a bare canonical HTTPS Kiri update origin.');
  const metadataUrl = path => {
    if (typeof path !== 'string' || !/^\/(?!\/)[A-Za-z0-9._~/-]+$/.test(path) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) {
      throw new Error('Expected a fixed absolute Kiri metadata path.');
    }
    return origin + path;
  };
  if (manifestPath === signaturePath || typeof publicKeyPem !== 'string' || !publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----')) {
    throw new Error('Expected distinct Kiri metadata paths and an Ed25519 SPKI public key.');
  }
  const publicKey = createPublicKey(publicKeyPem);
  if (publicKey.asymmetricKeyType !== 'ed25519' ||
      publicKey.export({ type: 'spki', format: 'pem' }).trim() !== publicKeyPem.replace(/\r\n/g, '\n').trim()) {
    throw new Error('Expected exactly one Ed25519 SPKI public key.');
  }
  return { origin, manifestUrl: metadataUrl(manifestPath), signatureUrl: metadataUrl(signaturePath), publicKey, seedVersion };
}
