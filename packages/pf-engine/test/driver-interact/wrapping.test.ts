// The lane's wrap step runs while the work item wraps up: the driver tells the hub (the seam enterWrapping) before
// the wrap step dispatches, once per dispatch and never for another step; a transient failure is retried, a typed
// refusal or a spent retry parks the work item with the reason and nothing dispatches; a driver without the seam runs
// the step as before.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { PfError } from '@polyforge/kernel';
import { newDriver, run } from '../../src/driver/loop/index.ts';
import type { StepSpec } from '../../src/driver/state/index.ts';
import { EventLog, readExec, spec, tempDir, testLane } from './helpers.ts';
import { FakeSpawner, done } from './runkit.ts';

const T = { timeout: 30_000 };
const wrap: StepSpec = { id: 'wrap', wrap: true };
const sig = (): AbortSignal => AbortSignal.timeout(20_000);

async function rig(t: TestContext, enterWrapping: (() => Promise<void>) | null) {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([]);
  const d = await newDriver({
    wi: { id: 'wi_wrap', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: testLane(2, spec('build'), wrap),
    spawner: sp,
    log: new EventLog().logger,
    enterWrapping,
    sleep: async () => {},
  });
  return { d, sp };
}

test('the hub is told before the wrap step dispatches, and only then', T, async (t) => {
  const marks: number[] = [];
  const { d, sp } = await rig(t, async () => {
    marks.push(sp.spawns.length);
  });
  sp.script = [done(), done()];
  await run(d, sig());
  assert.deepEqual(marks, [1], 'one mark, after build dispatched and before wrap did');
  assert.deepEqual(sp.spawns.map((s) => s.stepID), ['build', 'wrap']);
});

test('a transient failure is retried; a typed refusal parks with the reason and dispatches nothing', T, async (t) => {
  let n = 0;
  const flaky = await rig(t, async () => {
    if (++n < 3) throw new Error('aihub unreachable');
  });
  flaky.sp.script = [done(), done()];
  await run(flaky.d, sig());
  assert.equal(n, 3);
  assert.deepEqual(flaky.sp.spawns.map((s) => s.stepID), ['build', 'wrap']);

  const refused = await rig(t, async () => {
    throw new PfError('CORE-409', 'ILLEGAL_TRANSITION: paused -> wrapping');
  });
  refused.sp.script = [done(), done()];
  await run(refused.d, sig());
  assert.deepEqual(refused.sp.spawns.map((s) => s.stepID), ['build']);
  const x = await readExec(refused.d.execPath);
  assert.equal(x.workflow_status, capsule.WorkflowStatusBlocked);
  assert.match(x.blocked_reason ?? '', /step wrap could not mark the work item wrapping up: .*ILLEGAL_TRANSITION/);
});

test('a driver without the seam runs the wrap step as before', T, async (t) => {
  const { d, sp } = await rig(t, null);
  sp.script = [done(), done()];
  await run(d, sig());
  assert.deepEqual(sp.spawns.map((s) => s.stepID), ['build', 'wrap']);
});
