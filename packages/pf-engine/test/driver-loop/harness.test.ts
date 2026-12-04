// The Driver across harnesses (polyforge#286 dev.29 D2c): the four ports of internal/polyforge/driver/harness_test.go
// that drive the dispatch preparation, the failure decision and the composition's candidate check (D2b ported the
// three adapter tests of the same file and left these to this lane).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import {
  CauseGateFailRewind,
  CauseInfraFailure,
  CauseSupersededByRewind,
  decideFailureLocked,
  FailExitModel,
  stepOf,
  type DriverCore,
} from '../../src/driver/state/index.ts';
import { composeDispatch, newDriver, prepareDispatch } from '../../src/driver/loop/driver.ts';
import { EventLog, FakeSpawner, testLane } from './helpers.ts';

/** Go: infraAttempt (candidates_workspace_test.go:73). */
function infraAttempt(n: number, failureCause: string, cand: string): capsule.Attempt {
  return { cause: CauseInfraFailure, failure_cause: failureCause, attempt_seq: n, candidate: cand };
}

/** Go: persistedAnchor — the candidate a seeded archive implies the last dispatch ran. */
function persistedAnchor(attempts: readonly capsule.Attempt[]): string {
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i]!;
    if (a.cause === CauseGateFailRewind || a.cause === CauseSupersededByRewind) return '';
    if (a.candidate) return a.candidate;
  }
  return '';
}

/** Go: harnessDriverErr — a driver over a seeded in_progress "review" step, its dispatch composed from list. */
async function harnessDriver(list: string[] | null, attempts: capsule.Attempt[] | null): Promise<[d: DriverCore, cleanup: () => Promise<void>]> {
  const dir = await mkdtemp(join(tmpdir(), 'd2c-harness-'));
  const cleanup = (): Promise<void> => rm(dir, { recursive: true, force: true });
  try {
    const execPath = join(dir, capsule.ExecutionJSON);
    const exec: capsule.Execution = {
      capsule_id: 'cap_wi_run',
      work_item_id: 'wi_run',
      workflow_status: 'running',
      current_step: 'review',
      steps: {
        review: {
          status: capsule.StepInProgress,
          attempts,
          candidate: persistedAnchor(attempts ?? []),
          step_started_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        },
      },
      version: 1,
    };
    await mkdir(dirname(execPath), { recursive: true });
    await writeFile(execPath, JSON.stringify(exec, null, 2));
    const cands = new Map<string, string[]>();
    if (list !== null) cands.set('review', list);
    const d = await newDriver({
      wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
      execPath,
      workflow: testLane(4, { id: 'review' }),
      spawner: new FakeSpawner(),
      log: new EventLog(),
      compose: async () => cands,
    });
    // the dispatch-time composition, as the Run loop does it (a refusal parks the workflow, naming the cause)
    if (await composeDispatch(d, 'review')) throw new Error(d.exec.blocked_reason ?? 'blocked');
    return [d, cleanup];
  } catch (err) {
    await cleanup();
    throw err;
  }
}

