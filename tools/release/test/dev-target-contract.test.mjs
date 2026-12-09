import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor, verifyEnvelope } from '../../../apps/workstation/channel/envelope.mjs';

const checker = fileURLToPath(new URL('../lib/dev-target-contract.mjs', import.meta.url));
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = publicKey.export({ type: 'spki', format: 'pem' });
const contract = {
  schema: 1, transport: 'alibaba-vm-caddy', origin: 'https://dl.polyforge.silgrid.ai',
  prefix: '/channels/development', vmRoot: '/srv/polyforge-development',
  publicKeyPem: pem, keyId: keyIdFor(pem, 'devbundle'),
  version: '0.3.0-rc.4.dev.1', commit: '1'.repeat(40), approvalRef: 'synthetic-approval',
};
function run(value, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-target-'));
  try {
    const file = join(dir, 'contract.json');
    writeFileSync(file, JSON.stringify(value));
    return spawnSync(process.execPath, [checker, file, ...extra], { encoding: 'utf8', timeout: 3000,
      env: { PATH: '/usr/bin:/bin', HOME: dir, XDG_CONFIG_HOME: dir, PF_RELEASE_CONFIG: join(dir, 'must-not-open') } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('superseded draft contract still grants no publication authorization', { timeout: 5000 }, () => {
  const result = run(contract);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.status, 'contract-valid-not-authorized');
  assert.equal(out.index, `${contract.origin}/channels/development/index.json`);
  assert.equal(out.target, '/srv/polyforge-development/download/development');
  assert.equal(out.bundle.amd64, `${contract.origin}/channels/development/bundle/amd64/manifest.json`);
  assert.equal(out.bundle.arm64, `${contract.origin}/channels/development/bundle/arm64/manifest.json`);
});

test('incomplete approval, alternate destination, public pin, and secrets fail closed', { timeout: 15000 }, () => {
  const doc = readFileSync(new URL('../../../apps/workstation/boot/CONTRACT.md', import.meta.url), 'utf8');
  const legacy = JSON.parse(doc.split('\n').find(line => line.startsWith('{"channel":"dev","origins":'))).publicKeyPem;
  for (const patch of [
    { prefix: '/channels/dev' }, { prefix: '/channels/rc' }, { prefix: '/channels/stable' },
    { prefix: '/channels/release' }, { prefix: '/channel/dev' }, { prefix: '/channel/rc' }, { prefix: '/channel/release' },
    { prefix: '/development' }, { prefix: '/channels/development/' }, { vmRoot: '/srv/polyforge' }, { transport: 'oss' },
    { origin: 'http://dl.polyforge.silgrid.ai' }, { origin: 'https://different.invalid' },
    { approvalRef: '' }, { commit: 'HEAD' }, { version: '0.3.0-rc.4' },
    { keyId: 'devbundle-' + '0'.repeat(16) }, { publicKeyPem: legacy, keyId: keyIdFor(legacy, 'devbundle') },
    { publicKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }, { signingKey: 'do-not-accept' },
  ]) {
    const result = run({ ...contract, ...patch });
    assert.equal(result.status, 1, JSON.stringify(patch));
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /BEGIN PRIVATE KEY|do-not-accept/);
  }
  const missing = { ...contract }; delete missing.keyId;
  assert.equal(run(missing).status, 1);
  assert.equal(run(contract, ['--publish']).status, 1);
});

test('final dev target remains blocked and legacy signed preview pointers remain unchanged', { timeout: 5000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-preview-'));
  const payload = { schema: 2, kind: 'channel-index', channel: 'dev', version: '0.3.0-rc.3', published: '2026-12-09T00:00:00Z' };
  const bytes = createEnvelope(Buffer.from(JSON.stringify(payload)), privateKey, 'dev');
  try {
    const manifest = join(dir, 'manifest-0.3.0-rc.3.json'), pointer = join(dir, 'manifest.json');
    writeFileSync(manifest, bytes); writeFileSync(pointer, bytes);
    const result = run({ ...contract, prefix: '/channels/dev' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.deepEqual(readFileSync(manifest), bytes);
    assert.deepEqual(readFileSync(pointer), bytes);
    assert.equal(verifyEnvelope(readFileSync(pointer), publicKey, { channel: 'dev' }).payload.version, '0.3.0-rc.3');
    assert.throws(() => verifyEnvelope(bytes, publicKey, { channel: 'rc' }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('documented final URL mapping does not rename the stable signed channel', { timeout: 5000 }, () => {
  const doc = readFileSync(new URL('../DEVELOPMENT-DELIVERY.md', import.meta.url), 'utf8');
  for (const row of ['| `/channels/dev` | `dev` |', '| `/channels/rc` | `rc` |', '| `/channels/release` | `stable` |']) {
    assert.ok(doc.includes(row), row);
  }
  const bytes = createEnvelope(Buffer.from(JSON.stringify({ schema: 2, kind: 'channel-index', channel: 'stable',
    version: '0.3.0', published: '2026-12-09T00:00:00Z' })), privateKey, 'stable');
  assert.equal(verifyEnvelope(bytes, publicKey, { channel: 'stable' }).payload.channel, 'stable');
  assert.throws(() => verifyEnvelope(bytes, publicKey, { channel: 'release' }));
});
