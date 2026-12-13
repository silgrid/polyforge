// answer (polyforge#286 dev.29 E2): POST /jobs/{wi}/answer — Go answer.go through the real Router and guard: the
// relay to a live driver (RuntimeFacade.driverAnswerHandle → DriverAnswerFace.ownerMessage), the park's
// classification and wake, the step-token refusal with #122's wording (gate G6). Go tests ported by name:
// answer_failfast_test.go, answer_wake_test.go, answer_step_origin_test.go, answer_slug_repro_test.go,
// w350_exec_disabled_test.go (the owner-message case).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { protocol } from '../../../contract/index.ts';
import { PfError } from '@polyforge/kernel';
import { OwnerMessageError } from '@polyforge/pf-engine/driver/interact';
import type { runtime } from '@polyforge/pf-engine/seams';
import { T, bench, benchCell, fakeEngine, jobInfo, json, tempDir, writeCapsule } from '../../../pf-station/test/jobs/fakes.ts';

const zeroAck: protocol.OwnerMessageAck = { status: '', at: '', kind: '', step: '', spawn_n: 0, delivered: false };
const relayed: protocol.OwnerMessageAck = {
  status: 'accepted',
  at: '2026-11-10T21:00:00.000000001Z',
  kind: 'message',
  step: 'fix',
  spawn_n: 1,
  delivered: true,
  disposition: 'started',
};

/** Go answerAgent: a driver answer face recording the words, answering a fixed ack or the refusal set. */
function answerAgent() {
  const a = {
    messages: [] as { text: string; by: string }[],
    refuse: null as Error | null,
    async ownerMessage(_s: AbortSignal, text: string, by: string): Promise<protocol.OwnerMessageAck> {
      a.messages.push({ text, by });
      if (a.refuse) throw a.refuse;
      return relayed;
    },
  };
  return a satisfies runtime.DriverAnswerFace;
}

/** A live running job with a driver answer handle. */
function liveDriver(wi = 'wi_nq') {
  const cell = benchCell();
  const aa = answerAgent();
  cell.rt.jobs.set(wi, jobInfo({ workItem: wi, state: 'running' }));
  cell.rt.answerHandles.set(wi, aa);
  return { cell, aa, b: bench(cell) };
}

async function asks(dir: string): Promise<string[]> {
  try {
    return (await readFile(join(dir, 'runtime-state', 'asks.jsonl'), 'utf8')).split('\n').filter((l) => l !== '');
  } catch {
    return [];
  }
}

test('TestAnswerWithoutLiveBridgeHandleFailsFast: unmonitored → 404, live without a driver → 409 naming it', T, async () => {
  const cell = benchCell();
  const b = bench(cell);
  const ghost = await b.call('POST', '/jobs/wi_ghost/answer', { answer_text: 'fail fast', answered_by: 'u_1' });
  assert.equal(ghost.status, 404);
  assert.deepEqual(json(ghost), { code: 'DAEMON-404', detail: 'work item is not running on this daemon' });
  cell.rt.jobs.set('wi_ff', jobInfo({ workItem: 'wi_ff', state: 'running' }));
  const ff = await b.call('POST', '/jobs/wi_ff/answer', { answer_text: 'fail fast', answered_by: 'u_1' });
  assert.equal(ff.status, 409);
  assert.deepEqual(json(ff), {
    code: 'DAEMON-409',
    detail: 'no live driver for work item wi_ff: the workflow is between derivations, or its park is still closing — retry in a moment',
  });
});

test('TestAnswerIsRelayed: the words reach the handle verbatim, its ack is the answer; v1 fields are unknown fields', T, async () => {
  const { aa, b } = liveDriver();
  const r = await b.call('POST', '/jobs/wi_nq/answer', { answer_text: '/lean, please', answered_by: 'u_1' });
  assert.equal(r.status, 200);
  assert.deepEqual(json(r), relayed);
  assert.deepEqual(aa.messages, [{ text: '/lean, please', by: 'u_1' }]);
  for (const raw of ['{"answer_text":"x","answered_by":"u_1","option":"waive"}', '{"answer_text":"x","answered_by":"u_1","question_id":"q1"}']) {
    const bad = await b.call('POST', '/jobs/wi_nq/answer', undefined, { raw });
    assert.equal(bad.status, 400, raw);
    assert.equal(json(bad).code, 'DAEMON-400');
    assert.match(json(bad).detail, /^decode: json: unknown field "(option|question_id)"$/);
  }
  assert.equal(aa.messages.length, 1, 'a refused request never reaches the handle');
});

