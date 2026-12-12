// FutureDispatchable (polyforge#286 dev.29 D2a, polyforge#270). Ports of override_next_dispatch_test.go:
// TestFutureDispatchable, TestFutureDispatchableBoundaries (TestOverrideNextDispatchAfterRewind runs the loop: D2c).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { CauseGateFailRewind, type Workflow } from '../../src/driver/state/index.ts';
import { gateSpec, spec, testLane } from './helpers.ts';

const T = { timeout: 10_000 };
const { StepDone: done, StepInProgress: running, StepPending: pending, StepSkipped: skipped } = capsule;

function fdLane(): Workflow {
  return testLane(3, spec('build'), gateSpec('review', 'build'), gateSpec('verification', 'build'), spec('publish'), spec('merge'));
}

function fdExec(statuses: Record<string, string>, attempts: Record<string, capsule.Attempt[]> | null = null): capsule.Execution {
  const ex: capsule.Execution = { workflow_status: capsule.WorkflowStatusRunning, steps: {} };
  for (const [id, status] of Object.entries(statuses)) {
    const st: capsule.Step = { status };
    const a = attempts?.[id];
    if (a && a.length > 0) st.attempts = a;
    ex.steps![id] = st;
  }
  return ex;
}

type Case = [name: string, wf: Workflow, exec: capsule.Execution, skips: string[] | null, step: string, want: boolean];

function run(cases: Case[]): void {
  for (const [name, wf, exec, skips, step, want] of cases) assert.equal(wf.futureDispatchable(step, exec, skips), want, name);
}

test('TestFutureDispatchable', T, () => {
  const rewound: capsule.Attempt[] = [{ cause: CauseGateFailRewind }];
  run([
    ['done build is reachable while a running gate can rewind to it', fdLane(), fdExec({ build: done, review: running }), null, 'build', true],
    ['done build stays reachable through a later gate after review passed', fdLane(), fdExec({ build: done, review: done, verification: running }), null, 'build', true],
    ['done build past the last rewind is not reachable', fdLane(), fdExec({ build: done, review: done, verification: done, publish: running }), null, 'build', false],
    ['a completed workflow dispatches nothing again', fdLane(), fdExec({ build: done, review: done, verification: done, publish: done, merge: done }), null, 'build', false],
    ['the running current step can be preset for its next dispatch', fdLane(), fdExec({ build: running }), null, 'build', true],
    ['a pending step ahead is dispatchable', fdLane(), fdExec({ build: running }), null, 'publish', true],
    ['an effective skip removes a step (and its gate cannot rewind)',
      testLane(3, spec('build'), gateSpec('review', 'build'), { id: 'verification', gate: true, skippable: true, onFail: { target: 'build' } }, spec('merge')),
      fdExec({ build: done, review: done, verification: running }), ['verification'], 'verification', false],
    ['a skipped rewind target never counts',
      testLane(3, spec('build'), { id: 'review', skippable: true }, gateSpec('audit', 'review')),
      fdExec({ build: done, review: done, audit: running }), ['review'], 'review', false],
    ['a rewind-only step on its first pass is skipped',
      testLane(3, spec('build'), { id: 'audit', rewindOnly: true }, spec('merge')), fdExec({ build: done }), null, 'audit', false],
    ['a rewind-only step a reachable gate rewinds over runs',
      testLane(3, spec('build'), { id: 'audit', rewindOnly: true }, gateSpec('review', 'build'), spec('merge')),
      fdExec({ build: done, audit: skipped, review: running }), null, 'audit', true],
    ['a rewind-only step already covered by its own archive runs',
      testLane(3, spec('build'), { id: 'audit', rewindOnly: true }, spec('merge')),
      fdExec({ build: done, audit: pending }, { audit: rewound }), null, 'audit', true],
    ['a done publish before the last step has no rewind left', fdLane(), fdExec({ build: done, review: done, verification: done, publish: done, merge: running }), null, 'publish', false],
    ['an unknown step is never dispatchable', fdLane(), fdExec({ build: running }), null, 'nosuch', false],
  ]);
});

test('TestFutureDispatchableBoundaries', T, () => {
  const spent = fdExec({ build: done, review: running });
  spent.rewind_stats = { count: 3 };
  run([
    ['the live last step can be preset for its next dispatch', fdLane(), fdExec({ build: done, review: done, verification: done, publish: done, merge: running }), null, 'merge', true],
    ['a spent rewind budget still leaves a done build reachable (awaiting the owner)', fdLane(), spent, null, 'build', true],
    ["a rewind-only step inside a reachable gate's span runs on its rewind",
      testLane(3, spec('build'), { id: 'audit', rewindOnly: true }, gateSpec('review', 'build'), spec('merge')),
      fdExec({ build: done, audit: skipped, review: running }), null, 'audit', true],
    ['a rewind-only step after the gate whose covering gate is skipped never runs',
      testLane(3, spec('build'), gateSpec('review', 'build'), { id: 'audit', rewindOnly: true }, { id: 'audit-gate', gate: true, skippable: true, onFail: { target: 'audit' } }),
      fdExec({ build: done, review: running }), ['audit-gate'], 'audit', false],
    ['a rewind-only step after the gate no gate covers never runs',
      testLane(3, spec('build'), gateSpec('review', 'build'), { id: 'audit', rewindOnly: true }, spec('merge')),
      fdExec({ build: done, review: running }), null, 'audit', false],
  ]);
});
