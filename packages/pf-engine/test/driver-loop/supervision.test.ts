// The dispatch supervision (polyforge#286 dev.29 D2c): ports of internal/polyforge/driver/supervision_test.go by
// name — the verdict fence, a result racing a verdict, the stalled verdict, cancellation, the facts on the
// contract, a failing event log, a startup model fault and the failure archive's tree hash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { capsule } from '@polyforge/pf-core';
import type { driver } from '../../src/seams/index.ts';
import { ExitedError } from '../../src/driver/prompt/index.ts';
import { CauseInfraFailure, FailHarnessSilent, StatusCompleted, treeHashSeams } from '../../src/driver/state/index.ts';
import { run } from '../../src/driver/loop/driver.ts';
import { ErrDriverStalled } from '../../src/driver/loop/supervision.ts';
import { done, runEnv, spec, waitUntil, type Env } from './helpers.ts';

const bg = (): AbortSignal => AbortSignal.timeout(15_000);

async function execOf(env: Env): Promise<capsule.Execution> {
  return JSON.parse(await readFile(env.execPath, 'utf8')) as capsule.Execution;
}

/** Go newChainEnv: one step with a candidate chain (bare ids take the pi: prefix). */
function chainEnv(id: string, ...models: string[]): Promise<Env> {
  const list = models.map((m) => (m.startsWith('pi:') || m.startsWith('claude:') ? m : 'pi:' + m));
  return runEnv([spec(id)], (c) => {
    c.compose = async () => new Map([[id, list]]);
  });
}

const models = (env: Env): string[] => env.sp.spawns.map((s) => s.model ?? '');
const exitErr = (code: number, lastError: string): { err: ExitedError } => ({ err: new ExitedError({ step: 's', spawnN: 1, exitCode: code, lastError }) });

test('TestVerdictFenceStaleSpawnIgnoredOneFailurePerDispatch', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    env.sp.script = [{ hold: true }, done()];
    const feeder = (async () => {
      await waitUntil('the first dispatch', () => env.sp.dispatched().length >= 1);
      env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 99, cause: 'model_hung', evidence: '' });
      env.link.verdict({ kind: 'step_dead', step: 'other', spawnN: 1, cause: 'model_hung', evidence: '' });
      await new Promise((r) => setTimeout(r, 50));
      env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 1, cause: 'harness_silent', evidence: 'e' });
      env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 1, cause: 'tool_hung', evidence: 'e2' });
    })();
    await run(env.d, bg());
    await feeder;
    const st = (await execOf(env)).steps!.s!;
    const infra = (st.attempts ?? []).filter((a) => a.cause === CauseInfraFailure);
    assert.deepEqual(
      infra.map((a) => a.failure_cause),
      [FailHarnessSilent],
      'one failure record per dispatch (the first verdict)',
    );
    assert.equal(Number(st.supervision?.failure_count), 1);
    assert.equal(env.sp.runs[0]!.terminated, true, 'the verdict kills the step process');
    assert.equal(env.log.count('step_dead'), 1, 'step_dead consumed once');
    assert.ok(env.log.count('verdict_stale') >= 2, 'stale verdicts are reported discarded');
  } finally {
    await env.cleanup();
  }
});

test('TestResultThatRacedAVerdictWins', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    env.sp.script = [done()];
    env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 1, cause: 'model_hung', evidence: '' });
    await run(env.d, bg());
    const st = (await execOf(env)).steps!.s!;
    assert.equal(st.status, capsule.StepDone);
    assert.equal(st.supervision ?? null, null, 'a delivered result stands');
  } finally {
    await env.cleanup();
  }
});

test('TestDriverStalledVerdictEndsRunForRelaunch', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    env.sp.script = [done()];
    env.link.verdict({ kind: 'driver_stalled', durationMs: 11 * 60_000, phase: 'between_steps' });
    await assert.rejects(run(env.d, bg()), (e) => e === ErrDriverStalled);
    assert.deepEqual(env.sp.dispatched(), [], 'a stalled driver dispatches nothing');
  } finally {
    await env.cleanup();
  }
});

