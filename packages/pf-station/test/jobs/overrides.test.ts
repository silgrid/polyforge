// The step-overlay face (polyforge#286 dev.29 E2), Go daemon/overrides_test.go by name: the write's validation
// refusals, the live-dispatch rules, the skip switch's waive door and its two guards, the paused scene, the blocked
// pending record and the sealed chain's clear, the view's per-step effective source and merge times, the terminal
// refusal, and the step-token refusal. The runtime's turn is landOverrides (fakes.ts); the events and the chain
// commit it would add are the runtime's own (D1a/D1d) and not asserted here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { writeStepOverrides } from '@polyforge/pf-core/capsule';
import { loadWorkspaceYAMLBytes } from '@polyforge/pf-core/config';
import { nowStamp } from '@polyforge/pf-engine/runtime/state';
import type { runtime } from '@polyforge/pf-engine/seams';
import { T, ovFixture, type OvFixture } from './fakes.ts';

const oneAction =
  'exactly one action per request: models (set), clear_models, tier (set), clear_tier, skip (true/false), param (set) or clear_param';
const piRefusal = (model: string) =>
  `models: the pi model "${model}" is not in this Cell's step-agent models.json, so a pi step could not run it — add it there first, then retry`;
const waive = (step: string) =>
  `the lane does not declare step ${step} skippable, so its skip switch cannot be set or cleared mid-run; to let a failed gate of it pass waive it instead (pf answer — the step hands off waive citing your words; waivable gates only)`;
const notAgain = (step: string) =>
  `step ${step} will not be dispatched again from the work item's current position (no runnable later step can rewind to it): the model overlay is for a step that runs again`;
const terminal = (wi: string, status: string) => `${wi} is ${status}: the overlay is for a work item that runs again (running, paused or blocked)`;
const pausedNote = "recorded in the kept scene, not published: it governs this machine's resume, whose own publishes carry it into the capsule chain";
const reviewYAML = 'steps:\n  proj:\n    review: { models: [pi:ovtest/m-review] }\n';

/** The change the runtime turn received last. */
function lastChange(f: OvFixture): runtime.OverrideChange {
  const calls = f.cell.rt.called('applyStepOverride');
  assert.ok(calls.length > 0, 'the runtime turn was never called');
  return calls.at(-1)![1] as runtime.OverrideChange;
}

function refused(r: { status: number; body: any }, status: number, detail: string, what = ''): void {
  assert.equal(r.status, status, `${what}: ${JSON.stringify(r.body)}`);
  assert.deepEqual(r.body, { code: `DAEMON-${status}`, detail }, what);
}

