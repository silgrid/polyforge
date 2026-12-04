// The supervision rules through the loop (polyforge#286 dev.29 D2c): ports of internal/polyforge/driver/
// supervision_rules_test.go by name — a live model_error switches at once, the chain's end blocks, an
// ended-without-hand-off resumes then blocks at three, a throttle retries the same model after the doubling backoff.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { capsule } from '@polyforge/pf-core';
import { ExitedError } from '../../src/driver/prompt/index.ts';
import {
  CauseInfraFailure,
  FailModelError,
  FailRateLimited,
  NoUsableModelBlockPrefix,
  StatusBlocked,
  StatusCompleted,
  TransientBackoffBase,
} from '../../src/driver/state/index.ts';
import { run } from '../../src/driver/loop/driver.ts';
import { done, runEnv, spec, waitUntil, type Env, type FakeEntry } from './helpers.ts';

const bg = (): AbortSignal => AbortSignal.timeout(15_000);
const gateway502 = '502: {"message":"Upstream access forbidden, please contact administrator","type":"upstream_error"}';
const ewrEntry = (): FakeEntry => ({ err: new ExitedError({ step: 's', exitCode: 0, turnOK: true }) });

async function execOf(env: Env): Promise<capsule.Execution> {
  return JSON.parse(await readFile(env.execPath, 'utf8')) as capsule.Execution;
}

/** Go newChainEnv with a recording Sleep. */
async function chainEnv(id: string, waits: number[] | null, ...models: string[]): Promise<Env> {
  const list = models.map((m) => (m.includes(':') ? m : 'pi:' + m));
  return runEnv([spec(id)], (c) => {
    if (list.length > 0) c.compose = async () => new Map([[id, list]]);
    c.sleep = async (_s, ms) => void waits?.push(ms);
  });
}

/** Go feedVerdicts: a live error-turn verdict (model_error) for the i-th dispatch, once it exists. */
function feedVerdicts(env: Env, errs: string[]): Promise<void> {
  return (async () => {
    for (const [i, msg] of errs.entries()) {
      await waitUntil(`dispatch ${i + 1}`, () => env.sp.spawns.length >= i + 1);
      const sp = env.sp.spawns[i]!;
      env.link.verdict({ kind: 'step_dead', step: sp.stepID ?? '', spawnN: sp.spawnN ?? 0, cause: 'model_error', evidence: 'error turn', turnError: msg });
    }
  })();
}

const failed = (env: Env): Record<string, unknown>[] => env.log.entries.filter((e) => e.kind === 'step_failed').map((e) => e.body);
const models = (env: Env): string[] => env.sp.spawns.map((s) => s.model ?? '');

test('TestModelErrorSwitchesAtOnce', { timeout: 20_000 }, async () => {
  const waits: number[] = [];
  const env = await chainEnv('s', waits, 'a', 'b');
  try {
    env.sp.script = [{ hold: true }, done()];
    const feeding = feedVerdicts(env, [gateway502]);
    await run(env.d, bg());
    await feeding;
    assert.deepEqual(models(env), ['a', 'b'], 'a model_error switches at once');
    const sp1 = env.sp.spawns[1]!;
    assert.ok(sp1.fresh && !sp1.resume, 'the switched-to candidate starts fresh');
    const fails = failed(env);
    assert.equal(fails.length, 1);
    assert.deepEqual(
      [fails[0]!.cause, fails[0]!.disposition, fails[0]!.from_model, fails[0]!.to_model, fails[0]!.failure_count],
      [FailModelError, 'switch_model', 'pi:a', 'pi:b', 0],
    );
    assert.ok(!('backoff_ms' in fails[0]!), 'a switch books no backoff');
    const sw = env.log.entries.filter((e) => e.kind === 'candidate_switched');
    assert.deepEqual(
      sw.map((e) => [e.body.from, e.body.to]),
      [['pi:a', 'pi:b']],
    );
    assert.deepEqual(waits, []);
  } finally {
    await env.cleanup();
  }
});

