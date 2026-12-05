// wake.go's tests (polyforge#286 dev.29 D2d; Go: internal/polyforge/driver/wake_test.go): wakeOf names, from the
// capsule's records alone, how an owner's message wakes a park — the step's own blocked hand-off, a done hand-off
// whose writes failed, a cleanup park, any other park, or an agent that cannot start (no model, a composition
// failure, a lane snapshot of another contract). TestWakeOfCompositionFailure, TestWakeOfBlockedStepResumesWith…
// and TestAskParkMessageResumeSurvivesRestart drive a whole Run (D2c's loop).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { capsule, workflow } from '@polyforge/pf-core';
import { GoRawJSON, marshal } from '@polyforge/pf-core/contract';
import { append, type Op } from '../../src/stepcall/index.ts';
import { contractBlocked, contractReasonPrefix } from '../../src/driver/prompt/index.ts';
import { NoUsableModelBlockPrefix, StatusBlocked } from '../../src/driver/state/index.ts';
import {
  WakeCannotStart,
  WakeCleanupFailed,
  WakeNone,
  WakeStep,
  WakeStepBlocked,
  WakeWriteFailed,
  cannotStartRefusal,
  compositionFailedMarker,
  endedAwaitingOwner,
  lastDispatchOf,
  parkedDispatch,
  wakeOf,
  type WakeKind,
} from '../../src/driver/interact/index.ts';
import { tempDir } from './helpers.ts';

const repoRoot = new URL('../../../../', import.meta.url).pathname;

async function journal(dir: string, step: string, n: number): Promise<void> {
  const p = join(dir, 'runtime-state', capsule.SpawnJournalFile);
  await mkdir(dirname(p), { recursive: true });
  await appendFile(p, marshal(capsule.SpawnJournalEntry, { step_id: step, spawn_n: n, harness: 'pi', transcript: join(dir, 'session', 's.jsonl') }) + '\n');
}

async function handoff(dir: string, step: string, n: number, status: string, writes: Op[] | null, made: boolean): Promise<void> {
  await append(dir, { kind: 'result', step, round: 1, spawn: n, verb: 'handoff', outcome: 'ok', handoff: { status }, pending: writes });
  if (made) for (const op of writes ?? []) await append(dir, { kind: 'exec', step, spawn: n, op: op.id, outcome: 'done' });
}

function blockedExec(reason: string): capsule.Execution {
  return {
    capsule_id: 'cap_wi_run',
    work_item_id: 'wi_run',
    workflow_status: StatusBlocked,
    current_step: 's',
    blocked_reason: reason,
    version: 3,
    steps: { s: { status: capsule.StepInProgress, round: 1, step_started_at: '2026-11-11T10:00:00Z' } },
  };
}

