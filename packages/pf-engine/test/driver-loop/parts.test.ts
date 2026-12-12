// The loop's parts that run without the interaction lane (polyforge#286 dev.29 D2c): construction, the claim's
// repos, the work-item document, the thresholds a dispatch runs under, the failure path (step_ended fact, the
// step_failed write, the decided backoff), the between-dispatch verdict drain, the collected hand-off's wall and
// the composition block. They run over D2a's state machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import type { Fact } from '../../../session/src/supervise/index.ts';
import {
  FailExitOther,
  FailRateLimited,
  StatusBlocked,
  stepOf,
  transition,
  TransInit,
  TransStepStart,
} from '../../src/driver/state/index.ts';
import { claimRepos, composeDispatch, newDriver, readWorkItemDoc, bookCollectedWall } from '../../src/driver/loop/driver.ts';
import { effectiveThresholdsLocked, failDispatch, takeStalled } from '../../src/driver/loop/supervision.ts';
import { FakeSpawner, runEnv, spec, testLane } from './helpers.ts';

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'd2c-parts-'));
}

test('newDriver refuses a config without an id, a capsule dir, a spawner or steps (Go New)', { timeout: 10_000 }, async () => {
  const dir = await tmp();
  try {
    const sp = new FakeSpawner();
    const wf = testLane(4, spec('s'));
    await assert.rejects(newDriver({ wi: { capsuleDir: dir }, spawner: sp, workflow: wf }), /^Error: driver: config without a work item id$/);
    await assert.rejects(newDriver({ wi: { id: 'w' }, spawner: sp, workflow: wf }), /^Error: driver: config without a capsule dir$/);
    await assert.rejects(
      newDriver({ wi: { id: 'w', capsuleDir: dir }, workflow: wf } as never),
      /^Error: driver: config without a spawner$/,
    );
    await assert.rejects(newDriver({ wi: { id: 'w', capsuleDir: dir }, spawner: sp }), /^Error: driver: config without a bundle name or dir$/);
    await assert.rejects(newDriver({ wi: { id: 'w', capsuleDir: dir }, spawner: sp, workflow: testLane(4) }), /^Error: driver: workflow has no steps$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('newDriver seeds the derivation counter never below the current step’s dispatch', { timeout: 10_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    await transition(env.d, { kind: TransInit, spawnN: 0 });
    env.d.spawnN = 6; // six dispatches the journal knows of
    await transition(env.d, { kind: TransStepStart, stepID: 's', spawnN: 7 });
    const again = await newDriver({ wi: env.d.wi, execPath: env.execPath, workflow: testLane(4, spec('s')), spawner: env.sp, spawnN: 3 });
    assert.equal(again.spawnN, 7);
    assert.equal(again.initialized, true);
    const higher = await newDriver({ wi: env.d.wi, execPath: env.execPath, workflow: testLane(4, spec('s')), spawner: env.sp, spawnN: 9 });
    assert.equal(higher.spawnN, 9);
  } finally {
    await env.cleanup();
  }
});

test('claimRepos answers capsule.json’s repos sorted, null when unreadable (Go ClaimRepos)', { timeout: 10_000 }, async () => {
  const dir = await tmp();
  try {
    assert.equal(await claimRepos(dir), null);
    await writeFile(join(dir, capsule.CapsuleJSON), JSON.stringify({ repos: { zeta: 'a', Alpha: 'b', beta: 'c' } }));
    assert.deepEqual(await claimRepos(dir), ['Alpha', 'beta', 'zeta']);
    await writeFile(join(dir, capsule.CapsuleJSON), JSON.stringify({ work_item_id: 'w' }));
    assert.deepEqual(await claimRepos(dir), []);
    await writeFile(join(dir, capsule.CapsuleJSON), '{"repos": "x"}');
    assert.equal(await claimRepos(dir), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readWorkItemDoc reads work-item.json and rejects a missing one', { timeout: 10_000 }, async () => {
  const dir = await tmp();
  try {
    await assert.rejects(readWorkItemDoc(''), /driver: no capsule dir/);
    await assert.rejects(readWorkItemDoc(dir), { code: 'ENOENT' });
    await mkdir(join(dir, 'runtime-state'), { recursive: true });
    await writeFile(join(dir, capsule.WorkItemJSON), JSON.stringify({ slug: 'fix-it', priority: 'high' }));
    const doc = await readWorkItemDoc(dir);
    assert.equal(doc.slug, 'fix-it');
    assert.equal(doc.priority, 'high');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the thresholds take the relaxed bounds and the step runtime already spent (Go effectiveThresholdsLocked)', { timeout: 10_000 }, async () => {
  const env = await runEnv([{ id: 's', wallMinutes: 40, toolMinutes: 5 }], (cfg) => {
    cfg.limits = { stepTimeoutMs: 60 * 60_000, toolMs: 30 * 60_000 };
  });
  try {
    let th = effectiveThresholdsLocked(env.d, 's', 'token');
    assert.equal(th.toolMs, 5 * 60_000); // the step's own window replaces the global one
    assert.equal(th.stepTimeoutMs, 120 * 60_000); // 3 x wall_minutes over the global T
    assert.equal(th.stepTimeoutFloorMs, 120 * 60_000);
    assert.equal(th.priorRuntimeMs, 0);
    const st = stepOf(env.d.exec, 's')!;
    st.supervision = { relaxed_tool_ms: 20 * 60_000, relaxed_wall_ms: 300 * 60_000 };
    st.budget_consumed = { wall_ms: 1_000 };
    env.d.unbooked.set('s', 500);
    th = effectiveThresholdsLocked(env.d, 's', 'token');
    assert.equal(th.toolMs, 20 * 60_000);
    assert.equal(th.stepTimeoutMs, 300 * 60_000);
    assert.equal(th.stepTimeoutFloorMs, 300 * 60_000);
    assert.equal(th.priorRuntimeMs, 1_500);
  } finally {
    await env.cleanup();
  }
});

test('failDispatch: step_ended, the step_failed write, then the decided backoff (Go failDispatch)', { timeout: 10_000 }, async () => {
  const slept: number[] = [];
  const env = await runEnv([spec('s')], (cfg) => {
    cfg.sleep = async (_signal, ms) => void slept.push(ms);
  });
  try {
    const facts: Fact[] = [];
    await transition(env.d, { kind: TransInit, spawnN: 0 });
    await transition(env.d, { kind: TransStepStart, stepID: 's', spawnN: 1 });
    env.link.facts.drain(); // the transitions' exec_committed notices
    const since = new Date('2026-09-20T08:00:00Z');
    const until = new Date('2026-09-20T08:00:02.500Z');
    const stop = await failDispatch(env.d, AbortSignal.timeout(5_000), 's', 1, since, until, FailRateLimited, 1, 'HTTP 429', null, 'builtin', 'HTTP 429');
    facts.push(...env.link.facts.drain().filter((f) => f.kind !== 'exec_committed'));
    assert.equal(stop, false);
    assert.deepEqual(
      facts.map((f) => f.kind),
      ['step_ended', 'step_retry_wait'],
    );
    assert.equal(slept.length, 1);
    assert.ok(slept[0]! > 0, 'a rate limit owes a backoff');
    const st = stepOf(env.d.exec, 's')!;
    assert.equal(st.attempts?.at(-1)?.failure_cause, FailRateLimited);
    assert.equal(env.log.count('step_failed'), 1);
  } finally {
    await env.cleanup();
  }
});

test('failDispatch answers stop when the decision parks the workflow', { timeout: 10_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    await transition(env.d, { kind: TransInit, spawnN: 0 });
    let stop = false;
    for (let n = 1; n <= 3 && !stop; n++) {
      await transition(env.d, { kind: TransStepStart, stepID: 's', spawnN: n });
      const t = new Date();
      stop = await failDispatch(env.d, AbortSignal.timeout(5_000), 's', n, t, t, FailExitOther, 137, 'killed', null, '', '');
    }
    assert.equal(stop, true);
    assert.equal(env.d.exec.workflow_status, StatusBlocked);
  } finally {
    await env.cleanup();
  }
});

test('takeStalled answers the driver_stalled verdict and reports stale step verdicts (Go takeStalled)', { timeout: 10_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    assert.equal(await takeStalled(env.d), null);
    env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 4, cause: 'model_hung', evidence: 'e' });
    env.link.verdict({ kind: 'driver_stalled', durationMs: 1, phase: 'between_steps' });
    const stalled = await takeStalled(env.d);
    assert.equal(stalled?.kind, 'driver_stalled');
    assert.deepEqual(env.log.entries.at(-1), {
      wi: 'wi_run',
      kind: 'verdict_stale',
      body: { step: 's', spawn_n: 4, cause: 'model_hung', note: 'no dispatch in flight' },
    });
  } finally {
    await env.cleanup();
  }
});

test('a collected hand-off books its wall from the step start to the hand-off stamp (Go bookCollectedWall)', { timeout: 10_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    stepOf(env.d.exec, 's')!.step_started_at = '2026-09-20T08:00:00.000900000Z';
    bookCollectedWall(env.d, { stepID: 's', submittedAt: new Date('2026-09-20T08:00:01.002Z') } as never);
    assert.equal(env.d.unbooked.get('s'), 1001); // 1.0011 s, truncated as Go's Milliseconds()
    stepOf(env.d.exec, 's')!.step_started_at = 'not a stamp';
    bookCollectedWall(env.d, { stepID: 's', submittedAt: new Date() } as never);
    assert.equal(env.d.unbooked.get('s'), 1001);
  } finally {
    await env.cleanup();
  }
});

test('a failed composition blocks the workflow naming the step (Go composeDispatch)', { timeout: 10_000 }, async () => {
  const env = await runEnv([spec('s')], (cfg) => {
    cfg.compose = async () => new Map([['s', ['no-prefix-model']]]);
  });
  try {
    await transition(env.d, { kind: TransInit, spawnN: 0 });
    assert.equal(await composeDispatch(env.d, 's'), true);
    assert.equal(env.d.exec.workflow_status, StatusBlocked);
    assert.match(env.d.exec.blocked_reason ?? '', /^step s: the candidate composition failed at dispatch time: step s: models\[0\]: "no-prefix-model" needs a harness prefix/);
    const ok = await runEnv([spec('s')], (cfg) => {
      cfg.compose = async () => new Map([['s', ['pi:m1']]]);
      cfg.params = async () => new Map([['s', new Map([['k', 'v']])]]);
    });
    try {
      assert.equal(await composeDispatch(ok.d, 's'), false);
      assert.deepEqual(ok.d.cands, new Map([['s', ['pi:m1']]]));
      assert.equal(ok.d.params?.get('s')?.get('k'), 'v');
    } finally {
      await ok.cleanup();
    }
  } finally {
    await env.cleanup();
  }
});
