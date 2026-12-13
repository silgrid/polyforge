// drain (polyforge#286 dev.29 E5): Go daemon/drain_test.go and w350_pending_drain_test.go reproduced against
// src/cells/drain.ts (+ identity.ts, heartbeat.ts, profiles.ts, proxy.ts where the Go test reaches them). The keys are
// verified through the real pf-core client against a key-to-user hub on 127.0.0.1; the Cell's runtime (queue, jobs,
// tasks) is the harness's fake ports. Go's dispatch tick (10 ms) is E6's: here the tests call maybeSwitchConnection
// where Go waits for the tick. Go's drainGate does not exist in TS — an admission's pending check and its reservation
// (beginAdmit) run synchronously on one event loop — so the W350 "half-way" admission is the open reservation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { asPfError } from '@polyforge/kernel';
import {
  KeyAppliedOutcome,
  KeyRemovedOutcome,
  adoptFileKey,
  assembleHubIdentity,
  beginAdmit,
  checkConnectionChange,
  connectionNotice,
  degradedReason,
  drainRefusal,
  identityConflict,
  loadOrCreateMachineKey,
  maybeSwitchConnection,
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
test('TestConnectionChangeIdentityRulesAndDrain: server change / other user / unverifiable refused; a same-identity rotation drains and switches once idle', T, async (t) => {
  const c = await connectedHub(t);
  const { core, rt } = c;

  assert.match((await refusal(checkConnectionChange(core, 'http://127.0.0.1:9', 'k-old'))).detail, /create a new profile/);
  assert.match((await refusal(checkConnectionChange(core, c.url, 'k-other'))).detail, /another Hub user/);
  assert.match((await refusal(checkConnectionChange(core, c.url, 'k-unknown'))).detail, /could not be verified/);
  assert.equal(pendingChange(core), '', 'a refused change left a pending record');
  assert.equal(await checkConnectionChange(core, c.url, 'k-old'), '', 'an unchanged key is no change');

  // hold the Cell busy (one queued submit) so the drain cannot finish
  setBusy(rt, true);
  const out = await checkConnectionChange(core, c.url, 'k-new');
  assert.match(out, /pending/);
  assert.deepEqual(await readEffective(core.dataDir), { apiKey: 'k-old', pendingAPIKey: 'k-new' }, 'the pending record was persisted');
  const refused = drainRefusal(core);
  assert.notEqual(refused, null, 'a draining Cell must refuse new submits');
  assert.equal(asPfError(refused)?.code, 'DAEMON-409');
  await maybeSwitchConnection(core); // the dispatch tick's own call, while busy
  assert.notEqual(pendingChange(core), '', 'the Cell switched while it still held work');

  // idle: the dispatch tick switches by itself, no second reload
  setBusy(rt, false);
  await maybeSwitchConnection(core);
  assert.equal(pendingChange(core), '', 'the idle Cell never switched to the rotated key');
  assert.deepEqual(await readEffective(core.dataDir), { apiKey: 'k-new', pendingAPIKey: '' });
  assert.equal(c.hub.key, 'k-new', "the Cell's own client took the rotated key");
  assert.equal(drainRefusal(core), null, 'submits still refused after the switch');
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
  // a hand edit (or `pf config set server`) to another AIHub: refused at the next start
  await assert.rejects(assembleHubIdentity(input('http://hub-b:1', 'k-old')), /new profile/);
  await assembleHubIdentity(input('http://HUB-A:1/', 'k-old')); // the same server spelled differently
  // another key in the file: the Cell starts on its effective credential
  const again = await assembleHubIdentity(input('http://hub-a:1', 'k-other'));
  assert.equal(again.apiKey, 'k-old');
  assert.equal(again.fileAPIKey, 'k-other');
  assert.equal((await readEffective(dataDir))?.apiKey, 'k-old', 'a differing file key must not overwrite the effective record');
});

// Go drain_test.go:162 TestAdoptFileKeyChecksTheUser
test('TestAdoptFileKeyChecksTheUser: another user\'s file key is not adopted (notice on GET /profiles); the same user\'s becomes the pending rotation', T, async (t) => {
  const c = await connectedHub(t, { fileAPIKey: 'k-other' });
  const { core, rt } = c;
  setBusy(rt, true); // keep the Cell busy: a pending change stays pending
  await adoptFileKey(core);
  assert.equal(pendingChange(core), '', "another user's file key must not become pending");
  assert.match(connectionNotice(core), /another Hub user/);
  assert.match(profileInfo(core, 'alpha', '').reason ?? '', /another Hub user/, 'GET /profiles must show the notice');
  assert.match(rt.logs.join('\n'), /keeps its effective api_key/);
  (core as { fileAPIKey: string }).fileAPIKey = 'k-new'; // Go: td.cfg.FileAPIKey = "k-new"
  await adoptFileKey(core);
  assert.notEqual(pendingChange(core), '', "the same user's file key must become the pending rotation");
  assert.equal(connectionNotice(core), '');
  setBusy(rt, false);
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
  setBusy(c.rt, true); // busy: the pending rotation cannot switch by itself
  await checkConnectionChange(c.core, c.url, 'k-new');
  assert.notEqual(pendingChange(c.core), '', 'queue the same-user rotation while busy');
  assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-old', pendingAPIKey: 'k-new' });
  assert.equal(await checkConnectionChange(c.core, c.url, ''), KeyRemovedOutcome, 'a removed key must be decided as a pending restart');
  assert.equal(pendingChange(c.core), '', 'a rotation toward a key the file no longer names must be dropped');
  assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-old', pendingAPIKey: '' });
  assert.match(profileInfo(c.core, 'default', '').reason ?? '', /the file has no api_key/, 'GET /profiles must report the removed key');
  setBusy(c.rt, false);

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

  const bare = await connectedHub(t, { apiKey: '', configPath: '/etc/cli.toml' });
  const row = profileInfo(bare.core, 'default', '');
  assert.equal(row.state, 'degraded');
  assert.match(row.reason ?? '', /api_key is not set in \/etc\/cli\.toml/);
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
test('TestPlainUnsetAndRevertedRotationAreDecided: a plain unset is reported every reload; the restored key clears the notice; a revert drops the rotation', T, async (t) => {
  const c = await connectedHub(t, { users: { 'k-old': 'usr_1', 'k-new': 'usr_1' } });
  for (let i = 0; i < 2; i++) {
    assert.equal(await checkConnectionChange(c.core, c.url, ''), KeyRemovedOutcome, `reload ${i}`);
    assert.match(profileInfo(c.core, 'default', '').reason ?? '', /the file has no api_key/, `reload ${i}`);
  }
  // the key back in the file clears the notice
  assert.equal(await checkConnectionChange(c.core, c.url, 'k-old'), '');
  assert.equal(connectionNotice(c.core), '');
  // a rotation, then the file reverted to the effective key: the rotation is dropped
  setBusy(c.rt, true);
  assert.match(await checkConnectionChange(c.core, c.url, 'k-new'), /pending/);
  assert.equal(await checkConnectionChange(c.core, c.url, 'k-old'), '');
  assert.equal(pendingChange(c.core), '', 'a rotation toward a key the file no longer names must be dropped');
  assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-old', pendingAPIKey: '' });
  setBusy(c.rt, false);
});

// Go drain_test.go:373 TestDrainSwitchWaitsForAnInFlightReload
test('TestDrainSwitchWaitsForAnInFlightReload: while a reload holds the serializer an idle Cell does not switch; the revert wins', T, async (t) => {
  const c = await connectedHub(t, { users: { 'k-old': 'usr_1', 'k-new': 'usr_1' } });
  const release = await c.core.applyLock.lock(); // a reload is in flight
  try {
    setBusy(c.rt, true);
    assert.match(await checkConnectionChange(c.core, c.url, 'k-new'), /pending/);
    setBusy(c.rt, false); // the Cell turns idle inside the reload's window
    await maybeSwitchConnection(c.core);
    assert.notEqual(pendingChange(c.core), '', 'the tick switched while a reload held the serializer');
    // the in-flight reload reverts the file to the effective key
    assert.equal(await checkConnectionChange(c.core, c.url, 'k-old'), '');
  } finally {
    release();
  }
  await maybeSwitchConnection(c.core);
  assert.equal(pendingChange(c.core), '', 'the reverted rotation is still pending');
  assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-old', pendingAPIKey: '' }, 'the Cell must stay on the key its file names');
  assert.equal(c.hub.key, 'k-old');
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
  assert.match(await checkConnectionChange(c.core, c.url, 'k-new'), /pending/, 'the reload after the verification must take the rotation');
  assert.equal(beats, 3, 'the reload signed another heartbeat for the key just verified');
});

// ---- w350_pending_drain_test.go (D4) ----

/** Go w350PendingDaemon + w350GoPending: the rotation pending while busy; the answer releases the busy entry. */
async function w350Pending(t: Parameters<typeof connectedHub>[0]) {
  const c = await connectedHub(t, { users: { 'k-old': 'usr_1', 'k-new': 'usr_1' } });
  setBusy(c.rt, true);
  assert.match(await checkConnectionChange(c.core, c.core.server, 'k-new'), /pending/, 'a same-identity rotation must go pending');
  return { c, release: () => setBusy(c.rt, false) };
}

// Go w350_pending_drain_test.go:58 TestW350PendingRotationRefusesTaskSpawn (the drainRefusal half; the /task/spawn entry is E7's)
test('TestW350PendingRotationRefusesTaskSpawn: a pending rotation refuses a spawn DAEMON-409 naming it; nothing is admitted', T, async (t) => {
  const { c, release } = await w350Pending(t);
  try {
    const refused = asPfError(drainRefusal(c.core));
    assert.equal(refused?.httpStatus, 409);
    assert.match(refused?.detail ?? '', /pending connection rotation/);
    assert.match(refused?.detail ?? '', /nothing is queued/);
    assert.equal(c.core.admitting, 0, 'the refused spawn left no reservation');
  } finally {
    release();
  }
});

// Go w350_pending_drain_test.go:70 TestW350RunningTaskBlocksTheSwitch
test('TestW350RunningTaskBlocksTheSwitch: an admitted one-off task keeps the Cell from safe-idle; it switches once the task ended', T, async (t) => {
  const c = await connectedHub(t, { users: { 'k-old': 'usr_1', 'k-new': 'usr_1' } });
  c.rt.tasksHeld = 1; // the spawned task (Go: POST /task/spawn → 200)
  setBusy(c.rt, true);
  assert.match(await checkConnectionChange(c.core, c.url, 'k-new'), /pending/);
  setBusy(c.rt, false); // pending, and the queue is idle again at once
  for (let i = 0; i < 6; i++) await maybeSwitchConnection(c.core); // several dispatch ticks
  assert.notEqual(pendingChange(c.core), '', 'the rotation switched while a one-off task was running');
  c.rt.tasksHeld = 0; // Go: td.tasks.Cancel(tk.ID)
  await maybeSwitchConnection(c.core);
  assert.equal(pendingChange(c.core), '', 'the Cell never switched once its task ended');
});

// Go w350_pending_drain_test.go:96 TestW350SwitchWaitsForAnAdmissionHalfWay (drainGate → the open reservation)
test('TestW350SwitchWaitsForAnAdmissionHalfWay: an admission that passed its check holds the switch; the switch then sees what it landed', T, async (t) => {
  const { c, release } = await w350Pending(t);
  release();
  // an admission that passed its pending check before the rotation went pending: its reservation is open
  const admitted = beginAdmit(c.core);
  for (let i = 0; i < 6; i++) await maybeSwitchConnection(c.core);
  assert.notEqual(pendingChange(c.core), '', 'the switch decided while an admission was under way');
  c.rt.tasksHeld = 1; // the admission lands
  admitted();
  for (let i = 0; i < 6; i++) await maybeSwitchConnection(c.core);
  assert.notEqual(pendingChange(c.core), '', 'the switch did not see the admission that landed');
  c.rt.tasksHeld = 0;
  await maybeSwitchConnection(c.core);
  assert.equal(pendingChange(c.core), '', 'the idle Cell never switched');
});

// Go w350_pending_drain_test.go:127 TestW350SwitchWaitsForAnAdmittingReservation
test('TestW350SwitchWaitsForAnAdmittingReservation: an open admitting reservation keeps the Cell from safe-idle and holds no lock', T, async (t) => {
  const { c, release } = await w350Pending(t);
  release();
  const admitted = beginAdmit(c.core); // passed its pending check, persisting outside any lock
  for (let i = 0; i < 6; i++) await maybeSwitchConnection(c.core);
  assert.notEqual(pendingChange(c.core), '', 'the switch decided while an admission was persisting its entry');
  const probe = c.core.applyLock.tryLock();
  assert.notEqual(probe, null, 'the reservation must not hold a lock');
  probe!();
  admitted();
  admitted(); // idempotent: a second answer does not go negative
  assert.equal(c.core.admitting, 0);
  await maybeSwitchConnection(c.core);
  assert.equal(pendingChange(c.core), '', 'the idle Cell never switched');
});
