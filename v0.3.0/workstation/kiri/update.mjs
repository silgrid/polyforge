import { createHash, KeyObject, verify } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const manifestLimit = 64 * 1024;
const signatureSize = 64;
const versionPattern = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isVersion(value) {
  if (typeof value !== 'string') return false;
  const match = versionPattern.exec(value);
  return Boolean(match) && !match[1]?.split('.').some(part => /^0[0-9]+$/.test(part));
}

function httpsUrl(value, label, origin) {
  const url = typeof value === 'string' && /^https:\/\/[^/?#@]+(?:[/?]|$)/i.test(value) &&
    !/[\s\u0000-\u001f\u007f\\#]/u.test(value) && URL.parse(value);
  if (!url || url.protocol !== 'https:' || (origin && url.origin !== origin)) {
    throw new Error(`${label} must be an absolute HTTPS URL on the trusted update origin, without credentials or a fragment.`);
  }
  return url;
}

function verifyManifest(bytes, signature, { publicKey, expectedVersion, maxArchiveBytes, origin }) {
  if (signature.length !== signatureSize || !verify(null, bytes, publicKey, signature)) {
    throw new Error('Invalid Kiri update manifest signature.');
  }

  let seed;
  try {
    seed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new Error('The signed Kiri update manifest must be UTF-8 JSON.');
  }
  if (seed?.platform !== 'linux/arm64') throw new Error('The Kiri update must target linux/arm64.');
  if (seed.version !== expectedVersion) throw new Error('The Kiri update version does not match the requested version.');
  if (typeof seed.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(seed.sha256) ||
      typeof seed.imageId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(seed.imageId)) {
    throw new Error('The Kiri update must pin an archive SHA-256 and a Docker image ID.');
  }
  if (!Number.isSafeInteger(seed.archiveSize) || seed.archiveSize < 1 || seed.archiveSize > maxArchiveBytes) {
    throw new Error('The signed Kiri archive size is outside the allowed range.');
  }
  return { seed, url: httpsUrl(seed.archiveUrl, 'Archive URL', origin) };
}

async function responseBody(url, label, fetchImpl, signal) {
  signal?.throwIfAborted();
  const response = await fetchImpl(url.href, { redirect: 'error', credentials: 'omit', signal });
  if (signal?.aborted || response.status !== 200 || response.redirected ||
      (response.url && response.url !== url.href) || !response.body) {
    await response.body?.cancel().catch(() => {});
    signal?.throwIfAborted();
    throw new Error(`${label} must return an HTTP 200 body without a redirect.`);
  }
  return Readable.fromWeb(response.body, { signal });
}

async function readMetadata(url, label, limit, fetchImpl, signal) {
  const body = await responseBody(url, label, fetchImpl, signal);
  let size = 0;
  const chunks = [];
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) throw new Error(`${label} exceeds ${limit} bytes.`);
    chunks.push(chunk);
  }
  signal?.throwIfAborted();
  return Buffer.concat(chunks, size);
}

async function downloadArchive(url, archive, seed, fetchImpl, signal) {
  const body = await responseBody(url, 'Archive', fetchImpl, signal);
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(body, async function* (chunks) {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > seed.archiveSize) throw new Error('Kiri archive exceeds the signed size.');
      hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal });
  if (size !== seed.archiveSize) throw new Error('Kiri archive size mismatch.');
  if (hash.digest('hex') !== seed.sha256) throw new Error('Kiri archive SHA-256 mismatch.');
}

/**
 * Stage a Docker save update. The caller supplies a trusted HTTPS origin, an
 * Ed25519 public KeyObject, an exact SemVer, and a local archive byte budget.
 * The detached signature is 64 raw bytes over the exact UTF-8 manifest bytes.
 * In addition to startLocal's fields, the manifest signs version, archiveUrl
 * (absolute HTTPS), and archiveSize (bytes). Both metadata URLs and the
 * archive URL must use the trusted origin. The caller owns cleanup on success.
 */
export async function stageUpdate({ trustedOrigin, publicKey, expectedVersion, maxArchiveBytes,
  manifestUrl, signatureUrl, signal, tempDir = tmpdir(), fetchImpl = globalThis.fetch }) {
  signal?.throwIfAborted();
  const origin = httpsUrl(trustedOrigin, 'Trusted origin');
  if (origin.href !== `${origin.origin}/`) throw new Error('Supply a bare HTTPS update origin.');
  if (!(publicKey instanceof KeyObject) || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Supply the trusted Ed25519 public KeyObject.');
  }
  if (!isVersion(expectedVersion)) throw new Error('Supply the expected Kiri update version as SemVer.');
  if (!Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes < 1) {
    throw new Error('Supply a positive Kiri archive byte budget.');
  }
  const metadataUrl = httpsUrl(manifestUrl, 'Manifest URL', origin.origin);
  const detachedUrl = httpsUrl(signatureUrl, 'Signature URL', origin.origin);
  const bytes = await readMetadata(metadataUrl, 'Manifest', manifestLimit, fetchImpl, signal);
  const signature = await readMetadata(detachedUrl, 'Signature', signatureSize, fetchImpl, signal);
  const { seed, url } = verifyManifest(bytes, signature, { publicKey, expectedVersion, maxArchiveBytes, origin: origin.origin });

  const dir = await mkdtemp(resolve(tempDir, 'polyforge-kiri-update-'));
  const manifest = join(dir, 'seed.json');
  const archive = join(dir, 'seed.tar');
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await downloadArchive(url, archive, seed, fetchImpl, signal);
    await writeFile(manifest, bytes, { flags: 'wx', mode: 0o600, signal });
    signal?.throwIfAborted();
    return { manifest, archive, version: seed.version, cleanup };
  } catch (error) {
    await cleanup();
    signal?.throwIfAborted();
    throw error;
  }
}