test('TestWakeOfClassifiesParks', { timeout: 20_000 }, async (t) => {
  const write: Op[] = [{ id: '1.1', verb: 'attrs', target: 'wi_x', name: 'integration', value: new GoRawJSON('{"state":"merged"}') }];
  const cases: [name: string, ex: capsule.Execution, setup: ((dir: string) => Promise<void>) | null, want: WakeKind, spawn: number][] = [
    ['not parked', { workflow_status: 'running', current_step: 's' }, null, WakeNone, 0],
    [
      "the step's own blocked hand-off",
      blockedExec('step s handed off blocked'),
      async (dir) => {
        await journal(dir, 's', 1);
        await journal(dir, 's', 2);
        await handoff(dir, 's', 2, 'blocked', null, false);
      },
      WakeStepBlocked,
      2,
    ],
    [
      'a blocked hand-off an older dispatch made: a later one parked it',
      blockedExec('step s ended without `pf step handoff` 3 times in a row'),
      async (dir) => {
        await journal(dir, 's', 2);
        await handoff(dir, 's', 2, 'blocked', null, false);
        await journal(dir, 's', 3);
      },
      WakeStep,
      3,
    ],
    ['a supervision block', blockedExec('step s timed out again (tool_hung) after its bound was already doubled once: x'), (dir) => journal(dir, 's', 4), WakeStep, 4],
    [
      'a done hand-off whose writes failed',
      blockedExec('write_failed: step s'),
      async (dir) => {
        await journal(dir, 's', 2);
        await handoff(dir, 's', 2, 'done', write, false);
      },
      WakeWriteFailed,
      2,
    ],
    [
      'a step-end cleanup that could not prove the processes gone',
      blockedExec("cleanup failed: step s ended and its process cleanup could not prove the step's processes gone"),
      (dir) => journal(dir, 's', 5),
      WakeCleanupFailed,
      5,
    ],
    [
      'a done hand-off whose writes were all made is no write park',
      blockedExec('parked'),
      async (dir) => {
        await journal(dir, 's', 2);
        await handoff(dir, 's', 2, 'done', write, true);
      },
      WakeStep,
      2,
    ],
    ['no usable model', blockedExec(NoUsableModelBlockPrefix + 'step s: a model-class death'), null, WakeCannotStart, 0],
    ['a composition that failed at dispatch time', blockedExec(`step s: the candidate ${compositionFailedMarker}: x`), null, WakeCannotStart, 0],
    ['a lane snapshot of another contract', blockedExec(contractReasonPrefix + "the capsule's lane snapshot targets workflow contract 3"), null, WakeCannotStart, 0],
  ];
  for (const [name, ex, setup, want, spawn] of cases) {
    await t.test(name, async (t) => {
      const dir = await tempDir(t);
      if (setup) await setup(dir);
      const w = await wakeOf(dir, ex);
      assert.equal(w.kind, want, `wakeOf = ${JSON.stringify(w)}`);
      if (want !== WakeNone) assert.equal(w.spawn, spawn);
      if (want !== WakeCannotStart) return;
      const refusal = cannotStartRefusal('wi_run', w);
      assert.equal(w.why, ex.blocked_reason);
      assert.ok(refusal.includes('pf cancel wi_run'), refusal);
      assert.notEqual(refusal.includes('pf resume wi_run'), contractBlocked(w.why), '`pf resume` for every cannot-start park but the contract one');
    });
  }
});

/** Go: oldSnapshotCapsule — a capsule with the shipped micro lane (and _shared) whose snapshot targets contract v. */
async function oldSnapshotCapsule(dir: string, v: number): Promise<void> {
  for (const tree of ['micro', workflow.SharedDir]) {
    await cp(join(repoRoot, 'workflows', tree), join(dir, capsule.DirWorkflows, tree), { recursive: true });
  }
  if (v !== workflow.ContractVersion) {
    const p = join(dir, capsule.DirWorkflows, 'micro', workflow.WorkflowFile);
    const raw = await readFile(p, 'utf8');
    const front = raw.replace(`contract: ${workflow.ContractVersion}\n`, `contract: ${v}\n`);
    await rm(p);
    await writeFile(join(dir, capsule.DirWorkflows, 'micro', workflow.Contract4File), '---\n' + front + '---\n\n# micro\n');
  }
}

test('TestWakeOfAParkOfThePreviousContractCannotStart', { timeout: 20_000 }, async (t) => {
  const internalBuildContract = 4;
  for (const [version, want] of [
    [internalBuildContract, WakeCannotStart],
    [workflow.ContractVersion, WakeStep],
  ] as const) {
    const dir = await tempDir(t);
    await oldSnapshotCapsule(dir, version);
    await writeFile(join(dir, capsule.CapsuleJSON), '{"work_item_id":"wi_old","capsule_id":"cap_wi_old","bundle_name":"micro"}');
    const ex: capsule.Execution = {
      work_item_id: 'wi_old',
      current_step: 'fix',
      workflow_status: StatusBlocked,
      blocked_reason: 'step fix timed out again (tool_hung) after its bound was already doubled once: x',
      steps: { fix: { status: capsule.StepInProgress } },
    };
    const w = await wakeOf(dir, ex);
    assert.equal(w.kind, want, `contract ${version}: ${JSON.stringify(w)}`);
    if (want !== WakeCannotStart) continue;
    const refusal = cannotStartRefusal('wi_old', w);
    assert.ok(contractBlocked(w.why) && w.why.includes(`targets workflow contract ${version}`), w.why);
    assert.ok(refusal.includes('pf cancel wi_old') && !refusal.includes('pf resume'), refusal);
  }
});