test('TestCandidatePrefixPicksHarness', { timeout: 20_000 }, async (t) => {
  const mixed = ['claude:claude-opus-5-5', 'pi:example-gateway/model-a', 'claude:claude-sonnet-5'];
  const model = infraAttempt(1, FailExitModel, mixed[0]!);
  const cases: [string, string[] | null, capsule.Attempt[] | null, string, string][] = [
    ['head runs on its own harness', mixed, null, 'claude', 'claude-opus-5-5'],
    ['a model-class failure moves to the next candidate, across harnesses', mixed, [model], 'pi', 'example-gateway/model-a'],
    ['and back', mixed, [model, infraAttempt(2, FailExitModel, mixed[1]!)], 'claude', 'claude-sonnet-5'],
    [
      'the pointer caps at the last candidate',
      mixed,
      [model, infraAttempt(2, FailExitModel, mixed[1]!), infraAttempt(3, FailExitModel, mixed[2]!)],
      'claude',
      'claude-sonnet-5',
    ],
    ['the prefix, not the id shape, decides', ['pi:claude-opus-5-5'], null, 'pi', 'claude-opus-5-5'],
    ["the model keeps every further ':'", ['pi:ollama/llama3:8b'], null, 'pi', 'ollama/llama3:8b'],
    ["a present-empty list: pi's own default model", [], null, 'pi', ''],
    ["no claim-time entry: pi's own default model", null, null, 'pi', ''],
  ];
  for (const [name, list, attempts, wantH, wantModel] of cases) {
    await t.test(name, async () => {
      const [d, cleanup] = await harnessDriver(list, attempts);
      try {
        const [sp] = prepareDispatch(d, 'review');
        assert.deepEqual([sp.harness, sp.model ?? ''], [wantH, wantModel]);
      } finally {
        await cleanup();
      }
    });
  }
});

// polyforge#176: the candidate's effort reaches the dispatch separately from the model id.
test('TestCandidateEffortReachesDispatch', { timeout: 20_000 }, async () => {
  const chain = ['claude:claude-opus-5-5:high', 'pi:ollama/llama3:8b:low', 'pi:ollama/llama3:8b'];
  const wants = [
    ['claude', 'claude-opus-5-5', 'high'],
    ['pi', 'ollama/llama3:8b', 'low'],
    ['pi', 'ollama/llama3:8b', ''],
  ];
  for (const [i, want] of wants.entries()) {
    const attempts: capsule.Attempt[] = [];
    for (let n = 0; n < i; n++) attempts.push(infraAttempt(n + 1, FailExitModel, chain[n]!));
    const [d, cleanup] = await harnessDriver(chain, attempts);
    try {
      const [sp] = prepareDispatch(d, 'review');
      assert.deepEqual([sp.harness, sp.model ?? '', sp.effort ?? ''], want, `candidate ${i}`);
    } finally {
      await cleanup();
    }
  }
  await assert.rejects(
    harnessDriver(['pi:ok/x', 'claude:m:minimal'], null),
    (e: Error) => e.message.includes('step review: models[1]: "claude:m:minimal": effort "minimal" is not accepted by claude'),
  );
});

// The switch decision walks the whole chain, across harnesses, and starts a fresh session.
test('TestSwitchCrossesHarnesses', { timeout: 20_000 }, async () => {
  let [d, cleanup] = await harnessDriver(['claude:claude-opus-5-5', 'pi:g/glm'], null);
  try {
    const dec = decideFailureLocked(d, 'review', stepOf(d.exec, 'review')!, { cause: FailExitModel });
    assert.ok(dec.switch && dec.fresh, `decision ${JSON.stringify(dec)}, want a fresh switch`);
    assert.deepEqual([dec.from, dec.to], ['claude:claude-opus-5-5', 'pi:g/glm']);
  } finally {
    await cleanup();
  }
  [d, cleanup] = await harnessDriver(['claude:claude-opus-5-5'], null);
  try {
    const dec = decideFailureLocked(d, 'review', stepOf(d.exec, 'review')!, { cause: FailExitModel });
    assert.ok(!dec.switch && dec.exhausted, `decision ${JSON.stringify(dec)}, want exhausted`);
  } finally {
    await cleanup();
  }
});

// The dispatch composition refuses a candidate without a valid `<harness>:` prefix.
test('TestComposeRefusesUnprefixedCandidates', { timeout: 20_000 }, async () => {
  const cases: [string, string][] = [
    ['g/glm', 'step review: models[1]: "g/glm" needs a harness prefix (pi:… or claude:…)'],
    ['codex:gpt-6', 'unknown harness prefix "codex"'],
    ['claude:', 'names no model'],
  ];
  for (const [input, want] of cases) {
    await assert.rejects(harnessDriver(['pi:ok/x', input], null), (e: Error) => e.message.includes(want), input);
  }
});
