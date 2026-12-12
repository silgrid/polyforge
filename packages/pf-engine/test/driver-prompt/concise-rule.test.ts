// The concise output-discipline rule in every dispatch (polyforge#286 dev.29 D2b): ports of
// internal/polyforge/driver/pf101_concise_rule_test.go — exactly once, under the prohibited actions and ahead of
// the step definition, for every shipped lane's every step on pi and claude (first dispatch, fresh retry, a resume
// that degraded); never in the two short resumes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import * as harness from '../../../session/src/harness/index.ts';
import { definitionHeading, newStepSpawnAdapter } from '../../src/driver/prompt/index.ts';
import type { driver } from '../../src/seams/index.ts';
import { writeAt, CaptureSpawner, capsuleWithShippedBundle, laneWorkflow, shippedBundleDirs, spawnEnv, type Cleanup } from './helpers.ts';

const bg = (): AbortSignal => new AbortController().signal;

function count(s: string, sub: string): number {
  return s.split(sub).length - 1;
}

/** Go: pf101RulePosition — the rule exactly once, between the prohibited actions and the step definition. */
function rulePosition(key: string, prompt: string): void {
  const rule = harness.conciseRule();
  assert.equal(count(prompt, rule), 1, `${key}: the concise rule's copies`);
  const prohibited = prompt.indexOf('# Prohibited actions');
  const definition = prompt.indexOf(definitionHeading);
  const at = prompt.indexOf(rule);
  assert.ok(prohibited >= 0 && definition >= 0 && at >= 0, `${key}: a part is missing`);
  assert.ok(at > prohibited && at < definition, `${key}: the rule belongs after the prohibited actions and before the definition`);
}

/** Go: spawnStepPromptWith — one dispatch of a shipped bundle's step over a capsule carrying it; its prompt. */
async function spawnStepPromptWith(t: Cleanup, bundle: string, dispatch: driver.StepSpawn): Promise<string> {
  const capDir = await capsuleWithShippedBundle(t, bundle);
  const sp = new CaptureSpawner();
  const ad = await newStepSpawnAdapter({
    wi: { id: 'wi_sh', capsuleDir: capDir, bundleName: bundle, sessionHandle: 'ab12cd34' },
    workflow: await laneWorkflow(join(capDir, 'workflows', bundle)),
    spawner: sp,
    pollIntervalMs: 2,
  });
  await ad.spawnStep(bg(), dispatch);
  return sp.last()[0].initialPrompt ?? '';
}

test('TestPF101StepPromptCarriesConciseRuleOnce', { timeout: 120_000 }, async (t) => {
  let n = 0;
  for (const dir of await shippedBundleDirs()) {
    const bundle = basename(dir);
    const wf = await laneWorkflow(dir);
    for (const s of wf.steps) {
      for (const h of [harness.Pi, harness.Claude]) {
        rulePosition(`${bundle}/${s.id}/${h} first`, await spawnStepPromptWith(t, bundle, { stepID: s.id, spawnN: 1, harness: h }));
        rulePosition(
          `${bundle}/${s.id}/${h} fresh retry`,
          await spawnStepPromptWith(t, bundle, { stepID: s.id, spawnN: 2, harness: h, fresh: true, retryTriggered: true }),
        );
        n++;
      }
    }
  }
  assert.ok(n > 0, 'no shipped step was dispatched');
});

test('TestPF101DegradedResumeCarriesTheRuleOnce', { timeout: 20_000 }, async (t) => {
  const { ad, sp } = await spawnEnv(t);
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 1, harness: harness.Pi });
  // spawn 2 names another harness: the resume degrades through the harness-switch branch
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 2, harness: harness.Claude, resume: true, retryTriggered: true });
  const [p] = sp.last();
  assert.equal(p.resume, false, 'the dispatch degrades to a new conversation');
  rulePosition('degraded resume', p.initialPrompt!);
});

test('TestPF101ShortResendsCarryNoRule', { timeout: 20_000 }, async (t) => {
  const rule = harness.conciseRule();
  const { ad, sp } = await spawnEnv(t);
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 1, harness: harness.Pi });
  const [p1] = sp.last();
  await writeAt(p1.transcriptPath!, '{"type":"user"}\n');
  await ad.appendSpawnJournal(p1, 'grill', 'tok1', '', 1, '2026-10-25T00:00:00Z');
  // the EWR short reminder
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 2, harness: harness.Pi, resume: true, priorEndedWithoutResult: true, retryTriggered: true });
  const [p2] = sp.last();
  assert.equal(p2.resume, true, 'the EWR retry resumes the same session');
  assert.ok(!p2.initialPrompt!.includes(rule), 'the EWR short reminder carries no copy of the rule');
  // the owner-message relay alone
  const msg = { at: '2026-11-17T10:00:00.000000001Z', step: 'grill', spawn: 2, kind: 'message', text: 'keep the tests', by: 'owner' };
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 3, harness: harness.Pi, resume: true, messageResume: true, ownerMessages: [msg] });
  const [p3] = sp.last();
  assert.ok(!p3.initialPrompt!.includes(rule), 'the message-relay resume carries no copy of the rule');
  assert.equal(p3.initialPrompt, 'Owner message from owner:\nkeep the tests\n\n[pf-msg:2026-11-17T10:00:00.000000001Z]');
});