test("TestOverrideWriteValidation: the write's validation refusals leave no overlay; models.json accepts both pi forms", T, async (t) => {
  const f = await ovFixture(t, 'wi_ov4a');
  const cases: [string, Record<string, unknown>, string][] = [
    ['missing prefix', { step: 'review', models: ['m-ok'] }, 'models: "m-ok" needs a harness prefix (pi:… or claude:…)'],
    ['unknown harness', { step: 'review', models: ['codex:m'] }, 'models: "codex:m" has an unknown harness prefix "codex" (want pi:… or claude:…)'],
    [
      'effort the harness refuses',
      { step: 'review', models: ['claude:claude-x:off'] },
      'models: "claude:claude-x:off": effort "off" is not accepted by claude (it accepts low|medium|high|xhigh|max)',
    ],
    ['pi model outside models.json', { step: 'review', models: ['pi:ovtest/absent'] }, piRefusal('ovtest/absent')],
    ['pi model of another provider', { step: 'review', models: ['pi:other/m-ok'] }, piRefusal('other/m-ok')],
    ['unknown step', { step: 'nosuch', models: ['pi:ovtest/m-ok'] }, 'the lane declares no step "nosuch"'],
    ['no action', { step: 'review' }, oneAction],
    ['two actions', { step: 'review', models: ['pi:ovtest/m-ok'], clear_models: true }, oneAction],
  ];
  for (const [name, req, detail] of cases) {
    refused(await f.post(req as never), 400, detail, name);
    assert.equal(await f.hasOverlay(), false, `${name}: a refused write left an overlay file behind`);
  }
  assert.equal(f.cell.rt.called('applyStepOverride').length, 0, 'a refused write reached the runtime');
  // the models.json membership accepts the provider-qualified form and the globally unique bare id alike
  for (const ok of ['pi:ovtest/m-ok', 'pi:m-ok', 'claude:any-model']) {
    const r = await f.post({ step: 'review', operator: 'usr_1', models: [ok] });
    assert.equal(r.status, 200, `${ok}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.changed, true, ok);
    assert.equal(r.body.posture, 'running', ok);
  }
});

test('TestOverrideWriteRunningStepNextDispatch: the live current step takes a model chain for its next dispatch', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov4b');
  const r = await f.post({ step: 'build', models: ['pi:ovtest/m-ok'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal(r.body.step.can_override_models, true);
  assert.equal(r.body.step.model_effect_scope, 'next_dispatch');
  assert.equal(r.body.note, "the change applies on the step's next dispatch; the live dispatch is not interrupted");
  // the route hands the runtime exactly the chain change (a live scene: no sealed dir) and starts nothing
  assert.deepEqual(lastChange(f), {
    step: 'build',
    operator: '',
    models: ['pi:ovtest/m-ok'],
    clearModels: false,
    skip: null,
    param: null,
    clearParam: '',
    tier: '',
    clearTier: false,
  });
  assert.equal(f.cell.rt.called('start').length, 0, 'the write started a dispatch');
  assert.deepEqual((await f.overlay()).steps?.['build']?.models, ['pi:ovtest/m-ok']);
});

test('TestOverrideSkipNonSkippableNamesWaive: the skip needs the skippable declaration; the wrap-attrs guard', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov4c');
  refused(await f.post({ step: 'review', skip: true }), 409, waive('review'), 'non-skippable');
  // the tail's wrap-attrs guard: build and review done — skipping merge now would strand its wrap attr
  await f.writeExec({ build: { status: 'done', round: 1 }, review: { status: 'done', round: 1 }, merge: { status: 'pending' } }, '');
  refused(
    await f.post({ step: 'merge', skip: true }),
    409,
    'skipping step merge now would strand its wrap attrs (rec): everything before it already finished, so no later step can register them — skip it earlier, or let it run',
    'wrap attrs',
  );
  // while a predecessor still runs (and the would-be last step has not started) the same skip is accepted
  await f.writeExec({ build: { status: 'in_progress', round: 1 }, review: { status: 'pending' }, merge: { status: 'pending' } }, 'build');
  const r = await f.post({ step: 'merge', operator: 'usr_2', skip: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  const m = (await f.overlay()).steps?.['merge'];
  assert.equal(m?.skip, true);
  assert.equal(m?.skip_by, 'usr_2');
});

test('TestOverrideWriteAppendsEventAndPublishes: the write lands in the overlay; a clear of nothing is unchanged', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov4d');
  const r = await f.post({ step: 'merge', operator: 'usr_9', models: ['pi:ovtest/m-ok', 'pi:ovtest/m-two'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal(r.body.posture, 'running');
  assert.equal(r.body.published, true);
  assert.deepEqual(r.body.step.effective, ['pi:ovtest/m-ok', 'pi:ovtest/m-two']);
  assert.equal(r.body.step.source, 'step override');
  assert.equal(r.body.step.models_by, 'usr_9');
  const m = (await f.overlay()).steps?.['merge'];
  assert.deepEqual(m?.models, ['pi:ovtest/m-ok', 'pi:ovtest/m-two']);
  assert.equal(m?.models_by, 'usr_9');
  assert.notEqual(m?.models_at ?? '', '');
  // the idempotent clear: nothing to clear, no change
  const c = await f.post({ step: 'review', operator: 'usr_9', clear_models: true });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(c.body.changed, false);
  assert.equal(lastChange(f).clearModels, true);
});

test('TestOverrideWritePausedScene: the paused scene takes the frozen current step\'s chain; the skip stays for unstarted steps', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov4e');
  f.pause();
  const r = await f.post({ step: 'build', operator: 'usr_p', models: ['pi:ovtest/m-two'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.posture, 'paused');
  assert.equal(r.body.published, false);
  assert.deepEqual((await f.overlay()).steps?.['build']?.models, ['pi:ovtest/m-two']);
  // the skip switch stays for steps that never started
  const s = await f.post({ step: 'merge', skip: true });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  // the frozen current step keeps the switch closed (ovLane declares build not skippable: Go's first refusal is the waive door)
  refused(await f.post({ step: 'build', skip: true }), 409, waive('build'), 'the frozen current step');
});

test('TestOverrideWriteBlockedPendingRecord: a blocked write lands in the pending record, never the sealed scene', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov4f');
  f.close('blocked');
  const r = await f.post({ step: 'build', operator: 'usr_b', models: ['pi:ovtest/m-ok'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.posture, 'blocked');
  assert.equal(r.body.published, false);
  assert.equal(r.body.step.pending, true);
  assert.equal(r.body.step.source, 'step override (pending)');
  // the sealed scene rides the change (a clear reaches its chain) and is not written
  assert.equal(lastChange(f).sealedDir, f.capDir);
  assert.equal(await f.hasOverlay(), false, 'the blocked write touched the sealed capsule');
  assert.deepEqual(f.cell.rt.pending.get(f.wi)?.get('build')?.models, ['pi:ovtest/m-ok']);
  // the view answers over the sealed scene + the pending record
  const v = await f.view();
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.posture, 'blocked');
  const row = await f.row('build');
  assert.equal(row.pending, true);
  assert.deepEqual(row.models, ['pi:ovtest/m-ok']);
  assert.equal(row.source, 'step override (pending)');
});

test('TestOverrideViewEffectiveSource: one row per declared step in lane order, the effective chain and its source', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov4g');
  f.cell.rt.loadWorkspaceImpl = async () => loadWorkspaceYAMLBytes(reviewYAML, join(f.ws, '.polyforge.yaml'));
  const w = await f.post({ step: 'merge', operator: 'usr_1', models: ['pi:ovtest/m-two'] });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  const v = await f.view();
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.work_item, f.wi);
  assert.equal(v.body.posture, 'running');
  assert.deepEqual(
    v.body.steps.map((s: { id: string }) => s.id),
    ['build', 'review', 'merge'],
  );
  const [build, review, merge] = v.body.steps;
  assert.equal(review.skippable, false);
  assert.equal(review.status, 'pending');
  assert.equal(review.source, 'steps.proj.review.models');
  assert.deepEqual(review.effective, ['pi:ovtest/m-review']);
  assert.equal(merge.skippable, true);
  assert.equal(merge.source, 'step override');
  assert.deepEqual(merge.effective, ['pi:ovtest/m-two']);
  // no list anywhere: the harness default
  assert.equal(build.skippable, false);
  assert.equal(build.status, 'in_progress');
  assert.equal(build.source ?? '', '');
  // a running job's view composes for the capsule's project (no aihub record was read)
  assert.deepEqual(f.cell.rt.called('loadWorkspace').at(-1), ['proj']);
  // an unknown work item answers 404
  refused(
    await f.view('wi_nope'),
    404,
    'wi_nope is not running on this daemon and holds no capsule of it here; set the overlay on the machine that runs it',
    'unknown work item',
  );
});

test('TestOverrideStepOriginRefused: a step token is refused DAEMON-403 on the write (the guard stands for the process tree)', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov4h');
  const bearer = 'Bearer ' + f.b.mint({ kind: 'step', wi: f.wi });
  refused(
    await f.post({ step: 'merge', operator: 'agent', models: ['pi:ovtest/m-ok'] }, { bearer }),
    403,
    `POST /jobs/${f.wi}/overrides refused: the caller (step build, spawn 1) belongs to the step process tree of work item ${f.wi} — a step agent must never drive the daemon; only a human session may`,
    'step token',
  );
  assert.equal(await f.hasOverlay(), false, 'the refused write left an overlay file behind');
  assert.equal(f.cell.rt.called('applyStepOverride').length, 0);
  // the view stays a read any peer may make
  const v = await f.b.call('GET', `/jobs/${f.wi}/overrides`, undefined, { bearer });
  assert.equal(v.status, 200);
  // the control: the same write from a plain caller lands
  const ok = await f.post({ step: 'merge', operator: 'usr_1', models: ['pi:ovtest/m-ok'] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.changed, true);
});

test('TestOverrideBlockedClearOfSealedChain: a blocked clear of the sealed chain is a pending change', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov11d');
  const w = await f.post({ step: 'merge', operator: 'usr_1', models: ['pi:ovtest/m-two'] });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  f.close('blocked');
  const r = await f.post({ step: 'merge', operator: 'usr_b', clear_models: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal(r.body.posture, 'blocked');
  assert.equal(r.body.published, false);
  assert.equal(r.body.step.models, undefined, 'the answer row still carries a chain');
  const row = await f.row('merge');
  assert.equal(row.pending, true);
  assert.equal(row.models, undefined);
  assert.notEqual(row.source, 'step override');
  assert.notEqual(row.source, 'step override (pending)');
});

/**
 * Go ovStaleResidue: a blocked work item whose pending record holds an older residue of merge (chain m-ok, skip on)
 * and whose sealed capsule carries newer values of both aspects (chain m-two, skip off).
 */
async function ovStaleResidue(t: Parameters<typeof ovFixture>[0], wi: string): Promise<OvFixture> {
  const f = await ovFixture(t, wi);
  f.close('blocked');
  for (const req of [
    { step: 'merge', operator: 'usr_old', models: ['pi:ovtest/m-ok'] },
    { step: 'merge', operator: 'usr_old', skip: true },
  ]) {
    const r = await f.post(req);
    assert.equal(r.status, 200, `${JSON.stringify(req)}: ${JSON.stringify(r.body)}`);
  }
  const p = f.cell.rt.pending.get(f.wi)?.get('merge');
  assert.ok(p && p.models_at && p.skip_at, `the pending residue: ${JSON.stringify(p)}`);
  const now = nowStamp(f.now);
  await mkdir(join(f.capDir, 'runtime-state'), { recursive: true });
  await writeStepOverrides(f.capDir, {
    steps: { merge: { models: ['pi:ovtest/m-two'], models_by: 'usr_new', models_at: now, skip: false, skip_by: 'usr_new', skip_at: now } },
  });
  return f;
}

test('TestOverrideViewHonoursMergeTimes: the blocked view answers what the re-claim runs (older pending aspects yield)', T, async (t) => {
  const f = await ovStaleResidue(t, 'wi_ov20a');
  let row = await f.row('merge');
  assert.equal(row.pending ?? false, false, JSON.stringify(row));
  assert.deepEqual(row.models, ['pi:ovtest/m-two']);
  assert.equal(row.source, 'step override');
  assert.deepEqual(row.effective, ['pi:ovtest/m-two']);
  assert.equal(row.skip, false, 'an older pending skip showed over the capsule\'s newer skip off');
  // a newer pending chain applies: shown pending; the skip stays the capsule's
  const w = await f.post({ step: 'merge', operator: 'usr_newer', models: ['claude:any-model'] });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  row = await f.row('merge');
  assert.equal(row.pending, true);
  assert.deepEqual(row.models, ['claude:any-model']);
  assert.equal(row.source, 'step override (pending)');
  assert.deepEqual(row.effective, ['claude:any-model']);
  assert.equal(row.skip, false);
});

test('TestOverrideWriteTerminalRefused: a done step with no rewind left, and a wrapped work item, refuse', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov12');
  await f.writeExec({ build: { status: 'done', round: 1 }, review: { status: 'done', round: 1 }, merge: { status: 'in_progress', round: 1 } }, 'merge');
  refused(await f.post({ step: 'build', clear_models: true }), 409, notAgain('build'), 'no rewind left');
  f.close('wrapped');
  for (const req of [
    { step: 'merge', operator: 'usr_t', models: ['pi:ovtest/m-ok'] },
    { step: 'merge', operator: 'usr_t', skip: false },
  ]) {
    refused(await f.post(req), 409, terminal(f.wi, 'wrapped'), JSON.stringify(req));
  }
  assert.equal(f.cell.rt.pending.size, 0, 'a refused terminal write left a pending record');
  assert.equal(f.cell.rt.called('applyStepOverride').length, 0);
});

test('TestOverrideUnskipNonSkippableNamesWaive: the un-skip is bound by the skippable declaration too', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov13');
  refused(await f.post({ step: 'review', operator: 'usr_u', skip: false }), 409, waive('review'), 'un-skip');
  assert.equal(f.cell.rt.called('applyStepOverride').length, 0);
  assert.equal(await f.hasOverlay(), false, 'the refused un-skip left an overlay file behind');
});

test('TestOverrideEventMarksPublished: the answer relays the posture and published mark of the runtime turn', T, async (t) => {
  // the override event itself is the runtime's (D1a tapOverride); the route's part is the answer it relays
  const f = await ovFixture(t, 'wi_ov15a');
  const run = await f.post({ step: 'merge', operator: 'usr_1', models: ['pi:ovtest/m-ok'] });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  assert.deepEqual([run.body.step.id, run.body.posture, run.body.published], ['merge', 'running', true]);
  f.pause();
  const p = await f.post({ step: 'review', operator: 'usr_p', models: ['pi:ovtest/m-two'] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual([p.body.step.id, p.body.posture, p.body.published], ['review', 'paused', false]);
  assert.equal(p.body.note, pausedNote);

  const b = await ovFixture(t, 'wi_ov15b');
  b.close('blocked');
  const r = await b.post({ step: 'review', operator: 'usr_b', models: ['pi:ovtest/m-ok'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.step.id, r.body.posture, r.body.published], ['review', 'blocked', false]);
});

/** Go ovLane47: build → fix (skippable) → merge (skippable, wrap attr). */
const ovLane47 = `steps:
  - id: build
  - id: fix
    skippable: true
  - id: merge
    skippable: true
    wrap_attrs: [rec]
`;

test('TestOverrideUnskipRefusesProjectLevelSkip: a project-level skip is not un-skipped by the overlay', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov47u', { front: ovLane47 });
  await writeFile(join(f.capDir, 'runtime-state', 'skipped-steps.json'), '["merge"]');
  await f.writeExec(
    { build: { status: 'in_progress', round: 1, candidate: 'pi:ovtest/m-build' }, fix: { status: 'pending' }, merge: { status: 'pending' } },
    'build',
  );
  refused(
    await f.post({ step: 'merge', operator: 'usr_u', skip: false }),
    409,
    "step merge is skipped at the project level (the workspace yaml's skip switch, fixed in this capsule at its first claim), so the per-ticket overlay cannot un-skip it: the project's switch governs the claims made after it changes — skip it on another step, or change the project's switch and file a new ticket",
    'project-level skip',
  );
  assert.equal((await f.overlay()).steps?.['merge'], undefined, 'the refused un-skip left an overlay entry behind');
  assert.equal(f.cell.rt.called('applyStepOverride').length, 0);
  // a step the project did not skip un-skips as before
  const r = await f.post({ step: 'fix', operator: 'usr_u', skip: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
});

test('TestOverrideSkipRefusesStrandingStartedLastStep: a skip that makes a started step the last one is refused', T, async (t) => {
  const f = await ovFixture(t, 'wi_ov47v');
  await f.writeExec({ build: { status: 'done', round: 1 }, review: { status: 'in_progress', round: 1 }, merge: { status: 'pending' } }, 'review');
  refused(
    await f.post({ step: 'merge', operator: 'usr_s', skip: true }),
    409,
    "skipping step merge now would make step review the lane's last step, but review already started (its status is in_progress): the last-step obligations were settled at its dispatch — skip merge before review starts, or let merge run",
    'started last step',
  );
  assert.equal(await f.hasOverlay(), false, 'the refused skip left an overlay file behind');
  assert.equal(f.cell.rt.called('applyStepOverride').length, 0);
  // the same skip before the new last step starts is fine
  await f.writeExec({ build: { status: 'in_progress', round: 1 }, review: { status: 'pending' }, merge: { status: 'pending' } }, 'build');
  const r = await f.post({ step: 'merge', operator: 'usr_s', skip: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal((await f.overlay()).steps?.['merge']?.skip, true);
});