// polyforge#286 dev.30 PARKKEY: a park whose snapshot a newer pf wrote (a key this pf does not know) cannot start
// either — its claim keeps the snapshot and parks it kind contract — so the message is refused, nothing recorded.
test('a park whose snapshot carries an unknown key cannot start', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  await oldSnapshotCapsule(dir, workflow.ContractVersion);
  const p = join(dir, capsule.DirWorkflows, 'micro', workflow.WorkflowFile);
  await writeFile(p, (await readFile(p, 'utf8')).replace('  - id: fix\n', '  - id: fix\n    access: read-only\n'));
  await writeFile(join(dir, capsule.CapsuleJSON), '{"work_item_id":"wi_newer","capsule_id":"cap_wi_newer","bundle_name":"micro"}');
  const ex: capsule.Execution = {
    work_item_id: 'wi_newer',
    current_step: 'fix',
    workflow_status: StatusBlocked,
    blocked_reason: 'step fix timed out again (tool_hung) after its bound was already doubled once: x',
    steps: { fix: { status: capsule.StepInProgress } },
  };
  const w = await wakeOf(dir, ex);
  assert.equal(w.kind, WakeCannotStart, JSON.stringify(w));
  assert.ok(contractBlocked(w.why) && w.why.includes('steps[0](fix).access'), w.why);
  const refusal = cannotStartRefusal('wi_newer', w);
  assert.ok(refusal.includes('pf cancel wi_newer') && !refusal.includes('pf resume'), refusal);
});

test('parkedDispatch and lastDispatchOf: the awaited dispatch, else the journal\'s newest; endedAwaitingOwner from the records', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  assert.equal(await lastDispatchOf(dir, 's'), 0, 'no journal');
  assert.equal(await parkedDispatch(dir, null), 0);
  await journal(dir, 's', 2);
  await journal(dir, 'other', 9);
  await journal(dir, 's', 4);
  assert.equal(await lastDispatchOf(dir, 's'), 4);
  assert.equal(await parkedDispatch(dir, { current_step: 's', steps: { s: { status: 'in_progress', dispatch: 3 } } }), 3);
  assert.equal(await parkedDispatch(dir, { current_step: 's', steps: { s: { status: 'in_progress' } } }), 4);
  assert.equal(await lastDispatchOf('', 's'), 0);

  const reply: capsule.AskLine = { at: '2026-11-23T00:02:00Z', step: 's', spawn: 4, kind: capsule.AskKindReply, ask_at: '2026-11-23T00:01:00Z' };
  assert.equal(await endedAwaitingOwner(dir, 's', [reply]), false, 'no ask of dispatch 4 on the record');
  await capsule.appendAsk(dir, { at: '2026-11-23T00:01:00Z', step: 's', spawn: 4, kind: capsule.AskKindAsk, text: 'q' });
  assert.equal(await endedAwaitingOwner(dir, 's', [reply]), true, 'the reply to the newest dispatch\'s ask is undelivered');
  assert.equal(await endedAwaitingOwner(dir, 's', []), false, 'nothing undelivered');
  assert.equal(await endedAwaitingOwner(dir, 's', [{ ...reply, kind: capsule.AskKindMessage }]), false, 'a message answers no ask');
  await handoff(dir, 's', 4, 'blocked', null, false);
  assert.equal(await endedAwaitingOwner(dir, 's', [{ at: 'm', step: 's', kind: capsule.AskKindMessage }]), true, 'a blocked hand-off waits for the owner');
});
