import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { keyIdFor } from '../../../apps/workstation/channel/envelope.mjs';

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

test('explicit public contract gives exact local mapping, not publication authorization', { timeout: 5000 }, () => {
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
