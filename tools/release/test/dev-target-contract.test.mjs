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
const pem = publicKey.export({ type:'spki',format:'pem' });
const contract = { schema:1,transport:'alibaba-vm-caddy',origin:'https://dl.polyforge.silgrid.ai',prefix:'/channels/dev',
  vmRoot:'/srv/polyforge-development',publicKeyPem:pem,keyId:keyIdFor(pem,'devbundle'),version:'0.3.0-rc.4.dev.1',
  commit:'1'.repeat(40),approvalRef:'fixture-owner',handover:{hostCount:1,migrated:true,legacyEntryUnused:true,
    legacySha256:'2'.repeat(64),migrationEvidence:'fixture-migration',rollbackEvidence:'fixture-rollback',gatesEvidence:'fixture-gates'} };
function run(c) {
  const dir=mkdtempSync(join(tmpdir(),'target-contract-'));
  try {
    const f=join(dir,'public.json');writeFileSync(f,JSON.stringify(c));
    return spawnSync(process.execPath,[checker,f],{encoding:'utf8',timeout:3000,env:{PATH:'/usr/bin:/bin',HOME:dir}});
  } finally {rmSync(dir,{recursive:true,force:true});}
}
test('explicit operator handover opens the final dev contract, not a deployment claim', {timeout:5000}, () => {
  const result=run(contract);assert.equal(result.status,0,result.stderr);
  const out=JSON.parse(result.stdout);
  assert.equal(out.index,'https://dl.polyforge.silgrid.ai/channels/dev/index.json');
  assert.equal(out.status,'operator-confirmed-contract-not-deployed');
  assert.deepEqual(out.channelMappings,{dev:{prefix:'/channels/dev',payloadChannel:'dev'},
    rc:{prefix:'/channels/rc',payloadChannel:'rc'},release:{prefix:'/channels/release',payloadChannel:'stable'}});
  for (const [route,channel] of Object.entries({dev:'dev',rc:'rc',release:'stable'})) {
    const bytes=createEnvelope(Buffer.from(JSON.stringify({schema:2,kind:'channel-index',channel,version:'0.3.0',published:'2026-12-09T00:00:00Z'})),privateKey,channel);
    assert.equal(verifyEnvelope(bytes,publicKey,{channel:out.channelMappings[route].payloadChannel}).payload.channel,channel);
    if(route==='release') assert.throws(()=>verifyEnvelope(bytes,publicKey,{channel:'release'}));
  }
});
test('missing handover, wrong paths or keys never authorize final dev', {timeout:15000}, () => {
  const doc=readFileSync(new URL('../../../apps/workstation/boot/CONTRACT.md',import.meta.url),'utf8');
  const legacy=JSON.parse(doc.split('\n').find(s=>s.startsWith('{"channel":"dev","origins":'))).publicKeyPem;
  const patches=[{handover:undefined},{handover:{...contract.handover,migrated:false}},
    {handover:{...contract.handover,legacyEntryUnused:false}},{handover:{...contract.handover,hostCount:2}},
    {handover:{...contract.handover,gatesEvidence:''}},{handover:{...contract.handover,legacySha256:''}},
    ...['/channel/dev','/channels/development','/channels/rc','/channels/release'].map(prefix=>({prefix})),
    {keyId:'devbundle-'+'0'.repeat(16)},{publicKeyPem:legacy,keyId:keyIdFor(legacy,'devbundle')},
    {publicKeyPem:privateKey.export({type:'pkcs8',format:'pem'})},{signingKey:'do-not-accept'}, {approvalRef:''}];
  for(const patch of patches){const r=run({...contract,...patch});assert.equal(r.status,1);assert.equal(r.stdout,'');assert.doesNotMatch(r.stderr,/BEGIN PRIVATE KEY|do-not-accept/);}
});