test('TestCancellationIsNotAFailureAndStaysUncounted', { timeout: 20_000 }, async () => {
  const env = await chainEnv('s', 'a', 'b');
  try {
    env.sp.script = [{ hold: true }];
    const ctl = new AbortController();
    const p = run(env.d, ctl.signal).then(
      () => null,
      (e: unknown) => e,
    );
    await waitUntil('dispatch', () => env.sp.dispatched().length === 1);
    ctl.abort();
    const err = await p;
    let canceled = false;
    for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) if ((e as Error).name === 'AbortError') canceled = true;
    assert.ok(canceled, `run = ${String(err)}`);
    const st = (await execOf(env)).steps!.s!;
    assert.equal(Number(st.supervision?.failure_count ?? 0), 0, 'a cancellation is not a failure');
    assert.ok(!(st.attempts ?? []).some((a) => a.cause === CauseInfraFailure), 'nothing archived');
  } finally {
    await env.cleanup();
  }
});

test('TestFactsOutOnTheContract', { timeout: 20_000 }, async () => {
  const env = await chainEnv('grill', 'm1');
  try {
    env.sp.script = [done()];
    await run(env.d, bg());
    const kinds: string[] = [];
    const versions: number[] = [];
    for (const f of env.link.facts.drain()) {
      switch (f.kind) {
        case 'step_started':
          kinds.push(`started#${f.spawnN}(${f.step},${f.model})`);
          assert.ok(f.harness === 'pi' && (f.thresholds.silenceMs ?? 0) > 0 && f.startedAt !== undefined, `step_started fields: ${JSON.stringify(f)}`);
          break;
        case 'step_ended':
          kinds.push(`ended#${f.spawnN}(${f.outcome})`);
          break;
        case 'step_waiting_human':
          kinds.push(`waiting(${f.questionId})`);
          break;
        case 'exec_committed':
          versions.push(f.version);
          break;
      }
    }
    assert.deepEqual(kinds, ['started#1(grill,m1)', 'ended#1(result)']);
    assert.ok(versions.length > 0, 'every committed transition announces its version');
    for (let i = 1; i < versions.length; i++) assert.ok(versions[i]! > versions[i - 1]!, `versions increase: ${versions}`);
  } finally {
    await env.cleanup();
  }
});

test('TestEventAppendFailureNeverBreaksTheRun', { timeout: 20_000 }, async () => {
  const failing: driver.EventLogger = { append: async () => Promise.reject(new Error('log down')) };
  const env = await runEnv([spec('s')], (c) => void (c.log = failing));
  try {
    env.sp.script = [exitErr(1, ''), done()];
    await run(env.d, bg());
    assert.equal((await execOf(env)).workflow_status, StatusCompleted, 'execution.json stays the authority');
  } finally {
    await env.cleanup();
  }
});

test('TestStartupDeathWithModelStderrAdvancesCandidate', { timeout: 20_000 }, async () => {
  const env = await chainEnv('s', 'a', 'b');
  try {
    env.sp.script = [
      {
        spawnErr: new Error(
          'runtime: initial prompt injection failed (process torn down): write |1: broken pipe; harness stderr: Error: model "a" not found',
        ),
      },
      done(),
    ];
    await run(env.d, bg());
    assert.deepEqual(models(env), ['a', 'b'], 'a startup model fault advances the candidate');
  } finally {
    await env.cleanup();
  }
});

for (const [name, fn, want] of [
  ['TestStepFailureArchivesTreeHash', async () => 'hash-from-probe', 'hash-from-probe'],
  ['TestStepFailureTreeHashErrorRecordsNone', async () => Promise.reject(new Error('hashing unavailable')), undefined],
] as const) {
  test(name, { timeout: 20_000 }, async () => {
    const old = treeHashSeams.fn;
    treeHashSeams.fn = fn as (dir: string) => Promise<string>;
    const env = await runEnv([spec('s')], (c) => void (c.link = null));
    try {
      env.sp.script = [{ err: new ExitedError({ step: 's', exitCode: 0, turnOK: true }) }, done()];
      await run(env.d, bg());
      const at = (await execOf(env)).steps!.s!.attempts ?? [];
      assert.ok(at.length > 0);
      assert.equal(at[0]!.tree_hash, want);
    } finally {
      treeHashSeams.fn = old;
      await env.cleanup();
    }
  });
}
