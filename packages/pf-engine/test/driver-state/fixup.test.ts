// A gate's fixup pass and the fixup_only step after it: the pass's own write decides whether that step runs (a
// fixup hand-off leaves it pending) or is skipped (any other pass), including after an earlier round settled it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { decode } from '../../../contract/index.ts';
import { stepOf, transition, type StepResult, type StepSpec } from '../../src/driver/state/index.ts';
import { completedResult, gateSpec, mustInit, mustStart, spec, testEnv, type TestEnv } from './helpers.ts';

const T = { timeout: 30_000 };

const lane: StepSpec[] = [
  spec('build'),
  gateSpec('review', 'build'),
  { id: 'fixup', gate: true, onFail: { target: 'build' }, fixupOnly: true },
  spec('sync'),
];

async function withEnv(fn: (e: TestEnv) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fixup-'));
  try {
    await fn(await testEnv(dir, lane));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function passWith(step: string, n: number, status: string): StepResult {
  return { ...completedResult(step, n), handoff: { status }, handoffCall: 1 };
}

async function pass(e: TestEnv, step: string, n: number, status: string): Promise<void> {
  await mustStart(e.d, step, n);
  await transition(e.d, { kind: 'step_result', stepID: step, spawnN: n, result: passWith(step, n, status) });
}

async function onDisk(e: TestEnv): Promise<capsule.Execution> {
  return decode(capsule.Execution, await readFile(e.execPath, 'utf8'));
}

test('a fixup pass leaves the fixup_only step pending', T, async () => {
  await withEnv(async (e) => {
    await mustInit(e.d);
    await pass(e, 'build', 1, 'done');
    await pass(e, 'review', 2, 'fixup');
    const ex = await onDisk(e);
    assert.equal(stepOf(ex, 'review')?.status, capsule.StepDone);
    assert.equal(stepOf(ex, 'fixup')?.status, capsule.StepPending);
    assert.equal(e.log.find((x) => x.kind === 'step_done' && x.body['step'] === 'review')?.body['status'], 'fixup');
    assert.equal(e.log.some((x) => x.kind === 'step_skipped'), false);
  });
});

test('a done pass records the fixup_only step skipped in the same write', T, async () => {
  await withEnv(async (e) => {
    await mustInit(e.d);
    await pass(e, 'build', 1, 'done');
    await pass(e, 'review', 2, 'done');
    const ex = await onDisk(e);
    assert.equal(stepOf(ex, 'fixup')?.status, capsule.StepSkipped);
    assert.equal(stepOf(ex, 'sync')?.status, capsule.StepPending);
    const skipped = e.log.find((x) => x.kind === 'step_skipped');
    assert.equal(skipped?.body['step'], 'fixup');
  });
});

test('a later round re-decides a fixup_only step an earlier round settled', T, async () => {
  await withEnv(async (e) => {
    await mustInit(e.d);
    await pass(e, 'build', 1, 'done');
    await pass(e, 'review', 2, 'done');
    assert.equal(stepOf(await onDisk(e), 'fixup')?.status, capsule.StepSkipped);
    // a rewind from review's own FAIL resets [build, review) only: fixup keeps its earlier record
    await mustStart(e.d, 'sync', 3);
    await transition(e.d, { kind: 'step_result', stepID: 'sync', spawnN: 3, result: passWith('sync', 3, 'done') });
    const d = e.d;
    for (const id of ['build', 'review']) stepOf(d.exec, id)!.status = capsule.StepPending;
    await pass(e, 'build', 4, 'done');
    await pass(e, 'review', 5, 'fixup');
    assert.equal(stepOf(await onDisk(e), 'fixup')?.status, capsule.StepPending);
  });
});

test('a step without a fixup_only successor passes as before', T, async () => {
  await withEnv(async (e) => {
    await mustInit(e.d);
    await pass(e, 'build', 1, 'done');
    const ex = await onDisk(e);
    assert.equal(stepOf(ex, 'review')?.status, capsule.StepPending);
    assert.equal(stepOf(ex, 'fixup')?.status, capsule.StepPending);
  });
});