test('TestModelClassWithNoCandidateLeftBlocks', { timeout: 30_000 }, async (t) => {
  for (const [name, list, noChain] of [
    ["the list's end", ['a'], false],
    ['no list', [], true],
  ] as const) {
    await t.test(name, async () => {
      const waits: number[] = [];
      const env = await chainEnv('s', waits, ...list);
      try {
        env.sp.script = [{ hold: true }, done()];
        const feeding = feedVerdicts(env, [gateway502]);
        await run(env.d, bg());
        await feeding;
        const x = await execOf(env);
        assert.equal(x.workflow_status, StatusBlocked);
        assert.ok((x.blocked_reason ?? '').startsWith(NoUsableModelBlockPrefix) && (x.blocked_reason ?? '').includes('pf resume'), x.blocked_reason);
        assert.equal(env.sp.dispatched().length, 1, 'no same-model retry at the chain end');
        const fails = failed(env);
        assert.equal(fails.length, 1);
        assert.equal(fails[0]!.disposition, 'blocked');
        assert.equal('no_candidate_chain' in fails[0]!, noChain);
        assert.deepEqual(waits, []);
      } finally {
        await env.cleanup();
      }
    });
  }
});

test('TestEndedWithoutHandoffResumesThenBlocksAtThree', { timeout: 20_000 }, async () => {
  const waits: number[] = [];
  const env = await chainEnv('s', waits, 'a', 'b');
  try {
    env.sp.script = [ewrEntry(), ewrEntry(), ewrEntry(), done()];
    await run(env.d, bg());
    assert.deepEqual(models(env), ['a', 'a', 'a'], 'an EWR never switches');
    assert.ok(!env.sp.spawns[0]!.priorEndedWithoutResult, 'only a retry carries the reminder');
    for (let i = 1; i < 3; i++) {
      const sp = env.sp.spawns[i]!;
      assert.ok(sp.resume && !sp.fresh && sp.priorEndedWithoutResult, `retry ${i} resumes with the reminder`);
    }
    const x = await execOf(env);
    const reason = x.blocked_reason ?? '';
    assert.equal(x.workflow_status, StatusBlocked);
    assert.ok(reason.includes('3 times in a row') && reason.includes('"pi:a"') && reason.includes('pf step handoff'), reason);
    assert.deepEqual(waits, []);
    assert.equal(env.log.count('candidate_switched'), 0);
  } finally {
    await env.cleanup();
  }
});

test('TestTransientRetriesSameModelAfterBackoffUncounted', { timeout: 20_000 }, async () => {
  const waits: number[] = [];
  const env = await chainEnv('s', waits, 'a', 'b', 'c');
  try {
    const throttle = (): FakeEntry => ({
      err: new ExitedError({ step: 's', spawnN: 1, exitCode: 1, lastError: 'provider request failed: HTTP 429 Too Many Requests (rate limit)' }),
    });
    env.sp.script = [throttle(), throttle(), throttle(), throttle(), throttle(), done()];
    await run(env.d, bg());
    const x = await execOf(env);
    assert.equal(x.workflow_status, StatusCompleted, x.blocked_reason);
    assert.deepEqual(models(env), ['a', 'a', 'a', 'a', 'a', 'a'], 'a throttle never switches');
    for (let i = 1; i < 6; i++) assert.ok(env.sp.spawns[i]!.resume && !env.sp.spawns[i]!.fresh, `retry ${i} resumes`);
    const st = x.steps!.s!;
    const infra = (st.attempts ?? []).filter((a) => a.cause === CauseInfraFailure);
    assert.deepEqual(
      infra.map((a) => a.failure_cause),
      Array(5).fill(FailRateLimited),
    );
    assert.equal(Number(st.supervision?.failure_count ?? 0), 0);
    assert.equal(Number(st.supervision?.relaxed_wall_ms ?? 0), 0);
    assert.deepEqual(waits, [1_000, 2_000, 4_000, 8_000, 16_000]);
    assert.ok(Number(st.budget_consumed?.wall_ms ?? 0) >= 31_000, 'the backoff waits are booked into T');
    const fails = failed(env);
    assert.equal(fails.length, 5);
    assert.deepEqual([fails[0]!.cause, fails[0]!.disposition, fails[0]!.backoff_ms], [FailRateLimited, 'retry_same_model', TransientBackoffBase]);
    assert.ok(!('to_model' in fails[0]!), 'a throttle names no switch');
  } finally {
    await env.cleanup();
  }
});
