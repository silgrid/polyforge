// drain (polyforge#286 dev.29 E5): Go daemon/drain_test.go reproduced against
// src/cells/drain.ts (+ identity.ts, heartbeat.ts, profiles.ts, proxy.ts where the Go test reaches them). The keys are
// verified through the real pf-core client against a key-to-user hub on 127.0.0.1; the Cell's runtime (queue, jobs,
// tasks) is the harness's fake ports. The key rotation's drain is gone (#572: the owner ruled the safe-idle wait
// protects nothing — the Cell's one client stamps the key per request): a reload's identity check that passes applies
// the key at once, whatever the Cell holds, so these tests assert the applied switch where Go waited for the drain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { asPfError } from '@polyforge/kernel';
import {
  KeyAppliedOutcome,
  KeyRemovedOutcome,
  KeyRotatedOutcome,
  adoptFileKey,
  assembleHubIdentity,
  checkConnectionChange,
  connectionNotice,
  degradedReason,
  drainRefusal,
  identityConflict,
  loadOrCreateMachineKey,
  missingCredential,
  noteHubOK,
  pendingChange,
  profileInfo,
  readEffective,
  readIdentity,
  sendHeartbeat,
  serveProxy,
  setMachineKey,
  verifyCandidateKey,
  writeEffective,
  writeIdentity,
} from '../../src/cells/index.ts';
import { keyUserHub, tempDir, testHubContext } from './harness.ts';
import { connectedHub, proxyGet, realHub, setBusy } from './helpers-a.ts';

const T = { timeout: 20_000 };

/** The PfError code and detail of a rejection (Go's *api.Error). */
async function refusal(p: Promise<unknown>): Promise<{ code: string; detail: string; status: number }> {
  try {
    await p;
  } catch (err) {
    const pe = asPfError(err);
    if (pe === null) return { code: '', detail: (err as Error).message, status: 0 };
    return { code: pe.code, detail: pe.detail, status: pe.httpStatus };
  }
  assert.fail('expected a refusal');
}

// Go drain_test.go:41 TestConnectionChangeIdentityRulesAndDrain
test('TestConnectionChangeIdentityRulesAndDrain: server change / other user / unverifiable refused; a same-identity rotation is applied at once', T, async (t) => {
  const c = await connectedHub(t);
  const { core } = c;

  assert.match((await refusal(checkConnectionChange(core, 'http://127.0.0.1:9', 'k-old'))).detail, /create a new profile/);
  assert.match((await refusal(checkConnectionChange(core, c.url, 'k-other'))).detail, /another Hub user/);
  assert.match((await refusal(checkConnectionChange(core, c.url, 'k-unknown'))).detail, /could not be verified/);
  assert.equal(pendingChange(core), '', 'a refused change left a pending record');
  assert.equal(await checkConnectionChange(core, c.url, 'k-old'), '', 'an unchanged key is no change');

  // the Cell holds work: the verified key is taken anyway, nothing drains
  setBusy(c.rt, true);
  const out = await checkConnectionChange(core, c.url, 'k-new');
  assert.equal(out, KeyRotatedOutcome, 'a same-identity rotation applies at once');
  assert.deepEqual(await readEffective(core.dataDir), { apiKey: 'k-new', pendingAPIKey: '' }, 'the applied key was persisted');
  assert.equal(c.hub.key, 'k-new', "the Cell's own client took the rotated key");
  assert.equal(pendingChange(core), '', 'the rotation is pending');
  assert.equal(drainRefusal(core), null, 'submits are not refused after the switch');
});

// Go drain_test.go:106 TestCellConfigRestoresEffectiveAndPendingKey
test('TestCellConfigRestoresEffectiveAndPendingKey: the effective record round-trips; an absent one reads as none', T, async (t) => {
  const dir = tempDir(t);
  await writeEffective(dir, { apiKey: 'k-eff', pendingAPIKey: 'k-pend' });
  assert.deepEqual(await readEffective(dir), { apiKey: 'k-eff', pendingAPIKey: 'k-pend' });
  assert.equal(await readEffective(tempDir(t)), null, 'an absent record must read as none');
});

