import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { keyIdFor } from '../../../apps/workstation/channel/envelope.mjs';
import { parseReleasePayloadVersion } from '../../../packages/shared/src/release-order.mjs';

export const channelMappings = { dev: { prefix: '/channels/dev', payloadChannel: 'dev' },
  rc: { prefix: '/channels/rc', payloadChannel: 'rc' }, release: { prefix: '/channels/release', payloadChannel: 'stable' } };
const fail = message => { throw new Error(message); };
export function loadContract(file) {
  const bytes = readFileSync(file);
  if (bytes.length > 8192) fail('public contract exceeds 8192 bytes');
  let c;
  try { c = JSON.parse(bytes); } catch { fail('invalid public contract JSON'); }
  const fields = ['schema', 'transport', 'origin', 'prefix', 'vmRoot', 'publicKeyPem', 'keyId', 'version', 'commit', 'approvalRef', 'handover'];
  if (!c || typeof c !== 'object' || Object.keys(c).sort().join() !== fields.sort().join()) fail('exact public contract fields required');
  if (c.schema !== 1 || c.transport !== 'alibaba-vm-caddy' || c.origin !== 'https://dl.polyforge.silgrid.ai' ||
      c.prefix !== channelMappings.dev.prefix || c.vmRoot !== '/srv/polyforge-development') fail('expected the final isolated VM/Caddy target');
  const ref = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,159}$/.test(x);
  const h = c.handover;
  if (!h || Object.keys(h).sort().join() !== ['hostCount','migrated','legacyEntryUnused','legacySha256','migrationEvidence','rollbackEvidence','gatesEvidence'].sort().join() ||
      h.hostCount !== 1 || h.migrated !== true || h.legacyEntryUnused !== true || !/^[a-f0-9]{64}$/.test(h.legacySha256 ?? '') ||
      ![h.migrationEvidence,h.rollbackEvidence,h.gatesEvidence].every(ref)) fail('explicit single-host migration and legacy handover confirmation required');
  if (!/^[a-f0-9]{40}$/.test(c.commit ?? '') || !ref(c.approvalRef)) fail('explicit commit and approval reference required');
  const parsed = parseReleasePayloadVersion(c.version);
  if (parsed?.kind !== 'development' || !parsed.anchor.startsWith('0.3.0-rc.')) fail('development RC candidate required');
  if (typeof c.publicKeyPem !== 'string' || !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(c.publicKeyPem)) fail('public key PEM required, never private material');
  let pin;
  try { pin = keyIdFor(c.publicKeyPem, 'devbundle'); } catch { fail('Ed25519 public key required'); }
  if (pin !== c.keyId) fail('development public key does not match the approved pin');
  const entry = readFileSync(new URL('./entry.sh', import.meta.url), 'utf8');
  const legacy = /^PUBLIC_DEV_KEY_ID=(dev-[a-f0-9]{16})$/m.exec(entry)?.[1];
  if (!legacy || keyIdFor(c.publicKeyPem, 'dev') === legacy) fail('development and public signing keys must be distinct');
  return c;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    if (process.argv.length !== 3) fail('usage: dev-target-contract.mjs PUBLIC_APPROVAL_JSON');
    const c = loadContract(process.argv[2]), url = `${c.origin}${c.prefix}`;
    console.log(JSON.stringify({ status: 'operator-confirmed-contract-not-deployed', version: c.version, commit: c.commit,
      approvalRef:c.approvalRef, keyId:c.keyId, channelMappings, target:`${c.vmRoot}/current`, index:`${url}/index.json`,
      bundle:Object.fromEntries(['amd64','arm64'].map(a => [a, `${url}/bundle/${a}/manifest.json`])),
      blobs:`${url}/blobs/sha256/` }, null, 2));
  } catch (error) { console.error(`dev-target-contract: ${error.message}`); process.exitCode = 1; }
}
