// answer over the real engine functions (polyforge#286 dev.29 E2): answer_wake_test.go's classification cases with
// the real driver (D2d driver.WakeOf, CannotStartRefusal, OwnerMessageLine; D2b ContractBlocked) behind the
// JobsEngine port (engineFunctions) instead of answer.test.ts's scripted one. Skipped while a lane they need is
// still a frozen stub on the integration branch (D2d driver/interact; D1d's pathName falls back to Go's rule).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NoUsableModelBlockPrefix } from '@polyforge/pf-engine/driver/state';
import { ContractVersion } from '@polyforge/pf-core/workflow';
import type { runtime } from '@polyforge/pf-engine/seams';
import { engineFunctions, type JobsEngine } from '../../../pf-station/src/jobs/index.ts';
import { T, bench, benchCell, fakeEngine, json, tempDir, writeCapsule } from '../../../pf-station/test/jobs/fakes.ts';

/** Whether f still throws its freeze stub. */
function stubbed(f: () => unknown): boolean {
  try {
    f();
    return false;
  } catch (e) {
    return e instanceof Error && e.message.startsWith('unimplemented: ');
  }
}

const d2dStub = stubbed(() => engineFunctions.validateOwnerMessage('x'));
const skip = d2dStub ? 'D2d driver/interact is still the freeze stub on this branch (its implementation is not merged yet)' : false;

/** The real engine, D1d's two leaves replaced by Go's rule while runtime/core is a stub. */
function realEngine(): JobsEngine {
  const fake = fakeEngine();
  return {
    ...engineFunctions,
    pathName: stubbed(() => engineFunctions.pathName('p#1', 'x')) ? fake.pathName : engineFunctions.pathName,
    isClaimDeferred: stubbed(() => engineFunctions.isClaimDeferred(null)) ? fake.isClaimDeferred : engineFunctions.isClaimDeferred,
  };
}

/** Go seedBlockedCapsule: parked blocked with reason on step s, dispatch 2 on its spawn journal; the hub says blocked. */
async function seedBlocked(t: { after(fn: () => Promise<void> | void): void }, wi: string, reason: string) {
  const ws = await tempDir(t);
  const cell = benchCell();
  cell.state.ws.set('proj', ws);
  cell.hub.put({ id: wi, project: 'proj', status: 'parked' });
  const dir = join(ws, 'capsules', wi);
  await writeCapsule(dir, {
    bundle: 'demo-bundle',
    exec: { work_item_id: wi, current_step: 's', workflow_status: 'blocked', blocked_reason: reason, steps: { s: { status: 'in_progress', round: 1 } } },
    files: { 'runtime-state/spawn-journal.jsonl': JSON.stringify({ step_id: 's', spawn_n: 2 }) + '\n' },
  });
  return { cell, dir };
}

/** The lane snapshot of contract (this contract's workflow.yaml, an earlier one's workflow.md). */
async function snapshot(dir: string, contract: number): Promise<void> {
  const lane = `contract: ${contract}\nname: demo-bundle\ndescription: d\nsteps:\n  - id: s\n`;
  const [file, text] = contract === ContractVersion ? ['workflow.yaml', lane] : ['workflow.md', `---\n${lane}---\n`];
  await mkdir(join(dir, 'workflows', 'demo-bundle'), { recursive: true });
  await writeFile(join(dir, 'workflows', 'demo-bundle', file), text);
}

async function asks(dir: string): Promise<string[]> {
  try {
    return (await readFile(join(dir, 'runtime-state', 'asks.jsonl'), 'utf8')).split('\n').filter((l) => l !== '');
  } catch {
    return [];
  }
}

const supervisionPark = 'step s timed out again (tool_hung) after its bound was already doubled once: bash 40m';

test('TestAnswerParkedNamesItsParkAndWritesNothing (real driver)', { ...T, skip }, async (t) => {
  const { cell, dir } = await seedBlocked(t, 'wi_wake_q', supervisionPark);
  const b = bench(cell, realEngine());
  const r = await b.call('POST', '/jobs/wi_wake_q/answer', { answer_text: 'try again with more time', answered_by: 'alice' });
  assert.deepEqual(json(r), { status: 'parked', at: '', kind: '', step: 's', spawn_n: 2, delivered: false, park: 'parked', wake: 'step' });
  assert.deepEqual(await asks(dir), []);
});