// Go drain_test.go:126 TestAssemblyHoldsTheRecordedIdentity (cellConfig → assembleCellIdentity)
test('TestAssemblyHoldsTheRecordedIdentity: every assembly checks the recorded server; a differing file key is carried, never started on', T, async (t) => {
  const root = tempDir(t);
  const dataDir = join(root, 'cells', 'alpha');
  const input = (server: string, apiKey: string) => ({ profile: 'alpha', dataDir, server, apiKey, flagAPIKey: '', seed: 'm-host-alpha', explicit: false });
  const cfg = await assembleHubIdentity(input('http://hub-a:1', 'k-old'));
  assert.equal(cfg.apiKey, 'k-old');
  assert.equal(cfg.fileAPIKey, '');
  assert.equal(cfg.machineID, 'm-host-alpha');
  assert.equal((await readEffective(dataDir))?.apiKey, 'k-old', 'the first start must persist the effective credential');
  await writeIdentity(dataDir, { server: 'http://hub-a:1', user: 'usr_1' });
  await assert.rejects(assembleHubIdentity(input('http://hub-b:1', 'k-old')), /new profile/);
  await assembleHubIdentity(input('http://HUB-A:1/', 'k-old')); // the same server spelled differently
  // another key in the file: the Cell starts on its effective credential
  const again = await assembleHubIdentity(input('http://hub-a:1', 'k-other'));
  assert.equal(again.apiKey, 'k-old');
  assert.equal(again.fileAPIKey, 'k-other');
  assert.equal((await readEffective(dataDir))?.apiKey, 'k-old', 'a differing file key must not overwrite the effective record');
});

// Go drain_test.go:162 TestAdoptFileKeyChecksTheUser
test('TestAdoptFileKeyChecksTheUser: another user\'s file key is not adopted (notice on GET /profiles); the same user\'s is taken at once', T, async (t) => {
  const c = await connectedHub(t, { fileAPIKey: 'k-other' });
  const { core } = c;
  await adoptFileKey(core);
  assert.equal(core.effectiveKey, 'k-old', "another user's file key must not be taken");
  assert.match(connectionNotice(core), /another Hub user/);
  assert.match(profileInfo(core, 'alpha', '').reason ?? '', /another Hub user/, 'GET /profiles must show the notice');
  assert.match(c.rt.logs.join('\n'), /keeps its effective api_key/);
  (core as { fileAPIKey: string }).fileAPIKey = 'k-new'; // Go: td.cfg.FileAPIKey = "k-new"
  await adoptFileKey(core);
  assert.equal(core.effectiveKey, 'k-new', "the same user's file key is taken at once");
  assert.equal(c.hub.key, 'k-new');
  assert.equal(connectionNotice(core), '');
  assert.deepEqual(await readEffective(core.dataDir), { apiKey: 'k-new', pendingAPIKey: '' }, 'the taken key was persisted');
});

// Go drain_test.go:196 TestHeartbeatForAnotherUserIsolatesTheCell
test('TestHeartbeatForAnotherUserIsolatesTheCell: a beat answered for another user never overwrites the identity; degraded is sticky; the proxy refuses business', T, async (t) => {
  const url = await keyUserHub(t, { 'k-other': 'usr_2' });
  const dataDir = tempDir(t);
  const { core } = testHubContext({ dataDir, server: url, apiKey: 'k-other' });
  core.ports.hub = realHub(url, 'k-other'); // Go: c.Hub = aihubclient.New(hub.URL, "k-other")
  setMachineKey(core, await loadOrCreateMachineKey(dataDir));
  await writeIdentity(dataDir, { server: url, user: 'usr_1' });

  await assert.rejects(sendHeartbeat(core), /never changes its user/);
  assert.equal((await readIdentity(dataDir))?.user, 'usr_1', 'the recorded user was overwritten');
  assert.notEqual(degradedReason(core), '', 'the Cell must read degraded');
  noteHubOK(core); // a later success does not clear an identity mismatch
  assert.notEqual(identityConflict(core), '', 'the identity mismatch must be sticky');
  assert.notEqual(degradedReason(core), '');
  const r = await refusal(serveProxy(core, proxyGet(), 'default', () => null));
  assert.equal(r.status, 409);
  assert.match(r.detail, /refuses AIHub business/);
});

