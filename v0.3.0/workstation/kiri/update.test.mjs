import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { stageUpdate } from './update.mjs';

const trustedOrigin = 'https://updates.example.invalid';
const manifestUrl = `${trustedOrigin}/kiri/seed.json`;
const signatureUrl = `${manifestUrl}.sig`;
const archiveUrl = `${trustedOrigin}/kiri/seed.tar?release=preview`;
const archiveBytes = Buffer.from('synthetic Docker save archive bytes\n');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const seed = {
  platform: 'linux/arm64',
  version: '0.3.0-preview.1',
  sha256: createHash('sha256').update(archiveBytes).digest('hex'),
  imageId: `sha256:${'a'.repeat(64)}`,
  archiveSize: archiveBytes.length,
  archiveUrl,
};

function archiveResponse(...chunks) {
  return new Response(new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else controller.close();
    },
  }));
}

async function fixture(t, { changes, manifestBytes, signatureBytes, signedBytes, responses } = {}) {
  const tempDir = await mkdtemp(join(tmpdir(), 'kiri-update-fixture-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const bytes = manifestBytes ?? Buffer.from(`${JSON.stringify({ ...seed, ...changes }, null, 2)}\n`);
  const signature = signatureBytes ?? sign(null, signedBytes ?? bytes, privateKey);
  const routes = {
    [manifestUrl]: () => new Response(bytes),
    [signatureUrl]: () => new Response(signature),
    [archiveUrl]: () => archiveResponse(archiveBytes.subarray(0, 5), archiveBytes.subarray(5)),
    ...responses,
  };
  const requests = [];
  return {
    bytes, requests, tempDir,
    run: (options = {}) => stageUpdate({
      trustedOrigin, publicKey, expectedVersion: seed.version, maxArchiveBytes: 1024,
      manifestUrl, signatureUrl, tempDir,
      fetchImpl: async (url, init) => {
        requests.push(url);
        assert.equal(init.redirect, 'error');
        assert.equal(init.credentials, 'omit');
        assert.equal(init.signal, options.signal);
        assert.ok(Object.hasOwn(routes, url), `Unexpected URL: ${url}`);
        return routes[url](init);
      },
      ...options,
    }),
  };
}

async function expectFailure(f, message, requests, options) {
  await assert.rejects(f.run(options), message);
  assert.deepEqual(f.requests, requests);
  assert.deepEqual(await readdir(f.tempDir), []);
}

const metadataRequests = [manifestUrl, signatureUrl];
const allRequests = [...metadataRequests, archiveUrl];

test('stages the exact signed manifest and streamed archive as private startLocal inputs', async t => {
  const f = await fixture(t);
  const { manifest, archive, version, cleanup } = await f.run();
  assert.equal(version, seed.version);
  assert.deepEqual(await readFile(manifest), f.bytes);
  assert.deepEqual(await readFile(archive), archiveBytes);
  assert.equal(dirname(manifest), dirname(archive));
  assert.equal((await stat(dirname(archive))).mode & 0o777, 0o700);
  assert.equal((await stat(manifest)).mode & 0o777, 0o600);
  assert.equal((await stat(archive)).mode & 0o777, 0o600);
  assert.deepEqual(f.requests, allRequests);
  await cleanup();
  await cleanup();
  assert.deepEqual(await readdir(f.tempDir), []);
});

for (const [name, options, message] of [
  ['a tampered manifest', { signedBytes: Buffer.from('different bytes') }, /Invalid .* signature/],
  ['an untrusted signing key', { signatureBytes: sign(null, Buffer.from(`${JSON.stringify(seed, null, 2)}\n`),
    generateKeyPairSync('ed25519').privateKey) }, /Invalid .* signature/],
  ['a short detached signature', { signatureBytes: Buffer.alloc(63) }, /Invalid .* signature/],
  ['malformed signed JSON', { manifestBytes: Buffer.from('{') }, /UTF-8 JSON/],
  ['a different platform', { changes: { platform: 'linux/amd64' } }, /linux\/arm64/],
  ['a different signed version', { changes: { version: '0.3.0-preview.2' } }, /requested version/],
  ['an invalid SHA-256', { changes: { sha256: 'x'.repeat(64) } }, /archive SHA-256/],
  ['a mutable image tag', { changes: { imageId: 'station:latest' } }, /Docker image ID/],
  ['a non-integer signed size', { changes: { archiveSize: 0.5 } }, /allowed range/],
  ['a signed size over the local budget', { changes: { archiveSize: 1025 } }, /allowed range/],
  ['an HTTP archive URL', { changes: { archiveUrl: archiveUrl.replace('https:', 'http:') } }, /trusted update origin/],
  ['an archive URL on another host', { changes: { archiveUrl: 'https://other.example.invalid/seed.tar' } }, /trusted update origin/],
  ['an archive URL on another port', { changes: { archiveUrl: `${trustedOrigin}:8443/seed.tar` } }, /trusted update origin/],
  ['a credentialed archive URL', { changes: { archiveUrl: archiveUrl.replace('://', '://user:pass@') } }, /without credentials/],
  ['an archive URL with empty userinfo', { changes: { archiveUrl: archiveUrl.replace('://', '://@') } }, /without credentials/],
  ['an archive URL without an authority', { changes: { archiveUrl: archiveUrl.replace('://', ':///') } }, /absolute HTTPS/],
  ['an archive URL with a fragment', { changes: { archiveUrl: `${archiveUrl}#` } }, /fragment/],
  ['a relative archive URL', { changes: { archiveUrl: '/seed.tar' } }, /absolute HTTPS/],
]) {
  test(`rejects ${name} before requesting the archive`, async t => {
    await expectFailure(await fixture(t, options), message, metadataRequests);
  });
}

for (const [name, options, message] of [
  ['a non-HTTPS trusted origin', { trustedOrigin: 'http://updates.example.invalid' }, /absolute HTTPS/],
  ['a non-origin trust URL', { trustedOrigin: `${trustedOrigin}/kiri` }, /bare HTTPS update origin/],
  ['a cross-origin manifest URL', { manifestUrl: 'https://other.example.invalid/seed.json' }, /trusted update origin/],
  ['a cross-origin signature URL', { signatureUrl: 'https://other.example.invalid/seed.sig' }, /trusted update origin/],
  ['a private key', { publicKey: privateKey }, /Ed25519 public KeyObject/],
  ['a different key type', { publicKey: generateKeyPairSync('x25519').publicKey }, /Ed25519 public KeyObject/],
  ['an invalid requested version', { expectedVersion: 'latest' }, /SemVer/],
]) {
  test(`rejects ${name} before any request`, async t => {
    await expectFailure(await fixture(t), message, [], options);
  });
}

for (const [url, location, requests] of [
  [manifestUrl, `${trustedOrigin}/other.json`, [manifestUrl]],
  [signatureUrl, 'https://other.example.invalid/seed.sig', metadataRequests],
  [archiveUrl, 'https://other.example.invalid/seed.tar', allRequests],
]) {
  test(`rejects a redirect from ${new URL(url).pathname}`, async t => {
    const f = await fixture(t, { responses: { [url]: () => Response.redirect(location) } });
    await expectFailure(f, /without a redirect/, requests);
  });
}

test('bounds the metadata responses before requesting the archive', async t => {
  const largeManifest = await fixture(t, { manifestBytes: Buffer.alloc(64 * 1024 + 1) });
  await expectFailure(largeManifest, /Manifest exceeds 65536 bytes/, [manifestUrl]);
  const largeSignature = await fixture(t, { signatureBytes: Buffer.alloc(65) });
  await expectFailure(largeSignature, /Signature exceeds 64 bytes/, metadataRequests);
});

for (const [name, chunks, message] of [
  ['a short archive', [archiveBytes.subarray(1)], /archive size mismatch/],
  ['an oversized archive', [archiveBytes, Buffer.from('extra')], /exceeds the signed size/],
  ['a wrong archive digest', [Buffer.alloc(archiveBytes.length)], /archive SHA-256 mismatch/],
]) {
  test(`cleans up after ${name}`, async t => {
    const f = await fixture(t, { responses: { [archiveUrl]: () => archiveResponse(...chunks) } });
    await expectFailure(f, message, allRequests);
  });
}

test('does not request or stage anything when already aborted', async t => {
  const reason = new Error('cancelled before staging');
  await expectFailure(await fixture(t), error => error === reason, [], { signal: AbortSignal.abort(reason) });
});

test('cancels the response and cleans up after aborting a partial archive write', { timeout: 5000 }, async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  let cancelled = false;
  const f = await fixture(t, { responses: { [archiveUrl]: () => new Response(new ReadableStream({
    start(stream) { stream.enqueue(archiveBytes.subarray(0, 5)); },
    cancel() { cancelled = true; },
  })) } });
  const pending = f.run({ signal: controller.signal });
  const reason = new Error('cancelled mid-download');
  const rejection = assert.rejects(pending, error => error === reason);
  // Observe a real partial file before aborting the stalled response.
  while (true) {
    const [dir] = await readdir(f.tempDir);
    if (dir) {
      const file = await stat(join(f.tempDir, dir, 'seed.tar')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (file?.size === 5) break;
    }
    await delay(5, undefined, { signal: t.signal });
  }
  controller.abort(reason);
  await rejection;
  assert.equal(cancelled, true);
  assert.deepEqual(f.requests, allRequests);
  assert.deepEqual(await readdir(f.tempDir), []);
});