test('answer rejects the first malformed field before forwarding, including nested origins', T, async () => {
  const { aa, b } = liveDriver();
  for (const [raw, detail] of [
    ['{"answer_text":1,"answer_text":"later"}', 'json: cannot unmarshal number into Go struct field answerPayload.answer_text of type string'],
    ['{"origin":{"owner":false}}', 'json: cannot unmarshal bool into Go struct field SubmitOrigin.origin.owner of type string'],
    ['{"origin":{"caller":"x"}}', 'json: unknown field "caller"'],
    ['{"origin":[]}', 'json: cannot unmarshal array into Go struct field answerPayload.origin of type cli.SubmitOrigin'],
    ['  ', 'EOF'],
  ] as const) {
    const bad = await b.call('POST', '/jobs/wi_nq/answer', undefined, { raw });
    assert.equal(bad.status, 400);
    assert.deepEqual(json(bad), { code: 'DAEMON-400', detail: `decode: ${detail}` });
  }
  assert.deepEqual(aa.messages, []);
});

test('TestAnswerRelayRefusalsAre400ForTheWords409ForTheState', T, async () => {
  const engine = fakeEngine();
  const cell = benchCell();
  const aa = answerAgent();
  cell.rt.jobs.set('wi_rf', jobInfo({ workItem: 'wi_rf' }));
  cell.rt.answerHandles.set('wi_rf', aa);
  const b = bench(cell, engine);
  const cases: [string, Error, string][] = [
    ['', new OwnerMessageError('driver: invalid owner message: an owner message needs text', zeroAck, { cause: engine.invalid }), 'DAEMON-400'],
    ['x'.repeat(64 * 1024 + 1), new OwnerMessageError('driver: invalid owner message: an owner message is at most 65536 bytes', zeroAck, { cause: engine.invalid }), 'DAEMON-400'],
    ['lean', new OwnerMessageError('driver: no step agent is running or waiting for the owner (step "")', zeroAck), 'DAEMON-409'],
  ];
  for (const [text, refuse, code] of cases) {
    aa.refuse = refuse;
    const r = await b.call('POST', '/jobs/wi_rf/answer', { answer_text: text, answered_by: 'u_1' });
    assert.deepEqual(json(r), { code, detail: refuse.message });
  }
  assert.equal(aa.messages.length, 3);
});

test('a relay recorded but not delivered answers 200 with disposition resume and the refusal as its note', T, async () => {
  const { aa, b } = liveDriver('wi_rs');
  const recorded = { ...zeroAck, status: 'accepted', at: '2026-12-04T00:00:00Z', kind: 'message', step: 's', spawn_n: 3 };
  aa.refuse = new OwnerMessageError('driver: the step process is gone; the next dispatch carries the message', recorded);
  const r = await b.call('POST', '/jobs/wi_rs/answer', { answer_text: 'go', answered_by: 'u_1' });
  assert.equal(r.status, 200);
  assert.deepEqual(json(r), { ...recorded, disposition: 'resume', note: 'driver: the step process is gone; the next dispatch carries the message' });
});

test('the answerer is the body\'s answered_by alone: an answer without X-PF-User applies, the header never names it (dev.30 D11)', T, async () => {
  const { aa, b } = liveDriver('wi_by');
  await b.call('POST', '/jobs/wi_by/answer', { answer_text: 'hi', answered_by: 'u_body' });
  await b.call('POST', '/jobs/wi_by/answer', { answer_text: 'hi' }, { headers: { 'X-PF-User': 'u_head' } });
  assert.deepEqual(aa.messages, [{ text: 'hi', by: 'u_body' }, { text: 'hi', by: '' }]);
  const empty = await b.call('POST', '/jobs/wi_by/answer', undefined, { raw: '' });
  assert.deepEqual(json(empty), { code: 'DAEMON-400', detail: 'decode: EOF' });
});