// Go drain_test.go:233 TestRemovedAPIKeyIsNeverShadowed
test('TestRemovedAPIKeyIsNeverShadowed: a removed api_key is decided (pending restart), the next assembly drops the record, a keyless Cell is degraded and takes a same-user key at once', T, async (t) => {
  // reload: the running Cell keeps its effective key and reports the removal
  const c = await connectedHub(t);
  await checkConnectionChange(c.core, c.url, 'k-new');
  assert.equal(c.core.effectiveKey, 'k-new', 'the rotation applied at once');
  assert.equal(await checkConnectionChange(c.core, c.url, ''), KeyRemovedOutcome, 'a removed key must be decided as a pending restart');
  assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-new', pendingAPIKey: '' });
  assert.match(profileInfo(c.core, 'default', '').reason ?? '', /the file has no api_key/, 'GET /profiles must report the removed key');

  // restart: the record is deleted, the Cell holds no credential
  const root = tempDir(t);
  const dataDir = join(root, 'cells', 'default');
  const input = (apiKey: string) => ({ profile: 'default', dataDir, server: c.url, apiKey, flagAPIKey: '', seed: 'm-host', explicit: false });
  assert.equal((await assembleHubIdentity(input('k-old'))).apiKey, 'k-old');
  await writeIdentity(dataDir, { server: c.url, user: 'usr_1' });
  const unset = await assembleHubIdentity(input(''));
  assert.equal(unset.apiKey, '', 'a restart with no file key must not start on the persisted copy');
  assert.equal(unset.fileAPIKey, '');
  assert.equal(await readEffective(dataDir), null, 'the effective record must be deleted once the file has no api_key');

  const bare = await connectedHub(t, { apiKey: '', configPath: '/etc/config.toml' });
  const row = profileInfo(bare.core, 'default', '');
  assert.equal(row.state, 'degraded');
  assert.match(row.reason ?? '', /api_key is not set in \/etc\/config\.toml \[hub.default\]/);
  assert.match(degradedReason(bare.core), /api_key is not set/, 'a Cell with no credential must stop its automatic claims');
  const r = await refusal(serveProxy(bare.core, proxyGet(), 'default', () => null));
  assert.equal(r.status, 409);
  assert.match(r.detail, /api_key is not set/);
  assert.match((await refusal(checkConnectionChange(bare.core, bare.url, 'k-other'))).detail, /another Hub user/);
  assert.equal(await checkConnectionChange(bare.core, bare.url, 'k-new'), KeyAppliedOutcome, 'a same-user key must be taken at once by a Cell holding none');
  assert.equal(missingCredential(bare.core), '');
  assert.equal(pendingChange(bare.core), '');
  assert.equal((await readEffective(bare.core.dataDir))?.apiKey, 'k-new', 'the taken key must be persisted');
  assert.equal(bare.hub.key, 'k-new');
});

// Go drain_test.go:328 TestPlainUnsetAndRevertedRotationAreDecided
test('TestPlainUnsetIsReportedEveryReload: a plain unset is reported every reload; the restored key clears the notice', T, async (t) => {
  const c = await connectedHub(t, { users: { 'k-old': 'usr_1', 'k-new': 'usr_1' } });
  for (let i = 0; i < 2; i++) {
    assert.equal(await checkConnectionChange(c.core, c.url, ''), KeyRemovedOutcome, `reload ${i}`);
    assert.match(profileInfo(c.core, 'default', '').reason ?? '', /the file has no api_key/, `reload ${i}`);
  }
  // the key back in the file clears the notice
  assert.equal(await checkConnectionChange(c.core, c.url, 'k-old'), '');
  assert.equal(connectionNotice(c.core), '');
});

// Go drain_test.go:416 TestVerifyCandidateKeyChangesNothing
test('TestVerifyCandidateKeyChangesNothing: verify answers the same-identity user and refuses other/unknown/empty keys; nothing is recorded or echoed', T, async (t) => {
  const c = await connectedHub(t);
  const before = await readEffective(c.core.dataDir);
  assert.equal(await verifyCandidateKey(c.core, 'k-new'), 'usr_1');
  for (const tc of [
    { key: 'k-other', code: 'DAEMON-409', want: /another Hub user/ },
    { key: 'k-unknown', code: 'DAEMON-409', want: /did not verify/ },
    { key: '  ', code: 'DAEMON-400', want: /required/ },
  ]) {
    const r = await refusal(verifyCandidateKey(c.core, tc.key));
    assert.equal(r.code, tc.code, `key ${JSON.stringify(tc.key)}: ${r.detail}`);
    assert.match(r.detail, tc.want);
    assert.doesNotMatch(r.detail, /k-/, `key ${JSON.stringify(tc.key)}: the refusal echoes a key`);
  }
  assert.equal(pendingChange(c.core), '');
  assert.equal(connectionNotice(c.core), '');
  assert.deepEqual(await readEffective(c.core.dataDir), before, 'a verification rewrote the effective record');
});

// Go drain_test.go:455 TestReloadReusesTheRotateKeyCheck
test('TestReloadReusesTheRotateKeyCheck: the reload after a verification reuses its check (no second signed beat); a failed check is never reused', T, async (t) => {
  let beats = 0; // the candidate-key heartbeats the Hub saw
  const c = await connectedHub(t, {
    users: { 'k-old': 'usr_1', 'k-new': 'usr_1' },
    onBeat: (key) => {
      if (key !== 'k-old') beats++;
    },
  });
  await assert.rejects(verifyCandidateKey(c.core, 'k-unknown'), 'an unknown key must not verify');
  await assert.rejects(checkConnectionChange(c.core, c.url, 'k-unknown'), 'a failed check must not be reused as a verification');
  assert.equal(beats, 2, 'each failed check must sign its own heartbeat');
  assert.equal(await verifyCandidateKey(c.core, 'k-new'), 'usr_1');
  assert.equal(await checkConnectionChange(c.core, c.url, 'k-new'), KeyRotatedOutcome, 'the reload after the verification must take the rotation');
  assert.equal(beats, 3, 'the reload signed another heartbeat for the key just verified');
});
