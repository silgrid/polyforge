// The next-dispatch face of a models/tier overlay (polyforge#286 dev.29 E2), Go daemon/override_next_dispatch_test.go
// by name: a step that already ran or runs now takes the two model aspects while the lane can dispatch it again, the
// answer and the view say model_effect_scope=next_dispatch, the execution record is untouched, a step that will not
// run again (or a terminal work item) refuses, and the skip switch and a param keep their step-status rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { T, ovFixture, writeLane, type OvFixture } from './fakes.ts';

const notAgain = (step: string) =>
  `step ${step} will not be dispatched again from the work item's current position (no runnable later step can rewind to it): the model overlay is for a step that runs again`;

/** Go ovNextExec: the statuses given (round 1 each), and a historical candidate on the step a write must not change. */
async function ovNextExec(f: OvFixture, statuses: Record<string, string>, current: string, historical: string): Promise<void> {
  const steps: Record<string, { status: string; round: number; candidate?: string }> = {};
  for (const [id, status] of Object.entries(statuses)) steps[id] = { status, round: 1 };
  if (historical !== '') steps[historical]!.candidate = 'pi:ovtest/m-build';
  await f.writeExec(steps, current);
}

/** The capsule's execution entry of step (Go readExecutionFile). */
async function execStep(f: OvFixture, step: string): Promise<{ status?: string; candidate?: string; round?: number } | undefined> {
  const ex = JSON.parse(await readFile(join(f.capDir, 'runtime-state', 'execution.json'), 'utf8'));
  return ex.steps?.[step];
}

