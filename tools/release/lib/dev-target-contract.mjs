import { readFileSync } from 'node:fs';
import { keyIdFor } from '../../../apps/workstation/channel/envelope.mjs';
import { parseReleasePayloadVersion } from '../../../packages/shared/src/release-order.mjs';

const fail = message => { throw new Error(message); };
try {
  if (process.argv.length !== 3) fail('usage: dev-target-contract.mjs PUBLIC_APPROVAL_JSON (validation only)');
  const bytes = readFileSync(process.argv[2]);
  if (bytes.length > 8192) fail('public contract exceeds 8192 bytes');
  let c;
  try { c = JSON.parse(bytes); } catch { fail('invalid public contract JSON'); }
  const fields = ['schema', 'transport', 'origin', 'prefix', 'vmRoot', 'publicKeyPem', 'keyId', 'version', 'commit', 'approvalRef'];
  if (!c || typeof c !== 'object' || Array.isArray(c) || Object.keys(c).sort().join() !== fields.sort().join()) {
    fail('contract requires exactly the documented public fields; no secrets or extra options');
  }
  if (c.schema !== 1 || c.transport !== 'alibaba-vm-caddy' || c.origin !== 'https://dl.polyforge.silgrid.ai' ||
      c.prefix !== '/channels/development' || c.vmRoot !== '/srv/polyforge-development') {
    fail('contract must match the proposed isolated VM/Caddy route; a changed destination requires a reviewed plan');
  }
  if (!/^[a-f0-9]{40}$/.test(c.commit ?? '') || typeof c.approvalRef !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,159}$/.test(c.approvalRef)) fail('explicit commit and approval reference required');
  const parsed = parseReleasePayloadVersion(c.version);
  if (parsed?.kind !== 'development' || !parsed.anchor.startsWith('0.3.0-rc.')) fail('development RC candidate required');
  if (typeof c.publicKeyPem !== 'string' || !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(c.publicKeyPem)) {
    fail('public key PEM required; private signing material is never part of this contract');
  }
  let pin;
  try { pin = keyIdFor(c.publicKeyPem, 'devbundle'); } catch { fail('Ed25519 public key required'); }
  if (pin !== c.keyId) fail('development public key does not match the approved pin');
  const entry = readFileSync(new URL('./entry.sh', import.meta.url), 'utf8');
  const legacy = /^PUBLIC_DEV_KEY_ID=(dev-[a-f0-9]{16})$/m.exec(entry)?.[1];
  if (!legacy || keyIdFor(c.publicKeyPem, 'dev') === legacy) fail('development and public signing keys must be distinct');
  const url = `${c.origin}${c.prefix}`;
  console.log(JSON.stringify({ status: 'contract-valid-not-authorized', version: c.version, commit: c.commit,
    approvalRef: c.approvalRef, keyId: pin, target: `${c.vmRoot}/download/development`, index: `${url}/index.json`,
    bundle: Object.fromEntries(['amd64', 'arm64'].map(a => [a, `${url}/bundle/${a}/manifest.json`])),
    blobs: `${url}/blobs/sha256/`, productionEntry: 'blocked-pending-gates-and-operator-provisioning' }, null, 2));
} catch (error) {
  console.error(`dev-target-contract: ${error.message}`);
  process.exitCode = 1;
}