test('TestAnswerCannotStartStaysParked (real driver)', { ...T, skip }, async (t) => {
  for (const [wi, reason, why] of [
    ['wi_wake_nomodel', NoUsableModelBlockPrefix + 'step s: a model-class death (model_error) on "pi:a" and the step\'s candidate list is spent', 'no usable model'],
    ['wi_wake_compose', 'step s: the candidate composition failed at dispatch time: DAEMON-414: broken yaml', 'composition failed'],
  ] as const) {
    const { cell, dir } = await seedBlocked(t, wi, reason);
    const b = bench(cell, realEngine());
    for (const wake of ['', 'parked']) {
      const r = json(await b.call('POST', `/jobs/${wi}/answer`, { answer_text: 'go', answered_by: 'alice', wake }));
      assert.equal(r.code, 'DAEMON-409');
      assert.equal(r.extra.reason, 'WAKE_CANNOT_START');
      assert.ok(r.detail.includes(why) && r.detail.includes('pf answer ' + wi) && r.detail.includes('pf cancel ' + wi), r.detail);
    }
    assert.deepEqual(await asks(dir), []);
  }
});

test('TestAnswerContractParkOffersCancelAlone (real driver)', { ...T, skip }, async (t) => {
  const previous = ContractVersion - 1;
  const contractPark = `contract: the capsule's lane snapshot targets workflow contract ${previous}, this daemon implements contract ${ContractVersion} (WFC-101)`;
  for (const [wi, reason, contract] of [
    ['wi_wake_contract', contractPark, ContractVersion],
    ['wi_wake_previous', supervisionPark, previous],
  ] as const) {
    const { cell, dir } = await seedBlocked(t, wi, reason);
    await snapshot(dir, contract);
    const r = json(await bench(cell, realEngine()).call('POST', `/jobs/${wi}/answer`, { answer_text: 'go', answered_by: 'alice' }));
    assert.equal(r.code, 'DAEMON-409');
    assert.equal(r.extra.reason, 'WAKE_CANNOT_START_CONTRACT');
    assert.ok(r.detail.includes('pf cancel ' + wi) && !r.detail.includes('pf answer'), r.detail);
    assert.deepEqual(await asks(dir), []);
  }
  const { cell, dir } = await seedBlocked(t, 'wi_wake_current', supervisionPark);
  await snapshot(dir, ContractVersion);
  const r = json(await bench(cell, realEngine()).call('POST', '/jobs/wi_wake_current/answer', { answer_text: 'go', answered_by: 'alice' }));
  assert.equal(r.status, 'parked');
  assert.equal(r.wake, 'step');
});

test('TestPfAnswerWakesABlockedWorkItemThroughTheDoor (station half, real driver)', { ...T, skip }, async (t) => {
  const { cell } = await seedBlocked(t, 'wi_wake_door', supervisionPark);
  const b = bench(cell, realEngine());
  const r = json(await b.call('POST', '/jobs/wi_wake_door/answer', { answer_text: 'the flaky test is fixed upstream, run it again', answered_by: 'alice', wake: 'parked' }));
  assert.equal(r.status, 'accepted');
  assert.equal(r.disposition, 'wake');
  const opts = cell.rt.called('start')[0]![2] as runtime.StartOpts;
  assert.equal(opts.ownerMessage?.kind, 'message');
  assert.equal(opts.ownerMessage?.step, 's');
  assert.equal(Number(opts.ownerMessage?.spawn), 2);
  assert.equal(opts.ownerMessage?.text, 'the flaky test is fixed upstream, run it again');
  assert.equal(opts.ownerMessage?.by, 'alice');
  assert.equal(cell.obs.appended[0]?.kind, 'owner_message');
});

test('an empty message to a park is refused DAEMON-400 by the real validator, nothing recorded', { ...T, skip }, async (t) => {
  const { cell, dir } = await seedBlocked(t, 'wi_wake_empty', supervisionPark);
  const r = await bench(cell, realEngine()).call('POST', '/jobs/wi_wake_empty/answer', { answer_text: '   ', answered_by: 'alice', wake: 'parked' });
  assert.equal(r.status, 400);
  assert.deepEqual(await asks(dir), []);
});
