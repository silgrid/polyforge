import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundlePayload } from '../channel.mjs';
import { verifyEnvelope } from '../envelope.mjs';
import { publish } from './fixtures.mjs';

const distributor = fileURLToPath(new URL('../../../../tools/release/dev-bundle-local.sh', import.meta.url));

/** Real component ZIPs enter the unmodified local distributor; every consumer sees its output bytes. */
export async function distribute(work, signer, version, tree) {
  const input = join(work, 'packer-output');
  const pubFile = join(work, 'delivery-public.pem');
  const workspace = join(work, 'delivery');
  const native = await publish(work, signer, version, tree);
  for (const arch of ['amd64', 'arm64']) {
    const dir = join(input, arch);
    await mkdir(join(dir, 'components'), { recursive: true });
    for (const c of native.components) await writeFile(join(dir, 'components', `${c.name}.zip`), native.files.get(c.sha256));
    await writeFile(join(dir, `payload-${version}.json`), JSON.stringify({ ...native.payload,
      platform: `linux/${arch}`, stage0: 2, security: false }));
  }
  await writeFile(pubFile, signer.publicKeyPem);
  const command = (args, input) => execFileSync('bash', [distributor, ...args], {
    env: { PATH: process.env.PATH, HOME: work, XDG_CONFIG_HOME: join(work, 'config'), TMPDIR: work,
      LANG: 'C.UTF-8', PF_RELEASE_CONFIG: join(work, 'must-not-load.env') },
    input, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  const transcript = [command(['init', workspace, pubFile, signer.keyId]),
    command(['stage', workspace, version, input], signer.key.export({ type: 'pkcs8', format: 'pem' })),
    command(['promote', workspace, version])];
  const output = join(workspace, 'download', 'development');
  const expect = { keyId: signer.keyId, channel: 'dev', version };
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  const artifacts = {};
  const indexBytes = await readFile(join(output, 'index.json'));
  artifacts['index.json'] = sha256(indexBytes);
  const index = verifyEnvelope(indexBytes, signer.publicKeyPem, { ...expect, kind: 'channel-index' }).payload;
  assert.deepEqual(index.live, { 'bundle/amd64': version, 'bundle/arm64': version });
  for (const arch of ['amd64', 'arm64']) {
    const raw = await readFile(join(output, 'bundle', arch, 'manifest.json'));
    artifacts[`bundle/${arch}/manifest.json`] = sha256(raw);
    assert.deepEqual(raw, await readFile(join(output, 'bundle', arch, `manifest-${version}.json`)));
    const payload = verifyEnvelope(raw, signer.publicKeyPem, { ...expect, kind: 'bundle' }).payload;
    assert.equal(bundlePayload(payload, { channel: 'dev', arch }).version, version);
    assert.deepEqual(payload.components, native.components);
    for (const c of payload.components) {
      const blob = await readFile(join(output, 'blobs', 'sha256', c.sha256));
      assert.equal(sha256(blob), c.sha256);
      artifacts[`blobs/sha256/${c.sha256}`] = sha256(blob);
    }
  }
  return { output, transcript, indexBytes, artifacts };
}
