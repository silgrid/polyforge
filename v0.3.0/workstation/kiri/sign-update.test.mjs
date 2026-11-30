import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stageUpdate } from './update.mjs';

const signer = fileURLToPath(new URL('./sign-update.mjs', import.meta.url));
test('offline signer emits metadata accepted by the updater for exactly the pinned seed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-sign-update-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const seedDir = join(root, 'seed');
  await mkdir(seedDir);
  const archive = Buffer.from('fixture ARM64 archive');
  const seed = { platform: 'linux/arm64', imageId: `sha256:${'b'.repeat(64)}`, sha256: createHash('sha256').update(archive).digest('hex') };
  await writeFile(join(seedDir, 'seed.tar'), archive);
  await writeFile(join(seedDir, 'seed-manifest.json'), JSON.stringify(seed));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const origin = 'https://updates.fixture.invalid';
  const version = '0.3.1';
  const archiveUrl = `${origin}/arm64/seed.tar`;
  function run(destination, url = archiveUrl) {
    const result = spawnSync(process.execPath, [signer, seedDir, version, origin, url, destination], {
      input: privateKey.export({ type: 'pkcs8', format: 'pem' }), encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(result.error);
    return result;
  }
  const signed = run(join(root, 'signed'));
  assert.equal(signed.status, 0, signed.stderr);
  const paths = JSON.parse(signed.stdout);
  const manifest = await readFile(paths.manifest);
  const signature = await readFile(paths.signature);
  assert.equal(signature.length, 64);
  assert.deepEqual(JSON.parse(manifest), { version, ...seed, archiveUrl, archiveSize: archive.length });
  const objects = new Map([[`${origin}/seed.json`, manifest], [`${origin}/seed.json.sig`, signature], [archiveUrl, archive]]);
  const staged = await stageUpdate({ trustedOrigin: origin, publicKey, expectedVersion: version, maxArchiveBytes: 1024,
    manifestUrl: `${origin}/seed.json`, signatureUrl: `${origin}/seed.json.sig`, tempDir: root,
    fetchImpl: async url => new Response(objects.get(url), { status: objects.has(url) ? 200 : 404 }),
  });
  try { assert.deepEqual(await readFile(staged.archive), archive); }
  finally { await staged.cleanup(); }
  assert.equal(run(join(root, 'foreign'), 'https://other.fixture.invalid/seed.tar').status, 1);
  await writeFile(join(seedDir, 'seed.tar'), 'tampered');
  const refused = run(join(root, 'tampered'));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /SHA-256 does not match/);
});