test('TestOverrideNextDispatch: the models/tier overlay of a step that runs again', T, async (t) => {
  await t.test('a done build accepts models and marks the next dispatch', T, async (t) => {
    const f = await ovFixture(t, 'wi_nd_done');
    await ovNextExec(f, { build: 'done', review: 'in_progress', merge: 'pending' }, 'review', 'build');
    const r = await f.post({ step: 'build', operator: 'usr_nd', models: ['pi:ovtest/m-ok', 'pi:ovtest/m-two'] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    assert.equal(r.body.published, true);
    assert.equal(r.body.posture, 'running');
    assert.equal(r.body.step.can_override_models, true);
    assert.equal(r.body.step.model_effect_scope, 'next_dispatch');
    assert.equal(r.body.note, "the change applies on the step's next dispatch; the round that already ran is unchanged");
    const got = (await f.overlay()).steps?.['build'];
    assert.deepEqual(got?.models, ['pi:ovtest/m-ok', 'pi:ovtest/m-two']);
    assert.equal(got?.models_by, 'usr_nd');
    // the round that already ran keeps its execution record
    assert.deepEqual(await execStep(f, 'build'), { status: 'done', round: 1, candidate: 'pi:ovtest/m-build' });
    // the view says the same: writable, next dispatch, the new chain
    const row = await f.row('build');
    assert.equal(row.can_override_models, true);
    assert.equal(row.model_effect_scope, 'next_dispatch');
    assert.equal(row.model_override_reason ?? '', '');
    assert.deepEqual(row.models, ['pi:ovtest/m-ok', 'pi:ovtest/m-two']);
    assert.deepEqual(row.effective, ['pi:ovtest/m-ok', 'pi:ovtest/m-two']);
  });

  await t.test('a done build accepts a tier and marks the next dispatch', T, async (t) => {
    const f = await ovFixture(t, 'wi_nd_tier', { catalog: { strong: ['claude:strong-1', 'claude:strong-2'] } });
    await ovNextExec(f, { build: 'done', review: 'in_progress', merge: 'pending' }, 'review', 'build');
    const r = await f.post({ step: 'build', operator: 'usr_nd', tier: 'strong' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    assert.equal(r.body.step.can_override_models, true);
    assert.equal(r.body.step.model_effect_scope, 'next_dispatch');
    assert.equal(r.body.step.tier, 'strong');
    assert.deepEqual(r.body.step.effective, ['claude:strong-1', 'claude:strong-2']);
    assert.equal(r.body.step.source, 'step override tier strong');
    const row = await f.row('build');
    assert.equal(row.tier, 'strong');
    assert.deepEqual(row.effective, ['claude:strong-1', 'claude:strong-2']);
    assert.equal(row.source, 'step override tier strong');
  });

  await t.test('a live step accepts models without interrupting its dispatch', T, async (t) => {
    const f = await ovFixture(t, 'wi_nd_live');
    await ovNextExec(f, { build: 'in_progress', review: 'pending', merge: 'pending' }, 'build', 'build');
    const r = await f.post({ step: 'build', operator: 'usr_nd', models: ['claude:strong'] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    assert.equal(r.body.step.can_override_models, true);
    assert.equal(r.body.step.model_effect_scope, 'next_dispatch');
    assert.equal(r.body.note, "the change applies on the step's next dispatch; the live dispatch is not interrupted");
    assert.equal(f.cell.rt.called('start').length, 0, 'the write started a dispatch');
    assert.deepEqual(await execStep(f, 'build'), { status: 'in_progress', round: 1, candidate: 'pi:ovtest/m-build' });
  });

  await t.test('a step that will not run again refuses the write', T, async (t) => {
    const f = await ovFixture(t, 'wi_nd_dead');
    await ovNextExec(f, { build: 'done', review: 'done', merge: 'in_progress' }, 'merge', 'build');
    const r = await f.post({ step: 'build', models: ['pi:ovtest/m-ok'] });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.deepEqual(r.body, { code: 'DAEMON-409', detail: notAgain('build') });
    assert.deepEqual((await f.overlay()).steps, {}, 'the refused write left an overlay record');
    const row = await f.row('build');
    assert.equal(row.can_override_models, false);
    assert.equal(row.model_override_reason, notAgain('build'));
    assert.equal(row.model_effect_scope, undefined);
  });

  await t.test('a terminal work item still refuses', T, async (t) => {
    const f = await ovFixture(t, 'wi_nd_wrapped');
    f.close('wrapped');
    const r = await f.post({ step: 'merge', models: ['pi:ovtest/m-ok'] });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.deepEqual(r.body, {
      code: 'DAEMON-409',
      detail: 'wi_nd_wrapped is wrapped: the overlay is for a work item that runs again (running, paused or blocked)',
    });
  });

  await t.test('the skip switch and a param keep their old rules on a live step', T, async (t) => {
    const f = await ovFixture(t, 'wi_nd_guards');
    writeLane(
      join(f.capDir, 'workflows'),
      f.bundle,
      `max_rewinds: 3
steps:
  - id: build
    skippable: true
    params: {flag: "on"}
  - id: review
    gate: true
    on_fail: {target: build}
  - id: merge
    skippable: true
    wrap_attrs: [rec]
`,
    );
    await ovNextExec(f, { build: 'in_progress', review: 'pending', merge: 'pending' }, 'build', 'build');
    let r = await f.post({ step: 'build', skip: true });
    assert.deepEqual([r.status, r.body], [
      409,
      { code: 'DAEMON-409', detail: 'step build has started (its status is in_progress): the skip switch is for steps that never started' },
    ]);
    r = await f.post({ step: 'build', param: { name: 'flag', value: 'off' } });
    assert.deepEqual([r.status, r.body], [
      409,
      {
        code: 'DAEMON-409',
        detail:
          'step build has a live dispatch (its status is in_progress): only a model chain or a tier is recorded for its next dispatch — the skip switch and a param need a step that has not started, or a parked work item',
      },
    ]);
    assert.deepEqual((await f.overlay()).steps, {}, 'the refused writes left an overlay record');
    assert.equal(f.cell.rt.called('applyStepOverride').length, 0);
  });
});

test('TestOverrideEffectScopeOnlyWhenRedispatchable: a step past its last rewind keeps its overlay but no effect scope', T, async (t) => {
  const f = await ovFixture(t, 'wi_nd_stale');
  await ovNextExec(f, { build: 'done', review: 'in_progress', merge: 'pending' }, 'review', 'build');
  const r = await f.post({ step: 'build', operator: 'usr_nd', models: ['pi:ovtest/m-ok'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.step.model_effect_scope, 'next_dispatch');
  // the work item moves on: review passed, merge runs — build has no rewind left
  await ovNextExec(f, { build: 'done', review: 'done', merge: 'in_progress' }, 'merge', 'build');
  const row = await f.row('build');
  assert.deepEqual(row.models, ['pi:ovtest/m-ok'], 'the overlay must stay on the row');
  assert.equal(row.can_override_models, false);
  assert.equal(row.model_override_reason, notAgain('build'));
  assert.equal(row.model_effect_scope, undefined);
});
