// waitcall.test.ts — Go: internal/polyforge/observe/waitcall_test.go (polyforge#286 dev.29 D3d): the status and
// watch faces read the current step's wait-call total — summed over every dispatch of the step this monitor
// watched, and never mixed with another step's.

import { test } from 'node:test';
import { OutcomeExitedWithoutResult, OutcomeResult } from '../../src/supervise/index.ts';
import { RTRecovered } from '../../src/observe/monitor.ts';
import { FakeHandle, HOUR, SEC, T, newTestMonitor, soon, startDispatch } from './fake.ts';

test('TestWaitCallsSumPerStepAcrossDispatches', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const th = { silenceMs: HOUR };
  const waits = (want: number, wantSecs: number, what: string): Promise<void> =>
    soon(SEC, what, async () => {
      const a = await m.activity();
      const p = await m.liveProgress();
      return a.waitCalls === want && a.waitSeconds === wantSecs && p.waitCalls === want && p.waitSeconds === wantSecs;
    });

  const tr = startDispatch(m, 1, 'verification', th);
  await soon(SEC, 'dispatch 1 adopted', async () => (await m.activity()).spawnN === 1);
  tr.toolStart('c1', 'bash', '{"command":"sleep 120 && gh pr checks 7"}');
  tr.toolStart('c2', 'bash', '{"command":"until make check; do sleep 30; done"}'); // legal: not counted
  await waits(1, 120, 'dispatch 1 counts its leading sleep');

  // the step's retry: the total carries over the dispatch boundary
  m.link.fact({ kind: 'step_ended', step: 'verification', spawnN: 1, outcome: OutcomeExitedWithoutResult, exitCode: 0 });
  const tr2 = startDispatch(m, 2, 'verification', th);
  await soon(SEC, 'dispatch 2 adopted', async () => (await m.activity()).spawnN === 2);
  await waits(1, 120, "the retry starts from the step's total");
  tr2.toolStart('c3', 'Bash', '{"command":"sleep 1m"}');
  await waits(2, 180, 'the retry adds its own');

  // a dispatch replaced without step_ended still folds into its step
  const tr3 = startDispatch(m, 3, 'verification', th);
  await soon(SEC, 'dispatch 3 adopted', async () => (await m.activity()).spawnN === 3);
  await waits(2, 180, "a replaced dispatch's waits are kept");
  tr3.toolStart('c4', 'bash', '{"command":"sleep 10"}');
  await waits(3, 190, 'dispatch 3 adds its own');

  // another step starts from zero
  m.link.fact({ kind: 'step_ended', step: 'verification', spawnN: 3, outcome: OutcomeResult, exitCode: 0 });
  startDispatch(m, 4, 'deliver', th);
  await soon(SEC, 'dispatch 4 adopted', async () => (await m.activity()).spawnN === 4);
  await waits(0, 0, 'another step has its own total');
});

// A driver relaunch (RTRecovered) drops the in-flight dispatch without a step_ended; its wait calls still stay in
// the step's total, so the relaunched driver's dispatch of the same step reads them.
test('TestWaitCallsSurviveADriverRelaunch', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const th = { silenceMs: HOUR };
  const tr = startDispatch(m, 1, 'verification', th);
  await soon(SEC, 'dispatch 1 adopted', async () => (await m.activity()).spawnN === 1);
  tr.toolStart('c1', 'bash', '{"command":"sleep 120 2>/dev/null && gh pr checks 7"}');
  await soon(SEC, 'dispatch 1 counts its wait call', async () => (await m.activity()).waitCalls === 1);

  const h2 = new FakeHandle('att_2');
  m.rtQ.push({ msg: { kind: RTRecovered, work_item: 'wi_test', spawn_n: 2 }, handle: h2 });
  await soon(SEC, 'relaunch adopted, dispatch dropped', async () => m.currentSpawn() === 2 && !(await m.activity()).inDispatch);
  const tr2 = startDispatch(m, 2, 'verification', th);
  await soon(SEC, "the relaunched driver's dispatch keeps the step's total", async () => {
    const a = await m.activity();
    const p = await m.liveProgress();
    return a.spawnN === 2 && a.waitCalls === 1 && a.waitSeconds === 120 && p.waitCalls === 1 && p.waitSeconds === 120;
  });
  tr2.toolStart('c2', 'bash', '{"command":"sleep 60"}');
  await soon(SEC, 'and adds its own', async () => {
    const a = await m.activity();
    return a.waitCalls === 2 && a.waitSeconds === 180;
  });
});