test('TestAnswerFromStepProcessIsRefused (G6): a step token is refused with #122\'s wording, never delivered', T, async () => {
  const { aa, b } = liveDriver('wi_122');
  const bearer = 'Bearer ' + b.mint({ kind: 'step', wi: 'wi_122', step: 'fix', spawnN: 2 });
  const r = await b.call('POST', '/jobs/wi_122/answer', { answer_text: 'self-answer', answered_by: 'agent' }, { bearer });
  assert.equal(r.status, 403);
  assert.deepEqual(json(r), {
    code: 'DAEMON-403',
    detail:
      'answer refused: the caller (step fix, spawn 2) belongs to the step process tree of work item wi_122 — a step agent must never answer a question; only a human session may (polyforge#122)',
  });
  // another work item's answer from the same step: refused the same way (the token, not the target, decides)
  const other = await b.call('POST', '/jobs/wi_other/answer', { answer_text: 'x' }, { bearer });
  assert.equal(other.status, 403);
  assert.match(json(other).detail, /^answer refused: .* \(polyforge#122\)$/);
  // a task token: the task wording
  const task = await b.call('POST', '/jobs/wi_122/answer', { answer_text: 'x' }, { bearer: 'Bearer ' + b.mint({ kind: 'task', step: 'task_9', wi: '' }) });
  assert.equal(task.status, 403);
  assert.match(json(task).detail, /^POST \/jobs\/wi_122\/answer refused: the caller belongs to the task process tree of task_9 — /);
  assert.equal(aa.messages.length, 0);
});

test('TestAnswerFromHumanSessionIsDelivered: the user face reaches the handle', T, async () => {
  const { aa, b } = liveDriver('wi_122');
  const r = await b.call('POST', '/jobs/wi_122/answer', { answer_text: 'self-answer', answered_by: 'u_1' });
  assert.equal(r.status, 200);
  assert.deepEqual(aa.messages, [{ text: 'self-answer', by: 'u_1' }]);
});

test('TestMutatingRoutesFromStepProcessAreRefused / FromHumanSessionPassTheGuard: every job write refuses a step token', T, async () => {
  const { cell, b } = liveDriver('wi_122');
  const bearer = 'Bearer ' + b.mint({ kind: 'step', wi: 'wi_122' });
  const paths = ['/jobs/wi_122/wrap', '/jobs/wi_other/claim', '/jobs/wi_122/pause', '/jobs/wi_122/adopt', '/jobs/wi_122/resume-paused', '/jobs/wi_122/overrides'];
  for (const p of paths) {
    const r = await b.call('POST', p, {}, { bearer });
    assert.equal(r.status, 403, p);
    assert.equal(json(r).detail, `POST ${p} refused: the caller (step build, spawn 1) belongs to the step process tree of work item wi_122 — a step agent must never drive the daemon; only a human session may`);
  }
  assert.equal(cell.rt.called('stop').length, 0, 'a refused wrap/pause reached the job');
  assert.equal(cell.queue.enqueued.length, 0, 'a refused claim reached the queue');
  // the overlay view is a read: open to a step
  const view = await b.call('GET', '/jobs/wi_122/overrides', undefined, { bearer });
  assert.notEqual(view.status, 403);
  // the user face passes the guard (whatever the route then answers, it is not the 403)
  for (const p of ['/jobs/wi_none/claim', '/jobs/wi_none/pause']) {
    const r = await b.call('POST', p, {});
    assert.notEqual(r.status, 403, p);
  }
});

test('TestAnswerBySlugReachesTheLiveDriver: a slug spelling reaches the canonical job\'s driver', T, async () => {
  const canonical = 'wi_A0hzl6aqY3Eu';
  const { cell, aa, b } = liveDriver(canonical);
  cell.hub.put({ id: canonical, slug: 'polyforge#246', project: 'polyforge', status: 'running' });
  for (const spelled of [canonical, 'polyforge%23246']) {
    const r = await b.call('POST', `/jobs/${spelled}/answer`, { answer_text: 'w246-repro-test-vs-yaml-quote', answered_by: 'u_1' });
    assert.equal(r.status, 200, spelled);
  }
  assert.deepEqual(
    aa.messages.map((m) => m.text),
    ['w246-repro-test-vs-yaml-quote', 'w246-repro-test-vs-yaml-quote'],
  );
});

test('TestW350DisabledCellRefusesAnOwnerMessage: a disabled Cell refuses 409 naming why, the driver never hears it', T, async () => {
  const { cell, aa, b } = liveDriver('wi_asked');
  cell.state.disabled = new PfError(
    'DAEMON-409',
    'execution is disabled on this Cell: no model source — nothing was started; queries, cancel and running work go on',
  );
  const r = await b.call('POST', '/jobs/wi_asked/answer', { answer_text: 'yes', answered_by: 'u_1' });
  assert.equal(r.status, 409);
  assert.match(json(r).detail, /^execution is disabled on this Cell: no model source/);
  assert.equal(aa.messages.length, 0);
});

// --- parks (answer_wake_test.go). The classification is the driver's (driver.WakeOf): scripted here through the
// engine port; the real classifier's cases run in answer-real.test.ts once D2d is merged.

/** Go seedBlockedCapsule: a capsule parked blocked under the mapped workspace, the hub reporting it blocked. */
async function seedBlocked(t: { after(fn: () => Promise<void> | void): void }, wi: string, reason: string) {
  const ws = await tempDir(t);
  const cell = benchCell();
  cell.state.ws.set('proj', ws);
  cell.hub.put({ id: wi, slug: '', project: 'proj', status: 'parked' });
  const dir = join(ws, 'capsules', wi);
  await writeCapsule(dir, {
    bundle: 'demo-bundle',
    exec: { work_item_id: wi, current_step: 's', workflow_status: 'blocked', blocked_reason: reason, steps: { s: { status: 'in_progress', round: 1 } } },
  });
  return { cell, dir, ws };
}

test('TestAnswerParkedNamesItsParkAndWritesNothing: no wake → parked / blocked / step s dispatch 2, nothing recorded', T, async (t) => {
  const { cell, dir } = await seedBlocked(t, 'wi_wake_q', 'step s timed out again (tool_hung)');
  const engine = fakeEngine();
  engine.wakes.set(dir, { kind: 'step', step: 's', spawn: 2, why: '' });
  const b = bench(cell, engine);
  const r = await b.call('POST', '/jobs/wi_wake_q/answer', { answer_text: 'try again with more time', answered_by: 'alice' });
  assert.equal(r.status, 200);
  assert.deepEqual(json(r), { status: 'parked', at: '', kind: '', step: 's', spawn_n: 2, delivered: false, park: 'parked', wake: 'step' });
  assert.deepEqual(await asks(dir), []);
  assert.equal(cell.rt.called('start').length, 0);
});

test('TestAnswerCannotStartStaysParked: a cannot-start park refuses WAKE_CANNOT_START, a hub-only block WAKE_BY_CLAIM, nothing recorded', T, async (t) => {
  const { cell, dir } = await seedBlocked(t, 'wi_wake_nomodel', 'no usable model: step s …');
  const engine = fakeEngine();
  engine.wakes.set(dir, { kind: 'cannot_start', step: 's', spawn: 2, why: 'no usable model' });
  const b = bench(cell, engine);
  for (const wake of ['', 'parked']) {
    const r = await b.call('POST', '/jobs/wi_wake_nomodel/answer', { answer_text: 'go', answered_by: 'alice', wake });
    assert.equal(r.status, 409);
    assert.deepEqual(json(r), {
      code: 'DAEMON-409',
      detail: 'wi_wake_nomodel cannot start: no usable model — pf answer wi_wake_nomodel or pf cancel wi_wake_nomodel',
      extra: { reason: 'WAKE_CANNOT_START' },
    });
  }
  assert.deepEqual(await asks(dir), []);
  // parked at aihub with no capsule here: the caller continues it by a claim, then sends the words
  cell.hub.put({ id: 'wi_wake_hubonly', project: 'proj', status: 'parked' });
  const hub = await b.call('POST', '/jobs/wi_wake_hubonly/answer', { answer_text: 'go', answered_by: 'alice' });
  assert.equal(json(hub).extra.reason, 'WAKE_BY_CLAIM');
  assert.equal(
    json(hub).detail,
    'wi_wake_hubonly was parked before its workflow ran here (this daemon holds no execution record of it): nothing was recorded',
  );
  // a contract park's refusal is typed WAKE_CANNOT_START_CONTRACT (driver.ContractBlocked)
  engine.wakes.set(dir, { kind: 'cannot_start', step: 's', spawn: 2, why: 'contract: the snapshot targets contract 0' });
  const contract = await b.call('POST', '/jobs/wi_wake_nomodel/answer', { answer_text: 'go', answered_by: 'alice' });
  assert.equal(json(contract).extra.reason, 'WAKE_CANNOT_START_CONTRACT');
});

test('TestAnswerPausedWithoutASessionIsRefusedPlainly: paused at aihub, no session here → 409 WAKE_BY_CLAIM', T, async (t) => {
  const { cell, dir } = await seedBlocked(t, 'wi_wake_paused', 'x');
  cell.hub.put({ id: 'wi_wake_paused', project: 'proj', status: 'paused' });
  const b = bench(cell);
  const r = await b.call('POST', '/jobs/wi_wake_paused/answer', { answer_text: 'go on', answered_by: 'alice' });
  assert.equal(r.status, 409);
  assert.equal(
    json(r).detail,
    'wi_wake_paused is paused, and this daemon holds no paused session of it (a daemon restart dropped it, or another machine paused it), so a message cannot wake it in place: nothing was recorded',
  );
  assert.equal(json(r).extra.reason, 'WAKE_BY_CLAIM');
  assert.doesNotMatch(json(r).detail, /retry/);
  assert.deepEqual(await asks(dir), []);
});

test('TestPfAnswerWakesABlockedWorkItemThroughTheDoor (station half): wake=blocked claims with the line addressed to the parked step', T, async (t) => {
  const { cell, dir } = await seedBlocked(t, 'wi_wake_door', 'x');
  const engine = fakeEngine();
  engine.wakes.set(dir, { kind: 'step', step: 's', spawn: 2, why: '' });
  const b = bench(cell, engine, () => new Date('2026-12-04T10:00:00.123Z'));
  const r = await b.call('POST', '/jobs/wi_wake_door/answer', {
    answer_text: 'the flaky test is fixed upstream, run it again',
    answered_by: 'alice',
    wake: 'parked',
    origin: { owner: 'u_alice' },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(json(r), {
    status: 'accepted',
    at: '2026-12-04T10:00:00.123Z',
    kind: 'message',
    step: 's',
    spawn_n: 2,
    delivered: false,
    disposition: 'wake',
    park: 'parked',
    wake: 'step',
  });
  const [, wi, opts] = cell.rt.called('start')[0]! as [AbortSignal, string, runtime.StartOpts];
  assert.equal(wi, 'wi_wake_door');
  assert.deepEqual(opts.origin, { kind: 'chat', owner: 'u_alice' });
  assert.deepEqual(opts.ownerMessage, { at: '2026-12-04T10:00:00.123Z', kind: 'message', step: 's', spawn: 2, text: 'the flaky test is fixed upstream, run it again', by: 'alice' });
  // the claimed scene gets the line (StartOpts.ownerMessage): the sealed scene is not written
  assert.deepEqual(await asks(dir), []);
  assert.deepEqual(cell.obs.appended.map((e) => [e.wi, e.kind, (e.body as Record<string, unknown>)['park'], (e.body as Record<string, unknown>)['wake']]), [
    ['wi_wake_door', 'owner_message', 'parked', 'step'],
  ]);
});

test('a wake whose claim does not start is refused 409, nothing recorded; a changed park is WAKE_PARK_CHANGED', T, async (t) => {
  const { cell, dir } = await seedBlocked(t, 'wi_wake_fail', 'x');
  const b = bench(cell);
  cell.rt.startImpl = async () => {
    throw new PfError('DAEMON-503', 'aihub unreachable');
  };
  const r = await b.call('POST', '/jobs/wi_wake_fail/answer', { answer_text: 'go', wake: 'parked' });
  assert.deepEqual(json(r), {
    code: 'DAEMON-409',
    detail:
      'the claim that wakes wi_wake_fail did not start (DAEMON-503: aihub unreachable), so the message is not recorded; its door is open — `pf answer wi_wake_fail` again',
  });
  const changed = await b.call('POST', '/jobs/wi_wake_fail/answer', { answer_text: 'go', wake: 'paused' });
  assert.deepEqual(json(changed), {
    code: 'DAEMON-409',
    detail: 'wi_wake_fail is parked now, not paused: nothing was recorded — run pf answer again',
    extra: { reason: 'WAKE_PARK_CHANGED' },
  });
  assert.deepEqual(await asks(dir), []);
  assert.equal(cell.obs.appended.length, 0);
});

test('TestPfAnswerWakesAPausedWorkItem (station half): wake=paused records in the retained scene, then resumes in place', T, async (t) => {
  const dir = await tempDir(t);
  const cell = benchCell();
  await writeCapsule(dir, { exec: { work_item_id: 'wi_b6', current_step: 's', workflow_status: 'running', steps: { s: { status: 'in_progress', round: 1, dispatch: 1 } } } });
  cell.rt.jobs.set('wi_b6', jobInfo({ workItem: 'wi_b6', state: 'paused', capsuleDir: dir }));
  const engine = fakeEngine({ parkedDispatch: async () => 1 });
  const b = bench(cell, engine);
  const parked = await b.call('POST', '/jobs/wi_b6/answer', { answer_text: 'carry on, the outage is over', answered_by: 'alice' });
  assert.deepEqual(json(parked), { status: 'parked', at: '', kind: '', step: 's', spawn_n: 1, delivered: false, park: 'paused', wake: 'paused' });
  assert.deepEqual(await asks(dir), []);
  const r = await b.call('POST', '/jobs/wi_b6/answer', { answer_text: 'carry on, the outage is over', answered_by: 'alice', wake: 'paused' });
  assert.equal(r.status, 200);
  assert.equal(json(r).disposition, 'wake');
  const lines = (await asks(dir)).map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, 'carry on, the outage is over');
  assert.equal(lines[0].step, 's');
  assert.equal(lines[0].spawn, 1);
  assert.deepEqual(cell.rt.called('resumePaused').map((a) => a[1]), ['wi_b6']);
  // a resume that answers anything but attached leaves the line and says so
  cell.rt.resumePausedImpl = async () => 'parked';
  const again = await b.call('POST', '/jobs/wi_b6/answer', { answer_text: 'more', wake: 'paused' });
  assert.deepEqual(json(again), {
    code: 'DAEMON-409',
    detail: "the message is recorded, but the paused session's resume answered parked: `pf answer wi_b6` again continues it with the message",
  });
  assert.equal((await asks(dir)).length, 2);
});

test('a paused job whose workflow never started has no step to talk to (409); the shutdown refuses a wake (410)', T, async (t) => {
  const dir = await tempDir(t);
  const cell = benchCell();
  await writeCapsule(dir, {});
  cell.rt.jobs.set('wi_p0', jobInfo({ workItem: 'wi_p0', state: 'paused', capsuleDir: dir }));
  const b = bench(cell);
  const r = await b.call('POST', '/jobs/wi_p0/answer', { answer_text: 'go' });
  assert.deepEqual(json(r), { code: 'DAEMON-409', detail: 'wi_p0 is paused before its workflow started: there is no step to talk to yet', extra: { reason: 'WAKE_BY_CLAIM' } });
  await writeCapsule(dir, { exec: { current_step: 's', workflow_status: 'running' } });
  cell.state.shuttingDown = true;
  const gone = await b.call('POST', '/jobs/wi_p0/answer', { answer_text: 'go' });
  assert.deepEqual(json(gone), { code: 'DAEMON-410', detail: 'daemon is shutting down (DAEMON-410)' });
});

test('a parked driver (ErrParked) hands the message to the park\'s wake; a running execution with no driver is between derivations', T, async (t) => {
  const ws = await tempDir(t);
  const engine = fakeEngine();
  const cell = benchCell();
  cell.state.ws.set('proj', ws);
  cell.hub.put({ id: 'wi_run', project: 'proj', status: 'running' });
  await writeCapsule(join(ws, 'capsules', 'wi_run'), { exec: { current_step: 's', workflow_status: 'running' } });
  const b = bench(cell, engine);
  const between = await b.call('POST', '/jobs/wi_run/answer', { answer_text: 'go' });
  assert.deepEqual(json(between), {
    code: 'DAEMON-409',
    detail: 'no live driver for work item wi_run: the workflow is between derivations — retry after the daemon re-derives it',
  });
  await writeCapsule(join(ws, 'capsules', 'wi_run'), { exec: { current_step: 's', workflow_status: 'completed' } });
  const done = await b.call('POST', '/jobs/wi_run/answer', { answer_text: 'go' });
  assert.deepEqual(json(done), { code: 'DAEMON-409', detail: 'driver: the workflow is completed; no step agent to talk to' });
  // a live handle that answers ErrParked: the classification of the park (here: a live job not paused → 409)
  cell.rt.jobs.set('wi_run', jobInfo({ workItem: 'wi_run' }));
  cell.rt.answerHandles.set('wi_run', { ownerMessage: async () => { throw new OwnerMessageError('driver: the workflow is parked', zeroAck, { cause: engine.parked }); } });
  const parked = await b.call('POST', '/jobs/wi_run/answer', { answer_text: 'go' });
  assert.match(json(parked).detail, /^no live driver for work item wi_run: the workflow is between derivations, or its park is still closing/);
});

// --- the wake against the other turns of the work item's queue: a pull that took the open door first, a close
// still sealing the park

test('a wake whose door a claim of this station took first (StartJoined) relays the words to that run; it names the park woken', T, async (t) => {
  const { cell, dir } = await seedBlocked(t, 'wi_wake_joined', 'x');
  const engine = fakeEngine();
  engine.wakes.set(dir, { kind: 'step', step: 's', spawn: 2, why: '' });
  const aa = answerAgent();
  cell.rt.startImpl = async (wi) => {
    // the pull's run is the one the start met on its turn
    cell.rt.jobs.set(wi, jobInfo({ workItem: wi, state: 'running' }));
    cell.rt.answerHandles.set(wi, aa);
    return 'joined';
  };
  const b = bench(cell, engine);
  const r = await b.call('POST', '/jobs/wi_wake_joined/answer', { answer_text: 'go on', answered_by: 'alice', wake: 'parked' });
  assert.equal(r.status, 200);
  assert.deepEqual(json(r), { ...relayed, park: 'parked' });
  assert.deepEqual(aa.messages, [{ text: 'go on', by: 'alice' }]);
  // the relay records the line and its event in the run; the wake writes neither
  assert.deepEqual(await asks(dir), []);
  assert.equal(cell.obs.appended.length, 0);
  // the pull's run already holds the work item when the wake arrives: the words go to it, no start
  const starts = cell.rt.called('start').length;
  const held = await b.call('POST', '/jobs/wi_wake_joined/answer', { answer_text: 'and this', answered_by: 'alice', wake: 'parked' });
  assert.deepEqual(json(held), { ...relayed, park: 'parked' });
  assert.equal(cell.rt.called('start').length, starts);
  assert.deepEqual(aa.messages.at(-1), { text: 'and this', by: 'alice' });
  // the run stopped before the words reached it: nothing recorded, said plainly
  cell.rt.jobs.delete('wi_wake_joined');
  cell.rt.answerHandles.delete('wi_wake_joined');
  cell.rt.startImpl = async (wi) => {
    cell.rt.jobs.delete(wi);
    cell.rt.answerHandles.delete(wi);
    return 'joined';
  };
  const gone = await b.call('POST', '/jobs/wi_wake_joined/answer', { answer_text: 'go on', answered_by: 'alice', wake: 'parked' });
  assert.deepEqual(json(gone), {
    code: 'DAEMON-409',
    detail:
      'another claim on this daemon continued wi_wake_joined through its open door, and that run stopped before the message reached it: nothing was recorded — `pf answer wi_wake_joined` again',
  });
});

test("an answer while the park's close is still sealing waits for the close's turn, then reads the park", T, async (t) => {
  const { cell, dir } = await seedBlocked(t, 'wi_wake_sealing', 'x');
  const engine = fakeEngine();
  engine.wakes.set(dir, { kind: 'step', step: 's', spawn: 2, why: '' });
  cell.rt.jobs.set('wi_wake_sealing', jobInfo({ workItem: 'wi_wake_sealing', state: 'sealing' }));
  cell.rt.settledImpl = async (wi) => {
    cell.rt.jobs.delete(wi); // the close's turn ends with the record dropped
  };
  const b = bench(cell, engine);
  const r = await b.call('POST', '/jobs/wi_wake_sealing/answer', { answer_text: 'go', answered_by: 'alice' });
  assert.equal(r.status, 200, JSON.stringify(json(r)));
  assert.deepEqual(json(r), { status: 'parked', at: '', kind: '', step: 's', spawn_n: 2, delivered: false, park: 'parked', wake: 'step' });
  assert.deepEqual(cell.rt.called('settled').map((a) => a[1]), ['wi_wake_sealing']);
});
