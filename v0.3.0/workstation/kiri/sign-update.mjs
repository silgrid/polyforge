import { createHash, createPrivateKey, sign } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const versionPattern = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function httpsUrl(value, trustedOrigin) {
  const url = /^https:\/\/[^/?#@]+(?:[/?]|$)/i.test(value) && !/[\s\u0000-\u001f\u007f\\#]/u.test(value) && URL.parse(value);
  if (!url || url.protocol !== 'https:' || (trustedOrigin && url.origin !== trustedOrigin)) {
    throw new Error('Expected an HTTPS URL on the trusted update origin.');
  }
  return url;
}

async function archiveMetadata(path) {
  await using file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  if (!(await file.stat()).isFile()) throw new Error('The seed archive must be a regular file.');
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path, { fd: file.fd, autoClose: false })) {
    hash.update(chunk);
    size += chunk.length;
  }
  if (!size || !Number.isSafeInteger(size)) throw new Error('Invalid seed archive size.');
  return { size, sha256: hash.digest('hex') };
}

async function signingKey() {
  const parts = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) throw new Error('Invalid input for the Ed25519 signing key.');
    parts.push(chunk);
  }
  let key;
  try { key = createPrivateKey(Buffer.concat(parts)); }
  catch { throw new Error('Expected an offline Ed25519 private key on standard input.'); }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an offline Ed25519 private key on standard input.');
  return key;
}

const [seedDir, version, originText, archiveText, destination, ...extra] = process.argv.slice(2);
try {
  if (!seedDir || !version || !originText || !archiveText || !destination || extra.length) {
    throw new Error('Usage: node sign-update.mjs SEED_DIR VERSION TRUSTED_ORIGIN ARCHIVE_URL NEW_OUTPUT_DIRECTORY < PRIVATE_KEY_PEM');
  }
  const match = versionPattern.exec(version);
  if (!match || match[1]?.split('.').some(part => /^0[0-9]+$/.test(part))) throw new Error('Expected an exact SemVer.');
  const origin = httpsUrl(originText);
  if (origin.href !== `${origin.origin}/`) throw new Error('Expected a bare HTTPS update origin.');
  const archiveUrl = httpsUrl(archiveText, origin.origin);
  const { imageId, platform, sha256 } = JSON.parse(await readFile(join(seedDir, 'seed-manifest.json'), 'utf8'));
  if (platform !== 'linux/arm64' || typeof imageId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(imageId) ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid ARM64 seed manifest.');
  const archive = await archiveMetadata(join(seedDir, 'seed.tar'));
  if (archive.sha256 !== sha256) throw new Error('The seed archive SHA-256 does not match its manifest.');
  const key = await signingKey();
  const bytes = Buffer.from(JSON.stringify({ version, platform, imageId, sha256, archiveUrl: archiveUrl.href, archiveSize: archive.size }, null, 2) + '\n');
  const signature = sign(null, bytes, key);
  const output = resolve(destination);
  await mkdir(output, { mode: 0o700 });
  try {
    const manifest = join(output, 'seed.json');
    const signaturePath = join(output, 'seed.json.sig');
    await writeFile(manifest, bytes, { flag: 'wx', mode: 0o600 });
    await writeFile(signaturePath, signature, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ manifest, signature: signaturePath }));
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not sign the workstation update manifest.');
  process.exitCode = 1;
}
